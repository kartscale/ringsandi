// Rings & I dashboard: sends each signed-in person to their own dashboard.
//
// Cloudflare Access signs people in (email + one-time code) before any request
// reaches this Worker, and passes a signed token (Cf-Access-Jwt-Assertion).
// This Worker checks that token, reads the email from it, looks the email up in
// the ROLE_MAP secret, and then:
//   /                 redirects to the person's dashboard (or lists theirs if they have several;
//                     Admin goes to /admin/ and can open any other role by its address)
//   /<role>/...       serves it only if the person has that role (Admin may open every role)
//   /shared/...       creative, placement and ad set data, for anyone with a role
// Everyone else gets "no dashboard assigned". The files themselves are in cf/.
//
// ROLE_MAP (Worker secret), one entry per person, separated by ; or new lines:
//   amol.kadam@diamondheadquarters.in = admin; someone@gmail.com = marketing;
//   two.roles@gmail.com = content-manager + finance
// Roles: admin, marketing, content-executive, content-manager, finance

const ROLES = {
  "admin": "Admin",
  "marketing": "Marketing",
  "content-executive": "Content Executive",
  "content-manager": "Content Manager",
  "finance": "Finance",
};
const SHARED = "shared";

export function parseRoleMap(text) {
  const map = new Map();
  if (!text) return map;
  const t = String(text).trim();
  if (t.startsWith("{")) {
    const obj = JSON.parse(t);
    for (const [email, roles] of Object.entries(obj)) {
      map.set(email.trim().toLowerCase(), [].concat(roles).map((r) => String(r).trim().toLowerCase()).filter((r) => r in ROLES));
    }
    return map;
  }
  for (const entry of t.split(/[;\n]+/)) {
    const i = entry.indexOf("=");
    if (i < 0) continue;
    const email = entry.slice(0, i).trim().toLowerCase();
    const roles = entry.slice(i + 1).split(/[+,|]/).map((r) => r.trim().toLowerCase()).filter((r) => r in ROLES);
    if (email && roles.length) map.set(email, [...new Set([...(map.get(email) || []), ...roles])]);
  }
  return map;
}

// ---- Access token check -----------------------------------------------------
let certCache = { at: 0, keys: null };
async function accessKeys(teamDomain) {
  if (certCache.keys && Date.now() - certCache.at < 3600_000) return certCache.keys;
  const res = await fetch(teamDomain + "/cdn-cgi/access/certs");
  if (!res.ok) throw new Error("could not load Access certificates");
  const { keys } = await res.json();
  certCache = { at: Date.now(), keys };
  return keys;
}
function b64urlBytes(s) {
  s = s.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(s + "===".slice((s.length + 3) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
const b64urlJson = (s) => JSON.parse(new TextDecoder().decode(b64urlBytes(s)));

export async function verifiedEmail(request, env) {
  const token = request.headers.get("Cf-Access-Jwt-Assertion");
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const header = b64urlJson(parts[0]);
  const payload = b64urlJson(parts[1]);
  const team = String(env.TEAM_DOMAIN || "").replace(/\/+$/, "");
  if (header.alg !== "RS256" || payload.iss !== team) return null;
  if (!payload.exp || payload.exp * 1000 < Date.now()) return null;
  if (env.POLICY_AUD) {
    const aud = [].concat(payload.aud || []);
    if (!aud.includes(env.POLICY_AUD)) return null;
  }
  const keys = await accessKeys(team);
  const jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) return null;
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64urlBytes(parts[2]),
    new TextEncoder().encode(parts[0] + "." + parts[1]));
  if (!ok || !payload.email) return null;
  return String(payload.email).toLowerCase();
}

// ---- Pages ------------------------------------------------------------------
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
function page(status, title, body) {
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>body{font-family:system-ui,-apple-system,Segoe UI,sans-serif;max-width:480px;margin:64px auto;padding:0 16px;color:#1d1f2b}
h1{font-size:22px}li{margin:10px 0;font-size:17px}a{color:#3b4bd8}.muted{color:#6b6f85;font-size:14px}</style></head>
<body><h1>${esc(title)}</h1>${body}</body></html>`, {
    status,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "private, no-store", "x-robots-tag": "noindex, nofollow" },
  });
}
const signOut = '<p class="muted"><a href="/cdn-cgi/access/logout">Sign out</a></p>';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    let email = null;
    try { email = await verifiedEmail(request, env); } catch (e) { email = null; }
    if (!email) {
      return page(401, "Please sign in", "<p>This dashboard needs a Cloudflare Access sign-in.</p>" + signOut);
    }
    const roles = parseRoleMap(env.ROLE_MAP).get(email) || [];
    if (!roles.length) {
      return page(403, "No dashboard assigned", `<p>${esc(email)} doesn't have a Rings &amp; I dashboard yet. Ask your admin to add you.</p>` + signOut);
    }
    const isAdmin = roles.includes("admin");
    const first = url.pathname.split("/")[1] || "";

    if (first === "" || first === "index.html") {
      const mine = roles;
      if (mine.length === 1) return Response.redirect(url.origin + "/" + mine[0] + "/", 302);
      const links = mine.map((r) => `<li><a href="/${r}/">${esc(ROLES[r])}</a></li>`).join("");
      return page(200, "Rings & I dashboard", `<p class="muted">Signed in as ${esc(email)}</p><ul>${links}</ul>` + signOut);
    }
    if (first === SHARED || first === "robots.txt") return env.ASSETS.fetch(request);
    if (first in ROLES) {
      if (isAdmin || roles.includes(first)) return env.ASSETS.fetch(request);
      return page(403, "Not your dashboard", `<p>${esc(email)} can't open this dashboard.</p><p><a href="/">Go to your dashboard</a></p>` + signOut);
    }
    return page(404, "Not found", '<p><a href="/">Go to your dashboard</a></p>');
  },
};
