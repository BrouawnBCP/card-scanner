"""Vérifie (ou régénère avec --write) app/visual-scan/ocr-prints.json à partir de app/data/cards.json.

Le secours visuel Yu-Gi-Oh désigne 13 cartes par leur index dans cards.json (code-reader.js) :
si la base est reconstruite et que ces index bougent, il faut adapter code-reader.js.
"""
import json, re, sys
from pathlib import Path

APP = Path(__file__).resolve().parent.parent / "app"
EXPECTED = {  # index dans code-reader.js -> nom anglais attendu dans cards.json
    1406: "Blazing Cartesia, the Virtuous", 4463: "Fairy Tail - Snow", 1475: "Blue-Eyes White Dragon",
    212: "Albion the Shrouded Dragon", 9814: "Possessed Destiny - Wynn", 4969: "Fusion Destiny",
    6624: "Invoked Sorath", 3284: "Different Dimension Ground", 8581: "Mudragon of the Swamp",
    9893: "Predaplant Bal Teah", 10899: "S-Force Nightcatcher", 13872: "Virakam, the Divine Spirit of Artifice",
    12602: "Tearlaments Reinoheart",
}

data = json.load(open(APP / "data" / "cards.json", encoding="utf-8"))
ok = True
for index, name in EXPECTED.items():
    found = data["cards"][index][0] if index < len(data["cards"]) else None
    if found != name:
        ok = False
        print(f"INDEX DÉCALÉ {index}: attendu « {name} », trouvé « {found} »")
fresh = {key: sorted({row[0] for row in rows}) for key, rows in data["prints"].items()}
path = APP / "visual-scan" / "ocr-prints.json"
if "--write" in sys.argv:
    path.write_text(json.dumps(fresh, separators=(",", ":")), encoding="utf-8")
    print(f"ocr-prints.json régénéré : {len(fresh)} codes")
else:
    old = json.load(open(path, encoding="utf-8"))
    changed = [key for key in fresh if sorted(old.get(key, [])) != fresh[key]] + [key for key in old if key not in fresh]
    if changed:
        ok = False
        print(f"ocr-prints.json périmé : {len(changed)} codes diffèrent (ex. {changed[:3]}) → relancer avec --write")
print("OK" if ok else "À CORRIGER")
sys.exit(0 if ok else 1)
