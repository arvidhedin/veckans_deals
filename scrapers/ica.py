"""ICA:s veckoerbjudanden.

Sedan 2026-10-28 svarar ica.se 403 (Akamai) på alla anrop från skript, så butikssidorna kan
inte längre hämtas härifrån. I stället läser ett bokmärke (public/ica-export.js) butikernas
erbjudandesidor i en vanlig webbläsare och laddar upp dem till uppsaladeals.se
(functions/api/ica-offers.js). Här hämtas den uppladdningen och tolkas som förut.
"""
import datetime
import os
import re

import requests

from scrapers.origin import country
from scrapers.pricing import parse_number, parse_price_per_kg, price_per_kg_fields


UPLOAD_URL = os.environ.get("ICA_OFFERS_URL", "https://uppsaladeals.se/api/ica-offers")

# ICA-butikerna, i den ordning de visas. Sidorna de läses från står i public/ica-export.js
STORES = [
    "ICA Nära Råbyvägen",
    "ICA Supermarket Torgkassen",
    "ICA Nära Rosendal",
    "ICA Supermarket Väst",
    "ICA Vretgränd",
    "ICA Supermarket City",
    "ICA Supermarket Luthagens Livs",
    "ICA Folkes Livs",
    "ICA Nära Hörnan",
]

STOCKHOLM = datetime.timezone(datetime.timedelta(hours=1))  # Räcker för att avgöra vilket datum det är

# ICA:s varugrupper är breda ("Färskvaror" rymmer både kött, ost och fisk), så de finare
# grupperna (expandedArticleGroupId) används när de är kända. Kategoriseraren använder
# gruppen när varans namn inte räcker.
ARTICLE_GROUPS = {
    12: "Kött",
    13: "Ost",
    14: "Färdigmat",
    15: "Fisk",
    16: "Chark",
    17: "Blommor",
    18: "Dryck",
    19: "Godis & snacks",
    21: "Hushåll",
    22: "Djurmat",
}


def _still_valid(offer: dict, today: datetime.date) -> bool:
    """Erbjudandet gäller fortfarande. validTo är sista dagen, t.ex. "2026-11-15T00:00:00".
    Utan datum behålls det hellre än att försvinna."""
    try:
        return datetime.date.fromisoformat(str(offer.get("validTo"))[:10]) >= today
    except ValueError:
        return True


def _parse_offer(offer: dict, store_name: str) -> dict:
    """Konvertera ett ICA-erbjudande till vårt standardformat."""
    details = offer.get("details", {})
    mechanics = offer.get("parsedMechanics", {})
    stores = offer.get("stores", [])
    eans = offer.get("eans", [])

    # Bygg prissträng: value1 = "3 för", value2 = kronor, value3 = ören,
    # value4 = enhet ("/st", "/kg", "+pant"), unitSign = ":-" för jämna kronor
    value2 = str(mechanics.get("value2") or "").strip()
    value3 = str(mechanics.get("value3") or "").strip()
    unit = str(mechanics.get("value4") or "").strip()
    deal = parse_number(f"{value2},{value3}" if value3 else value2)

    # "Köp 3 betala för 2" kommer som value1 = "Köp 3", value2 = "betala", value3 = "för 2":
    # tvåan är ett antal varor, inte ett pris
    mechanics_text = " ".join(str(mechanics.get(k) or "") for k in ("value1", "value2", "value3"))
    pay_for = re.search(r"köp\s*(\d+)\D*betala\D*(\d+)", mechanics_text, re.IGNORECASE)
    if pay_for:
        deal = None

    if pay_for:
        price_str = f"Köp {pay_for.group(1)} betala för {pay_for.group(2)}"
    elif value2:
        amount = f"{value2},{value3}" if value3 else f"{value2}{mechanics.get('unitSign') or ''}"
        price_str = f"{mechanics.get('value1') or ''} {amount}".strip()
        if "pant" in unit:
            price_str += " +pant"
        elif unit.startswith("/"):
            price_str += unit
    else:
        price_str = details.get("mechanicInfo") or ""

    # Jämförpris per kg: kilopriset självt, annars ICA:s jämförpris (t.ex. "115:00-127:78/kg")
    if unit == "/kg" and deal:
        per_kg = (deal, deal)
    else:
        per_kg = parse_price_per_kg(offer.get("comparisonPrice"))

    # Ordinarie pris och rabattprocent
    original_price = ""
    discount_percentage = 0
    if stores:
        reg_price_str = stores[0].get("regularPrice", "")
        if reg_price_str:
            original_price = f"{reg_price_str} kr/kg" if unit == "/kg" else f"{reg_price_str} kr"
            # Hantera intervall som "67,35" eller "21,71-24,55" (lägsta ordinarie priset)
            orig = parse_number(reg_price_str.split("-")[0])
            # "3 för 149" → per-styck deal = 149/3
            quantity = int(mechanics.get("quantity") or 1)
            deal_per_unit = deal / quantity if deal and quantity > 1 else deal
            if orig and deal_per_unit and deal_per_unit < orig:
                discount_percentage = round((1 - deal_per_unit / orig) * 100)
    if pay_for and 0 < int(pay_for.group(2)) < int(pay_for.group(1)):
        discount_percentage = round((1 - int(pay_for.group(2)) / int(pay_for.group(1))) * 100)

    # Bild-URL
    image_url = ""
    if eans:
        image_url = eans[0].get("image", "")

    # EAN-koder för erbjudandets varianter – används för att hitta innehållsförteckningen
    # (se product_info.py). Max 30 för att hålla nere storleken på deals.json
    variant_eans = [
        {"ean": e["id"], "name": e.get("articleDescription", "")}
        for e in eans
        if str(e.get("id", "")).isdigit()
    ][:30]

    # ICA sätter ibland veckonumret först i namnet, t.ex. "V39 Wasa Sandwich"
    product_name = re.sub(r"^V\d{1,2}\s+", "", details.get("name") or "Okänd produkt")

    category = offer.get("category") or {}
    category_name = ARTICLE_GROUPS.get(category.get("expandedArticleGroupId")) or category.get("articleGroupName") or ""

    # Ursprunget står i märket, t.ex. "Kronfågel. Ursprung Sverige"
    brand = details.get("brand") or ""
    origin_match = re.search(r"\bUrsprung:?\s+(.+)$", brand)
    origin = country(origin_match.group(1)) if origin_match else ""

    return {
        "store": store_name,
        "product": product_name,
        "brand": brand,
        "price": price_str or "Se butik",
        "discount": f"Ord.pris {original_price}" if original_price else "",
        "description": details.get("packageInformation", ""),
        "image_url": image_url,
        "category": category_name,
        "restriction": offer.get("restriction", ""),
        "original_price": original_price,
        "discount_percentage": discount_percentage,
        "eans": variant_eans,
        "origin": origin,
        **price_per_kg_fields(per_kg),
    }


def get_offers() -> list[dict]:
    """Veckans erbjudanden för alla ICA-butiker, ur den senaste uppladdningen från bokmärket.
    Erbjudanden vars vecka har gått ut tas bort, så en gammal uppladdning ger inga erbjudanden."""
    response = requests.get(UPLOAD_URL, timeout=30)
    response.raise_for_status()
    upload = response.json()
    print(f"ICA-erbjudanden uppladdade: {upload.get('uploaded_at') or 'aldrig'}")

    today = datetime.datetime.now(STOCKHOLM).date()
    uploaded = upload.get("stores") or {}
    all_offers = []
    for store_name in STORES:
        offers = [o for o in uploaded.get(store_name) or [] if _still_valid(o, today)]
        if not offers:
            print(f"Inga giltiga ICA-erbjudanden för {store_name} – kör bokmärket på ica.se")
        for offer in offers:
            try:
                all_offers.append(_parse_offer(offer, store_name))
            except Exception as e:
                print(f"Kunde inte tolka ICA-erbjudande ({store_name}): {e}")

    return all_offers
