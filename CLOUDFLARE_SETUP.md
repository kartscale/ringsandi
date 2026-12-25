# Hosting the Rings & I dashboard on Cloudflare (Worker plus Access)

The nightly refresh keeps pulling Meta, Zoho CRM and Shopify and pushing to this repo, as today. A Cloudflare Worker publishes the `cf/` folder from the repo, and Cloudflare Access decides who can open which role's dashboard. The existing `index.html` (GitHub Pages) and `site/` are untouched and keep working until you switch over.

## What is in cf/

| Path | What it is | Who should get in |
| --- | --- | --- |
| `/` | A page with a link to each role's dashboard (no data) | Everyone on any role |
| `/shared/` | Creative, placement and ad set data (no revenue) | Everyone on any role |
| `/admin/` | Every tab, revenue included | Admin |
| `/marketing/` | Every tab except Finance; revenue removed from the data | Marketing |
| `/content-executive/` | Goal, Meta, Daily, Findings, Reports; revenue removed; spend and counts masked on screen | Content Executive |
| `/content-manager/` | Overview, Goal, Meta, Daily, Findings, Reports; revenue removed; spend and counts masked on screen (creative spend shown) | Content Manager |
| `/finance/` | Finance and Reports, revenue included | Finance |

There is no PIN screen in these copies: each folder opens straight on its role. Roles and tabs are set in `refresh/roles.json`; people are set in Cloudflare Access, never in the repo.

## Part 1. Worker project (about 10 minutes)

Cloudflare now publishes sites like this as a Worker with static files; `wrangler.jsonc` in the repo tells it to publish the `cf/` folder.

1. dash.cloudflare.com, sign up or sign in. Turn on two-factor login.
2. Workers & Pages, Create application, From Git repository. Pick kartscale/ringsandi.
3. Project name: `ringsandi` (must match the name in wrangler.jsonc). Build command: empty. Deploy command: `npx wrangler deploy`. Root directory: `/`.
4. Save and Deploy. You get ringsandi.<your-subdomain>.workers.dev, and every push to main redeploys it. Don't share it: it is open until Part 3.

## Part 2. Your subdomain

1. Worker, Settings, Domains & Routes, Add, Custom domain, for example dash.yourdomain.com.
2. If the domain's DNS is on Cloudflare, accept the record. Otherwise add the CNAME it shows (name: dash, target: ringsandi.<your-subdomain>.workers.dev) at your DNS provider and wait until it shows Active.

## Part 3. Cloudflare Access (who sees what)

1. Zero Trust (first time: pick a team name and the free plan, up to 50 users).
2. Settings, Authentication: make sure **One-time PIN** is on. It emails a code to any address, Gmail included, so anyone you list can sign in without an account. Optionally add Google or Microsoft as login methods too.
3. Access, Applications, Add an application, Self-hosted. Create these six applications. In each, add both hostnames (dash.yourdomain.com and ringsandi.<your-subdomain>.workers.dev) with the path shown (a path covers everything under it), session duration 24 hours, and one Allow policy listing the emails:

| Application | Path | Allow these emails |
| --- | --- | --- |
| Dashboard (everyone) | (no path: whole site) | Every person on any role |
| Dashboard - Admin | `admin` | Admin |
| Dashboard - Marketing | `marketing` | Marketing |
| Dashboard - Content Executive | `content-executive` | Content Executive |
| Dashboard - Content Manager | `content-manager` | Content Manager |
| Dashboard - Finance | `finance` | Finance |

   Access applies the most specific path, so a role folder only lets in its own list, while `/` and `/shared/` let in everyone. To give one person two roles, put their email in both lists.
4. Preview URLs are turned off in wrangler.jsonc, so only the addresses above exist.
5. Test in a private window: an Admin email opens `/admin/`; a Marketing email opens `/marketing/` and is refused at `/admin/` and `/finance/`; an email on no list is refused everywhere.

To add or remove someone later, edit the email lists in Zero Trust. Nothing in the repo changes.

## Part 4. Switch over (only when Part 3 works)

1. Share dash.yourdomain.com with the team.
2. Make the repo private (GitHub, Settings, General) and turn GitHub Pages off (Settings, Pages, Source: None). The nightly refresh and Cloudflare keep working with a private repo.
3. Change nothing else: the root `index.html` and `site/` can be retired later.

## Limits to know

1. Revenue is removed from the Marketing and both Content data files, so those browsers never receive it.
2. For the Content roles, spend, visits, appointments and customers are masked on screen as today, but the data stays in their file, because the ratios they do see (CPM, Cost of First Visit, Win Rate) are worked out from them. A technical user could read those numbers in the browser.
3. Anyone who can read the GitHub repo can read all data. Keep repo access to one or two people.
4. Anyone allowed into a dashboard can screenshot or copy what it shows.
