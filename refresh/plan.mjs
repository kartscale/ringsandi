#!/usr/bin/env node
// Step 1 of the refresh: works out which days to fetch and prints the
// exact connector calls to make, with the file each result is saved to.
//   node refresh/plan.mjs
import fs from "node:fs";
import path from "node:path";
import { RAW, readLive, loadShaping, todayIST, addDays, eachDate } from "./lib.mjs";

// Every run re-pulls the last 15 complete days from all three apps, so late
// changes (Meta revisions, visits logged late in Zoho, Shopify edits) are picked up.
const REFETCH_DAYS = 15;
const ZOHO_REFETCH_DAYS = 15;
const MAX_WINDOW_DAYS = 45;

const { settings, ordersQuery } = loadShaping();
const { HIST_END, PUNE_SPLIT_START, META_ACCOUNT, SALES_START } = settings;
const live = readLive();
// The window ends yesterday (India time): the dashboard shows complete days
// only. Runs once a day at 12:05am, right after the day it pulls has ended.
// ("today" below is the window's last day, i.e. yesterday.)
const today = process.argv[2] || addDays(todayIST(), -1);

let metaStart = addDays(today, -(REFETCH_DAYS - 1));
let zohoStart = addDays(today, -(ZOHO_REFETCH_DAYS - 1));
for (const d of eachDate(addDays(HIST_END, 1), today)) {
  const x = live.days[d];
  if ((!x || !x.meta) && d < metaStart) metaStart = d;
  if ((!x || !x.ops) && d < zohoStart) zohoStart = d;
}
for (const d of eachDate(PUNE_SPLIT_START, HIST_END)) {
  if ((!live.days[d] || !live.days[d].ops) && d < zohoStart) zohoStart = d;
}
// Shopify: start at the earliest day after history that has no website data yet,
// so a day missed by a failed run is filled in by the next one.
let webStart = metaStart;
for (const d of eachDate(addDays(HIST_END, 1), today)) {
  const x = live.days[d];
  if ((!x || !x.web) && d < webStart) webStart = d;
}
// Shopify orders (revenue): same idea, from SALES_START on.
let salesStart = metaStart;
for (const d of eachDate(SALES_START, today)) {
  const x = live.days[d];
  if ((!x || !x.sales) && d < salesStart) salesStart = d;
}
const floor = addDays(today, -MAX_WINDOW_DAYS);
metaStart = [metaStart, addDays(HIST_END, 1), floor].sort().pop();
webStart = [webStart, addDays(HIST_END, 1), floor].sort().pop();
salesStart = [salesStart, SALES_START, floor].sort().pop();
zohoStart = [zohoStart, PUNE_SPLIT_START, floor].sort().pop();

const cid = Array.from({ length: 20 }, () => "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"[Math.floor(Math.random() * 62)]).join("");
const common = {
  ad_account_id: META_ACCOUNT, time_range: JSON.stringify({ since: metaStart, until: today }), time_increment: "1",
  filtering: [{ field: "impressions", operator: "GREATER_THAN", value: ["0"] }], limit: 500,
  reporting_purpose: ["metric_lookup"], include_additional_context: false,
  client_conversation_id: cid, advertiser_job: "report_measure_or_look_up", scheduled_task_run: true,
};
const range = `between '${zohoStart}T00:00:00+05:30' and '${today}T23:59:59+05:30'`;
const calls = [
  { tool: "mcp__Meta_Ads__ads_get_ad_entities", save_as: "meta-adset", paged: true,
    input: { ...common, level: "adset", fields: ["name", "campaign_name", "amount_spent", "impressions", "reach", "link_click", "results", "3_second_video_plays"] } },
  { tool: "mcp__Meta_Ads__ads_get_ad_entities", save_as: "meta-ad", paged: true,
    input: { ...common, level: "ad", fields: ["name", "campaign_name", "adset_name", "amount_spent", "impressions", "reach", "link_click", "results",
      "video_play_actions", "video_p25_watched_actions", "video_p50_watched_actions", "video_p75_watched_actions",
      "video_p95_watched_actions", "video_p100_watched_actions", "video_avg_time_watched_actions", "post_engagement"] } },
  { tool: "mcp__Meta_Ads__ads_get_ad_entities", save_as: "meta-place", paged: true,
    input: { ...common, level: "adset", breakdowns: ["publisher_platform", "platform_position"],
      fields: ["name", "campaign_name", "amount_spent", "impressions", "reach", "link_click", "results", "3_second_video_plays", "video_thruplay_watched_actions"] } },
];
for (const m of [...new Set([metaStart.slice(0, 7), today.slice(0, 7)])]) {
  const start = `${m}-01`;
  let end = addDays(addDays(start, 32).slice(0, 7) + "-01", -1);
  if (end > today) end = today;
  calls.push({ tool: "mcp__Meta_Ads__ads_get_ad_entities", save_as: `meta-month-${m}`, paged: false,
    input: { ad_account_id: META_ACCOUNT, level: "ad_account", time_range: JSON.stringify({ since: start, until: end }),
      fields: ["reach", "impressions", "amount_spent", "cpm"], reporting_purpose: ["metric_lookup"], include_additional_context: false,
      client_conversation_id: cid, advertiser_job: "report_measure_or_look_up", scheduled_task_run: true } });
}
calls.push(
  { tool: "mcp__Zoho_CRM__executeCOQLQuery", save_as: "zoho-events", paged: "coql",
    input: { body: { select_query: `select Start_DateTime, ZBooking_Workspace, ZBooking_Visit_Type, Meeting_Status, Converted, ZBooking_Lead_Channel, Deal_Amount, Event_Title from Events where Start_DateTime ${range} limit 0, 2000` } } },
  { tool: "mcp__Zoho_CRM__executeCOQLQuery", save_as: "zoho-created", paged: "coql",
    input: { body: { select_query: `select Created_Time from Events where ((Created_Time ${range}) and ZBooking_Visit_Type = 'Appointment') limit 0, 2000` } } },
  { tool: "mcp__Zoho_CRM__executeCOQLQuery", save_as: "zoho-firsts", paged: "coql",
    input: { body: { select_query: `select SV_First_Date, SV_ORG_Workspace, SV_ORG_Visit_Type from Contacts where SV_First_Date ${range} limit 0, 2000` } } },
  { tool: "mcp__Shopify__run-analytics-query", save_as: "shopify", paged: false,
    input: { query: `FROM sessions SHOW online_store_visitors, sessions TIMESERIES day SINCE ${webStart} UNTIL ${today}` },
    // Used when run-analytics-query is not among the session's tools: the same
    // ShopifyQL through the Admin GraphQL tool. parseShopify reads either reply.
    fallback: { tool: "mcp__Shopify__graphql_query",
      input: { query: `{ shopifyqlQuery(query: "FROM sessions SHOW online_store_visitors, sessions TIMESERIES day SINCE ${webStart} UNTIL ${today}") { parseErrors tableData { columns { name dataType } rows } } }` } } },
  { tool: "mcp__Shopify__graphql_query", save_as: "shopify-orders", paged: "graphql",
    input: { query: ordersQuery(salesStart, today), variables: {} } },
);

fs.rmSync(RAW, { recursive: true, force: true });
fs.mkdirSync(RAW, { recursive: true });
const plan = { today, complete: true, metaStart, zohoStart, webStart, salesStart, calls };
fs.writeFileSync(path.join(RAW, "plan.json"), JSON.stringify(plan, null, 2));
console.log(JSON.stringify(plan, null, 2));
