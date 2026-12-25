import { DurableObject } from "cloudflare:workers";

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
// Who has which role: admins manage the list at /manage/ (stored in the
// AccessStore Durable Object below). The ROLE_MAP secret is added on top and
// can't be changed from the page, so an admin listed there can't be locked out.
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

function roleName(r) {
  const k = String(r).trim().toLowerCase().replace(/^["']+|["']+$/g, "").replace(/[\s_]+/g, "-");
  if (k in ROLES) return k;
  if (k === "content-exec" || k === "content-executie") return "content-executive";
  return null;
}

export function parseRoleMap(text) {
  const map = new Map();
  if (!text) return map;
  const t = String(text).trim().replace(/^["']+|["']+$/g, "");
  const add = (email, roles) => {
    email = String(email).trim().toLowerCase().replace(/^["'<]+|["'>]+$/g, "");
    const list = roles.map(roleName).filter(Boolean);
    if (email.includes("@") && list.length) map.set(email, [...new Set([...(map.get(email) || []), ...list])]);
  };
  if (t.startsWith("{")) {
    try {
      for (const [email, roles] of Object.entries(JSON.parse(t))) add(email, [].concat(roles));
      return map;
    } catch (e) { /* fall through to the plain format */ }
  }
  // Plain format: "email = role; email = role + role". Also accepts ":" for "=",
  // and commas or new lines between people.
  const re = /([^\s;,=:"'<>]+@[^\s;,=:"'<>]+)["'>]*\s*[=:]\s*([^;\n]*?)(?=\s*(?:[;,\n]\s*["'<]*[^\s;,=:"'<>]+@)|\s*[;\n]|\s*$)/g;
  let m;
  while ((m = re.exec(t))) add(m[1], m[2].split(/[+,|&/]|\band\b/));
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

// ---- Role list stored by the Manage access page -----------------------------
export class AccessStore extends DurableObject {
  async getData() {
    return (await this.ctx.storage.get("access")) || { users: {}, updated_at: null, updated_by: null };
  }
  async setData(data) {
    await this.ctx.storage.put("access", data);
    return data;
  }
}
const store = (env) => env.ACCESS_STORE.get(env.ACCESS_STORE.idFromName("roles"));
const MAX_USERS = 200;

export function cleanUsers(users) {
  const out = {};
  if (!users || typeof users !== "object") return out;
  for (const [email, roles] of Object.entries(users)) {
    const e = String(email).trim().toLowerCase();
    if (!/^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/.test(e) || e.length > 254) continue;
    const list = [...new Set([].concat(roles || []).map(roleName).filter(Boolean))];
    if (list.length) out[e] = list;
    if (Object.keys(out).length >= MAX_USERS) break;
  }
  return out;
}

async function rolesFor(email, env) {
  const fixed = parseRoleMap(env.ROLE_MAP).get(email) || [];
  let saved = [];
  if (env.ACCESS_STORE) {
    try { saved = ((await store(env).getData()).users || {})[email] || []; } catch (e) { saved = []; }
  }
  return [...new Set([...fixed, ...saved])];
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

const ROLE_LIST_JS = JSON.stringify(Object.entries(ROLES));
const MANAGE_JS = String.raw`
let users = {}, fixed = {};
const $ = (id) => document.getElementById(id);
function msg(t, bad){ $('msg').textContent = t; $('msg').style.color = bad ? '#c0392b' : '#6b6f85'; }
function el(tag, attrs, text){ const e = document.createElement(tag); Object.assign(e, attrs || {}); if (text != null) e.textContent = text; return e; }
function render(){
  const t = $('t'); t.textContent = '';
  const emails = Object.keys(users).sort();
  if (!emails.length) { const tr = el('tr'); tr.appendChild(el('td', {className:'muted'}, 'No one added yet.')); t.appendChild(tr); }
  else {
    const hr = el('tr'); hr.appendChild(el('th', null, 'Email'));
    ROLES.forEach(r => hr.appendChild(el('th', null, r[1]))); hr.appendChild(el('th')); t.appendChild(hr);
    for (const e of emails) {
      const tr = el('tr'); tr.appendChild(el('td', null, e));
      ROLES.forEach(r => {
        const td = el('td'), cb = el('input', {type:'checkbox', checked: users[e].includes(r[0])});
        cb.addEventListener('change', () => { const s = new Set(users[e]); cb.checked ? s.add(r[0]) : s.delete(r[0]); users[e] = [...s]; msg('Unsaved changes'); });
        td.appendChild(cb); tr.appendChild(td);
      });
      const td = el('td'), a = el('a', {href:'#'}, 'Remove');
      a.addEventListener('click', (ev) => { ev.preventDefault(); delete users[e]; render(); msg('Unsaved changes'); });
      td.appendChild(a); tr.appendChild(td); t.appendChild(tr);
    }
  }
  const f = Object.keys(fixed);
  $('fixedNote').textContent = f.length ? 'Also allowed through the ROLE_MAP setting in Cloudflare (not editable here): ' + f.map(e => e + ' (' + fixed[e].join(', ') + ')').join('; ') : '';
}
function addRow(){
  const e = $('newEmail').value.trim().toLowerCase();
  if (!/^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/.test(e)) { msg("That email doesn't look right.", true); return; }
  if (!users[e]) users[e] = [];
  $('newEmail').value = ''; render(); msg('Tick a dashboard for ' + e + ', then Save changes.');
}
async function load(){
  const r = await fetch('/api/access', {headers:{accept:'application/json'}});
  if (!r.ok) { msg('Could not load the list (' + r.status + ').', true); return; }
  const d = await r.json(); users = d.users || {}; fixed = d.fixed || {};
  render(); if (d.updated_at) msg('Last saved ' + new Date(d.updated_at).toLocaleString() + (d.updated_by ? ' by ' + d.updated_by : ''));
}
async function save(){
  const noRole = Object.keys(users).filter(e => !users[e].length);
  if (noRole.length) { msg('Tick at least one dashboard for: ' + noRole.join(', '), true); return; }
  $('save').disabled = true;
  const r = await fetch('/api/access', {method:'PUT', headers:{'content-type':'application/json'}, body: JSON.stringify({users})});
  $('save').disabled = false;
  if (!r.ok) { msg('Not saved (' + r.status + ').', true); return; }
  const d = await r.json(); users = d.users; render(); msg('Saved. Changes apply straight away.');
}
$('add').addEventListener('click', addRow);
$('newEmail').addEventListener('keydown', (ev) => { if (ev.key === 'Enter') addRow(); });
$('save').addEventListener('click', save);
load();
`;

function managePage(email) {
  return page(200, "Manage access", `<p class="muted">Signed in as ${esc(email)} &middot; <a href="/admin/">Back to dashboard</a></p>
<p>Add a person's email, tick their dashboard, and press <b>Save changes</b>. They can sign in straight away with a code sent to that email (Gmail works). Admin can open every dashboard.</p>
<div id="msg" class="muted" style="min-height:20px"></div>
<table id="t" style="width:100%;border-collapse:collapse;font-size:14px"></table>
<p style="margin-top:18px"><input id="newEmail" type="email" placeholder="name@example.com" style="padding:8px 10px;width:60%;font-size:15px">
<button id="add" style="padding:8px 14px;font-size:15px">Add person</button></p>
<p><button id="save" style="padding:10px 18px;font-size:15px;background:#3b4bd8;color:#fff;border:0;border-radius:8px">Save changes</button></p>
<p class="muted" id="fixedNote"></p>
<style>body{max-width:860px}td,th{padding:8px 6px;border-bottom:1px solid #e4e6ef;text-align:left;vertical-align:middle}th{font-size:12px;color:#6b6f85;text-transform:uppercase}</style>
<script>const ROLES = ${ROLE_LIST_JS};</script><script>${MANAGE_JS}</script>`);
}
const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json", "cache-control": "private, no-store" } });


export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    let email = null;
    try { email = await verifiedEmail(request, env); } catch (e) { email = null; }
    if (!email) {
      return page(401, "Please sign in", "<p>This dashboard needs a Cloudflare Access sign-in.</p>" + signOut);
    }
    const roles = await rolesFor(email, env);
    const first0 = url.pathname.split("/")[1] || "";
    if (first0 === "api" && url.pathname === "/api/me") return json({ email, roles });
    if (!roles.length) {
      const map = parseRoleMap(env.ROLE_MAP);
      const note = !env.ROLE_MAP ? "The role list (ROLE_MAP) isn't set on this Worker yet."
        : map.size === 0 ? "The role list (ROLE_MAP) is set, but no entries could be read from it. Check its format."
        : `The role list has ${map.size} ${map.size === 1 ? "person" : "people"}, and this email isn't one of them.`;
      return page(403, "No dashboard assigned", `<p>Signed in as <b>${esc(email)}</b>.</p><p>This email doesn't have a Rings &amp; I dashboard yet. Ask your admin to add you.</p><p class="muted">${esc(note)}</p>` + signOut);
    }
    const isAdmin = roles.includes("admin");
    const first = url.pathname.split("/")[1] || "";

    if (first === "" || first === "index.html") {
      const mine = roles;
      if (mine.length === 1) return Response.redirect(url.origin + "/" + mine[0] + "/", 302);
      const links = mine.map((r) => `<li><a href="/${r}/">${esc(ROLES[r])}</a></li>`).join("");
      return page(200, "Rings & I dashboard", `<p class="muted">Signed in as ${esc(email)}</p><ul>${links}</ul>` + signOut);
    }
    if (first === "manage") {
      if (!isAdmin) return page(403, "Admins only", '<p><a href="/">Go to your dashboard</a></p>' + signOut);
      return managePage(email);
    }
    if (url.pathname === "/api/access") {
      if (!isAdmin) return json({ error: "admins only" }, 403);
      if (!env.ACCESS_STORE) return json({ error: "storage not set up" }, 500);
      const fixed = Object.fromEntries(parseRoleMap(env.ROLE_MAP));
      if (request.method === "GET") {
        const d = await store(env).getData();
        return json({ users: d.users || {}, fixed, updated_at: d.updated_at, updated_by: d.updated_by });
      }
      if (request.method === "PUT") {
        const origin = request.headers.get("Origin");
        if (origin && origin !== url.origin) return json({ error: "wrong origin" }, 403);
        if (!(request.headers.get("content-type") || "").includes("application/json")) return json({ error: "JSON only" }, 415);
        let body;
        try { body = await request.json(); } catch (e) { return json({ error: "bad JSON" }, 400); }
        const users = cleanUsers(body && body.users);
        const d = await store(env).setData({ users, updated_at: new Date().toISOString(), updated_by: email });
        return json({ users: d.users, fixed, updated_at: d.updated_at, updated_by: d.updated_by });
      }
      return json({ error: "method not allowed" }, 405);
    }
    if (first === SHARED || first === "robots.txt") return env.ASSETS.fetch(request);
    if (first in ROLES) {
      if (isAdmin || roles.includes(first)) return env.ASSETS.fetch(request);
      return page(403, "Not your dashboard", `<p>${esc(email)} can't open this dashboard.</p><p><a href="/">Go to your dashboard</a></p>` + signOut);
    }
    return page(404, "Not found", '<p><a href="/">Go to your dashboard</a></p>');
  },
};
