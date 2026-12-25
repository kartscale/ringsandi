# Refresh runbook

This is what the scheduled task does once a day at 12:05am India time:

1. Fetch the last few days, through yesterday, from Meta, Zoho CRM and Shopify through Claude's connectors, and save each answer to `raw/`.
2. Fold them into `refresh/state/live.json`.
3. Rebuild the dashboard as one self-contained `index.html`, in the same shape as the original file, plus the split copy in `site/` for Cloudflare.
4. Push. GitHub Pages then serves the updated `index.html`.

Nobody who views the page needs access to any of the three apps.

## Steps

1. **Plan.** From the repository root run:

   ```
   node refresh/plan.mjs
   ```

   It works out the date window and writes `raw/plan.json`. The window ends **yesterday** (India time), so the dashboard shows complete days only: the run at 12:05am on 6 Dec covers through 5 Dec. (`plan.json` still calls the window's last day `today`, with `complete: true`.) It covers the last 15 days from Meta, Zoho and Shopify (so later changes, like Meta revisions or visits logged late in Zoho, are picked up), plus any earlier day that is missing. Shopify has its own start date (`webStart`), which goes back to the earliest day after 29 Nov that has no website visitors yet, so days missed by a failed run are filled in automatically. That file lists every connector call as `{tool, input, save_as, paged}`.

2. **Fetch.** Make each call in `plan.json` with the `input` exactly as given, and save every answer under `raw/`:

   | `paged` | What to do | Files |
   |---|---|---|
   | `true` (Meta) | If the answer has `pagination.next_cursor`, call again with the same input plus `"cursor": "<next_cursor>"`. Repeat until there is no cursor. | `<save_as>-p1.json`, `-p2.json`, … |
   | `"coql"` (Zoho) | If `info.more_records` is true, call again with the query's `limit 0, 2000` changed to `limit 2000, 2000`, then `4000, 2000`, and so on. | `<save_as>-p1.json`, `-p2.json`, … |
   | `false` | One call. | `<save_as>.json` |
   | `"graphql"` (Shopify orders) | If `data.orders.pageInfo.hasNextPage` is true, call again with the same `query` and `"variables": {"after": "<data.orders.pageInfo.endCursor>"}`. Repeat until it is false. | `<save_as>-p1.json`, `-p2.json`, … |

   How to save an answer:
   - If the tool says its output was saved to a file, copy that file to `raw/<name>.json` with `cp`. Do not retype it.
   - Otherwise, write the answer's text verbatim to `raw/<name>.json`. Keep it exactly as returned, with no summarising or reformatting.
   - If a call fails (for example the connector needs signing in again), write `{"error": "<message>"}` to its file and carry on. The other sources still update.


   **Fallback tool.** A call may carry a `fallback` with its own `tool` and `input`. Use it only when the main `tool` is not among the session's tools (search for it first; for Shopify, the `run-analytics-query` tool is often not offered). Make the fallback call with its input exactly as given and save its answer under the same `save_as` name. If the fallback also fails (for example Shopify asks to sign in again), save `{"error": "..."}` as usual. For Shopify the fallback runs the same ShopifyQL through `graphql_query`, and `ingest.mjs` reads its reply the same way. If its answer has non-empty `parseErrors`, treat that as a failure.

   Meta answers come back with `next_actions`. These are suggestions for analysis, so ignore them. This job only collects data.

3. **Ingest.**

   ```
   node refresh/ingest.mjs
   ```

   It prints `sources` (ok or error for each app), `shopify_orders` (orders counted, skipped as cancelled/test, `no_value` = orders without `_total_payment_amount` that fell back to the order total, `no_store` = orders with an unknown store location that were counted as Virtual) and a summary for each day in the window: Meta spend, Meta appointments, visits per store, website visitors and Shopify revenue per store. A source that failed keeps its previous days. Any day after the window's last day is removed from `live.json`. The script exits with an error only if all three failed.

4. **Sanity check.** Before publishing, check the summary for these problems:
   - Spend of 0 on a past day, which usually means the Meta pages are incomplete.
   - Every store at 0 visits on a past weekday.

   Every day in the window is complete, so a 0 on any day is worth a second look.

   If something looks wrong, refetch that source once. If it still looks wrong, publish anyway and say so in the report.

5. **Build and publish.**

   ```
   node refresh/render.mjs
   git add index.html site cf refresh/state/live.json
   git commit -m "Data refresh <date> <HH:MM> IST"
   git push
   ```

   `render.mjs` prints the date the data runs through and the file sizes. `index.html` should be about 18–22 MB.

   It also writes `cf/`: one copy of the dashboard per role (`refresh/roles.json`) for Cloudflare Pages, described in CLOUDFLARE_SETUP.md. Commit it with the rest.

   Never commit `raw/`; it is git-ignored. Pages updates within a minute or two.

6. **Report.** Send one short message covering:
   - the date window
   - which sources updated and which failed, and why (for example "Shopify needs reconnecting in Claude's connector settings")
   - yesterday's Meta spend, Meta appointments and total store visits

## Notes

- **Complete days only.** Since the switch to a daily 12:05am run, `live.json` ends on yesterday and nothing is partial; the "Today (so far)" filter was removed. (Older note:) `render.mjs` keeps `date_max` on the last complete day (yesterday), so Yesterday, Last 7/30 days, campaign status, creative fatigue, alerts, findings and goal pacing only use complete days. `latest_day` is the newest day including today; the **Today (so far)** filter, Month to date, Year to date, Lifetime and Custom ranges run through it.
- **Updated / next update line.** The page shows "Updated X ago | Next update in Y" under the date range, from `updated_at` (the time `ingest.mjs` ran). The next update is the next 12:05am India time. If the schedule changes, change `UPDATE_EVERY_MIN` in `refresh/template/dashboard.html` to match.

- **Revenue.** From 30 Nov 2026 (`SALES_START` in `refresh/live.js`) revenue, and so AOV and ROAS, comes from Shopify orders: the sum of each order's line-item `_total_payment_amount` (the full order value; the order total in Shopify is only the advance), credited to the store in the order's `store_location` attribute, on the order's creation date in India time. Cancelled and test orders are left out. Conversions are still counted from Zoho. Days before 30 Nov keep the Zoho deal amount. Store locations are mapped in `SHOPIFY_LOCATIONS` in `refresh/live.js`; the Online Store counts as Virtual. If `no_store` is above 0 in the summary, a new Shopify location needs adding there.

- The data shaping lives in `refresh/live.js`, the same code the Claude artifact version runs, so both show the same numbers.
- `refresh/template/history.json` holds everything up to 29 Nov 2026 and does not change. `refresh/template/dashboard.html` is the page itself, with a placeholder where the data goes. `refresh/state/live.json` holds everything after 29 Nov, plus the Pune store split from 21 Nov.
- To change the page itself (layout, PINs, tabs), edit `refresh/template/dashboard.html`. Editing `index.html` is pointless because it is overwritten every morning.
- **Appointments Scheduled** (Zoho meetings of type Appointment, by start date) leaves out meetings with status `Cancelled` and meetings whose title contains "test" (any case). A test appointment is also left out of visits. Days up to 29 Nov 2026 in `history.json` (and Mumbai stores before then) keep their original numbers.
- **Appointments Booked** (appointments by the day they were created in Zoho) is frozen once a complete day has a value: re-pulling a day updates visits, Appointments Scheduled and the rest, but never changes that day's Appointments Booked. Today's count is marked `appts_partial` and replaced on every run until the day is over; the daily 12:05am run sets the final value. To reset a day on purpose, delete its `appts` in `refresh/state/live.json`.
- Meta appointments count only the booking conversion. Awareness ad sets, which report ThruPlays as their "result", count as 0.
- To change stores, campaign exclusions or region rules, edit `refresh/live.js` and the `classify` block in `refresh/template/history.json`.
