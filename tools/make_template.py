#!/usr/bin/env python3
"""One-off: turns a dashboard HTML (the single-file original) into the daily
build's inputs.
  refresh/template/dashboard.html  the page with Bund Garden added and the
                                   data line replaced by a placeholder
  refresh/template/history.json    the data in it, frozen at HIST_END
Usage: python3 tools/make_template.py original.html
"""
import json, os, sys
SRC = sys.argv[1]
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
html = open(SRC, encoding="utf-8").read()
start = html.index("const DATA = {")
end = html.index("\n", start)
data_line = html[start:end]

def patch(text, old, new, count=1):
    if old not in text:
        raise SystemExit("patch not found: " + old[:70])
    return text.replace(old, new, count)

html = html[:start] + "const DATA = /*__DATA__*/null;" + html[end:]
html = patch(html, "const STORE_ORDER = ['sadashivpeth','borivali','andheri','virtual'];",
             "const STORE_ORDER = ['sadashivpeth','bundgarden','borivali','andheri','virtual'];")
html = patch(html, "  if(/\\bsadashivpeth\\b/.test(q)) return {storeKey:'sadashivpeth', label:'Sadashivpeth, Pune'};",
             "  if(/\\bsadashivpeth\\b|\\bsadashiv peth\\b/.test(q)) return {storeKey:'sadashivpeth', label:'Sadashivpeth, Pune'};\n"
             "  if(/\\bbund ?garden\\b/.test(q)) return {storeKey:'bundgarden', label:'Bund Garden, Pune'};")
html = patch(html, "    return ' (Meta spend is shared across Borivali and Andheri — this is Mumbai\\'s total, not split by individual store.)';\n  }",
             "    return ' (Meta spend is shared across Borivali and Andheri — this is Mumbai\\'s total, not split by individual store.)';\n  }\n"
             "  if(regionParsed && regionParsed.storeKey && (regionParsed.storeKey === 'sadashivpeth' || regionParsed.storeKey === 'bundgarden')){\n"
             "    return ' (Meta spend is shared across Sadashiv Peth and Bund Garden — this is Pune\\'s total, not split by individual store.)';\n  }")
html = patch(html, '<option value="sadashivpeth">Sadashivpeth, Pune</option>',
             '<option value="sadashivpeth">Sadashivpeth, Pune</option>\n                <option value="bundgarden">Bund Garden, Pune</option>', count=-1)
html = html.replace('All four locations individually', 'Every location individually')

DATA = json.loads(data_line[len("const DATA = "):].rstrip().rstrip(";"))
DATA["stores"]["bundgarden"] = {"region": "pune", "label": "Bund Garden, Pune"}
classify = {"adsets": {}, "campaigns": {}, "subregions": {}}
counts = {}
for r in DATA["adset_daily"]:
    classify["adsets"][r["campaign"] + "|" + r["adset"]] = {"region": r["region"], "sub_type": r["sub_type"]}
    counts.setdefault(r["campaign"], {}).setdefault(r["region"], 0)
    counts[r["campaign"]][r["region"]] += 1
for c, rc in counts.items():
    classify["campaigns"][c] = max(rc.items(), key=lambda kv: kv[1])[0]
for c in DATA["creative_meta"]:
    if c.get("virtual_subregion"):
        classify["subregions"][c["adset"]] = c["virtual_subregion"]
DATA["classify"] = classify

open(os.path.join(ROOT, "refresh/template/dashboard.html"), "w", encoding="utf-8").write(html)
json.dump(DATA, open(os.path.join(ROOT, "refresh/template/history.json"), "w", encoding="utf-8"), separators=(",", ":"))
print("ok", DATA["meta"]["date_max"])
