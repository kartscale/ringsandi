# Hosting the Rings & I dashboard on Cloudflare (Pages plus Access)

What you get: the dashboard lives at a subdomain such as growth.yourdomain.com. Cloudflare Access asks for an email, sends a one time code, and only emails on your list are let in. Nobody else receives any of the page or data.

The folder `site/` in this repo is what gets deployed. It is rebuilt by the daily refresh (index.html plus data_*.js files, kept under Cloudflare's 25 MB per file limit).

## Part 1. Accounts and repo (about 10 minutes)

1. Go to dash.cloudflare.com and sign up (free plan is enough). Verify your email.
2. In GitHub, open the repo kartscale/ringsandi, Settings, General, and make it Private. Then Settings, Pages: make sure GitHub Pages is turned OFF (Source: None). If it was on, the dashboard data was public until now.
3. Commit and push the new `site/` folder and `CLOUDFLARE_SETUP.md` using GitHub Desktop, as you do today.

## Part 2. Create the Pages project (about 10 minutes)

1. Cloudflare dashboard, Workers & Pages, Create, Pages, Connect to Git. Authorize GitHub and pick kartscale/ringsandi (grant access to that repo only).
2. Project name: rings-and-i-dashboard.
3. Build settings: Framework preset None. Build command: leave empty. Build output directory: site
4. Save and Deploy. When it finishes you get a URL like rings-and-i-dashboard.pages.dev. Do not share it yet, it is open until Part 4.

## Part 3. Put it on your subdomain

1. In the Pages project open Custom domains, Set up a custom domain, and type the subdomain (for example growth.yourdomain.com).
2. If your domain's DNS is on Cloudflare, accept the record it proposes. If DNS is elsewhere, Cloudflare shows a CNAME record (name: growth, target: rings-and-i-dashboard.pages.dev). Add that at your DNS provider, then wait a few minutes until Cloudflare shows Active.

## Part 4. Lock it with Cloudflare Access (the real security)

1. Cloudflare dashboard, Zero Trust (first time it asks you to pick a team name and the free plan).
2. Settings, Authentication: confirm One-time PIN is listed as a login method.
3. Access, Applications, Add an application, Self-hosted.
4. Application name: Rings and I dashboard. Session duration: 24 hours (or 1 week if you prefer).
5. Add two public hostnames: your subdomain (growth.yourdomain.com) and rings-and-i-dashboard.pages.dev. Protecting the pages.dev address too is important, otherwise it stays open.
6. Add a policy: name Team, action Allow, rule Emails, then list each person's email address.
7. Save. Open the subdomain in a private window: you should see the Cloudflare login, enter an allowed email, receive the code, and the dashboard's own PIN screen appears.
8. Test with an email that is not on the list: it must be refused.
9. Also in Pages project, Settings, Access policy, turn on "Enable access policy" for preview deployments so preview URLs are also protected.

## Daily routine

Run the daily refresh as today. It rebuilds index.html and site/. Commit and push with GitHub Desktop and Cloudflare publishes within a minute or two.

## Important limits to know

1. Cloudflare Access controls who can open the site. The five PIN roles (admin, marketing, Meta only, creative only, finance) still work inside the page, but the masking of money figures happens in the browser. A technically skilled person with a PIN for a masked role could still read the underlying numbers. So add only people you trust to the allowed email list, and give masked PINs only to those people.
2. To make role masking truly server side, the data would have to be rebuilt per role. That is a separate project.
3. The old root index.html is still in the repo. Once the Cloudflare site works, remove it so there are not two copies.
4. Fully automatic refresh without your Mac (API pulls from Meta, Shopify and Zoho) can be added later and would deploy through the same repo.
