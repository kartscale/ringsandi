#!/usr/bin/env node
// Step 4 of the refresh: builds the dashboard HTML from the frozen
// history (refresh/template/history.json) plus the refreshed days
// (refresh/state/live.json).
//   index.html  one self-contained file, the same shape as the original
//   site/       the same page with its data split into data_*.js files
//               (each under Cloudflare Pages' 25 MB limit)
//   node refresh/render.mjs
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { ROOT, LIVE, HISTORY, readLive, loadShaping } from "./lib.mjs";
import { buildRoles } from "./roles.mjs";

const R = loadShaping();
const hist = JSON.parse(fs.readFileSync(HISTORY, "utf8"));
const live = readLive();
const D = R.buildData(hist, live.days || {}, live.months || {});

// Today's data is partial. Everything that assumes complete days (Yesterday,
// Last 7/30 days, campaign status, creative fatigue, alerts, goal pacing) keeps
// using date_max = the last complete day; the "Today" filter and the ranges
// that run to the latest data (Month to date, Year to date, Lifetime) use
// latest_day.
{
  const m = D.meta;
  const lastComplete = live.status && live.status.lastComplete;
  m.latest_day = m.date_max;
  if (lastComplete && m.date_max > lastComplete) {
    for (const k of ["date_max", "generated", "meta_data_through", "ops_data_through", "appt_data_through"])
      if (m[k] && m[k] > lastComplete) m[k] = lastComplete;
  }
  m.today_partial = m.latest_day > m.date_max ? m.latest_day : null;
  m.updated_at = (live.status && live.status.updatedAt) || null;
}

// Monthly blended reach / CPM: keep history's months, add the refreshed ones.
D.meta.blended_month_history = Object.assign({}, D.meta.blended_month_history || {});
for (const [m, v] of Object.entries(live.months || {})) D.meta.blended_month_history[m] = v;

// Same key order as the original file; classify is only used by the build.
const ORDER = ["meta", "stores", "daily_spend", "virtual_daily", "daily_ops", "daily_website", "daily_appointments_total",
  "campaign_daily", "adset_daily", "creative_meta", "creative_daily", "access_roles", "placement_daily"];
const out = {};
for (const k of ORDER) if (k in D) out[k] = D[k];
for (const k of Object.keys(D)) if (!(k in out) && k !== "classify") out[k] = D[k];

const json = (v) => JSON.stringify(v).replace(/<\//g, "<\\/");
const template = fs.readFileSync(path.join(ROOT, "refresh", "template", "dashboard.html"), "utf8");
const MARK = "const DATA = /*__DATA__*/null;";
if (!template.includes(MARK)) throw new Error("data placeholder missing from the template");

// 1. index.html: everything in one file
fs.writeFileSync(path.join(ROOT, "index.html"), template.replace(MARK, () => "const DATA = " + json(out) + ";"));

// 2. site/: data split into separate files
const SPLIT = ["creative_daily", "placement_daily", "adset_daily"];
const core = Object.fromEntries(Object.entries(out).filter(([k]) => !SPLIT.includes(k)));
const files = [["data_core.js", "const DATA = " + json(core) + ";\n"]];
for (const k of SPLIT) files.push([`data_${k}.js`, `DATA.${k} = ` + json(out[k]) + ";\n"]);
const site = path.join(ROOT, "site");
fs.mkdirSync(site, { recursive: true });
const tags = [];
for (const [name, body] of files) {
  fs.writeFileSync(path.join(site, name), body);
  const v = crypto.createHash("sha1").update(body).digest("hex").slice(0, 10);
  tags.push(`<script src="${name}?v=${v}"></script>`);
}
const i = template.indexOf(MARK);
const open = template.lastIndexOf("<script>", i);
let page = template.slice(0, open) + tags.join("\n") + "\n" + template.slice(open);
page = page.replace(MARK, "/* DATA is loaded from data_*.js before this script */");
fs.writeFileSync(path.join(site, "index.html"), page);

// 3. cf/: one copy per role for Cloudflare Pages (see refresh/roles.mjs)
const roles = buildRoles(out, template, ROOT);

const mb = (f) => (fs.statSync(path.join(ROOT, f)).size / 1048576).toFixed(1) + " MB";
console.log(JSON.stringify({
  data_through: { complete_days: out.meta.date_max, latest_day: out.meta.latest_day, updated_at: out.meta.updated_at },
  index_html: mb("index.html"),
  site: Object.fromEntries(files.map(([n]) => [n, mb("site/" + n)])),
  cf_roles: roles,
}, null, 1));
