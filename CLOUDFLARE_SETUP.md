# Hosting the Rings & I dashboard on Cloudflare (Worker plus Access)

The nightly refresh keeps pulling Meta, Zoho CRM and Shopify and pushing to this repo, as today. A Cloudflare Worker publishes the `cf/` folder from the repo. Cloudflare Access signs people in, and the Worker (`worker/index.js`) sends each person to the dashboard their email is assigned in the ROLE_MAP secret. The existing `index.html` (GitHub Pages) and `site/` are untouched and keep working until you switch over.

## What is in cf/

| Path | What it is | Who should get in |
| --- | --- | --- |
| `/` | Sends the person to their dashboard (a short list if they have several roles) | Everyone on any role |
| `/shared/` | Creative, placement and ad set data (no revenue) | Everyone on any role |
| `/admin/` | Every tab, revenue included | Admin |
| `/marketing/` | Every tab except Finance; revenue removed from the data | Marketing |
| `/content-executive/` | Goal, Meta, Daily, Findings, Reports; revenue removed; spend and counts masked on screen | Content Executive |
| `/content-manager/` | Overview, Goal, Meta, Daily, Findings, Reports; revenue removed; spend and counts masked on screen (creative spend shown) | Content Manager |
| `/finance/` | Finance and Reports, revenue included | Finance |

There is no PIN screen in these copies: each folder opens straight on its role. Roles and tabs are set in `refresh/roles.json`; people are set in Cloudflare (Access policy and the ROLE_MAP secret), never in the repo. Admin can open every role's address.

## Part 1. Worker project (about 10 minutes)

Cloudflare now publishes sites like this as a Worker with static files; `wrangler.jsonc` in the repo tells it to publish the `cf/` folder.

1. dash.cloudflare.com, sign up or sign in. Turn on two-factor login.
2. Workers & Pages, Create application, From Git repository. Pick kartscale/ringsandi.
3. Project name: `ringsandi` (must match the name in wrangler.jsonc). Build command: empty. Deploy command: `npx wrangler deploy`. Root directory: `/`.
4. Save and Deploy. You get ringsandi.<your-subdomain>.workers.dev, and every push to main redeploys it. Don't share it: it is open until Part 3.

## Part 2. Sign-in (Cloudflare Access)

1. Zero Trust (first time: pick a team name and the free plan, up to 50 users). The team name used in wrangler.jsonc is `ringsandi` (`https://ringsandi.cloudflareaccess.com`); if yours differs, change TEAM_DOMAIN there.
2. Zero Trust, Integrations, Identity providers: make sure **One-time PIN** is there. It emails a code to any address, Gmail included.
3. Zero Trust, Access controls, Policies, Add a policy: name **Dashboard users**, Action Allow, Include **Everyone**. Save. Anyone can then prove their email with a code, but only people on the role list (Part 3) see a dashboard; everyone else gets "No dashboard assigned". (Each person who signs in uses one of the 50 free seats; Zero Trust, Settings can remove inactive users from seats.)
4. Workers & Pages, ringsandi, Domains, Production row, Enable Access (Edit Worker access): Scope **All traffic**, Authentication policy **Dashboard users**. Save.
5. Turn the Preview row off (also set in wrangler.jsonc).

## Part 3. Who gets which dashboard

**Day to day: the Manage access page.** In the Admin dashboard, click **Manage access** at the bottom of the sidebar (or open `/manage/`). Add an email, tick a dashboard, press **Save changes**. It applies straight away. Only admins can open the page. The list is stored in the Worker's AccessStore (a Durable Object in Cloudflare), never in this repo.

**Backup: the ROLE_MAP secret.** People listed in the Worker's `ROLE_MAP` secret (Settings, Variables and Secrets, type Secret) always get their roles, and the Manage access page can't remove them. Keep at least one admin there so nobody can be locked out. Format: `email = role; email = role + role`. Roles: admin, marketing, content-executive, content-manager, finance.

Test in a private window: each person lands on their own dashboard; another role's address shows "Not your dashboard"; a signed-in email with no role sees "No dashboard assigned".

## Part 3b. Your own subdomain (optional)

Worker, Settings, Domains & Routes, Add, Custom domain (for example dash.yourdomain.com), then add the same hostname to the Access application. The routing works the same there.

## Part 4. Switch over (only when Parts 2 and 3 work)

1. Share the dashboard address with the team.
2. Make the repo private (GitHub, Settings, General) and turn GitHub Pages off (Settings, Pages, Source: None). The nightly refresh and Cloudflare keep working with a private repo.
3. Change nothing else: the root `index.html` and `site/` can be retired later.

## Limits to know

1. Revenue is removed from the Marketing and both Content data files, so those browsers never receive it.
2. For the Content roles, spend, visits, appointments and customers are masked on screen as today, but the data stays in their file, because the ratios they do see (CPM, Cost of First Visit, Win Rate) are worked out from them. A technical user could read those numbers in the browser.
3. Anyone who can read the GitHub repo can read all data. Keep repo access to one or two people.
4. Anyone allowed into a dashboard can screenshot or copy what it shows.
