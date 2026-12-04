// Shared helpers for the daily refresh. The data shaping itself lives in
// refresh/live.js (the same code the dashboard runs), loaded here in a sandbox.
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

export const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
export const RAW = path.join(ROOT, "raw");
export const LIVE = path.join(ROOT, "refresh", "state", "live.json");
export const HISTORY = path.join(ROOT, "refresh", "template", "history.json");

export function loadShaping() {
  const ctx = {
    console: { log() {}, warn() {}, error() {} }, setTimeout, Promise, Date, Math, JSON, Map, Object, Array, String,
    parseFloat, isFinite,
    sessionStorage: { getItem: () => null, setItem() {} },
    document: { querySelector: () => null, getElementById: () => null, createElement: () => ({ style: {} }), body: { appendChild() {} } },
    fetch: () => Promise.reject(new Error("no network in the refresh scripts")),
    location: { reload() {} },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(ROOT, "refresh", "live.js"), "utf8"), ctx);
  return ctx.__RNI__;
}

export function todayIST() {
  return new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
}
export function addDays(d, n) {
  const x = new Date(d + "T00:00:00Z");
  x.setUTCDate(x.getUTCDate() + n);
  return x.toISOString().slice(0, 10);
}
export function eachDate(a, b) {
  const out = [];
  for (let d = a; d <= b; d = addDays(d, 1)) out.push(d);
  return out;
}

export function readLive() {
  try { return JSON.parse(fs.readFileSync(LIVE, "utf8")); } catch { return { days: {}, months: {}, status: null }; }
}

// A saved tool result may be the tool's JSON itself, a list of content blocks
// ([{type:"text", text:"..."}]) as Claude saves large results, or that text
// with a line of notes before it. Returns the parsed object.
export function readRaw(file) {
  let text = fs.readFileSync(file, "utf8").trim();
  const tryParse = (t) => { try { return JSON.parse(t); } catch { return undefined; } };
  let v = tryParse(text);
  if (v === undefined) {
    const i = text.search(/[[{]/);
    if (i > 0) v = tryParse(text.slice(i));
  }
  if (v === undefined) throw new Error(`${path.basename(file)} is not JSON`);
  for (let depth = 0; depth < 4; depth++) {
    if (Array.isArray(v) && v.length && v[0] && typeof v[0] === "object" && "text" in v[0] && v[0].type === "text") {
      v = tryParse(v.map((b) => b.text).join("")) ?? v[0].text;
    } else if (v && typeof v === "object" && Array.isArray(v.content) && !("ad_entities" in v) && !("data" in v)) {
      const t = v.content.filter((b) => b.type === "text").map((b) => b.text).join("");
      v = v.structuredContent ?? tryParse(t) ?? t;
    } else if (typeof v === "string") {
      const p = tryParse(v);
      if (p === undefined) break;
      v = p;
    } else break;
  }
  return v;
}

export function rawFiles(prefix) {
  if (!fs.existsSync(RAW)) return [];
  return fs.readdirSync(RAW).filter((f) => f.startsWith(prefix) && f.endsWith(".json")).sort().map((f) => path.join(RAW, f));
}
