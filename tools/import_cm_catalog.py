"""Turn a full Cardmarket Yu-Gi-Oh! catalogue CSV (one line per product: cardmarketId, name, collectorNumber,
rarity, expansionCode, ...) into tools/cardmarket_ids.json, used by build_data.py to give each print its exact
Cardmarket product id (the public product list names every version of a card the same way, without rarity).

  python tools/import_cm_catalog.py path/to/yugioh-catalogue-TCG.csv

Output: {"JUSH-040": [[837591, "superrare", "acasefork9", 1], ...]}  (set code-number -> [id, rarity, name, V.n])
Only catalogue facts: no quantities, prices or account data.
"""
import csv, json, os, re, sys

HERE = os.path.dirname(os.path.abspath(__file__))


def norm_rarity(s):
    return re.sub(r"[^a-z]", "", s.lower()).replace("shatterfoilrare", "shatterfoil")


def norm_name(s):
    return re.sub(r"[^a-z0-9]", "", re.sub(r"\s*\(V\.\d+.*?\)\s*$", "", s).lower())


def main(path):
    out = {}
    for r in csv.DictReader(open(path, encoding="utf-8-sig")):
        set_code, cn = r.get("expansionCode", "").strip().upper(), r.get("collectorNumber", "").strip().upper()
        if not (r.get("cardmarketId") or "").isdigit() or not set_code or not cn:
            continue
        v = re.search(r"\(V\.(\d+)", r.get("name", ""))   # version number of the product page ("V.2 - Common")
        out.setdefault(f"{set_code}-{cn}", []).append([int(r["cardmarketId"]), norm_rarity(r.get("rarity", "")), norm_name(r.get("name", "")), int(v.group(1)) if v else 0])
    dst = os.path.join(HERE, "cardmarket_ids.json")
    with open(dst, "w", encoding="utf-8") as f:   # one code per line: readable diffs when the file is updated
        f.write("{\n" + ",\n".join(f"{json.dumps(k)}:{json.dumps(sorted(v), separators=(',', ':'))}" for k, v in sorted(out.items())) + "\n}\n")
    print(f"{sum(len(v) for v in out.values())} produits, {len(out)} codes -> {dst} ({os.path.getsize(dst) // 1024} Ko)")


if __name__ == "__main__":
    sys.exit(main(sys.argv[1]))
