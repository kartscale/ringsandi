// Per-role copies of the dashboard for Cloudflare Pages (output folder cf/).
//   cf/<slug>/index.html + data_core.js   one per role in refresh/roles.json
//   cf/shared/data_*.js                   creative, placement and ad set data
//                                         (no revenue in them, so every role shares them)
//   cf/index.html                         a plain page linking to each role's dashboard
// Each role's page opens straight on its own tabs (no PIN screen: Cloudflare
// Access decides who can open which folder), and a role with hideRevenue gets a
// data file with revenue removed, so it never reaches that browser.
// Called from render.mjs; it doesn't touch index.html or site/.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const SHARED = ["creative_daily", "placement_daily", "adset_daily"];
const DROP_ALWAYS = ["access_roles"]; // old login list (names and PIN hashes); no page reads it
const MARK = "const DATA = /*__DATA__*/null;";
const BOOT = "if(sessionStorage.getItem('gos_auth') === '1'){";

const json = (v) => JSON.stringify(v).replace(/<\//g, "<\\/");
const ver = (body) => crypto.createHash("sha1").update(body).digest("hex").slice(0, 10);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

function write(file, body) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
}

function rolePage(template, role, scriptTags) {
  let page = template;
  // Only this role's entry stays in the access list.
  const a = page.indexOf("const ACCESS_PINS = {");
  const b = page.indexOf("\n};", a);
  if (a < 0 || b < 0) throw new Error("ACCESS_PINS block not found in the template");
  page = page.slice(0, a) + "const ACCESS_PINS = " + JSON.stringify({ [role.key]: role.tabs }) + ";" + page.slice(b + 3);
  // With revenue removed, AOV and ROAS would read 0: show them masked instead.
  if (role.hideRevenue) {
    const m = "const MASKED_METRIC_KEYS_8352 = ";
    const j = page.indexOf(m);
    const e = page.indexOf("\n", j);
    if (j < 0 || e < 0) throw new Error("masked metric lists not found in the template");
    page = page.slice(0, e + 1) +
      "['aov','roas'].forEach(k => { if(MASKED_METRIC_KEYS_0301.indexOf(k) === -1) MASKED_METRIC_KEYS_0301.push(k); });\n" +
      page.slice(e + 1);
  }
  // Data scripts in place of the inline data.
  const i = page.indexOf(MARK);
  if (i < 0) throw new Error("data placeholder missing from the template");
  const open = page.lastIndexOf("<script>", i);
  page = page.slice(0, open) + scriptTags.join("\n") + "\n" + page.slice(open);
  page = page.replace(MARK, "/* DATA is loaded from data_*.js before this script */");
  // Sign in as this role on load; "Log out" ends the Cloudflare Access session.
  if (!page.includes(BOOT)) throw new Error("start-up block not found in the template");
  const boot = "sessionStorage.setItem('gos_auth','1');\n" +
    "sessionStorage.setItem('gos_tabs', " + JSON.stringify(role.tabs === "all" ? "all" : JSON.stringify(role.tabs)) + ");\n" +
    "sessionStorage.setItem('gos_pin_key', " + JSON.stringify(role.key) + ");\n" +
    "logout = function(){ sessionStorage.clear(); location.href = '/cdn-cgi/access/logout'; };\n";
  page = page.replace(BOOT, () => boot + BOOT);
  page = page.replace("</head>", () => "<style>#loginScreen{display:none!important}</style>\n</head>");
  // Sidebar: show the signed-in email, and (Admin) a link to Manage access.
  const label = '<span class="sidebar-foot-label">Logged in as Rings &amp; I</span>';
  const btn = '<button class="logout-link" onclick="logout()">Log out</button>';
  if (page.includes(label) && page.includes(btn)) {
    page = page.replace(label, () => '<span class="sidebar-foot-label" id="whoami">Logged in</span>');
    const manage = role.slug === "admin" ? ' &middot; <a class="logout-link" href="/manage/">Manage access</a>' : "";
    page = page.replace(btn, () => btn + manage +
      "<script>fetch('/api/me').then(r => r.ok ? r.json() : null).then(d => { if (d && d.email) document.getElementById('whoami').textContent = 'Logged in as ' + d.email; }).catch(() => {});</script>");
  }
  return page;
}

export function buildRoles(out, template, root) {
  const cfg = JSON.parse(fs.readFileSync(path.join(root, "refresh", "roles.json"), "utf8"));
  const cf = path.join(root, "cf");
  const sizes = {};

  const sharedTags = [];
  for (const k of SHARED) {
    if (!(k in out)) continue;
    const body = `DATA.${k} = ` + json(out[k]) + ";\n";
    write(path.join(cf, "shared", `data_${k}.js`), body);
    sharedTags.push(`<script src="../shared/data_${k}.js?v=${ver(body)}"></script>`);
  }

  for (const role of cfg.roles) {
    const core = {};
    for (const [k, v] of Object.entries(out)) {
      if (SHARED.includes(k) || DROP_ALWAYS.includes(k)) continue;
      core[k] = v;
    }
    if (role.hideRevenue && Array.isArray(core.daily_ops)) {
      core.daily_ops = core.daily_ops.map((r) => ({ ...r, revenue: 0 }));
    }
    const body = "const DATA = " + json(core) + ";\n";
    write(path.join(cf, role.slug, "data_core.js"), body);
    const tags = [`<script src="data_core.js?v=${ver(body)}"></script>`].concat(sharedTags);
    write(path.join(cf, role.slug, "index.html"), rolePage(template, role, tags));
    sizes[role.slug] = (Buffer.byteLength(body) / 1048576).toFixed(1) + " MB";
  }

  const links = cfg.roles.map((r) => `<li><a href="${esc(r.slug)}/">${esc(r.label)}</a></li>`).join("\n");
  write(path.join(cf, "index.html"), `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Rings &amp; I dashboard</title>
<style>body{font-family:system-ui,-apple-system,Segoe UI,sans-serif;max-width:480px;margin:64px auto;padding:0 16px;color:#1d1f2b}
h1{font-size:22px}li{margin:10px 0;font-size:17px}a{color:#3b4bd8}</style></head>
<body><h1>Rings &amp; I dashboard</h1><p>Open your dashboard. You'll only get into the one your email has access to.</p>
<ul>
${links}
</ul></body></html>
`);
  for (const f of ["_headers", "robots.txt"]) {
    const src = path.join(root, "site", f);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(cf, f));
  }
  return sizes;
}
