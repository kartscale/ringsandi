#!/usr/bin/env node
// Step 3 of the refresh: reads the saved connector results in raw/,
// shapes them with the dashboard's own code and updates refresh/state/live.json.
// A source whose results are missing or unreadable keeps its previous days.
//   node refresh/ingest.mjs
import fs from "node:fs";
import path from "node:path";
import { RAW, LIVE, HISTORY, readLive, readRaw, rawFiles, loadShaping, eachDate, addDays } from "./lib.mjs";

const R = loadShaping();
const plan = JSON.parse(fs.readFileSync(path.join(RAW, "plan.json"), "utf8"));
const { today, metaStart, zohoStart } = plan;
// plan.complete: the window ends on a finished day (yesterday), so nothing is partial.
const lastComplete = plan.complete ? today : addDays(today, -1);
const webStart = plan.webStart || metaStart;
const live = readLive();
live.days = live.days || {};
live.months = live.months || {};
const now = new Date().toISOString();
const sources = {};
const changed = {};
const day = (d) => (changed[d] ||= { ...(live.days[d] || {}), date: d, updated_at: now });

function metaRows(prefix) {
  const files = rawFiles(prefix + "-p");
  if (!files.length) throw new Error(`no ${prefix} results saved`);
  let rows = [];
  for (const f of files) {
    const v = readRaw(f);
    if (v && v.error) throw new Error(`${path.basename(f)}: ${JSON.stringify(v.error).slice(0, 200)}`);
    let ents = v && v.ad_entities;
    if (typeof ents === "string") ents = JSON.parse(ents);
    if (!Array.isArray(ents)) throw new Error(`${path.basename(f)} has no ad_entities`);
    rows = rows.concat(ents);
  }
  return rows;
}
function coqlRows(prefix) {
  const files = rawFiles(prefix + "-p");
  if (!files.length) throw new Error(`no ${prefix} results saved`);
  let rows = [];
  for (const f of files) {
    const v = readRaw(f);
    const inner = v && v.data && v.data.data !== undefined ? v.data : v;
    if (inner && Array.isArray(inner.data)) rows = rows.concat(inner.data);
    else if (!(inner && inner.data && /Empty response|204/.test(JSON.stringify(inner.data)))) {
      if (!(v && v.data && v.data.message && /204/.test(v.data.message))) throw new Error(`${path.basename(f)} has no rows`);
    }
  }
  return rows;
}

// --- Meta ---
try {
  const raw = { adsets: metaRows("meta-adset"), ads: metaRows("meta-ad"), places: metaRows("meta-place"), months: {} };
  if (!raw.adsets.length) throw new Error("Meta returned no ad sets for the window");
  const hist = JSON.parse(fs.readFileSync(HISTORY, "utf8"));
  const days = R.shapeMeta(raw, JSON.parse(JSON.stringify(hist.classify)));
  for (const d of eachDate(metaStart, today)) day(d).meta = days[d] || { adset: [], creative: [], placement: [], excluded: 0 };
  for (const f of rawFiles("meta-month-")) {
    const m = path.basename(f).match(/meta-month-(\d{4}-\d{2})/)[1];
    const v = readRaw(f);
    let ents = v.ad_entities;
    if (typeof ents === "string") ents = JSON.parse(ents);
    const a = (ents || [])[0] || {};
    const n = (x) => (x && typeof x === "object" ? parseFloat(x.value) || 0 : parseFloat(x) || 0);
    const start = `${m}-01`;
    const monthEnd = addDays(addDays(start, 32).slice(0, 7) + "-01", -1);
    live.months[m] = { period_start: start, period_end: monthEnd < today ? monthEnd : today, reach: n(a.reach), impressions: n(a.impressions),
      spend: n(a.amount_spent), cpm: n(a.cpm), campaigns: null };
  }
  sources.meta = { ok: true };
} catch (e) { sources.meta = { ok: false, error: e.message }; }

// --- Zoho ---
try {
  const raw = { events: coqlRows("zoho-events"), created: coqlRows("zoho-created"), firsts: coqlRows("zoho-firsts") };
  if (!raw.events.length) throw new Error("Zoho returned no meetings for the window");
  const days = R.shapeZoho(raw, zohoStart, today);
  // Appointments Booked is frozen once a complete day has it: later re-pulls
  // update the other Zoho numbers but never change a day's booked count.
  // Today's count is still growing, so it is marked partial and replaced on
  // every run until the day is over.
  for (const d of Object.keys(days)) {
    const x = day(d);
    x.ops = days[d].ops;
    if (typeof x.appts !== "number" || x.appts_partial) {
      x.appts = days[d].appts;
      if (d > lastComplete) x.appts_partial = true; else delete x.appts_partial;
    }
  }
  sources.zoho = { ok: true };
} catch (e) { sources.zoho = { ok: false, error: e.message }; }

// --- Shopify ---
try {
  const files = rawFiles("shopify");
  if (!files.length) throw new Error("no shopify result saved");
  const parts = files.map((f) => { try { return readRaw(f); } catch { return fs.readFileSync(f, "utf8"); } });
  const web = R.parseShopify(parts, webStart, today);
  for (const d of Object.keys(web)) day(d).web = web[d];
  sources.shopify = { ok: true };
} catch (e) { sources.shopify = { ok: false, error: e.message }; }

// --- Shopify orders (revenue from SALES_START) ---
let salesStats = null;
try {
  if (!plan.salesStart) throw new Error("plan has no salesStart");
  const files = rawFiles("shopify-orders-p");
  if (!files.length) throw new Error("no shopify-orders result saved");
  const parts = files.map((f) => {
    const v = readRaw(f);
    if (v && v.error) throw new Error(`${path.basename(f)}: ${JSON.stringify(v.error).slice(0, 200)}`);
    return v;
  });
  const { days, stats } = R.shapeShopifyOrders(parts, plan.salesStart, today);
  if (!stats.orders && !stats.skipped && parts.every((p) => !(p && p.data && p.data.orders))) throw new Error("Shopify orders reply unreadable");
  for (const d of Object.keys(days)) day(d).sales = days[d];
  salesStats = stats;
} catch (e) {
  const prev = sources.shopify && sources.shopify.ok ? "" : (sources.shopify.error + "; ");
  sources.shopify = { ok: false, error: prev + "orders: " + e.message };
}

Object.assign(live.days, changed);
// Drop anything after today (India time).
for (const d of Object.keys(live.days)) if (d > today) delete live.days[d];
// lastComplete: the newest finished day. Everything after it is partial.
live.status = { updatedAt: now, today, lastComplete, sources };
fs.writeFileSync(LIVE, JSON.stringify(live));

// A short summary to check against Ads Manager / Zoho before publishing.
const summary = {};
for (const d of Object.keys(changed).sort()) {
  const x = live.days[d];
  summary[d] = {
    meta_spend: x.meta ? Math.round(x.meta.adset.reduce((a, r) => a + r.spend, 0)) : null,
    meta_appointments: x.meta ? x.meta.adset.reduce((a, r) => a + r.meta_appointments, 0) : null,
    visits: x.ops ? Object.fromEntries(x.ops.map((r) => [r.store, r.total_visits])) : null,
    website_visitors: x.web ? x.web.visitors : null,
    shopify_revenue: x.sales ? Object.fromEntries(Object.entries(x.sales.stores).map(([k, v]) => [k, Math.round(v.revenue)])) : null,
  };
}
console.log(JSON.stringify({ sources, shopify_orders: salesStats, summary }, null, 1));
if (!Object.values(sources).some((s) => s.ok)) process.exit(1);
