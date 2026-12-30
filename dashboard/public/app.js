// Portfolio dashboard: everything you own on every platform, priced with Avanza's quotes.
// The portfolio is one JSON document in Cloudflare KV behind Cloudflare Access
// (functions/api/portfolio.js); prices come through functions/api/quotes.js and history.js.

const DEFAULT_PLATFORMS = ['Avanza', 'Montrose'];
const QUOTE_REFRESH_MS = 60 * 1000;
const HISTORY_REFRESH_MS = 30 * 60 * 1000;
const BATCH_SIZE = 6; // instruments per API call (see MAX_IDS in the functions); a stock costs up to 6 subrequests of the Worker's 50

// `period` is the price series to fetch. It has to begin before the range does: Avanza's month
// begins on the first trading day inside it, which loses that day's move after a weekend.
const RANGES = [
  { key: '1w', label: '1 v', days: 7, period: 'one_month' },
  { key: '1m', label: '1 mån', months: 1, period: 'three_months' },
  { key: '3m', label: '3 mån', months: 3, period: 'one_year' },
  { key: 'ytd', label: 'I år', period: 'one_year' },
  { key: '1y', label: '1 år', months: 12, period: 'one_year' },
  { key: '3y', label: '3 år', months: 36, period: 'three_years' },
  { key: 'all', label: 'Allt' }
];

// What the graph can be compared with, dividends included in all of them. The two funds are index
// funds in kronor, so currency moves count the same way as for your own holdings.
const BENCHMARKS = [
  { key: 'world', label: 'Världen', id: 'avanza:fund:878733', note: 'Avanza Global, en indexfond för världens börser, i kronor' },
  { key: 'omxsgi', label: 'OMXSGI', id: 'avanza:stock:633079', note: 'Hela Stockholmsbörsen, med utdelningar' },
  { key: 'omxs30', label: 'OMXS30 GI', id: 'avanza:stock:1002994', note: 'De 30 mest omsatta på Stockholmsbörsen, med utdelningar' },
  { key: 'usa', label: 'USA', id: 'avanza:fund:1025150', note: 'Avanza USA, en indexfond för ca 500 amerikanska bolag, i kronor' }
];
// Holdings shown per group on the overview before "Visa alla"; more where the screen has room
const OVERVIEW_ROWS = 5;
const OVERVIEW_ROWS_WIDE = 8;
const MOVE_ROWS = 8; // of which up to MOVE_ROWS_DOWN fell, so the short list shows both directions
const MOVE_ROWS_DOWN = 3;
const VIEWS = ['overview', 'holdings', 'transactions', 'analysis'];

const KIND_LABEL = { stock: 'Aktie', etf: 'ETF', fund: 'Fond', manual: 'Eget innehav' };
const TYPE_LABEL = { buy: 'Köp', sell: 'Sälj', dividend: 'Utdelning' };
const typeLabel = t => (t.opening ? 'Startläge' : TYPE_LABEL[t.type]);

// --- Formatting ---

const formatters = new Map();
function fmt(value, minDigits = 0, maxDigits = minDigits, extra = {}) {
  const key = `${minDigits}|${maxDigits}|${JSON.stringify(extra)}`;
  if (!formatters.has(key)) {
    formatters.set(key, new Intl.NumberFormat('sv-SE', { minimumFractionDigits: minDigits, maximumFractionDigits: maxDigits, ...extra }));
  }
  return formatters.get(key).format(value);
}
const isNum = v => typeof v === 'number' && Number.isFinite(v);
const round = (v, digits) => Math.round(v * 10 ** digits) / 10 ** digits;
const kr = (v, digits = 0) => (isNum(v) ? `${fmt(v, digits)}\u00a0kr` : '–');
const signedKr = v => (isNum(v) ? `${v > 0.5 ? '+' : ''}${fmt(v)}\u00a0kr` : '–');
const pct = v => (isNum(v) ? `${v > 0.00005 ? '+' : ''}${fmt(v * 100, Math.abs(v) < 0.01 ? 2 : 1)}\u00a0%` : '–');
const share = v => (isNum(v) ? `${fmt(v * 100, 1)}\u00a0%` : '–');
const quantity = v => (isNum(v) ? fmt(v, 0, 4) : '–');
const price = v => (isNum(v) ? fmt(v, 2, Math.abs(v) < 10 ? 4 : 2) : '–');
const compact = v => fmt(v, 0, 1, { notation: 'compact' });
const dirClass = v => (isNum(v) && Math.abs(v) > 0.005 ? (v > 0 ? 'up' : 'down') : '');

// Accepts "1 234,5", "1234.5" and Unicode minus
function parseNum(text) {
  const clean = String(text ?? '').replace(/[\s ]/g, '').replace(/−/g, '-').replace(',', '.');
  return clean === '' ? NaN : Number(clean);
}
const numInput = v => (isNum(v) ? String(v).replace('.', ',') : '');

// --- Dates (YYYY-MM-DD strings, Swedish time) ---

const today = () => new Date().toLocaleDateString('sv-SE');
// One formatter for all calls: toLocaleDateString builds a new one each time, which made
// the graph take seconds to redraw with tens of thousands of price points
const stockholmDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Stockholm' });
const tsToDate = ts => stockholmDate.format(ts);
const parseDate = date => new Date(`${date}T12:00:00`);
function shiftMonths(date, months) {
  const d = parseDate(date);
  d.setMonth(d.getMonth() - months);
  return d.toLocaleDateString('sv-SE');
}
function shiftDays(date, days) {
  const d = parseDate(date);
  d.setDate(d.getDate() - days);
  return d.toLocaleDateString('sv-SE');
}
const daysBetween = (a, b) => Math.round((parseDate(b) - parseDate(a)) / 86400000);
const formatDate = (date, options = { day: 'numeric', month: 'short', year: 'numeric' }) =>
  parseDate(date).toLocaleDateString('sv-SE', options);
const formatTime = ts => new Date(ts).toLocaleTimeString('sv-SE', { hour: '2-digit', minute: '2-digit' });

// --- DOM helpers (text always goes in as text, never as HTML) ---

const $ = id => document.getElementById(id);

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  setAttrs(node, attrs);
  for (const child of children.flat()) {
    if (child == null || child === false) continue;
    node.append(child instanceof Node ? child : String(child));
  }
  return node;
}

function svgEl(tag, attrs = {}) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  setAttrs(node, attrs);
  return node;
}

function setAttrs(node, attrs) {
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value == null || value === false) continue;
    if (key === 'class') node.setAttribute('class', value);
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? '' : value);
  }
}

const chunk = (items, size) => Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, i * size + size));

function pref(key, fallback) {
  try { return localStorage.getItem(`portfolio.${key}`) ?? fallback; } catch { return fallback; }
}
function savePref(key, value) {
  try { localStorage.setItem(`portfolio.${key}`, value); } catch { /* private mode */ }
}

// --- Theme: follows the system until you choose one with the button ---

const systemDark = matchMedia('(prefers-color-scheme: dark)');
const isDark = () => (document.documentElement.dataset.theme || (systemDark.matches ? 'dark' : 'light')) === 'dark';

function renderTheme() {
  const label = isDark() ? 'Byt till ljust läge' : 'Byt till mörkt läge';
  $('theme').dataset.next = isDark() ? 'light' : 'dark';
  $('theme').title = label;
  $('theme').setAttribute('aria-label', label);
  // The browser's own bar follows the page, not the system
  const page = getComputedStyle(document.documentElement).getPropertyValue('--page').trim();
  document.querySelectorAll('meta[name="theme-color"]').forEach(m => { m.content = page; });
}

function toggleTheme() {
  const theme = isDark() ? 'light' : 'dark';
  document.documentElement.dataset.theme = theme;
  savePref('theme', theme);
  renderTheme();
}

// --- API ---

class ApiError extends Error {
  constructor(message, status, data) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

async function api(path, { method = 'GET', body } = {}) {
  let response;
  try {
    response = await fetch(path, {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      redirect: 'manual',
      cache: 'no-store'
    });
  } catch {
    throw new ApiError('Kunde inte nå servern. Är du uppkopplad?', 0);
  }
  // Cloudflare Access redirects to its login page when the session has expired
  if (response.type === 'opaqueredirect' || response.status === 401) {
    showBanner('Inloggningen har gått ut.', 'Logga in igen', () => location.reload());
    throw new ApiError('Inloggningen har gått ut.', 401);
  }
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new ApiError(data?.error || `Fel från servern (${response.status})`, response.status, data);
  return data;
}

// --- State ---

const state = {
  data: { instruments: {}, transactions: [], cash: [] },
  version: 0,
  email: '',
  quotes: {},
  fx: { SEK: { rate: 1, prevClose: 1 } },
  quoteErrors: {},
  quotesAt: 0,
  montroseSyncedAt: null, // when trades and balances were last fetched from Montrose
  tax: null, // { events, quarters, outside, monthlyDeposit } from the sync script, see taxYear
  history: {}, // period -> { series: { id: [[ts, close]] }, fx: { USD: [[ts, rate]] }, at }
  total: null,
  range: pref('range', '1y'),
  // The graph: "return" is the gain on everything ever owned, "actual" the portfolio's value
  mode: pref('chartMode', 'return') === 'actual' ? 'actual' : 'return',
  bench: pref('bench', 'world'), // a BENCHMARKS key, or 'none'
  topSort: pref('topSort', 'pct') === 'kr' ? 'kr' : 'pct',
  topNoFunds: pref('topNoFunds', '0') === '1',
  tab: 'holdings',
  view: pref('view', 'overview'),
  countryMode: pref('countryMode', 'lookthrough'),
  dividendYear: null, // the year whose months the dividend chart shows; null = the latest
  details: {}, // Avanza id -> countries, sectors, holdings, category, fee (null if it failed)
  detailsLoading: false,
  valued: [],
  expanded: new Set(),
  showClosed: false,
  sort: { key: pref('sortKey', 'value'), dir: pref('sortDir', 'desc') },
  showAll: { funds: false, stocks: false, moves: false },
  editingCash: false,
  addingCash: false,
  refreshing: false
};

function normalize(data) {
  return {
    instruments: data && typeof data.instruments === 'object' && !Array.isArray(data.instruments) ? data.instruments : {},
    transactions: Array.isArray(data?.transactions) ? data.transactions : [],
    cash: Array.isArray(data?.cash) ? data.cash : [], // [{ id, name, platform, amount, updatedAt }]
    // Cash per platform at the end of each day it changed: { platform: [[date, amount], ...] }
    cashHistory: data && typeof data.cashHistory === 'object' && !Array.isArray(data.cashHistory) ? data.cashHistory : {}
  };
}

// Applies `change` to a copy of the portfolio and saves it. If another device saved in
// between (409), it starts over from that version and applies the change once more.
async function mutate(change) {
  for (let attempt = 0; ; attempt++) {
    const next = structuredClone(state.data);
    change(next);
    try {
      const { version } = await api('/api/portfolio', { method: 'PUT', body: { baseVersion: state.version, data: next } });
      state.data = next;
      state.version = version;
      break;
    } catch (err) {
      if (err.status === 409 && attempt === 0 && err.data) {
        state.data = normalize(err.data.data);
        state.version = err.data.version;
        continue;
      }
      throw err;
    }
  }
  render();
  refreshQuotes().then(loadChart);
}

// --- Portfolio maths (average cost method, the same GAV the platforms show) ---

function sortedTransactions(transactions) {
  return [...transactions].sort((a, b) => a.date.localeCompare(b.date) || (a.createdAt || 0) - (b.createdAt || 0));
}

const tradeAmount = t => t.quantity * t.price * (t.fxRate || 1);

// Transactions for history and return: a move between platforms is booked as a sell on one and
// a buy on the other at the average cost, often a day or more apart. Left as they are, the
// holding is gone in between and its value less its cost shows as a loss that comes back when
// it arrives. Here the two legs of each move share the earlier date, so a move never counts.
function historyTransactions() {
  const moved = new Map(); // transaction id -> the date it is counted on
  const legs = state.data.transactions.filter(t => t.transfer && (t.type === 'buy' || t.type === 'sell'));
  const buys = legs.filter(t => t.type === 'buy');
  const used = new Set();
  for (const sell of legs.filter(t => t.type === 'sell')) {
    const match = buys
      .filter(b => !used.has(b.id) && b.instrumentId === sell.instrumentId && b.platform !== sell.platform &&
        Math.abs(b.quantity - sell.quantity) <= 1e-6 * Math.max(1, sell.quantity) &&
        Math.abs(daysBetween(sell.date, b.date)) <= 31)
      .sort((a, b) => Math.abs(daysBetween(sell.date, a.date)) - Math.abs(daysBetween(sell.date, b.date)))[0];
    if (!match) continue;
    used.add(match.id);
    const date = sell.date < match.date ? sell.date : match.date;
    moved.set(sell.id, date);
    moved.set(match.id, date);
  }
  return sortedTransactions(state.data.transactions.map(t => (moved.has(t.id) && moved.get(t.id) !== t.date ? { ...t, date: moved.get(t.id) } : t)));
}

// What a transaction moved in kronor: paid for a buy, received for a sell or dividend
function cashAmount(t) {
  if (t.type === 'buy') return tradeAmount(t) + (t.fee || 0);
  if (t.type === 'sell') return tradeAmount(t) - (t.fee || 0);
  return t.amount;
}

function newPosition(instrumentId, platform) {
  return {
    instrumentId, platform,
    qty: 0, cost: 0, costLocal: 0, invested: 0, realized: 0, dividends: 0, dividendsThisYear: 0,
    qtyBeforeToday: 0, flowToday: 0
  };
}

function applyTransaction(p, t, todayStr) {
  const fx = t.fxRate || 1;
  // A starting position (something owned since before) is never part of today's change
  const isToday = t.date >= todayStr && !t.opening;
  if (t.type === 'buy') {
    const amount = cashAmount(t);
    p.qty += t.quantity;
    p.cost += amount;
    p.costLocal += t.quantity * t.price + (t.fee || 0) / fx;
    p.invested += amount;
    if (isToday) p.flowToday += amount;
    else p.qtyBeforeToday += t.quantity;
  } else if (t.type === 'sell') {
    const q = Math.min(t.quantity, p.qty);
    const soldShare = p.qty > 0 ? q / p.qty : 0;
    const proceeds = q * t.price * fx - (t.fee || 0);
    const soldCost = p.cost * soldShare;
    p.realized += proceeds - soldCost;
    p.cost -= soldCost;
    p.costLocal -= p.costLocal * soldShare;
    p.qty -= q;
    if (p.qty < 1e-9) Object.assign(p, { qty: 0, cost: 0, costLocal: 0 });
    if (isToday) p.flowToday -= proceeds;
    else p.qtyBeforeToday = Math.max(0, p.qtyBeforeToday - q);
  } else if (t.type === 'dividend') {
    p.dividends += t.amount;
    if (t.date.slice(0, 4) === todayStr.slice(0, 4)) p.dividendsThisYear += t.amount;
  }
}

// One position per instrument and platform
function computePositions() {
  const todayStr = today();
  const positions = new Map();
  for (const t of sortedTransactions(state.data.transactions)) {
    const key = `${t.instrumentId}|${t.platform}`;
    if (!positions.has(key)) positions.set(key, newPosition(t.instrumentId, t.platform));
    applyTransaction(positions.get(key), t, todayStr);
  }
  return [...positions.values()];
}

// An own holding can follow a similar Avanza fund: its price is that fund's price times a
// factor, which is set again every time you enter a price yourself
function trackedQuote(instrument) {
  const source = state.quotes[instrument.track.id];
  if (!source || !isNum(source.price)) return null;
  const { factor } = instrument.track;
  return {
    price: source.price * factor,
    prevClose: (source.prevClose ?? source.price) * factor,
    currency: instrument.currency || 'SEK',
    time: source.time,
    tracked: true
  };
}

function manualQuote(instrument) {
  if (instrument.track) {
    const tracked = trackedQuote(instrument);
    if (tracked) return tracked;
  }
  const prices = [...(instrument.prices || [])].sort((a, b) => a.date.localeCompare(b.date));
  const last = prices.at(-1);
  if (!last) return null;
  const before = prices.filter(p => p.date < today()).at(-1);
  return {
    price: last.price,
    prevClose: before ? before.price : last.price,
    currency: instrument.currency || 'SEK',
    time: parseDate(last.date).getTime(),
    manual: true
  };
}

function quoteFor(id) {
  const instrument = state.data.instruments[id];
  if (instrument?.kind === 'manual') return manualQuote(instrument);
  return state.quotes[id] || null;
}

// Market value now, change since the previous close and profit, in kronor. A position
// without a price is counted at its cost and flagged, so totals stay sensible.
function valuePosition(p) {
  const q = quoteFor(p.instrumentId);
  const fx = q && state.fx[q.currency];
  const priced = !!(q && isNum(q.price) && fx && isNum(fx.rate));
  let value = p.cost;
  let dayChange = 0;
  let dayBase = 0;
  if (priced) {
    value = p.qty * q.price * fx.rate;
    const prevValue = p.qtyBeforeToday * (q.prevClose ?? q.price) * (fx.prevClose ?? fx.rate);
    dayChange = value - prevValue - p.flowToday;
    dayBase = prevValue + Math.max(0, p.flowToday);
  }
  return {
    ...p,
    quote: q,
    stale: !priced && p.qty > 0,
    value,
    // The day the price is from: today for a stock that has traded, often yesterday for a fund
    // (its NAV comes the day after), so dayChange is always shown with this date.
    priceDate: priced && q.time ? tsToDate(q.time) : null,
    dayChange,
    dayBase,
    profit: value - p.cost + p.realized + p.dividends
  };
}

const SUM_FIELDS = ['qty', 'cost', 'costLocal', 'invested', 'realized', 'dividends', 'dividendsThisYear', 'value', 'dayChange', 'dayBase', 'profit'];

// Funds, and own holdings that follow one, get one price a day; the rest trade during the day
function isFundLike(id) {
  const instrument = state.data.instruments[id];
  return instrument?.kind === 'fund' || (instrument?.kind === 'manual' && !!instrument.track?.id?.startsWith('avanza:fund:'));
}

// The latest day's change for funds and for shares, split by the day the prices are from: a
// fund's price is usually yesterday's while a share's is today's, so each sum says which day
// it is. [{ label, change, base, days: [{ date, change }] }]
function latestDay(valued) {
  return [
    { label: 'Fonder', positions: valued.filter(p => isFundLike(p.instrumentId)) },
    { label: 'Aktier', positions: valued.filter(p => !isFundLike(p.instrumentId)) }
  ].map(({ label, positions }) => {
    const days = new Map();
    for (const p of positions) if (p.priceDate && Math.abs(p.dayChange) >= 0.5) days.set(p.priceDate, (days.get(p.priceDate) || 0) + p.dayChange);
    const sum = f => positions.reduce((acc, p) => acc + p[f], 0);
    return {
      label,
      held: positions.some(p => p.qty > 0),
      change: sum('dayChange'),
      base: sum('dayBase'),
      days: [...days].map(([date, change]) => ({ date, change })).sort((a, b) => b.date.localeCompare(a.date))
    };
  }).filter(g => g.held || g.days.length);
}

function aggregate(positions, keyFn) {
  const groups = new Map();
  for (const p of positions) {
    const key = keyFn(p);
    if (!groups.has(key)) {
      groups.set(key, { key, positions: [], stale: false, ...Object.fromEntries(SUM_FIELDS.map(f => [f, 0])) });
    }
    const g = groups.get(key);
    g.positions.push(p);
    SUM_FIELDS.forEach(f => { g[f] += p[f]; });
    g.stale ||= p.stale;
  }
  for (const g of groups.values()) {
    g.dayPct = g.dayBase > 0 ? g.dayChange / g.dayBase : null;
    g.profitPct = g.invested > 0 ? g.profit / g.invested : null;
    // What today's holdings are up on what they cost (the platforms' "utveckling")
    g.unrealizedPct = g.cost > 0 ? (g.value - g.cost) / g.cost : null;
  }
  return [...groups.values()];
}

function emptyTotal() {
  return { positions: [], stale: false, dayPct: null, profitPct: null, unrealizedPct: null, ...Object.fromEntries(SUM_FIELDS.map(f => [f, 0])) };
}

// --- Prices ---

// The Avanza orderbook a holding gets its price from, or null for a price you enter yourself
function priceSourceId(id) {
  const track = state.data.instruments[id]?.track;
  if (track) return track.id;
  return id.startsWith('avanza:') ? id : null;
}

// Orderbooks that need a live price: for everything held, plus anything traded today
function quotedIds() {
  const ids = new Set();
  computePositions().forEach(p => { if (p.qty > 0 || p.flowToday !== 0) ids.add(priceSourceId(p.instrumentId)); });
  return [...ids].filter(Boolean);
}

async function refreshQuotes() {
  if (state.refreshing) return;
  const ids = quotedIds();
  if (!ids.length) {
    state.quotesAt = Date.now();
    renderStatus();
    return;
  }
  state.refreshing = true;
  $('refresh').classList.add('spinning');
  try {
    const results = await Promise.all(chunk(ids, BATCH_SIZE).map(batch => api(`/api/quotes?ids=${encodeURIComponent(batch.join(','))}`)));
    const errors = {};
    for (const r of results) {
      Object.assign(state.quotes, r.quotes);
      Object.assign(state.fx, r.fx);
      Object.assign(errors, r.errors);
    }
    state.quoteErrors = errors;
    state.quotesAt = Date.now();
    hideBanner();
    render();
  } catch (err) {
    if (err.status !== 401) showBanner(`Kunde inte hämta kurser: ${err.message}`);
  } finally {
    state.refreshing = false;
    $('refresh').classList.remove('spinning');
  }
}

// --- History & graph data ---

function firstTradeDate() {
  return sortedTransactions(state.data.transactions).find(t => t.type !== 'dividend')?.date || null;
}

function periodCovering(days) {
  if (days <= 28) return 'one_month';
  if (days <= 88) return 'three_months';
  if (days <= 360) return 'one_year';
  if (days <= 3 * 360) return 'three_years';
  if (days <= 5 * 360) return 'five_years';
  return 'infinity';
}

function rangeInfo() {
  const todayStr = today();
  const range = RANGES.find(r => r.key === state.range) || RANGES.find(r => r.key === '1y');
  if (range.days) return { start: shiftDays(todayStr, range.days), period: range.period };
  if (range.key === 'ytd') return { start: `${todayStr.slice(0, 4)}-01-01`, period: 'one_year' };
  if (range.months) return { start: shiftMonths(todayStr, range.months), period: range.period };
  const first = firstTradeDate() || todayStr;
  return { start: first, period: periodCovering(daysBetween(first, todayStr)) };
}

// Everything since the first trade, as the "Allt" range shows it in the "Portföljen" mode
function sinceStartInfo() {
  const todayStr = today();
  const first = firstTradeDate() || todayStr;
  return { start: first, period: periodCovering(daysBetween(first, todayStr)) };
}

// Everything ever bought or sold, so sold holdings count too
function chartInstruments() {
  return [...new Set(state.data.transactions.filter(t => t.type !== 'dividend').map(t => t.instrumentId))];
}

const freshHistory = period => {
  const h = state.history[period];
  return h && Date.now() - h.at <= HISTORY_REFRESH_MS ? h : null;
};

// The earliest date a period's prices reach back to, counted short so a range it is said to
// cover really is covered. "infinity" comes in weekly closes, so it never stands in for another.
function periodStart(period) {
  const todayStr = today();
  const days = { one_month: 28, three_months: 88, one_year: 360, three_years: 3 * 360, five_years: 5 * 360 }[period];
  return days ? shiftDays(todayStr, days) : null;
}

const isComplete = (h, { ids, currencies }) => !!h && ids.every(id => id in h.series) && currencies.every(c => c in h.fx);
const hasHistory = (period, needs) => isComplete(freshHistory(period), needs);

// With a week to spare, so there is a price from before the start even after a long holiday
const reachesBefore = (period, start) => period !== 'infinity' && !!periodStart(period) && periodStart(period) <= shiftDays(start, 7);

// The period the graph reads: the range's own if loaded, otherwise the shortest daily period
// already loaded that reaches back to the range's start, so switching range needs no fetch.
function chartPeriod(start, period, needs) {
  if (hasHistory(period, needs)) return period;
  const loaded = Object.keys(state.history)
    .filter(p => reachesBefore(p, start) && hasHistory(p, needs))
    .sort((a, b) => periodStart(b).localeCompare(periodStart(a)));
  return loaded[0] || period;
}

function chartRange() {
  const info = rangeInfo();
  return { ...info, period: chartPeriod(info.start, info.period, historyNeeds()) };
}

// Calls for the same period wait for each other, so the tiles, the graph and the background
// fetch never ask for the same prices twice
function ensureHistory(period, ids, currencies) {
  let h = freshHistory(period);
  if (!h) h = state.history[period] = { series: {}, fx: {}, at: Date.now() };
  const run = (h.pending || Promise.resolve()).catch(() => {}).then(() => fetchHistory(h, period, ids, currencies));
  h.pending = run;
  return run;
}

async function fetchHistory(h, period, ids, currencies) {
  const missingIds = ids.filter(id => !(id in h.series));
  const missingFx = currencies.filter(c => !(c in h.fx));
  if (!missingIds.length && !missingFx.length) return false;

  const batches = missingIds.length ? chunk(missingIds, BATCH_SIZE) : [[]];
  const results = await Promise.all(batches.map((batch, i) => {
    const fx = i === 0 ? missingFx.join(',') : '';
    return api(`/api/history?period=${period}&ids=${encodeURIComponent(batch.join(','))}&fx=${encodeURIComponent(fx)}`);
  }));
  for (const r of results) {
    Object.assign(h.series, r.series);
    Object.assign(h.fx, r.fx);
  }
  // Remember what failed as empty, so every render doesn't ask again
  missingIds.forEach(id => { h.series[id] ||= []; });
  missingFx.forEach(c => { h.fx[c] ||= []; });
  return true;
}

function historyNeeds() {
  const ids = [...new Set(chartInstruments().map(priceSourceId).filter(Boolean))];
  const currencies = [...new Set(ids.map(id => state.data.instruments[id]?.currency).filter(c => c && c !== 'SEK'))];
  return { ids, currencies };
}

async function loadChart() {
  const { period } = chartRange();
  const needs = historyNeeds();
  const year = needs;
  let fetched = false;
  const loading = setTimeout(() => $('chart').classList.add('loading'), 150);
  try {
    // The "I år" and "sedan start" tiles always need prices for everything traded
    const loaded = await Promise.all([
      ensureHistory('one_year', year.ids, year.currencies),
      ensureHistory(sinceStartInfo().period, year.ids, year.currencies),
      ensureHistory(period, needs.ids, needs.currencies)
    ]);
    fetched = loaded.some(Boolean);
  } catch (err) {
    if (err.status !== 401) showBanner(`Kunde inte hämta kurshistorik: ${err.message}`);
  } finally {
    clearTimeout(loading);
    $('chart').classList.remove('loading');
  }
  // The tiles don't depend on the range, so a switch between loaded ranges only redraws the graph
  if (fetched || !state.kpisDrawn) {
    renderKpis(state.total);
    state.kpisDrawn = true;
  }
  renderChart();
  renderTop();
  prefetchRanges();
}

// Once the graph is up, fetch in the background what the other ranges need, longest first,
// since a longer daily period also covers the shorter ranges
let prefetching = false;
async function prefetchRanges() {
  if (prefetching) return;
  prefetching = true;
  try {
    const all = historyNeeds();
    const todayStr = today();
    const ranges = RANGES.filter(r => r.period).map(r => ({
      period: r.period,
      start: r.days ? shiftDays(todayStr, r.days) : r.months ? shiftMonths(todayStr, r.months) : `${todayStr.slice(0, 4)}-01-01`
    })).sort((a, b) => a.start.localeCompare(b.start));
    for (const r of ranges) {
      if (hasHistory(chartPeriod(r.start, r.period, all), all)) continue;
      await ensureHistory(r.period, all.ids, all.currencies);
      renderTop();
    }
  } catch { /* the range fetches it itself when chosen */ } finally {
    prefetching = false;
  }
}

// Lookup in a date-sorted [[date, value]] list that returns the latest value on or before
// the date. Must be called with increasing dates.
function stepper(points) {
  let i = -1;
  return date => {
    while (i + 1 < points.length && points[i + 1][0] <= date) i++;
    return i >= 0 ? points[i][1] : null;
  };
}

const byDate = (a, b) => a[0].localeCompare(b[0]);

// [[timestamp, value]] from the API as date-sorted [[date, value]], worked out once per list
const datedCache = new WeakMap();
function dated(points = []) {
  let result = datedCache.get(points);
  if (!result) {
    result = points.map(([ts, value]) => [tsToDate(ts), value]).sort(byDate);
    datedCache.set(points, result);
  }
  return result;
}

function priceSeries(id, h) {
  const instrument = state.data.instruments[id];
  if (instrument?.track) {
    return dated(h.series[instrument.track.id]).map(([date, close]) => [date, close * instrument.track.factor]);
  }
  if (instrument?.kind === 'manual') return (instrument.prices || []).map(p => [p.date, p.price]).sort(byDate);
  return dated(h.series[id]);
}

// [{ date, value, invested, holdings, flow, dividends }] for the graph. It replays the
// transactions, so the line shows what the portfolio was worth each day. `holdings` is the value without cash, `flow` the money
// put into (bought) or taken out of (sold) holdings since the point before, and `dividends`
// what was paid out since then, so periodReturn can tell gains from deposits.
function buildSeries({ start, period }) {
  const h = state.history[period];
  const ids = chartInstruments();
  const todayStr = today();
  // Half-loaded prices would count what is missing as worth nothing
  if (!ids.length || !state.total || !isComplete(h, historyNeeds())) return [];

  const sorted = historyTransactions();
  const trades = sorted.filter(t => t.type !== 'dividend');
  const dividends = sorted.filter(t => t.type === 'dividend');
  if (!trades.length) return [];
  const from = trades[0].date > start ? trades[0].date : start;

  const dates = new Set();
  const lookups = {};
  for (const id of ids) {
    const points = priceSeries(id, h);
    points.forEach(([date]) => { if (date >= from && date < todayStr) dates.add(date); });
    const currency = state.data.instruments[id]?.currency || 'SEK';
    const fxPoints = currency === 'SEK' ? [] : dated(h.fx[currency]);
    lookups[id] = {
      price: stepper(points),
      firstPrice: points[0]?.[1],
      fx: stepper(fxPoints),
      firstFx: fxPoints[0]?.[1] ?? state.fx[currency]?.rate,
      currency
    };
  }
  if (from < todayStr) dates.add(from);

  const cashAt = cashLookup();
  const book = new Map();
  const qtyById = {};
  let next = 0;
  let nextDividend = 0;
  const series = [];
  // Money moved since the previous point; the first point is the starting value, so what
  // happened up to it doesn't count
  const takeFlows = date => {
    let flow = 0;
    let paid = 0;
    while (next < trades.length && trades[next].date <= date) {
      const t = trades[next++];
      flow += t.type === 'buy' ? cashAmount(t) : -cashAmount(t);
      const key = `${t.instrumentId}|${t.platform}`;
      if (!book.has(key)) book.set(key, newPosition(t.instrumentId, t.platform));
      const position = book.get(key);
      const before = position.qty;
      applyTransaction(position, t, todayStr);
      qtyById[t.instrumentId] = (qtyById[t.instrumentId] || 0) + position.qty - before;
    }
    while (nextDividend < dividends.length && dividends[nextDividend].date <= date) paid += dividends[nextDividend++].amount;
    return series.length ? { flow, dividends: paid } : { flow: 0, dividends: 0 };
  };
  for (const date of [...dates].sort()) {
    const flows = takeFlows(date);
    let value = 0;
    for (const id of ids) {
      const qty = qtyById[id];
      const L = lookups[id];
      const close = L.price(date) ?? L.firstPrice;
      const rate = L.currency === 'SEK' ? 1 : (L.fx(date) ?? L.firstFx);
      if (qty > 1e-9 && isNum(close) && isNum(rate)) value += qty * close * rate;
    }
    const cash = cashAt(date);
    const invested = [...book.values()].reduce((sum, p) => sum + p.cost, 0) + cash;
    series.push({ date, value: value + cash, invested, holdings: value, ...flows });
  }
  // Today's point matches "Totalt värde": holdings plus cash
  const flows = takeFlows(todayStr);
  const holdings = state.total.value;
  const cash = cashTotal();
  series.push({ date: todayStr, value: holdings + cash, invested: state.total.cost + cash, holdings, ...flows });
  return series;
}

// Gain in kronor and percent between the first and last point. Cash is left out (it doesn't
// grow), and so are deposits: each day's gain is the change in value less what was bought
// plus what was sold and paid out. The percent chains the days together (time-weighted),
// so money added along the way doesn't count as return.
function periodReturn(points) {
  if (points.length < 2) return null;
  const cumulative = returnSeries(points);
  const last = cumulative.at(-1);
  return { gain: last.gain, pct: last.pct, from: points[0].date };
}

// The gain so far at every point of the series, in kronor and time-weighted percent
function returnSeries(points) {
  let gain = 0;
  let growth = 1;
  const out = points.length ? [{ date: points[0].date, gain: 0, pct: 0 }] : [];
  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1].holdings;
    const p = points[i];
    const dayGain = p.holdings - prev - p.flow + p.dividends;
    gain += dayGain;
    // Money bought in counts from the start of the day, so a first buy isn't a 100 % gain
    const base = prev + Math.max(0, p.flow);
    if (base > 0) growth *= 1 + dayGain / base;
    out.push({ date: p.date, gain, pct: growth - 1 });
  }
  return out;
}

// --- Rendering ---

function render() {
  const valued = computePositions().map(valuePosition);
  const total = aggregate(valued, () => 'total')[0] || emptyTotal();
  state.total = total;
  state.valued = valued;
  const cash = cashTotal();
  renderStatus();
  const byInstrument = aggregate(valued, p => p.instrumentId);
  renderHero(total, cash);
  renderKpis(total);
  renderMoves(byInstrument);
  renderAllocation(byInstrument, cash);
  renderPlatforms(aggregate(valued.filter(p => p.qty > 0), p => p.platform), total.value + cash);
  renderCash();
  renderOverviewHoldings(byInstrument, total.value + cash);
  renderHoldings(byInstrument, total.value + cash);
  renderTransactions();
  renderResults(byInstrument);
  renderChart();
  renderTop();
  if (state.view === 'analysis') {
    renderAnalysis();
    ensureDetails();
  }
}

// Redrawing a field while you type in it would throw away what you typed
const isTyping = container => container.contains(document.activeElement) && document.activeElement.tagName === 'INPUT';

function renderStatus() {
  const parts = [];
  if (state.quotesAt) parts.push(`Kurser ${formatTime(state.quotesAt)}`);
  const failed = Object.keys(state.quoteErrors).length;
  if (failed) parts.push(`${failed} kunde inte hämtas`);
  if (state.montroseSyncedAt) {
    const date = new Date(state.montroseSyncedAt).toLocaleDateString('sv-SE');
    parts.push(`Montrose ${date === today() ? '' : `${dayName(date)} `}${formatTime(state.montroseSyncedAt)}`);
  }
  $('status').textContent = parts.join(' · ');
  $('whoami').textContent = state.email ? `Inloggad som ${state.email}` : '';
}

function kpiTile({ label, value, valueClass = '', sub }) {
  return el('div', { class: 'kpi' },
    el('span', { class: 'kpi-label' }, label),
    el('span', { class: `kpi-value ${valueClass}` }, value),
    sub ? el('span', { class: 'kpi-sub' }, sub) : null
  );
}

const shortDate = date => formatDate(date, { weekday: 'short', day: 'numeric', month: 'short' });

// "i dag", "i går" or the date, for the day a price is from
function dayName(date) {
  if (date === today()) return 'i dag';
  if (date === shiftDays(today(), 1)) return 'i går';
  return shortDate(date);
}

function renderHero(total, cash) {
  const groups = latestDay(state.valued);
  $('hero').replaceChildren(
    el('div', {},
      el('span', { class: 'hero-label' }, 'Totalt värde'),
      el('span', { class: 'hero-value num' }, kr(total.value + cash)),
      el('span', { class: 'muted' }, [
        `Anskaffningsvärde ${kr(total.cost)}`,
        cash ? `kontanter ${kr(cash)}` : null,
        total.stale ? 'vissa kurser saknas' : null
      ].filter(Boolean).join(' · '))
    ),
    el('dl', { class: 'hero-day' }, groups.map(g => {
      const groupPct = g.base > 0 ? g.change / g.base : null;
      return el('div', {},
        el('dt', {}, g.days.length === 1 ? `${g.label} ${dayName(g.days[0].date)}` : g.label),
        el('dd', {},
          el('strong', { class: `num ${dirClass(g.change)}` }, signedKr(g.change)),
          el('span', { class: 'num muted' }, pct(groupPct)),
          // Prices from more than one day: say what each day gave
          g.days.length > 1 ? el('span', { class: 'muted hero-days' }, g.days.map(d => `${dayName(d.date)} ${signedKr(d.change)}`).join(' · ')) : null
        )
      );
    }))
  );
}

function renderKpis(total) {
  if (!total) return;
  const year = periodReturn(buildSeries({ start: `${today().slice(0, 4)}-01-01`, period: 'one_year' }));
  const sinceStart = periodReturn(buildSeries(sinceStartInfo()));
  $('kpis').replaceChildren(
    kpiTile({
      label: 'I år',
      value: year ? signedKr(year.gain) : '…',
      valueClass: year ? dirClass(year.gain) : '',
      sub: year ? `${pct(year.pct)} avkastning` : null
    }),
    kpiTile({
      label: 'Vinst i kronor sedan start',
      value: signedKr(total.profit),
      valueClass: dirClass(total.profit),
      sub: [
        `innehav ${signedKr(total.value - total.cost)}`,
        Math.abs(total.realized) >= 1 ? `sålt ${signedKr(total.realized)}` : null,
        `utdelningar ${signedKr(total.dividends)}`
      ].filter(Boolean).join(' · ')
    }),
    // Time-weighted: each day's change chained together, with buys, sells and cash left out.
    // Kept apart from the kronor, since most of the money came in after the start.
    kpiTile({
      label: 'Avkastning i procent sedan start',
      value: sinceStart ? pct(sinceStart.pct) : '…',
      valueClass: sinceStart ? dirClass(sinceStart.pct) : '',
      sub: sinceStart ? `Vad en krona från ${formatDate(sinceStart.from, { month: 'short', year: 'numeric' })} har växt. Påverkas inte av när du satt in pengar.` : null
    }),
    kpiTile({
      label: 'Utdelningar i år',
      value: kr(total.dividendsThisYear),
      sub: `Totalt ${kr(total.dividends)}`
    })
  );
}

// What each holding added to or took from the portfolio with its latest price
function renderMoves(groups) {
  const rows = groups.filter(g => Math.abs(g.dayChange) >= 0.5).sort((a, b) => Math.abs(b.dayChange) - Math.abs(a.dayChange));
  const container = $('moves');
  const sum = rows.reduce((acc, g) => acc + g.dayChange, 0);
  $('moves-total').textContent = rows.length ? signedKr(sum) : '';
  $('moves-total').className = `num ${dirClass(sum)}`;
  if (!rows.length) {
    container.replaceChildren(el('p', { class: 'muted' }, 'Inga kursändringar ännu.'));
    return;
  }
  const all = state.showAll.moves || rows.length <= MOVE_ROWS + 1;
  const fell = rows.filter(g => g.dayChange < 0);
  const rose = rows.filter(g => g.dayChange > 0);
  const downRows = Math.max(Math.min(fell.length, MOVE_ROWS_DOWN), MOVE_ROWS - rose.length);
  const shown = (all ? [...rows] : [...rose.slice(0, MOVE_ROWS - downRows), ...fell.slice(0, downRows)]).sort((a, b) => b.dayChange - a.dayChange);
  const rest = rows.filter(g => !shown.includes(g));
  const up = Math.max(0, ...shown.map(g => g.dayChange));
  const down = Math.max(0, ...shown.map(g => -g.dayChange));
  const zero = (down / (up + down)) * 100;
  container.replaceChildren(
    el('p', { class: 'list-note' }, latestDay(state.valued).filter(g => g.days.length)
      .map(g => `${g.label} ${signedKr(g.change)}, ${g.days.length === 1 ? `kurs ${dayName(g.days[0].date)}` : 'kurser från olika dagar'}`).join(' · ')),
    el('ul', { class: 'moves' }, shown.map(g => {
      const width = (Math.abs(g.dayChange) / (up + down)) * 100;
      return el('li', {},
        el('span', { class: 'move-name', title: instrumentName(g.key) }, instrumentName(g.key)),
        el('span', { class: 'move-track', 'aria-hidden': 'true' },
          el('i', { class: g.dayChange > 0 ? 'pos' : 'neg', style: `width:${width.toFixed(1)}%;left:${(g.dayChange > 0 ? zero : zero - width).toFixed(1)}%` })),
        el('span', { class: `num ${dirClass(g.dayChange)}` }, signedKr(g.dayChange)),
        el('span', { class: 'num muted' }, pct(g.dayPct))
      );
    })),
    rest.length ? el('p', { class: 'list-note' }, `Övriga ${rest.length}: ${signedKr(rest.reduce((acc, g) => acc + g.dayChange, 0))}`) : null,
    rows.length > MOVE_ROWS + 1 ? moreButton('moves', `Visa alla ${rows.length}`) : null
  );
}

function moreButton(key, label) {
  return el('button', {
    type: 'button', class: 'btn small more', 'aria-expanded': String(state.showAll[key]),
    onclick: () => { state.showAll[key] = !state.showAll[key]; render(); }
  }, state.showAll[key] ? 'Visa färre' : label);
}

function renderAllocation(groups, cash) {
  const sums = new Map();
  for (const g of groups) {
    if (!(g.qty > 0)) continue;
    const kind = state.data.instruments[g.key]?.kind;
    const label = isFundLike(g.key) ? 'Fonder' : ASSET_CLASSES[kind] || 'Övrigt';
    sums.set(label, (sums.get(label) || 0) + g.value);
  }
  if (cash > 0) sums.set('Kontanter', cash);
  const rows = [...sums].filter(([, value]) => value > 0).sort((a, b) => (a[0] === 'Kontanter') - (b[0] === 'Kontanter') || b[1] - a[1]);
  const total = rows.reduce((acc, [, value]) => acc + value, 0);
  const color = (label, i) => (label === 'Kontanter' ? 'var(--share-cash)' : `var(--share-${Math.min(i, 3) + 1})`);
  $('allocation').replaceChildren(
    el('div', { class: 'share-bar', 'aria-hidden': 'true' }, rows.map(([label, value], i) => el('i', { style: `flex:${value};background:${color(label, i)}` }))),
    el('ul', { class: 'lines' }, rows.map(([label, value], i) => el('li', {},
      el('span', {}, el('i', { class: 'key', 'aria-hidden': 'true', style: `background:${color(label, i)}` }), label),
      el('span', { class: 'num muted' }, kr(value)),
      el('span', { class: 'num' }, share(value / total))
    )))
  );
}

// Holdings plus cash per platform
function renderPlatforms(groups, totalValue) {
  const byName = new Map(groups.map(g => [g.key, { key: g.key, value: g.value, dayChange: g.dayChange, cash: 0 }]));
  for (const c of state.data.cash) {
    if (!byName.has(c.platform)) byName.set(c.platform, { key: c.platform, value: 0, dayChange: 0, cash: 0 });
    const p = byName.get(c.platform);
    p.cash += c.amount;
    p.value += c.amount;
  }
  const platforms = [...byName.values()].sort((a, b) => b.value - a.value);
  $('platforms').replaceChildren(platforms.length
    ? el('ul', { class: 'lines' }, platforms.map(p => el('li', {},
      el('span', {}, p.key, el('span', { class: 'sub' }, `senaste dagen ${signedKr(p.dayChange)}`)),
      el('span', { class: 'num muted' }, kr(p.value)),
      el('span', { class: 'num' }, share(totalValue > 0 ? p.value / totalValue : null))
    )))
    : el('p', { class: 'muted' }, 'Inga innehav ännu.'));
}

// --- Cash (savings accounts and uninvested money): counts in the total, not in profit ---

function cashTotal() {
  return state.data.cash.reduce((sum, c) => sum + (isNum(c.amount) ? c.amount : 0), 0);
}

// Remembers each platform's cash today, so the graph can show cash back in time
function recordCashHistory(data) {
  const date = today();
  const totals = {};
  for (const c of data.cash) totals[c.platform] = (totals[c.platform] || 0) + (isNum(c.amount) ? c.amount : 0);
  for (const platform of new Set([...Object.keys(totals), ...Object.keys(data.cashHistory)])) {
    const points = (data.cashHistory[platform] ||= []).filter(([d]) => d < date);
    const amount = round(totals[platform] || 0, 2);
    if (points.at(-1)?.[1] !== amount) points.push([date, amount]);
    data.cashHistory[platform] = points;
  }
}

// Cash on a date, for dates in increasing order. A platform with history counts what it had
// then (nothing before its first point); one without counts today's amount all along.
function cashLookup() {
  const history = state.data.cashHistory;
  const withHistory = Object.keys(history).filter(p => history[p]?.length);
  const steppers = withHistory.map(p => stepper([...history[p]].sort(byDate)));
  const constant = state.data.cash.filter(c => !withHistory.includes(c.platform)).reduce((sum, c) => sum + (isNum(c.amount) ? c.amount : 0), 0);
  return date => constant + steppers.reduce((sum, at) => sum + (at(date) || 0), 0);
}

async function saveCash(change) {
  try {
    await mutate(data => { change(data.cash); recordCashHistory(data); });
  } catch (err) {
    showBanner(`Kunde inte spara: ${err.message}`);
  }
}

// Shown as plain lines until you press "Ändra". `force` redraws even while a field is in use.
function renderCash(force = false) {
  const container = $('cash');
  const halfFilled = state.addingCash && [...container.querySelectorAll('.cash-add input')].some(i => i.value);
  if (!force && (isTyping(container) || halfFilled)) return;
  $('cash-edit').textContent = state.editingCash ? 'Klar' : 'Ändra';
  $('cash-edit').setAttribute('aria-expanded', String(state.editingCash));
  if (!state.editingCash) {
    container.replaceChildren(state.data.cash.length
      ? el('ul', { class: 'lines' }, state.data.cash.map(c => el('li', {},
        el('span', {}, c.name, el('span', { class: 'sub' }, c.platform)),
        el('span', { class: 'num' }, kr(c.amount))
      )))
      : el('p', { class: 'muted' }, 'Pengar på sparkonton och likvida medel räknas in i totalen.'));
    return;
  }
  const rows = state.data.cash.map(c => {
    const input = el('input', {
      type: 'text', inputmode: 'decimal', value: numInput(c.amount), 'aria-label': `Saldo på ${c.name}, ${c.platform}`,
      onchange: () => {
        const amount = parseNum(input.value);
        if (!isNum(amount)) { input.classList.add('invalid'); return; }
        saveCash(cash => {
          const entry = cash.find(e => e.id === c.id);
          if (entry) Object.assign(entry, { amount, updatedAt: today() });
        });
      },
      onkeydown: e => { if (e.key === 'Enter') input.blur(); }
    });
    return el('div', { class: 'cash-row' },
      el('div', { class: 'cash-name' }, c.name, el('span', { class: 'sub' }, `${c.platform}${c.updatedAt ? ` · ändrat ${formatDate(c.updatedAt)}` : ''}`)),
      el('span', { class: 'cash-amount' }, input, ' kr'),
      el('button', {
        type: 'button', class: 'btn ghost icon small', title: 'Ta bort', 'aria-label': `Ta bort ${c.name}`,
        onclick: () => { if (confirm(`Ta bort ${c.name} (${c.platform})?`)) saveCash(cash => { cash.splice(cash.findIndex(e => e.id === c.id), 1); }); }
      }, '✕')
    );
  });

  const name = el('input', { type: 'text', placeholder: 'Konto, t.ex. Sparkonto', 'aria-label': 'Kontots namn' });
  const platform = el('input', { type: 'text', list: 'cash-platforms', placeholder: 'Plattform', 'aria-label': 'Plattform' });
  const amount = el('input', { type: 'text', inputmode: 'decimal', placeholder: 'Belopp', 'aria-label': 'Belopp i kronor' });
  const form = el('form', {
    class: 'cash-add',
    hidden: !state.addingCash,
    onsubmit: e => {
      e.preventDefault();
      const value = parseNum(amount.value);
      [name, platform].forEach(i => i.classList.toggle('invalid', !i.value.trim()));
      amount.classList.toggle('invalid', !isNum(value));
      if (!name.value.trim() || !platform.value.trim() || !isNum(value)) return;
      state.addingCash = false;
      document.activeElement?.blur();
      saveCash(cash => { cash.push({ id: crypto.randomUUID(), name: name.value.trim(), platform: platform.value.trim(), amount: value, updatedAt: today() }); });
    }
  },
    name, platform, amount,
    el('datalist', { id: 'cash-platforms' }, platformNames().map(n => el('option', { value: n }))),
    el('button', { type: 'submit', class: 'btn small primary' }, 'Lägg till')
  );
  const addButton = el('button', {
    type: 'button', class: 'btn small', hidden: state.addingCash,
    onclick: () => { state.addingCash = true; renderCash(true); $('cash').querySelector('.cash-add input')?.focus(); }
  }, '+ Lägg till konto');

  container.replaceChildren(
    rows.length ? el('div', { class: 'cash-list' }, rows) : el('p', { class: 'muted' }, 'Pengar på sparkonton och likvida medel räknas in i totalen.'),
    form, addButton
  );
}

function instrumentName(id) {
  return state.data.instruments[id]?.name || id;
}

function instrumentCurrency(id) {
  return state.data.instruments[id]?.currency || 'SEK';
}

function emptyHoldings() {
  return el('div', { class: 'empty-state' },
    el('p', {}, 'Du har inga innehav inlagda ännu.'),
    el('button', { type: 'button', class: 'btn primary', onclick: () => openTxDialog() }, '+ Lägg till ditt första innehav')
  );
}

// The overview's short list: funds and shares apart, the largest first
function renderOverviewHoldings(groups, totalValue) {
  const container = $('overview-holdings');
  if (isTyping(container)) return;
  if (!state.data.transactions.length) {
    container.replaceChildren(emptyHoldings());
    return;
  }
  const open = groups.filter(g => g.qty > 0).sort((a, b) => b.value - a.value);
  const section = (key, title, noun, rows) => {
    if (!rows.length) return null;
    const value = rows.reduce((acc, g) => acc + g.value, 0);
    const change = rows.reduce((acc, g) => acc + g.dayChange, 0);
    const dates = [...new Set(rows.flatMap(g => g.positions.map(p => p.priceDate)).filter(Boolean))];
    const limit = wide.matches ? OVERVIEW_ROWS_WIDE : OVERVIEW_ROWS;
    const shown = state.showAll[key] ? rows : rows.slice(0, limit);
    return el('section', { 'aria-label': title },
      el('div', { class: 'group-head' },
        el('h2', {}, title, ' ', el('span', { class: 'muted num' }, kr(value))),
        el('span', { class: 'muted' }, el('strong', { class: `num ${dirClass(change)}` }, signedKr(change)), `, ${dates.length === 1 ? `kurs ${dayName(dates[0])}` : 'senaste dagen'}`)
      ),
      el('div', { class: 'table-wrap' }, el('table', { class: 'overview-table' },
        el('thead', {}, el('tr', {}, el('th', {}, 'Innehav'), el('th', {}, 'Senaste dagen'), el('th', { class: 'col-opt' }, 'Vinst'), el('th', {}, 'Värde'))),
        el('tbody', {}, shown.flatMap(g => overviewRows(g, totalValue)))
      )),
      rows.length > limit ? moreButton(key, `Visa alla ${rows.length} ${noun}`) : null
    );
  };
  const funds = open.filter(g => isFundLike(g.key));
  const shares = open.filter(g => !isFundLike(g.key));
  const hasEtf = shares.some(g => state.data.instruments[g.key]?.kind === 'etf');
  container.replaceChildren(...[
    section('funds', 'Fonder', 'fonder', funds),
    section('stocks', hasEtf ? 'Aktier och ETF:er' : 'Aktier', hasEtf ? 'aktier och ETF:er' : 'aktier', shares)
  ].filter(Boolean));
  if (!open.length) container.replaceChildren(el('p', { class: 'muted' }, 'Inga öppna innehav.'));
}

// Attributes that make a table row open and close the holding's details
function expandable(id, className) {
  const isOpen = state.expanded.has(id);
  return {
    class: `${className}${isOpen ? ' open' : ''}`,
    tabindex: 0,
    'aria-expanded': String(isOpen),
    onclick: () => toggleExpanded(id),
    onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleExpanded(id); } }
  };
}

// Same widths as in style.css: the overview's profit column is hidden, and the large-screen layout
const narrow = matchMedia('(max-width: 680px)');
const wide = matchMedia('(min-width: 1600px)');

function overviewRows(g, totalValue) {
  const id = g.key;
  const instrument = state.data.instruments[id] || {};
  const platforms = [...new Set(g.positions.filter(p => p.qty > 0).map(p => p.platform))];
  const row = el('tr', expandable(id, 'holding'),
    el('td', {},
      el('span', { class: 'name' }, instrument.name || id),
      el('span', { class: 'cell-sub muted' }, `${platforms.join(', ')} · ${share(totalValue > 0 ? g.value / totalValue : null)}`,
        g.stale ? el('span', { class: 'warn-dot', title: 'Kurs saknas, räknas till anskaffningsvärdet' }, ' · kurs saknas') : null),
      el('span', { class: 'cell-sub muted narrow-only' }, 'vinst ', el('span', { class: dirClass(g.profit) }, signedKr(g.profit)))
    ),
    el('td', { class: `num ${dirClass(g.dayChange)}` }, pct(g.dayPct), el('span', { class: 'cell-sub muted' }, signedKr(g.dayChange))),
    el('td', { class: `num col-opt ${dirClass(g.profit)}` }, signedKr(g.profit), el('span', { class: 'cell-sub muted' }, pct(g.profitPct))),
    el('td', { class: 'num strong' }, kr(g.value))
  );
  return state.expanded.has(id) ? [row, detailRow(g, instrument, instrumentCurrency(id), narrow.matches ? 3 : 4)] : [row];
}

function renderHoldings(groups, totalValue) {
  const container = $('holdings');
  if (isTyping(container)) return;
  if (!state.data.transactions.length) {
    $('closed-toggle').hidden = true;
    container.replaceChildren(emptyHoldings());
    return;
  }
  const open = groups.filter(g => g.qty > 0).sort(compareHoldings);
  const closed = groups.filter(g => g.qty === 0).sort(compareHoldings);
  const rows = [];
  for (const g of open) rows.push(...holdingRows(g, totalValue));
  if (state.showClosed) for (const g of closed) rows.push(...holdingRows(g, totalValue));
  if (!rows.length) rows.push(el('tr', {}, el('td', { colspan: 7, class: 'muted' }, 'Inga öppna innehav.')));

  $('closed-toggle').hidden = !closed.length;
  container.replaceChildren(el('div', { class: 'table-wrap' }, el('table', {},
    el('thead', {}, el('tr', {},
      sortHeader('name', 'Innehav'),
      sortHeader('qty', 'Antal', 'col-opt'),
      el('th', { class: 'col-opt' }, 'GAV'),
      sortHeader('dayPct', 'Kurs', 'col-opt', 'Sortera på dagens kursändring'),
      sortHeader('value', 'Värde'),
      sortHeader('profit', 'Vinst'),
      el('th', { class: 'col-opt' }, 'Andel')
    )),
    el('tbody', {}, rows)
  )));
}

// Holdings table sorting: click a heading to sort on it, click again to flip the order
const SORT_VALUES = {
  name: g => instrumentName(g.key),
  qty: g => g.qty,
  dayPct: g => {
    const q = g.positions[0].quote;
    return q && isNum(q.price) && q.prevClose > 0 ? q.price / q.prevClose - 1 : null;
  },
  value: g => g.value,
  profit: g => g.profit
};

function compareHoldings(a, b) {
  const { key, dir } = state.sort;
  const valueOf = SORT_VALUES[key] || SORT_VALUES.value;
  const x = valueOf(a);
  const y = valueOf(b);
  if (x == null || y == null) return (x == null) - (y == null); // missing values last
  const order = typeof x === 'string' ? x.localeCompare(y, 'sv') : x - y;
  return dir === 'asc' ? order : -order;
}

function sortHeader(key, label, className = '', title = null) {
  const active = state.sort.key === key;
  const onclick = () => {
    const dir = active ? (state.sort.dir === 'asc' ? 'desc' : 'asc') : (key === 'name' ? 'asc' : 'desc');
    state.sort = { key, dir };
    savePref('sortKey', key);
    savePref('sortDir', dir);
    render();
  };
  return el('th', { class: className, 'aria-sort': active ? (state.sort.dir === 'asc' ? 'ascending' : 'descending') : null },
    el('button', { type: 'button', class: `sort${active ? ' active' : ''}`, title, onclick },
      label, el('span', { class: 'sort-arrow', 'aria-hidden': 'true' }, active ? (state.sort.dir === 'asc' ? '▲' : '▼') : '')
    )
  );
}

function holdingRows(g, totalValue) {
  const id = g.key;
  const instrument = state.data.instruments[id] || {};
  const q = g.positions[0].quote;
  const currency = instrumentCurrency(id);
  const isOpen = state.expanded.has(id);
  const closed = g.qty === 0;
  const dayPct = q && isNum(q.prevClose) && q.prevClose > 0 ? q.price / q.prevClose - 1 : null;
  const platforms = [...new Set(g.positions.filter(p => p.qty > 0 || closed).map(p => p.platform))];

  const row = el('tr', expandable(id, `holding${closed ? ' closed-pos' : ''}`),
    el('td', {},
      el('span', { class: 'name' }, el('span', { class: 'chev', 'aria-hidden': 'true' }, '›'), el('span', {}, instrument.name || id)),
      el('span', { class: 'sub' },
        [KIND_LABEL[instrument.kind], platforms.join(', '), closed ? 'Sålt' : null].filter(Boolean).join(' · '),
        g.stale ? el('span', { class: 'warn-dot', title: 'Kurs saknas, räknas till anskaffningsvärdet' }, ' · kurs saknas') : null
      )
    ),
    el('td', { class: 'num col-opt' }, closed ? '–' : quantity(g.qty)),
    el('td', { class: 'num col-opt' }, closed ? '–' : price(g.costLocal / g.qty), closed ? null : el('span', { class: 'cell-sub muted' }, currency)),
    el('td', { class: 'num col-opt' },
      q ? price(q.price) : '–',
      el('span', { class: `cell-sub ${dirClass(dayPct)}` }, q ? `${pct(dayPct)}` : currency)
    ),
    el('td', { class: 'num' },
      kr(g.value),
      closed ? null : el('span', { class: `cell-sub ${dirClass(g.dayChange)}` }, signedKr(g.dayChange))
    ),
    el('td', { class: `num ${dirClass(g.profit)}` },
      signedKr(g.profit),
      el('span', { class: 'cell-sub' }, pct(g.profitPct))
    ),
    el('td', { class: 'num col-opt' }, closed ? '' : share(totalValue > 0 ? g.value / totalValue : null))
  );
  return isOpen ? [row, detailRow(g, instrument, currency)] : [row];
}

function toggleExpanded(id) {
  if (state.expanded.has(id)) state.expanded.delete(id);
  else state.expanded.add(id);
  render();
}

function detailRow(g, instrument, currency, columns = 7) {
  const id = g.key;
  const q = g.positions[0].quote;
  const heldPlatforms = g.positions.filter(p => p.qty > 0);
  const defaultPlatform = heldPlatforms[0]?.platform || g.positions[0].platform;

  const actions = el('div', { class: 'detail-actions' },
    el('button', { type: 'button', class: 'btn small', onclick: () => openTxDialog({ type: 'buy', instrumentId: id, platform: defaultPlatform }) }, 'Köp'),
    heldPlatforms.length ? el('button', { type: 'button', class: 'btn small', onclick: () => openTxDialog({ type: 'sell', instrumentId: id, platform: defaultPlatform }) }, 'Sälj') : null,
    el('button', { type: 'button', class: 'btn small', onclick: () => openTxDialog({ type: 'dividend', instrumentId: id, platform: defaultPlatform }) }, 'Utdelning'),
    instrument.kind === 'manual' ? manualPriceForm(id, q) : null
  );

  let quoteInfo = '';
  if (q?.tracked) quoteInfo = `Kursen följer ${instrument.track.name} (NAV från ${formatDate(tsToDate(q.time))}) sedan du senast satte den själv.`;
  else if (q?.manual) quoteInfo = `Egen kurs, senast satt ${formatDate(tsToDate(q.time))}.`;
  else if (q && instrument.kind === 'fund') quoteInfo = `Fondkurs (NAV) från ${formatDate(tsToDate(q.time))}.`;
  else if (q?.time) quoteInfo = `Senaste avslut ${new Date(q.time).toLocaleString('sv-SE', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}${q.realTime ? '' : ', fördröjd kurs'}.`;
  if (currency !== 'SEK' && state.fx[currency]) quoteInfo += ` ${currency}/SEK ${price(state.fx[currency].rate)}.`;

  const platformTable = el('div', {},
    el('h3', {}, 'Per plattform'),
    el('div', { class: 'table-wrap' }, el('table', {},
      el('thead', {}, el('tr', {}, el('th', {}, 'Plattform'), el('th', {}, 'Antal'), el('th', {}, 'GAV'), el('th', {}, 'Värde'), el('th', {}, 'Vinst'), el('th', { class: 'col-opt' }, 'Utdelningar'))),
      el('tbody', {}, g.positions.map(p => el('tr', {},
        el('td', {}, p.platform),
        el('td', { class: 'num' }, quantity(p.qty)),
        el('td', { class: 'num' }, p.qty > 0 ? `${price(p.costLocal / p.qty)} ${currency}` : '–'),
        el('td', { class: 'num' }, kr(p.value)),
        el('td', { class: `num ${dirClass(p.profit)}` }, signedKr(p.profit)),
        el('td', { class: 'num col-opt' }, kr(p.dividends))
      )))
    ))
  );

  const txs = sortedTransactions(state.data.transactions.filter(t => t.instrumentId === id)).reverse();
  const txTable = el('div', {},
    el('h3', {}, 'Affärer'),
    transactionTable(txs, false)
  );

  return el('tr', { class: 'detail' }, el('td', { colspan: columns },
    el('div', { class: 'detail-grid' }, actions, quoteInfo ? el('p', { class: 'hint' }, quoteInfo.trim()) : null, platformTable, txTable)
  ));
}

function manualPriceForm(id, q) {
  const input = el('input', { type: 'text', inputmode: 'decimal', placeholder: 'Ny kurs', 'aria-label': 'Ny kurs i kronor', value: q ? numInput(q.price) : '' });
  const save = async () => {
    const value = parseNum(input.value);
    if (!(value >= 0)) { input.classList.add('invalid'); return; }
    try {
      await mutate(data => {
        const instrument = data.instruments[id];
        const todayStr = today();
        instrument.prices = (instrument.prices || []).filter(p => p.date !== todayStr);
        instrument.prices.push({ date: todayStr, price: value });
        const source = instrument.track && state.quotes[instrument.track.id];
        if (source?.price > 0) instrument.track.factor = value / source.price;
      });
    } catch (err) {
      showBanner(`Kunde inte spara: ${err.message}`);
    }
  };
  return el('span', { class: 'manual-price', onclick: e => e.stopPropagation() },
    input,
    el('button', { type: 'button', class: 'btn small', onclick: save }, 'Spara kurs')
  );
}

function transactionTable(txs, showInstrument) {
  if (!txs.length) return el('p', { class: 'muted' }, 'Inga affärer.');
  return el('div', { class: 'table-wrap' }, el('table', {},
    el('thead', {}, el('tr', {},
      el('th', {}, 'Datum'),
      el('th', {}, 'Typ'),
      showInstrument ? el('th', {}, 'Värdepapper') : null,
      el('th', { class: showInstrument ? 'col-opt' : '' }, 'Plattform'),
      el('th', { class: 'col-opt' }, 'Antal'),
      el('th', { class: 'col-opt' }, 'Kurs'),
      el('th', {}, 'Belopp')
    )),
    el('tbody', {}, txs.map(t => {
      const amount = cashAmount(t);
      const currency = instrumentCurrency(t.instrumentId);
      return el('tr', {
        class: 'tx',
        tabindex: 0,
        title: 'Ändra affären',
        onclick: e => { e.stopPropagation(); openTxDialog({ tx: t }); },
        onkeydown: e => { if (e.key === 'Enter') { e.stopPropagation(); openTxDialog({ tx: t }); } }
      },
        el('td', { class: 'num' }, t.date),
        el('td', {}, typeLabel(t), t.note ? el('span', { class: 'sub' }, t.note) : null),
        showInstrument ? el('td', {}, instrumentName(t.instrumentId)) : null,
        el('td', { class: showInstrument ? 'col-opt' : '' }, t.platform),
        el('td', { class: 'num col-opt' }, t.type === 'dividend' ? '' : quantity(t.quantity)),
        el('td', { class: 'num col-opt' }, t.type === 'dividend' ? '' : `${price(t.price)}${currency === 'SEK' ? '' : ` ${currency}`}`),
        el('td', { class: `num ${t.type === 'buy' ? '' : 'up'}` }, `${t.type === 'buy' ? '−' : '+'}${kr(amount)}`)
      );
    }))
  ));
}

function renderTransactions() {
  const txs = sortedTransactions(state.data.transactions).reverse();
  $('transactions').replaceChildren(transactionTable(txs, true));
}

// --- Analysis: what the portfolio is made of, looking through funds and ETFs ---

// Everything you have ever owned, sold or not: what each one has earned in total
function renderResults(groups) {
  if (!groups.length) {
    $('results').replaceChildren(el('p', { class: 'muted' }, 'Inga affärer ännu.'));
    return;
  }
  const rows = groups
    .map(g => ({ g, unrealized: g.qty > 0 ? g.value - g.cost : 0 }))
    .sort((a, b) => b.g.profit - a.g.profit);
  const sum = f => rows.reduce((s, r) => s + f(r), 0);
  const total = {
    realized: sum(r => r.g.realized),
    dividends: sum(r => r.g.dividends),
    unrealized: sum(r => r.unrealized),
    profit: sum(r => r.g.profit),
    invested: sum(r => r.g.invested)
  };
  const money = v => el('td', { class: `num col-opt ${dirClass(v)}` }, signedKr(v));
  const dates = id => state.data.transactions.filter(t => t.instrumentId === id && t.type !== 'dividend').map(t => t.date).sort();

  $('results').replaceChildren(el('div', { class: 'table-wrap' }, el('table', {},
    el('thead', {}, el('tr', {},
      el('th', {}, 'Innehav'),
      el('th', { class: 'num col-opt' }, 'Realiserat'),
      el('th', { class: 'num col-opt' }, 'Utdelning'),
      el('th', { class: 'num col-opt' }, 'Orealiserat'),
      el('th', { class: 'num' }, 'Total vinst')
    )),
    el('tbody', {}, rows.map(({ g, unrealized }) => {
      const instrument = state.data.instruments[g.key] || {};
      const d = dates(g.key);
      const period = d.length ? `${formatDate(d[0], { month: 'short', year: 'numeric' })}${g.qty > 0 ? ' –' : d.at(-1).slice(0, 7) !== d[0].slice(0, 7) ? ` – ${formatDate(d.at(-1), { month: 'short', year: 'numeric' })}` : ''}` : null;
      return el('tr', { class: g.qty > 0 ? '' : 'closed-pos' },
        el('td', {},
          el('span', { class: 'name' }, instrument.name || g.key),
          el('span', { class: 'sub' }, [KIND_LABEL[instrument.kind], g.qty > 0 ? 'Äger' : 'Sålt', period].filter(Boolean).join(' · '))
        ),
        money(g.realized),
        money(g.dividends),
        g.qty > 0 ? money(unrealized) : el('td', { class: 'num col-opt muted' }, '–'),
        el('td', { class: `num ${dirClass(g.profit)}` }, signedKr(g.profit), el('span', { class: 'cell-sub' }, pct(g.profitPct)))
      );
    })),
    el('tfoot', {}, el('tr', { class: 'total-row' },
      el('td', {}, el('span', { class: 'name' }, 'Totalt'), el('span', { class: 'sub' }, `${rows.length} innehav · ${rows.filter(r => r.g.qty === 0).length} sålda`)),
      money(total.realized),
      money(total.dividends),
      money(total.unrealized),
      el('td', { class: `num ${dirClass(total.profit)}` }, signedKr(total.profit), el('span', { class: 'cell-sub' }, pct(total.invested > 0 ? total.profit / total.invested : null)))
    ))
  )));
}

const regionNames = (() => {
  try { return new Intl.DisplayNames(['sv'], { type: 'region' }); } catch { return null; }
})();

function countryName(code, fallback) {
  let name = null;
  try { name = code ? regionNames?.of(code) : null; } catch { /* unknown code */ }
  return name && name !== code ? name : fallback || code || 'Okänt';
}

function setView(view) {
  state.view = VIEWS.includes(view) ? view : 'overview';
  savePref('view', state.view);
  document.querySelectorAll('#nav [data-view]').forEach(b => {
    if (b.dataset.view === state.view) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  });
  VIEWS.forEach(v => { $(`view-${v}`).hidden = v !== state.view; });
  if (state.view === 'analysis') {
    renderAnalysis();
    ensureDetails();
  } else if (state.view === 'overview') {
    renderChart(); // the graph can't measure itself while hidden
  }
}

// Fetches details for holdings that don't have them yet. A failure is remembered as null,
// so it isn't asked for again on every render (the refresh button starts over).
async function ensureDetails() {
  const ids = [...new Set(computePositions().filter(p => p.qty > 0).map(p => priceSourceId(p.instrumentId)).filter(Boolean))];
  const missing = ids.filter(id => !(id in state.details));
  if (!missing.length || state.detailsLoading) return;
  state.detailsLoading = true;
  renderAnalysis();
  try {
    const results = await Promise.all(chunk(missing, BATCH_SIZE).map(batch => api(`/api/details?ids=${encodeURIComponent(batch.join(','))}`)));
    for (const r of results) Object.assign(state.details, r.details);
  } catch (err) {
    if (err.status !== 401) showBanner(`Kunde inte hämta fonddata: ${err.message}`);
  } finally {
    missing.forEach(id => { if (!(id in state.details)) state.details[id] = null; });
    state.detailsLoading = false;
    renderAnalysis();
  }
}

const ASSET_CLASSES = { stock: 'Aktier', fund: 'Fonder', etf: 'ETF:er', manual: 'Eget innehav' };

// Every open holding with its value and the details it is analysed with: its own, or those
// of the fund an own holding follows
function analysisHoldings() {
  return aggregate(state.valued.filter(p => p.qty > 0), p => p.instrumentId)
    .filter(g => g.value > 0)
    .map(g => {
      const instrument = state.data.instruments[g.key] || {};
      const sourceId = priceSourceId(g.key);
      const details = (sourceId && state.details[sourceId]) || null;
      const isFund = instrument.kind !== 'stock';
      return {
        id: g.key,
        name: instrument.name || g.key,
        instrument,
        value: g.value,
        details,
        isFund,
        assetClass: instrument.kind === 'manual' && instrument.track ? 'Fonder' : ASSET_CLASSES[instrument.kind] || 'Övrigt',
        category: isFund ? instrument.category || details?.category || null : null,
        avanzaFee: details && details.kind !== 'stock' ? details.fee : null,
        fee: isFund ? (isNum(instrument.fee) ? instrument.fee : details?.fee ?? null) : null,
        leverage: g.positions[0].quote?.leverage > 1 ? g.positions[0].quote.leverage : null
      };
    });
}

// Spreads each holding's value over its entries ({ key, label, weight }), scaled so the
// weights add up to the whole holding. Holdings without entries are summed as unknown.
function spread(holdings, entriesOf) {
  const totals = new Map();
  const unknown = [];
  for (const h of holdings) {
    const entries = entriesOf(h) || [];
    const sum = entries.reduce((acc, e) => acc + (e.weight > 0 ? e.weight : 0), 0);
    if (!(sum > 0)) { unknown.push(h); continue; }
    for (const e of entries) {
      if (!(e.weight > 0)) continue;
      if (!totals.has(e.key)) totals.set(e.key, { key: e.key, label: e.label, value: 0 });
      totals.get(e.key).value += h.value * e.weight / sum;
    }
  }
  const rows = [...totals.values()].sort((a, b) => b.value - a.value);
  return { rows, known: rows.reduce((acc, r) => acc + r.value, 0), unknown };
}

const countryEntries = h => (h.details?.countries || []).map(c => ({ key: c.code || c.name, label: countryName(c.code, c.name), weight: c.weight }));

// Where each holding is listed: a share by its company's country, a fund by its category.
// Keyed by name, so Swedish shares and Swedish funds end up on the same "Sverige" row.
function listingEntries(h) {
  if (!h.isFund) return countryEntries(h).map(e => ({ ...e, key: e.label }));
  return h.category ? [{ key: h.category, label: h.category, weight: 1 }] : null;
}

// Companies owned directly and through the funds' largest holdings, summed across everything
function companies(holdings) {
  const byKey = new Map();
  for (const h of holdings) {
    for (const c of h.details?.holdings || []) {
      const key = c.orderbookId || c.name.toLowerCase();
      if (!byKey.has(key)) byKey.set(key, { key, name: c.name, value: 0, via: [] });
      const row = byKey.get(key);
      const value = h.value * c.weight / 100;
      row.value += value;
      row.via.push({ name: h.isFund ? h.name : 'direkt', value });
    }
  }
  return [...byKey.values()].sort((a, b) => b.value - a.value);
}

// How much two funds own of the same companies, counted on the largest holdings both report
function overlaps(holdings) {
  const funds = holdings.filter(h => h.isFund && h.details?.holdings?.length);
  const weights = funds.map(h => new Map(h.details.holdings.map(c => [c.orderbookId || c.name.toLowerCase(), c])));
  const pairs = [];
  for (let i = 0; i < funds.length; i++) {
    for (let j = i + 1; j < funds.length; j++) {
      const common = [];
      for (const [key, a] of weights[i]) {
        const b = weights[j].get(key);
        if (b) common.push({ name: a.name, weight: Math.min(a.weight, b.weight) });
      }
      if (!common.length) continue;
      common.sort((a, b) => b.weight - a.weight);
      pairs.push({ a: funds[i], b: funds[j], overlap: common.reduce((acc, c) => acc + c.weight, 0), common });
    }
  }
  return pairs.sort((x, y) => y.overlap - x.overlap);
}

function barList(rows, base, limit = 10) {
  if (!rows.length) return el('p', { class: 'muted' }, 'Ingen data ännu.');
  let shown = rows;
  if (rows.length > limit + 1) {
    const rest = rows.slice(limit);
    shown = [...rows.slice(0, limit), { key: '', label: `Övriga ${rest.length}`, value: rest.reduce((acc, r) => acc + r.value, 0), other: true }];
  }
  const max = Math.max(...shown.map(r => r.value), 1);
  return el('div', { class: 'bars' }, shown.map(r => el('div', { class: `bar-row${r.other ? ' other' : ''}`, title: `${r.label}: ${kr(r.value)}` },
    el('span', { class: 'bar-label' }, r.label),
    el('span', { class: 'bar-value num' }, share(base > 0 ? r.value / base : null), el('span', { class: 'muted' }, ` · ${kr(r.value)}`)),
    el('div', { class: 'bar-track', 'aria-hidden': 'true' }, el('div', { class: 'bar', style: `width:${Math.max(0, (r.value / max) * 100).toFixed(1)}%` }))
  )));
}

// Which currency a country's shares trade in, for the currency exposure
const EURO = ['DE', 'FR', 'NL', 'ES', 'IT', 'IE', 'FI', 'BE', 'AT', 'PT', 'LU', 'GR', 'SK', 'SI', 'EE', 'LV', 'LT', 'CY', 'MT', 'HR'];
const COUNTRY_CURRENCY = {
  SE: 'SEK', US: 'USD', JP: 'JPY', GB: 'GBP', CH: 'CHF', CA: 'CAD', AU: 'AUD', NO: 'NOK', DK: 'DKK',
  HK: 'HKD', CN: 'CNY', TW: 'TWD', KR: 'KRW', IN: 'INR', SG: 'SGD', NZ: 'NZD', IL: 'ILS', BR: 'BRL', ZA: 'ZAR', MX: 'MXN',
  ...Object.fromEntries(EURO.map(c => [c, 'EUR']))
};
const currencyNames = (() => {
  try { return new Intl.DisplayNames(['sv'], { type: 'currency' }); } catch { return null; }
})();
function currencyLabel(code) {
  let name = null;
  try { name = currencyNames?.of(code); } catch { /* unknown code */ }
  return name && name !== code ? `${code} · ${name}` : code;
}

const currencyEntries = h => (h.details?.countries || []).map(c => {
  const code = COUNTRY_CURRENCY[c.code];
  return { key: code || 'other', label: code ? currencyLabel(code) : 'Övriga valutor', weight: c.weight };
});

const RISK_TEXT = { 1: 'låg', 2: 'låg', 3: 'medel', 4: 'medel', 5: 'hög', 6: 'hög', 7: 'mycket hög' };
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'maj', 'jun', 'jul', 'aug', 'sep', 'okt', 'nov', 'dec'];

function monthColumns(values) {
  const max = Math.max(...values, 1);
  return el('div', { class: 'months', role: 'img', 'aria-label': values.map((v, i) => `${MONTHS[i]} ${kr(v)}`).join(', ') },
    values.map((v, i) => el('div', { class: 'month', title: `${MONTHS[i]}: ${kr(v)}` },
      el('span', { class: 'month-value num' }, v > 0 ? (v >= 1000 ? `${fmt(v / 1000, 0, 1)}k` : fmt(v)) : ''),
      el('div', { class: 'month-track' }, el('div', { class: 'month-bar', style: `height:${((v / max) * 100).toFixed(1)}%` })),
      el('span', { class: 'month-label' }, MONTHS[i])
    ))
  );
}

function dividendsCard() {
  const dividends = state.data.transactions.filter(t => t.type === 'dividend' && isNum(t.amount));
  if (!dividends.length) {
    return analysisCard('Utdelningar', el('p', { class: 'muted' }, 'Inga utdelningar inlagda ännu. Lägg in dem som affärer av typen Utdelning.'), { wide: true });
  }
  const byYear = new Map();
  const byInstrument = new Map();
  for (const t of dividends) {
    const year = t.date.slice(0, 4);
    if (!byYear.has(year)) byYear.set(year, Array(12).fill(0));
    byYear.get(year)[Number(t.date.slice(5, 7)) - 1] += t.amount;
    byInstrument.set(t.instrumentId, (byInstrument.get(t.instrumentId) || 0) + t.amount);
  }
  const years = [...byYear.keys()].sort().reverse();
  const year = years.includes(state.dividendYear) ? state.dividendYear : years[0];
  const sum = values => values.reduce((acc, v) => acc + v, 0);
  const total = sum(dividends.map(t => t.amount));
  const yearRows = years.map(y => ({ key: y, label: y, value: sum(byYear.get(y)) }));
  const instrumentRows = [...byInstrument].map(([id, value]) => ({ key: id, label: instrumentName(id), value })).sort((a, b) => b.value - a.value);

  const yearControls = el('div', { class: 'seg', role: 'group', 'aria-label': 'År' }, years.slice(0, 5).map(y => el('button', {
    type: 'button',
    'aria-pressed': String(y === year),
    onclick: () => { state.dividendYear = y; renderAnalysis(); }
  }, y)));

  return analysisCard('Utdelningar', el('div', { class: 'split' },
    el('div', {},
      el('h3', { class: 'mini-head' }, `Per månad ${year} · ${kr(sum(byYear.get(year)))}`),
      monthColumns(byYear.get(year))
    ),
    el('div', {},
      el('h3', { class: 'mini-head' }, 'Per år'),
      barList(yearRows, total, 6),
      el('h3', { class: 'mini-head' }, 'Per innehav, alla år'),
      barList(instrumentRows, total, 6)
    )
  ), { wide: true, controls: years.length > 1 ? yearControls : null });
}

// --- Tax: what the accounts cost in tax, per income year ---

// ISK and KF: the base times `rate` (the government bond rate on 30 November the year before,
// plus one percentage point) is taxed at 30 %. The first `free` kronor of the base are exempt.
const TAX_RULES = {
  2026: { rate: 0.0355, free: 300000 },
  2027: { rate: 0.0388, free: 300000 }
};
const CAPITAL_TAX = 0.3;

// What is on ISK accounts now: every holding except those in state.tax.outside (the KF), plus
// the cash whose name says ISK
function iskValueNow() {
  const outside = Object.entries(state.tax.outside || {}).reduce((acc, [id, qty]) => {
    const q = quoteFor(id);
    const rate = q && state.fx[q.currency]?.rate;
    return acc + (isNum(q?.price) && isNum(rate) ? qty * q.price * rate : 0);
  }, 0);
  const cash = state.data.cash.filter(c => /\bisk\b/i.test(c.name) && isNum(c.amount)).reduce((acc, c) => acc + c.amount, 0);
  return state.valued.reduce((acc, p) => acc + (p.qty > 0 ? p.value : 0), 0) - outside + cash;
}

// The base is a quarter of: the value at the start of each quarter plus the year's deposits.
// Quarters that haven't started count as worth what the ISK accounts are worth now, plus
// `monthlyDeposit` for every month in between. The months left of the year add it as deposits.
function taxYear(year) {
  const knownRules = Object.keys(TAX_RULES).map(Number);
  const rulesYear = TAX_RULES[year] ? year : Math.max(...knownRules);
  const { rate, free } = TAX_RULES[rulesYear];
  const events = (state.tax.events || []).filter(e => e.date.startsWith(String(year)));
  const sum = kind => events.filter(e => e.kind === kind).reduce((acc, e) => acc + e.amount, 0);
  const now = iskValueNow();
  const monthly = state.tax.monthlyDeposit || 0;
  const [thisYear, thisMonth] = today().split('-').map(Number);
  // Whole months after this one and before `month` of `year`
  const monthsUntil = month => Math.max(0, (year - thisYear) * 12 + month - thisMonth - 1);
  const quarters = ['01', '04', '07', '10'].map(month => {
    const date = `${year}-${month}-01`;
    const known = state.tax.quarters?.[date]?.value;
    return { date, value: isNum(known) ? known : now + monthly * monthsUntil(Number(month)), estimated: !isNum(known) };
  });
  const monthsLeft = Math.min(12, monthsUntil(13));
  const planned = monthly * monthsLeft;
  const deposits = sum('deposit') + planned;
  const base = (quarters.reduce((acc, q) => acc + q.value, 0) + deposits) / 4;
  const isk = Math.max(0, base - free) * rate * CAPITAL_TAX;
  const gains = sum('gain');
  const af = Math.max(0, gains) * CAPITAL_TAX;
  const interestTax = sum('interestTax');
  const kfTax = sum('kfTax');
  return {
    year, rate, free, rulesYear, quarters, deposits, planned, monthly, monthsLeft, base, isk, gains, af, interestTax, kfTax,
    toPay: isk + af,
    withheld: interestTax + kfTax
  };
}

function taxColumn(t) {
  const line = (label, value, sub) => el('li', {}, el('span', {}, label, sub ? el('span', { class: 'sub' }, sub) : null), el('span', { class: 'num' }, value));
  const estimated = t.quarters.filter(q => q.estimated).length;
  return el('div', {},
    el('h3', { class: 'mini-head' }, `${estimated ? 'Prognos ' : ''}${t.year} · betalas via deklarationen ${t.year + 1}`),
    el('div', { class: 'stats' }, el('div', {}, el('span', { class: 'kpi-label' }, 'Kvar att betala'), el('strong', {}, kr(t.toPay)))),
    el('ul', { class: 'lines' },
      line('ISK', kr(t.isk), `${fmt(t.rate * CAPITAL_TAX * 100, 3)} % på det som överstiger ${kr(t.free)}`),
      line('AF', kr(t.af), t.gains < 0 ? `förlust ${kr(-t.gains)}` : `30 % på vinsten ${kr(t.gains)}`),
      line('Redan dragen skatt', kr(t.withheld), `ränta ${kr(t.interestTax)} · KF ${kr(t.kfTax)}`),
      line(el('strong', {}, 'Total skatt'), el('strong', {}, kr(t.toPay + t.withheld)))
    ),
    el('h3', { class: 'mini-head' }, 'Så räknas ISK-underlaget'),
    el('ul', { class: 'lines' },
      t.quarters.map(q => line(`Värde ${formatDate(q.date, { day: 'numeric', month: 'short' })}`, kr(q.value), q.estimated ? (t.monthly ? 'dagens värde plus sparande' : 'antas vara som i dag') : null)),
      line('Insättningar under året', kr(t.deposits), t.planned ? `varav ${kr(t.planned)} antas: ${kr(t.monthly)} i ${t.monthsLeft} mån` : null),
      line('Underlag', kr(t.base), 'summan delad med fyra')
    ),
    t.rulesYear !== t.year ? el('p', { class: 'note' }, `Räknat med ${t.rulesYear} års regler, eftersom ${t.year} års inte är inlagda.`) : null
  );
}

function taxCard() {
  if (!state.tax) return null;
  const date = today();
  const thisYear = Number(date.slice(0, 4));
  // Next year's rate is set on 30 November, so its forecast is shown from December
  const last = date.slice(5, 7) === '12' ? thisYear + 1 : thisYear;
  const years = [last - 1, last].filter(y => y >= 2026);
  return analysisCard('Skatt', [
    el('div', { class: 'split' }, years.map(y => taxColumn(taxYear(y)))),
    el('p', { class: 'note' }, 'En uppskattning. Insättningar på Montrose räknas in automatiskt. Insättningar, AF-affärer och dragen skatt på Avanza kommer från din senaste CSV-export. Flyttar mellan egna ISK räknas inte som insättning. Prognosen räknar inte med någon kursutveckling. Ränteavdrag och andra inkomster av kapital är inte med.')
  ], { wide: true });
}

function unknownNote(unknown, what) {
  if (!unknown.length) return null;
  const value = unknown.reduce((acc, h) => acc + h.value, 0);
  return el('p', { class: 'note' }, `${kr(value)} saknar ${what}: ${unknown.map(h => h.name).join(', ')}.`);
}

function analysisCard(title, body, { wide = false, controls = null } = {}) {
  return el('section', { class: `card${wide ? ' wide' : ''}` },
    el('div', { class: 'card-head' }, el('h2', {}, title), controls),
    body
  );
}

async function saveInstrumentField(id, field, value) {
  try {
    await mutate(data => {
      const instrument = data.instruments[id];
      if (!instrument) return;
      if (value == null) delete instrument[field];
      else instrument[field] = value;
    });
  } catch (err) {
    showBanner(`Kunde inte spara: ${err.message}`);
  }
}

function renderAnalysis() {
  const container = $('view-analysis');
  // A refresh while you're typing in the fund table would throw away what you typed
  if (container.contains(document.activeElement) && document.activeElement.tagName === 'INPUT') return;

  const holdings = analysisHoldings();
  if (!holdings.length) {
    container.replaceChildren(el('section', { class: 'card empty-state' }, el('p', {}, 'Lägg in innehav så visas fördelningen här.')));
    return;
  }
  const invested = holdings.reduce((acc, h) => acc + h.value, 0);
  const cash = cashTotal();
  const funds = holdings.filter(h => h.isFund).sort((a, b) => b.value - a.value);
  const fundValue = funds.reduce((acc, h) => acc + h.value, 0);

  // Asset classes, cash included
  const classes = spread(holdings, h => [{ key: h.assetClass, label: h.assetClass, weight: 1 }]);
  if (cash > 0) classes.rows.push({ key: 'cash', label: 'Kontanter', value: cash });
  classes.rows.sort((a, b) => b.value - a.value);

  const countries = spread(holdings, state.countryMode === 'listing' ? listingEntries : countryEntries);
  const categories = spread(funds, h => [{ key: h.category || '', label: h.category || 'Okategoriserat', weight: 1 }]);
  const sectors = spread(holdings, h => (h.details?.sectors || []).map(s => ({ key: s.name, label: s.name, weight: s.weight })));
  const companyRows = companies(holdings);
  const pairs = overlaps(holdings);
  const lookthrough = spread(holdings, countryEntries);
  const sweden = lookthrough.rows.find(r => r.key === 'SE')?.value || 0;
  const abroadTop = lookthrough.rows.find(r => r.key !== 'SE');

  // Fees: what the funds cost per year at today's value
  const withFee = funds.filter(h => isNum(h.fee));
  const feePerYear = withFee.reduce((acc, h) => acc + h.value * h.fee / 100, 0);
  const feeBase = withFee.reduce((acc, h) => acc + h.value, 0);
  // Currency: what the shares behind everything trade in; cash counts as kronor
  const currencies = spread(holdings, currencyEntries);
  if (cash > 0) {
    const sek = currencies.rows.find(r => r.key === 'SEK');
    if (sek) sek.value += cash;
    else currencies.rows.push({ key: 'SEK', label: currencyLabel('SEK'), value: cash });
    currencies.known += cash;
    currencies.rows.sort((a, b) => b.value - a.value);
  }
  const foreignCurrency = currencies.known > 0 ? 1 - (currencies.rows.find(r => r.key === 'SEK')?.value || 0) / currencies.known : null;

  // Risk: Avanza's 1–7 for funds and ETFs (shares have none), plus how concentrated it is
  const rated = holdings.filter(h => h.isFund && isNum(h.details?.risk));
  const ratedValue = rated.reduce((acc, h) => acc + h.value, 0);
  const avgRisk = ratedValue > 0 ? rated.reduce((acc, h) => acc + h.value * h.details.risk, 0) / ratedValue : null;
  const riskLevels = spread(holdings, h => {
    if (!h.isFund) return [{ key: 'stock', label: 'Aktier (ingen risknivå)', weight: 1 }];
    const risk = h.details?.risk;
    return [isNum(risk) ? { key: `r${risk}`, label: `Risk ${risk} · ${RISK_TEXT[risk] || ''}`, weight: 1 } : { key: 'unknown', label: 'Okänd risk', weight: 1 }];
  });
  if (cash > 0) riskLevels.rows.push({ key: 'cash', label: 'Kontanter', value: cash });
  riskLevels.rows.sort((a, b) => a.key.localeCompare(b.key, 'sv', { numeric: true }));
  const byValue = [...holdings].sort((a, b) => b.value - a.value);
  const top5 = byValue.slice(0, 5).reduce((acc, h) => acc + h.value, 0);
  const leveraged = holdings.filter(h => h.leverage);

  // Dividends over the last twelve months, against today's value
  const yearAgo = shiftMonths(today(), 12);
  const dividends12m = state.data.transactions
    .filter(t => t.type === 'dividend' && t.date > yearAgo && isNum(t.amount))
    .reduce((acc, t) => acc + t.amount, 0);

  const coveredByTop = funds.reduce((acc, h) => acc + h.value * Math.min(100, (h.details?.holdings || []).reduce((s, c) => s + c.weight, 0)) / 100, 0);

  const loading = state.detailsLoading ? el('p', { class: 'hint' }, 'Hämtar fonddata från Avanza…') : null;
  const top = companyRows[0];

  const kpis = el('section', { class: 'kpis analysis-kpis', 'aria-label': 'Insikter' },
    kpiTile({
      label: 'Fondavgifter per år',
      value: withFee.length ? kr(feePerYear) : '–',
      sub: withFee.length
        ? [`${fmt(feeBase > 0 ? (feePerYear / feeBase) * 100 : 0, 2)} % i snitt`, `≈ ${kr(feePerYear * 10)} på 10 år`, withFee.length < funds.length ? `avgift saknas för ${funds.length - withFee.length}` : null].filter(Boolean).join(' · ')
        : 'Inga fonder med känd avgift'
    }),
    kpiTile({
      label: 'I Sverige, genom fonderna',
      value: lookthrough.known > 0 ? share(sweden / lookthrough.known) : '–',
      sub: abroadTop ? `Störst utomlands: ${abroadTop.label} ${share(abroadTop.value / lookthrough.known)}` : null
    }),
    kpiTile({
      label: 'Utdelningar senaste 12 mån',
      value: kr(dividends12m),
      sub: invested > 0 ? `${fmt((dividends12m / invested) * 100, 2)} % av dagens värde` : null
    }),
    kpiTile({
      label: 'Största bolaget totalt',
      value: top ? top.name : '–',
      sub: top ? `${kr(top.value)} · ${share(top.value / invested)} av värdepapperen` : null
    })
  );

  const countryControls = el('div', { class: 'seg', role: 'group', 'aria-label': 'Hur länderna räknas' },
    [['lookthrough', 'Genom fonderna'], ['listing', 'Noteringsland']].map(([mode, label]) => el('button', {
      type: 'button',
      'aria-pressed': String(state.countryMode === mode),
      onclick: () => { state.countryMode = mode; savePref('countryMode', mode); renderAnalysis(); }
    }, label))
  );

  const companyTable = companyRows.length ? el('div', { class: 'table-wrap' }, el('table', {},
    el('thead', {}, el('tr', {}, el('th', {}, 'Bolag'), el('th', {}, 'Värde'), el('th', {}, 'Andel'))),
    el('tbody', {}, companyRows.slice(0, 15).map(c => el('tr', {},
      el('td', {}, el('strong', {}, c.name), el('span', { class: 'sub' },
        c.via.sort((a, b) => b.value - a.value).map(v => `${v.name} ${kr(v.value)}`).join(' · '))),
      el('td', { class: 'num' }, kr(c.value)),
      el('td', { class: 'num' }, share(c.value / invested))
    )))
  )) : el('p', { class: 'muted' }, 'Ingen data ännu.');

  const overlapBody = pairs.length ? el('div', { class: 'table-wrap' }, el('table', {},
    el('thead', {}, el('tr', {}, el('th', {}, 'Fonder'), el('th', {}, 'Överlapp'))),
    el('tbody', {}, pairs.slice(0, 8).map(p => el('tr', {},
      el('td', {}, el('strong', {}, `${p.a.name} + ${p.b.name}`), el('span', { class: 'sub' },
        `${p.common.length} gemensamma bolag, t.ex. ${p.common.slice(0, 3).map(c => c.name).join(', ')}`)),
      el('td', { class: 'num' }, `${fmt(p.overlap, 1)} %`)
    )))
  )) : el('p', { class: 'muted' }, funds.length > 1 ? 'Fonderna har inga gemensamma bolag bland sina största innehav.' : 'Behöver minst två fonder eller ETF:er.');

  const categoryNames = [...new Set(funds.map(h => h.category).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'sv'));
  const fundTable = funds.length ? el('div', { class: 'table-wrap' }, el('table', {},
    el('thead', {}, el('tr', {},
      el('th', {}, 'Fond'), el('th', {}, 'Typ'), el('th', {}, 'Avgift %'), el('th', {}, 'Kr per år'), el('th', { class: 'col-opt' }, 'Risk'), el('th', { class: 'col-opt' }, 'Värde')
    )),
    el('tbody', {}, funds.map(h => {
      const avanzaCategory = h.details?.category || null;
      const category = el('input', {
        type: 'text', class: `cell-input${h.instrument.category ? ' overridden' : ''}`, list: 'category-list', value: h.category || '',
        placeholder: 'Välj typ', 'aria-label': `Typ för ${h.name}`,
        title: h.instrument.category ? `Ändrad av dig. Töm rutan för Avanzas kategori${avanzaCategory ? ` (${avanzaCategory})` : ''}.` : 'Avanzas kategori',
        onchange: e => {
          const value = e.target.value.trim();
          saveInstrumentField(h.id, 'category', value && value !== avanzaCategory ? value : null);
        },
        onkeydown: e => { if (e.key === 'Enter') e.target.blur(); }
      });
      const fee = el('input', {
        type: 'text', inputmode: 'decimal', class: `cell-input fee-input${isNum(h.instrument.fee) ? ' overridden' : ''}`, value: numInput(h.fee),
        placeholder: '–', 'aria-label': `Avgift i procent för ${h.name}`,
        title: isNum(h.instrument.fee) ? `Ändrad av dig. Töm rutan för Avanzas avgift${isNum(h.avanzaFee) ? ` (${numInput(h.avanzaFee)} %)` : ''}.` : 'Årlig avgift enligt Avanza',
        onchange: e => {
          const text = e.target.value.trim();
          const value = parseNum(text);
          if (text && !(value >= 0)) { e.target.classList.add('invalid'); return; }
          saveInstrumentField(h.id, 'fee', text && value !== h.avanzaFee ? value : null);
        },
        onkeydown: e => { if (e.key === 'Enter') e.target.blur(); }
      });
      const sub = [
        h.instrument.track ? `följer ${h.instrument.track.name}` : null,
        h.leverage ? `hävstång ${fmt(h.leverage, 0, 2)}×` : null,
        h.details?.proxy ? `äger en swap på ${h.details.proxy.index}, innehållet visas enligt ${h.details.proxy.via}` : null,
        h.details?.fundType && h.details.fundType !== h.category ? h.details.fundType : null,
        h.instrument.kind === 'etf' && !isNum(h.fee) ? 'ange avgiften själv, Avanza visar den inte' : null
      ].filter(Boolean).join(' · ');
      return el('tr', {},
        el('td', {}, el('strong', {}, h.name), sub ? el('span', { class: 'sub' }, sub) : null),
        el('td', {}, category),
        el('td', { class: 'num' }, fee),
        el('td', { class: 'num' }, isNum(h.fee) ? kr(h.value * h.fee / 100) : '–'),
        el('td', { class: 'num col-opt' }, isNum(h.details?.risk) ? `${h.details.risk} av 7` : '–'),
        el('td', { class: 'num col-opt' }, kr(h.value))
      );
    }))
  )) : el('p', { class: 'muted' }, 'Inga fonder eller ETF:er.');

  container.replaceChildren(...[loading].filter(Boolean),
    kpis,
    el('div', { class: 'analysis-grid analysis' },
      taxCard(),
      analysisCard('Tillgångsslag', [
        barList(classes.rows, invested + cash),
        el('p', { class: 'note' }, `Totalt ${kr(invested + cash)}. Ett eget innehav som följer en fond räknas som fond.`)
      ]),
      analysisCard('Fondtyper', [
        barList(categories.rows, fundValue),
        el('p', { class: 'note' }, 'Enligt Avanzas kategori. Du kan ändra typen i tabellen längst ner.')
      ]),
      analysisCard('Länder', [
        barList(countries.rows, countries.known, 12),
        unknownNote(countries.unknown, 'landsdata'),
        el('p', { class: 'note' }, state.countryMode === 'listing'
          ? 'Aktier räknas på bolagets land, fonder och ETF:er på sin kategori.'
          : 'Fonder och ETF:er fördelas på länderna de äger aktier i, enligt Avanzas senaste fonddata. Kontanter räknas inte.')
      ], { controls: countryControls }),
      analysisCard('Sektorer', [
        barList(sectors.rows, sectors.known, 12),
        unknownNote(sectors.unknown, 'sektordata'),
        el('p', { class: 'note' }, 'Fonder och ETF:er fördelas efter sina sektorvikter, aktier på bolagets sektor.')
      ]),
      analysisCard('Valuta', [
        barList(currencies.rows, currencies.known),
        unknownNote(currencies.unknown, 'valutadata'),
        el('p', { class: 'note' }, `${share(foreignCurrency)} är exponerat mot andra valutor än kronor. Räknat på vilka länders aktier du äger, även genom fonder i kronor, eftersom de följer valutan. Valutasäkrade fonder syns inte. Kontanter räknas som kronor.`)
      ]),
      analysisCard('Risk', [
        el('div', { class: 'stats' },
          el('div', {}, el('span', { class: 'kpi-label' }, 'Fondernas risk, viktad'), el('strong', {}, isNum(avgRisk) ? `${fmt(avgRisk, 1)} av 7` : '–')),
          el('div', {}, el('span', { class: 'kpi-label' }, 'Största innehavet'), el('strong', {}, byValue[0] ? share(byValue[0].value / invested) : '–')),
          el('div', {}, el('span', { class: 'kpi-label' }, 'Fem största'), el('strong', {}, share(top5 / invested)))
        ),
        barList(riskLevels.rows, invested + cash),
        el('p', { class: 'note' }, `Avanzas risknivå 1–7 för fonder och ETF:er, viktad på värdet. Aktier har ingen risknivå. Största innehavet är ${byValue[0]?.name || '–'}. Största och fem största räknas på värdepapperen, utan kontanter.${leveraged.length
          ? ` ${leveraged.map(h => `${h.name} har hävstång ${fmt(h.leverage, 0, 2)}×`).join(', ')}, så exponeringen är större än värdet; fördelningarna räknas på värdet.`
          : ''}`)
      ]),
      analysisCard('Underliggande bolag', [
        companyTable,
        el('p', { class: 'note' }, fundValue > 0
          ? `Aktier du äger direkt plus de ca 25 största innehaven i varje fond, som täcker ${share(coveredByTop / fundValue)} av fondernas värde. Resten är spritt på mindre innehav.`
          : 'Aktier du äger direkt.')
      ]),
      analysisCard('Överlapp mellan fonder', [
        overlapBody,
        el('p', { class: 'note' }, 'Hur stor del av fonderna som ligger i samma bolag, räknat på de största innehaven. Högt överlapp betyder att fonderna sprider risken mindre än det ser ut.')
      ]),
      dividendsCard(),
      analysisCard('Fonder: typ och avgift', [
        fundTable,
        el('datalist', { id: 'category-list' }, [...new Set([...categoryNames, 'Global', 'Sverige', 'Norden', 'Europa', 'Nordamerika', 'Tillväxtmarknader', 'Räntefond', 'Blandfond'])].map(n => el('option', { value: n }))),
        el('p', { class: 'note' }, 'Typ och avgift kommer från Avanza. Ändra en ruta för att sätta ett eget värde, töm den för att gå tillbaka till Avanzas.')
      ], { wide: true })
    )
  );
}

// --- Graph ---

function renderRangeControls() {
  $('range').replaceChildren(...RANGES.map(r => el('button', {
    type: 'button',
    'aria-pressed': String(r.key === state.range),
    onclick: () => { state.range = r.key; savePref('range', r.key); renderRangeControls(); loadChart(); }
  }, r.label)));
  const isReturn = state.mode === 'return';
  $('mode').textContent = isReturn ? 'Visa värde i kronor' : 'Visa avkastning i procent';
  $('bench-label').hidden = !isReturn;
  $('bench').replaceChildren(...[...BENCHMARKS, { key: 'none', label: 'Inget index' }].map(b => el('option', { value: b.key, title: b.note || null }, b.label)));
  $('bench').value = benchmark()?.key || 'none';
}

const benchmark = () => BENCHMARKS.find(b => b.key === state.bench) || null;

// The benchmark's change since the first point, on the graph's dates. Null until its prices are
// there: they are fetched when first needed, and the graph is drawn again.
function benchmarkSeries(points, period) {
  const bench = benchmark();
  if (!bench || points.length < 2) return null;
  const h = freshHistory(period);
  if (!h) return null;
  if (!(bench.id in h.series)) {
    ensureHistory(period, [bench.id], []).then(fetched => { if (fetched) renderChart(); }, () => {});
    return null;
  }
  const prices = dated(h.series[bench.id]);
  if (prices.length < 2) return null;
  const at = stepper(prices);
  let base = null;
  return points.map(p => {
    const close = at(p.date) ?? prices[0][1];
    base ??= close;
    return close / base - 1;
  });
}

function setMode(mode) {
  state.mode = mode;
  savePref('chartMode', mode);
  renderRangeControls();
  renderChart();
}

function niceTicks(min, max, count) {
  if (min === max) {
    const pad = Math.abs(min) * 0.05 || 1;
    min -= pad;
    max += pad;
  }
  const rough = (max - min) / count;
  const magnitude = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 2.5, 5, 10].map(m => m * magnitude).find(s => s >= rough);
  const ticks = [];
  for (let v = Math.floor(min / step) * step; v <= max + step * 0.999; v += step) {
    ticks.push(Math.round(v / step) * step);
    if (ticks.at(-1) >= max) break;
  }
  return ticks;
}

function renderChart() {
  const container = $('chart');
  // Hidden behind the analysis tab it has no size; setView draws it when it's shown again
  if (!container.clientWidth) return;
  const isReturn = state.mode === 'return';
  const range = chartRange();
  const portfolio = buildSeries(range);
  // The return line starts at 0 and chains each day's gain, with buys, sells and cash left out
  const points = isReturn ? returnSeries(portfolio) : portfolio;
  const bench = isReturn ? benchmarkSeries(points, range.period) : null;
  bench?.forEach((v, i) => { points[i].bench = v; });
  const series = isReturn
    ? [{ key: 'pct', label: 'Din portfölj', color: 'var(--series-1)' }, ...(bench ? [{ key: 'bench', label: benchmark().label, color: 'var(--series-2)', dashed: true }] : [])]
    : [{ key: 'value', label: 'Värde', color: 'var(--series-1)' }, { key: 'invested', label: 'Anskaffningsvärde + kontanter', color: 'var(--series-2)', dashed: true }];
  renderLegend(points, series);
  const hint = $('chart-hint');
  hint.hidden = true;
  container.replaceChildren();
  renderChartTable(points, series);

  const width = container.clientWidth;
  const height = container.clientHeight;
  if (points.length < 2) {
    const loading = !isComplete(state.history[range.period], historyNeeds());
    const message = !state.data.transactions.length ? 'Lägg till innehav för att se grafen.' : loading ? 'Hämtar kurser…' : 'Grafen fylls på allt eftersom.';
    const svg = svgEl('svg', { viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': message });
    const text = svgEl('text', { x: width / 2, y: height / 2, 'text-anchor': 'middle', class: 'empty' });
    text.textContent = message;
    svg.append(text);
    container.append(svg);
    if (state.data.transactions.length && !loading) {
      hint.textContent = `Grafen börjar vid din första affär (${formatDate(firstTradeDate() || today())}).`;
      hint.hidden = false;
    }
    return;
  }

  const pad = { top: 18, right: 0, bottom: 26, left: 0 };
  const labelSpace = 52; // the values stand to the right of the lines
  const values = points.flatMap(p => series.map(s => p[s.key])).filter(isNum);
  if (isReturn) values.push(0);
  const ticks = niceTicks(Math.min(...values), Math.max(...values), 4);
  const y0 = ticks[0];
  const y1 = ticks.at(-1);
  const t0 = parseDate(points[0].date).getTime();
  const t1 = parseDate(points.at(-1).date).getTime();
  const plotW = width - pad.left - pad.right - labelSpace;
  const plotH = height - pad.top - pad.bottom;
  const xs = points.map(p => pad.left + ((parseDate(p.date).getTime() - t0) / (t1 - t0 || 1)) * plotW);
  const y = v => pad.top + (1 - (v - y0) / (y1 - y0 || 1)) * plotH;

  const svg = svgEl('svg', { viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': `Graf: ${series.map(s => s.label).join(' och ')}` });

  const grid = svgEl('g', { class: 'grid' });
  for (const tick of ticks) {
    const ty = Math.round(y(tick)) + 0.5;
    if (tick !== y0) grid.append(svgEl('line', { x1: pad.left, x2: width - pad.right, y1: ty, y2: ty }));
    const label = svgEl('text', { x: width, y: ty - 5, 'text-anchor': 'end', class: 'tick' });
    label.textContent = isReturn ? `${fmt(tick * 100, 0, 1)} %` : compact(tick);
    svg.append(label);
  }
  svg.append(grid);
  svg.append(svgEl('line', { class: 'baseline', x1: pad.left, x2: width - pad.right, y1: Math.round(y(y0)) + 0.5, y2: Math.round(y(y0)) + 0.5 }));

  // Date labels along the bottom
  const spanDays = (t1 - t0) / 86400000;
  const labelFormat = spanDays > 400 ? { month: 'short', year: 'numeric' } : { day: 'numeric', month: 'short' };
  const labelCount = Math.max(2, Math.min(6, Math.floor(plotW / 90)));
  let lastLabel = '';
  for (let i = 0; i < labelCount; i++) {
    const t = t0 + ((t1 - t0) * i) / (labelCount - 1);
    // A week has fewer days than labels: show each date once
    const text = new Date(t).toLocaleDateString('sv-SE', labelFormat);
    if (text === lastLabel) continue;
    lastLabel = text;
    const label = svgEl('text', {
      x: pad.left + (plotW * i) / (labelCount - 1),
      y: height - 6,
      'text-anchor': i === 0 ? 'start' : i === labelCount - 1 ? 'end' : 'middle',
      class: 'tick'
    });
    label.textContent = text;
    svg.append(label);
  }

  const main = series[0].key;
  const linePath = key => points.map((p, i) => `${i ? 'L' : 'M'}${xs[i].toFixed(1)},${y(p[key]).toFixed(1)}`).join('');
  const mainPath = linePath(main);
  // The value fills down to the axis, the return to zero
  const floor = y(isReturn ? 0 : y0).toFixed(1);
  if (isReturn && y0 < 0) {
    const zy = Math.round(y(0)) + 0.5;
    svg.append(svgEl('line', { class: 'baseline', x1: pad.left, x2: width - pad.right, y1: zy, y2: zy }));
  }
  svg.append(svgEl('path', {
    d: `${mainPath}L${xs.at(-1).toFixed(1)},${floor}L${xs[0].toFixed(1)},${floor}Z`,
    fill: 'var(--series-1)',
    'fill-opacity': 0.08
  }));
  // Draw the reference line first, so the main line sits on top
  for (const s of [...series].reverse()) {
    svg.append(svgEl('path', { class: `line${s.dashed ? ' dashed' : ''}`, d: s.key === main ? mainPath : linePath(s.key), stroke: s.color }));
  }

  // Hover / keyboard layer
  const crosshair = svgEl('line', { class: 'crosshair', y1: pad.top, y2: pad.top + plotH, visibility: 'hidden' });
  const dots = series.map(s => svgEl('circle', { class: 'dot', r: 4, fill: s.color, visibility: 'hidden' }));
  const overlay = svgEl('rect', { class: 'overlay', x: pad.left, y: 0, width: plotW, height, tabindex: 0, 'aria-label': 'Flytta med piltangenterna för att se värden' });
  svg.append(crosshair, ...dots, overlay);
  container.append(svg);

  const tooltip = el('div', { class: 'tooltip', hidden: true });
  container.append(tooltip);
  let active = points.length - 1;

  const show = index => {
    active = Math.max(0, Math.min(points.length - 1, index));
    const p = points[active];
    const x = xs[active];
    crosshair.setAttribute('x1', x);
    crosshair.setAttribute('x2', x);
    crosshair.setAttribute('visibility', 'visible');
    series.forEach((s, i) => {
      dots[i].setAttribute('cx', x);
      dots[i].setAttribute('cy', y(p[s.key]));
      dots[i].setAttribute('visibility', 'visible');
    });
    const rows = isReturn
      ? series.map(s => el('div', { class: 'tt-row' }, el('i', { style: `background:${s.color}` }), el('strong', {}, pct(p[s.key])), el('span', {}, s.key === 'pct' ? `${s.label}, ${signedKr(p.gain)}` : s.label)))
      : series.map(s => el('div', { class: 'tt-row' }, el('i', { style: `background:${s.color}` }), el('strong', {}, kr(p[s.key])), el('span', {}, s.key === 'value' ? 'Värde' : s.label)));
    if (!isReturn) {
      const gain = p.value - p.invested;
      rows.push(el('div', { class: 'tt-row' }, el('i', {}), el('strong', { class: dirClass(gain) }, signedKr(gain)), el('span', {}, 'Orealiserat')));
    }
    tooltip.replaceChildren(el('div', { class: 'tt-date' }, formatDate(p.date)), ...rows);
    tooltip.hidden = false;
    const tipWidth = tooltip.offsetWidth;
    tooltip.style.left = `${x + 12 + tipWidth > width ? Math.max(0, x - 12 - tipWidth) : x + 12}px`;
  };
  const hide = () => {
    tooltip.hidden = true;
    crosshair.setAttribute('visibility', 'hidden');
    dots.forEach(d => d.setAttribute('visibility', 'hidden'));
  };
  const nearest = clientX => {
    const box = svg.getBoundingClientRect();
    const px = ((clientX - box.left) / box.width) * width;
    let best = 0;
    for (let i = 1; i < xs.length; i++) if (Math.abs(xs[i] - px) < Math.abs(xs[best] - px)) best = i;
    return best;
  };
  overlay.addEventListener('pointermove', e => show(nearest(e.clientX)));
  overlay.addEventListener('pointerdown', e => show(nearest(e.clientX)));
  overlay.addEventListener('pointerleave', hide);
  overlay.addEventListener('focus', () => show(active));
  overlay.addEventListener('blur', hide);
  overlay.addEventListener('keydown', e => {
    const step = e.shiftKey ? 10 : 1;
    if (e.key === 'ArrowLeft') { e.preventDefault(); show(active - step); }
    if (e.key === 'ArrowRight') { e.preventDefault(); show(active + step); }
  });
}

// The lines' names with what the chosen period gave, above the graph
function renderLegend(points, series) {
  const last = points.length > 1 ? points.at(-1) : null;
  const key = s => el('i', { class: s.dashed ? 'dashed' : '', style: `--line:${s.color}` });
  if (state.mode !== 'return') {
    $('legend').replaceChildren(...series.map(s => el('span', {}, key(s), s.label, last ? el('strong', { class: 'num' }, kr(last[s.key])) : null)));
    return;
  }
  // From the rounded percentages, so the difference adds up with what is shown
  const diff = last && isNum(last.bench) ? round(last.pct * 100, 1) - round(last.bench * 100, 1) : null;
  $('legend').replaceChildren(...series.map(s => el('span', { title: s.key === 'bench' ? benchmark().note : 'Alla innehav, även sålda. Köp, sälj och kontanter räknas bort.' },
    key(s), s.label,
    last ? el('strong', { class: `num ${s.key === 'pct' ? dirClass(last.pct * 100) : ''}` }, pct(last[s.key])) : null,
    last && s.key === 'pct' ? el('span', { class: `num ${dirClass(last.gain)}` }, signedKr(last.gain)) : null
  )), ...(diff == null ? [] : [el('span', { class: 'muted' }, Math.abs(diff) < 0.05 ? 'lika som index' : `${fmt(Math.abs(diff), 1)} procentenheter ${diff > 0 ? 'bättre' : 'sämre'}`)]));
}

function renderChartTable(points, series) {
  if (points.length < 2) {
    $('chart-table').replaceChildren(el('p', { class: 'muted' }, 'Ingen historik ännu.'));
    return;
  }
  // About 24 evenly spread rows, always including the first and the latest
  const step = Math.max(1, Math.ceil(points.length / 24));
  const rows = points.filter((_, i) => i % step === 0 || i === points.length - 1);
  const columns = state.mode === 'return'
    ? [...series.map(s => ({ label: s.label, cell: p => pct(p[s.key]) })), { label: 'I kronor', cell: p => signedKr(p.gain) }]
    : series.map(s => ({ label: s.key === 'value' ? 'Värde' : s.label, cell: p => kr(p[s.key]) }));
  $('chart-table').replaceChildren(el('div', { class: 'table-wrap' }, el('table', {},
    el('thead', {}, el('tr', {}, el('th', {}, 'Datum'), ...columns.map(c => el('th', {}, c.label)))),
    el('tbody', {}, rows.map(p => el('tr', {}, el('td', { class: 'num' }, p.date), ...columns.map(c => el('td', { class: 'num' }, c.cell(p))))))
  )));
}

// --- Top 10, for the same period as the graph ---

// Loaded prices that reach back before `start`, so there is a price from the start date itself;
// the range's own period if nothing longer is loaded
function topHistory(start, period) {
  const needs = historyNeeds();
  const longer = Object.keys(state.history)
    .filter(p => reachesBefore(p, start) && hasHistory(p, needs))
    .sort((a, b) => periodStart(b).localeCompare(periodStart(a)));
  if (longer.length) return state.history[longer[0]];
  return hasHistory(period, needs) ? state.history[period] : null;
}

// An instrument's price in kronor on a date (the latest close on or before it, or its first
// price if it started trading later), and now
function priceAt(id, h, date) {
  const points = priceSeries(id, h);
  if (!points.length) return null;
  const close = stepper(points)(date) ?? points[0][1];
  const currency = instrumentCurrency(id);
  if (currency === 'SEK') return close;
  const fxPoints = dated(h.fx[currency]);
  const rate = stepper(fxPoints)(date) ?? fxPoints[0]?.[1] ?? state.fx[currency]?.rate;
  return isNum(rate) ? close * rate : null;
}

// What you made on one instrument after `start`, and the money it was made on. The gain is its
// value now, less its value at the start and what you bought since, plus what you sold and got
// paid out since. The base is the value at the start plus what you bought since, so buying for
// 1 000 kr and selling for 1 100 kr is 100 kr and 10 %, however the price moved in between.
function gainSince(id, start, startPrice) {
  let qty = 0;
  let bought = 0;
  let received = 0;
  for (const t of historyTransactions()) {
    if (t.instrumentId !== id) continue;
    if (t.date <= start) {
      if (t.type === 'buy') qty += t.quantity;
      if (t.type === 'sell') qty = Math.max(0, qty - t.quantity);
    } else if (t.type === 'buy') bought += cashAmount(t);
    else received += cashAmount(t); // a sell or a dividend
  }
  const owned = qty > 1e-9;
  if (owned && !isNum(startPrice)) return null;
  const startValue = owned ? qty * startPrice : 0;
  const valueNow = state.valued.filter(p => p.instrumentId === id).reduce((sum, p) => sum + p.value, 0);
  return { gain: valueNow - startValue - bought + received, base: startValue + bought };
}

// One row per instrument you owned at some point in the range, sold ones included, with your
// gain in kronor and in percent of the money it was made on
function topRows() {
  const held = new Set(state.valued.filter(p => p.qty > 0).map(p => p.instrumentId));
  const row = (id, r) => (r && r.base > 0 ? { id, gain: r.gain, change: r.gain / r.base, held: held.has(id) } : null);
  const { start, period } = rangeInfo();
  const h = topHistory(start, period);
  if (!h) return null;
  return chartInstruments().map(id => row(id, gainSince(id, start, priceAt(id, h, start)))).filter(Boolean);
}

function renderTopControls() {
  document.querySelectorAll('#top-sort button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.sort === state.topSort)));
  $('top-no-funds').checked = state.topNoFunds;
}

function renderTop() {
  const container = $('top');
  if (!state.data.transactions.length) {
    container.replaceChildren(el('p', { class: 'muted' }, 'Inga affärer ännu.'));
    return;
  }
  const range = RANGES.find(r => r.key === state.range) || RANGES.find(r => r.key === '1y');
  $('top-title').replaceChildren('Topp 10 ', el('span', { class: 'muted' }, range.key === 'all' ? 'sedan start' : range.label.toLowerCase()));
  const rows = topRows();
  if (!rows) {
    container.replaceChildren(el('p', { class: 'muted' }, 'Hämtar kurser…'));
    const { period } = rangeInfo();
    const needs = historyNeeds();
    ensureHistory(period, needs.ids, needs.currencies).then(renderTop, () => {});
    return;
  }
  const byKr = state.topSort === 'kr';
  const key = byKr ? 'gain' : 'change';
  const shown = state.topNoFunds ? rows.filter(r => state.data.instruments[r.id]?.kind !== 'fund') : rows;
  const top = shown.filter(r => isNum(r[key])).sort((a, b) => b[key] - a[key]).slice(0, 10);
  if (!top.length) {
    container.replaceChildren(el('p', { class: 'muted' }, 'Inga kurser för perioden.'));
    return;
  }
  const { start } = rangeInfo();
  container.replaceChildren(
    el('p', { class: 'list-note' }, [
      'Samma period som grafen',
      `sedan ${formatDate(start)}`,
      'din avkastning, med dina köp och sälj',
      'även sålda innehav',
      state.topNoFunds ? 'utan fonder' : null
    ].filter(Boolean).join(' · ')),
    el('ol', { class: 'rank-list numbered' }, top.map(r => {
      const changeCell = el(byKr ? 'span' : 'strong', { class: `num ${dirClass(r.change * 100)}` }, pct(r.change));
      const gainCell = el(byKr ? 'strong' : 'span', { class: `num rank-kr ${dirClass(r.gain)}` }, isNum(r.gain) && Math.abs(r.gain) >= 0.5 ? signedKr(r.gain) : '–');
      return el('li', { class: 'rank-row' },
        el('span', { class: 'rank-name' }, instrumentName(r.id),
          el('span', { class: 'sub' }, [KIND_LABEL[state.data.instruments[r.id]?.kind], r.held ? null : 'såld'].filter(Boolean).join(' · '))),
        ...(byKr ? [gainCell, changeCell] : [changeCell, gainCell])
      );
    }))
  );
}

// --- Transaction dialog ---

const dialog = { type: 'buy', instrument: null, editing: null, fxTouched: false, openingTouched: false, prefilledPrice: '', searchSeq: 0, fxSeq: 0 };

function platformNames() {
  const used = [...state.data.transactions, ...state.data.cash].map(t => t.platform);
  return [...new Set([...DEFAULT_PLATFORMS, ...used].filter(Boolean))];
}

function openTxDialog({ type = 'buy', instrumentId = null, platform = '', tx = null } = {}) {
  $('tx-form').reset();
  dialog.editing = tx;
  dialog.fxTouched = !!tx;
  dialog.openingTouched = !!tx;
  dialog.prefilledPrice = '';
  $('tx-opening').checked = !!tx?.opening;
  $('tx-title').textContent = tx ? 'Ändra affär' : 'Ny affär';
  $('tx-delete').hidden = !tx;
  $('tx-error').textContent = '';
  $('tx-date').value = tx?.date || today();
  $('tx-platform').value = tx?.platform || platform || pref('platform', DEFAULT_PLATFORMS[0]);
  $('platform-list').replaceChildren(...platformNames().map(name => el('option', { value: name })));
  setTxType(tx?.type || type);

  if (tx) {
    $('tx-quantity').value = numInput(tx.quantity);
    $('tx-price').value = numInput(tx.price);
    $('tx-fx').value = numInput(tx.fxRate);
    $('tx-fee').value = tx.fee ? numInput(tx.fee) : '';
    $('tx-amount').value = numInput(tx.amount);
    $('tx-note').value = tx.note || '';
  }
  const id = tx?.instrumentId || instrumentId;
  setInstrument(id ? { ...state.data.instruments[id], id } : null, { prefill: !tx });

  $('tx-dialog').showModal();
  if (!dialog.instrument) $('instrument-search').focus();
  else if (!tx) (dialog.type === 'dividend' ? $('tx-amount') : $('tx-quantity')).focus();
}

function setTxType(type) {
  dialog.type = type;
  $('tx-form').dataset.txType = type;
  document.querySelectorAll('#tx-type button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.type === type)));
  updateHeldNote();
  updateTxSummary();
}

// New holdings start out as "starting position", since that is what you enter first; a buy of
// something you already have on that platform is most likely a new purchase
function updateOpeningDefault() {
  if (!dialog.openingTouched) {
    const meta = dialog.instrument;
    const platform = $('tx-platform').value.trim();
    $('tx-opening').checked = !meta?.id || !platform || heldQuantity(meta.id, platform) === 0;
  }
  const opening = dialog.type === 'buy' && $('tx-opening').checked;
  $('price-label').textContent = opening ? 'GAV' : 'Kurs';
  // Today's price is a good guess for a new trade, but never for your own GAV
  const priceInput = $('tx-price');
  if (dialog.prefilledPrice) {
    if (opening && priceInput.value === dialog.prefilledPrice) priceInput.value = '';
    else if (!opening && !priceInput.value) priceInput.value = dialog.prefilledPrice;
  }
}

function setInstrument(meta, { prefill = true } = {}) {
  dialog.instrument = meta;
  $('instrument-picked').hidden = !meta;
  $('instrument-search-wrap').hidden = !!meta;
  if (!meta) {
    if ($('tx-price').value === dialog.prefilledPrice) $('tx-price').value = '';
    dialog.prefilledPrice = '';
    $('instrument-search').value = '';
    $('instrument-results').replaceChildren();
    updateCurrencyFields('SEK');
    updateHeldNote();
    updateTxSummary();
    return;
  }
  $('picked-name').textContent = meta.name;
  $('picked-meta').textContent = [KIND_LABEL[meta.kind], meta.market, meta.currency].filter(Boolean).join(' · ');
  updateCurrencyFields(meta.currency || 'SEK');
  dialog.prefilledPrice = '';
  if (prefill && !$('tx-price').value && $('tx-date').value >= today()) {
    const q = meta.id ? quoteFor(meta.id) : null;
    const latest = q?.price ?? meta.price;
    if (isNum(latest)) $('tx-price').value = dialog.prefilledPrice = numInput(round(latest, 4));
  }
  updateHeldNote();
  updateTxSummary();
}

function updateCurrencyFields(currency) {
  $('price-currency').textContent = currency;
  $('fx-label').textContent = `SEK/${currency}`;
  $('fx-field').hidden = currency === 'SEK';
  if (currency !== 'SEK') prefillFx();
}

async function prefillFx() {
  const currency = dialog.instrument?.currency;
  if (!currency || currency === 'SEK' || dialog.fxTouched) return;
  const date = $('tx-date').value || today();
  const seq = ++dialog.fxSeq;
  let rate = null;
  try {
    if (date >= today()) {
      rate = state.fx[currency]?.rate ?? (await api(`/api/quotes?fx=${currency}`)).fx[currency]?.rate;
    } else {
      const data = await api(`/api/history?period=${periodCovering(daysBetween(date, today()))}&fx=${currency}`);
      const points = (data.fx[currency] || []).map(([ts, r]) => [tsToDate(ts), r]).sort(byDate);
      rate = stepper(points)(date) ?? points[0]?.[1];
    }
  } catch {
    // The field stays empty and the user fills it in
  }
  if (seq !== dialog.fxSeq || dialog.fxTouched || !isNum(rate)) return;
  $('tx-fx').value = numInput(round(rate, 4));
  updateTxSummary();
}

function heldQuantity(instrumentId, platform) {
  const others = state.data.transactions.filter(t => t.id !== dialog.editing?.id);
  const position = newPosition(instrumentId, platform);
  for (const t of sortedTransactions(others)) {
    if (t.instrumentId === instrumentId && t.platform === platform) applyTransaction(position, t, today());
  }
  return position.qty;
}

function updateHeldNote() {
  updateOpeningDefault();
  const note = $('held-note');
  note.replaceChildren();
  const meta = dialog.instrument;
  const platform = $('tx-platform').value.trim();
  if (!meta?.id || !platform || dialog.type === 'dividend') return;
  const held = heldQuantity(meta.id, platform);
  if (dialog.type === 'sell') {
    note.append(held > 0
      ? el('button', { type: 'button', class: 'btn small ghost', onclick: () => { $('tx-quantity').value = numInput(round(held, 6)); updateTxSummary(); } }, `Du äger ${quantity(held)} st här – sälj alla`)
      : `Du äger inga på ${platform}.`);
  } else if (held > 0) {
    note.append(`Du äger ${quantity(held)} st här sedan tidigare.`);
  }
}

function readTxForm() {
  return {
    quantity: parseNum($('tx-quantity').value),
    price: parseNum($('tx-price').value),
    fxRate: dialog.instrument?.currency && dialog.instrument.currency !== 'SEK' ? parseNum($('tx-fx').value) : 1,
    fee: $('tx-fee').value.trim() ? parseNum($('tx-fee').value) : 0,
    amount: parseNum($('tx-amount').value)
  };
}

function updateTxSummary() {
  const summary = $('tx-summary');
  const f = readTxForm();
  const meta = dialog.instrument;
  if (dialog.type === 'dividend' || !meta || !(f.quantity > 0) || !(f.price >= 0) || !(f.fxRate > 0)) {
    summary.textContent = '';
    return;
  }
  const gross = f.quantity * f.price * f.fxRate;
  if (dialog.type === 'buy') {
    summary.textContent = `Totalt ${kr(gross + (f.fee || 0), 2)}${f.fee ? ' inkl. courtage' : ''}`;
  } else {
    const proceeds = gross - (f.fee || 0);
    let text = `Du får ${kr(proceeds, 2)}`;
    const platform = $('tx-platform').value.trim();
    if (meta.id && platform) {
      const position = newPosition(meta.id, platform);
      const others = state.data.transactions.filter(t => t.id !== dialog.editing?.id && t.instrumentId === meta.id && t.platform === platform);
      for (const t of sortedTransactions(others)) applyTransaction(position, t, today());
      if (position.qty > 0) {
        const gain = proceeds - position.cost * (Math.min(f.quantity, position.qty) / position.qty);
        text += ` · vinst ${signedKr(gain)}`;
      }
    }
    summary.textContent = text;
  }
}

let searchTimer = null;

async function runSearch() {
  const query = $('instrument-search').value.trim();
  const seq = ++dialog.searchSeq;
  const owned = Object.entries(state.data.instruments)
    .map(([id, instrument]) => ({ ...instrument, id }))
    .filter(i => !query || i.name.toLowerCase().includes(query.toLowerCase()))
    .slice(0, 6);
  let results = [];
  let error = '';
  if (query.length >= 2) {
    try {
      results = (await api(`/api/search?q=${encodeURIComponent(query)}`)).results;
    } catch (err) {
      error = err.message;
    }
  }
  if (seq !== dialog.searchSeq) return;

  const ownedIds = new Set(owned.map(i => i.id));
  const items = [];
  const option = (meta, metaText, priceText) => el('li', {}, el('button', { type: 'button', role: 'option', onclick: () => setInstrument(meta) },
    el('span', {}, el('span', { class: 'r-name' }, meta.name), el('span', { class: 'r-meta' }, metaText)),
    priceText ? el('span', { class: 'r-price' }, priceText) : null
  ));

  if (owned.length) {
    items.push(el('li', { class: 'r-group' }, 'Dina innehav'));
    owned.forEach(i => items.push(option(i, [KIND_LABEL[i.kind], i.currency].filter(Boolean).join(' · '))));
  }
  const fresh = results.filter(r => !ownedIds.has(r.id));
  if (fresh.length) {
    items.push(el('li', { class: 'r-group' }, 'Från Avanza'));
    fresh.forEach(r => items.push(option(r, [KIND_LABEL[r.kind], r.market].filter(Boolean).join(' · '), isNum(r.price) ? `${price(r.price)} ${r.currency}` : '')));
  }
  if (error) items.push(el('li', { class: 'r-group' }, error));
  if (query.length >= 2) {
    items.push(el('li', {}, el('button', { type: 'button', onclick: () => setInstrument({ id: null, kind: 'manual', name: query, currency: 'SEK' }) },
      el('span', {}, el('span', { class: 'r-name' }, `+ Lägg till ”${query}” som eget innehav`),
        el('span', { class: 'r-meta' }, 'För sådant som inte finns på Avanza. Du uppdaterar kursen själv.'))
    )));
  }
  $('instrument-results').replaceChildren(...items);
}

function validateTx() {
  const f = readTxForm();
  const meta = dialog.instrument;
  const platform = $('tx-platform').value.trim();
  const date = $('tx-date').value;
  if (!meta) return 'Välj ett värdepapper.';
  if (!platform) return 'Ange plattform.';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return 'Ange datum.';
  if (dialog.type === 'dividend') {
    if (!(f.amount > 0)) return 'Ange beloppet du fick.';
    return null;
  }
  if (!(f.quantity > 0)) return 'Ange antal.';
  if (!(f.price >= 0)) return 'Ange kurs.';
  if (!(f.fxRate > 0)) return 'Ange växelkurs.';
  if (!(f.fee >= 0)) return 'Courtage måste vara ett tal.';
  if (dialog.type === 'sell') {
    const held = meta.id ? heldQuantity(meta.id, platform) : 0;
    if (f.quantity > held + 1e-6) return `Du äger bara ${quantity(held)} st på ${platform}.`;
  }
  return null;
}

async function saveTx(event) {
  event.preventDefault();
  const error = validateTx();
  $('tx-error').textContent = error || '';
  if (error) return;

  const f = readTxForm();
  const meta = { ...dialog.instrument };
  if (!meta.id) meta.id = `manual:${crypto.randomUUID()}`;
  const editing = dialog.editing;
  const tx = {
    id: editing?.id || crypto.randomUUID(),
    createdAt: editing?.createdAt || Date.now(),
    type: dialog.type,
    date: $('tx-date').value,
    instrumentId: meta.id,
    platform: $('tx-platform').value.trim(),
    note: $('tx-note').value.trim() || undefined,
    opening: dialog.type === 'buy' && $('tx-opening').checked ? true : undefined
  };
  if (tx.type === 'dividend') {
    tx.amount = f.amount;
  } else {
    Object.assign(tx, { quantity: f.quantity, price: f.price, fxRate: f.fxRate, fee: f.fee || 0 });
  }

  $('tx-save').disabled = true;
  try {
    await mutate(data => {
      if (!data.instruments[meta.id]) {
        data.instruments[meta.id] = { kind: meta.kind, name: meta.name, currency: meta.currency || 'SEK', ...(meta.market ? { market: meta.market } : {}) };
      }
      const instrument = data.instruments[meta.id];
      // An own holding gets its price from what you paid, until you set a new one
      if (instrument.kind === 'manual' && tx.type !== 'dividend' && !(instrument.prices || []).some(p => p.date >= tx.date)) {
        instrument.prices = [...(instrument.prices || []), { date: tx.date, price: tx.price }];
      }
      const index = data.transactions.findIndex(t => t.id === tx.id);
      if (index >= 0) data.transactions[index] = tx;
      else data.transactions.push(tx);
      removeUnusedInstruments(data);
    });
    savePref('platform', tx.platform);
    state.expanded.add(meta.id);
    $('tx-dialog').close();
  } catch (err) {
    $('tx-error').textContent = `Kunde inte spara: ${err.message}`;
  } finally {
    $('tx-save').disabled = false;
  }
}

function removeUnusedInstruments(data) {
  const used = new Set(data.transactions.map(t => t.instrumentId));
  Object.keys(data.instruments).forEach(id => { if (!used.has(id)) delete data.instruments[id]; });
}

async function deleteTx() {
  const tx = dialog.editing;
  if (!tx || !confirm(`Ta bort ${typeLabel(tx).toLowerCase()} av ${instrumentName(tx.instrumentId)} (${tx.date})?`)) return;
  try {
    await mutate(data => {
      data.transactions = data.transactions.filter(t => t.id !== tx.id);
      removeUnusedInstruments(data);
    });
    $('tx-dialog').close();
  } catch (err) {
    $('tx-error').textContent = `Kunde inte ta bort: ${err.message}`;
  }
}

// --- Banner, export & import ---

function showBanner(text, actionLabel, action) {
  $('banner-text').textContent = text;
  const button = $('banner-action');
  button.hidden = !actionLabel;
  button.textContent = actionLabel || '';
  button.onclick = action || null;
  $('banner').hidden = false;
}

function hideBanner() {
  $('banner').hidden = true;
}

function exportJson() {
  const blob = new Blob([JSON.stringify(state.data, null, 2)], { type: 'application/json' });
  const link = el('a', { href: URL.createObjectURL(blob), download: `portfolj-${today()}.json` });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

async function importJson(file) {
  try {
    const imported = JSON.parse(await file.text());
    if (!imported || typeof imported.instruments !== 'object' || !Array.isArray(imported.transactions)) {
      throw new Error('Filen ser inte ut som en export från den här sidan.');
    }
    if (!confirm(`Ersätta hela portföljen med filens ${imported.transactions.length} affärer?`)) return;
    await mutate(data => {
      data.instruments = imported.instruments;
      data.transactions = imported.transactions;
      data.cash = Array.isArray(imported.cash) ? imported.cash : [];
    });
  } catch (err) {
    showBanner(`Importen misslyckades: ${err.message}`);
  }
}

// --- Start ---

function wireEvents() {
  $('new-tx').addEventListener('click', () => openTxDialog());
  $('refresh').addEventListener('click', () => { state.details = {}; refreshQuotes(); state.history = {}; loadChart(); });
  $('mode').addEventListener('click', () => setMode(state.mode === 'return' ? 'actual' : 'return'));
  $('bench').addEventListener('change', e => { state.bench = e.target.value; savePref('bench', state.bench); renderChart(); });
  $('theme').addEventListener('click', toggleTheme);
  systemDark.addEventListener('change', renderTheme);
  renderTheme();
  [narrow, wide].forEach(m => m.addEventListener('change', () => { if (state.total) render(); }));
  $('cash-edit').addEventListener('click', () => { state.editingCash = !state.editingCash; state.addingCash = false; renderCash(true); });
  $('top-no-funds').addEventListener('change', e => {
    state.topNoFunds = e.target.checked;
    savePref('topNoFunds', e.target.checked ? '1' : '0');
    renderTop();
  });
  document.querySelectorAll('#top-sort button').forEach(b => b.addEventListener('click', () => {
    state.topSort = b.dataset.sort;
    savePref('topSort', b.dataset.sort);
    renderTopControls();
    renderTop();
  }));
  document.querySelectorAll('#nav [data-view]').forEach(b => b.addEventListener('click', () => { setView(b.dataset.view); scrollTo(0, 0); }));
  document.querySelectorAll('#list-tabs button').forEach(b => b.addEventListener('click', () => {
    state.tab = b.dataset.tab;
    document.querySelectorAll('#list-tabs button').forEach(t => t.setAttribute('aria-selected', String(t === b)));
    $('holdings').hidden = state.tab !== 'holdings';
    $('results').hidden = state.tab !== 'results';
    $('closed-toggle').style.visibility = state.tab === 'holdings' ? '' : 'hidden';
  }));
  $('show-closed').addEventListener('change', e => { state.showClosed = e.target.checked; render(); });
  $('export').addEventListener('click', exportJson);
  $('import').addEventListener('change', e => { if (e.target.files[0]) importJson(e.target.files[0]); e.target.value = ''; });

  // Dialog
  $('tx-form').addEventListener('submit', saveTx);
  $('tx-delete').addEventListener('click', deleteTx);
  document.querySelectorAll('[data-close]').forEach(b => b.addEventListener('click', () => $('tx-dialog').close()));
  document.querySelectorAll('#tx-type button').forEach(b => b.addEventListener('click', () => setTxType(b.dataset.type)));
  $('picked-change').addEventListener('click', () => { setInstrument(null); $('instrument-search').focus(); runSearch(); });
  $('instrument-search').addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(runSearch, 250); });
  $('instrument-search').addEventListener('focus', () => { if (!$('instrument-results').children.length) runSearch(); });
  $('instrument-search').addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      e.preventDefault();
      $('instrument-results').querySelector('button')?.click();
    }
  });
  $('tx-platform').addEventListener('input', () => { updateHeldNote(); updateTxSummary(); });
  $('tx-date').addEventListener('change', () => { if (!dialog.fxTouched) prefillFx(); });
  $('tx-fx').addEventListener('input', () => { dialog.fxTouched = true; });
  $('tx-opening').addEventListener('change', () => { dialog.openingTouched = true; updateOpeningDefault(); });
  ['tx-quantity', 'tx-price', 'tx-fx', 'tx-fee'].forEach(id => $(id).addEventListener('input', updateTxSummary));

  let resizeFrame = 0;
  new ResizeObserver(() => {
    cancelAnimationFrame(resizeFrame);
    resizeFrame = requestAnimationFrame(renderChart);
  }).observe($('chart'));

  setInterval(() => { if (document.visibilityState === 'visible') refreshQuotes(); }, QUOTE_REFRESH_MS);
  setInterval(() => { if (document.visibilityState === 'visible') { state.history = {}; loadChart(); } }, HISTORY_REFRESH_MS);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && Date.now() - state.quotesAt > QUOTE_REFRESH_MS) refreshQuotes();
  });
}

async function init() {
  wireEvents();
  renderRangeControls();
  renderTopControls();
  setView(state.view);
  try {
    const { data, version, email, montroseSyncedAt, tax } = await api('/api/portfolio');
    state.data = normalize(data);
    state.version = version;
    state.email = email || '';
    state.montroseSyncedAt = montroseSyncedAt || null;
    state.tax = tax || null;
  } catch (err) {
    $('status').textContent = '';
    if (err.status !== 401) showBanner(err.message, 'Försök igen', () => location.reload());
    return;
  }
  render();
  await refreshQuotes();
  await loadChart();
}

init();
