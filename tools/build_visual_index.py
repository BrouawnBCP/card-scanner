"""Complete the Yu-Gi-Oh artwork index (app/models/index-ygo.*) with the cards added to the database since it
was built, so that new cards are recognised by their artwork too.

The index committed in the repository was built from every card's cropped artwork (cards_cropped on
YGOPRODeck) with the trained model app/models/card-embed-ygo.onnx. Each night this script:
  - finds the cards of app/data/cards.json that are not in the index yet,
  - downloads their cropped artwork once from YGOPRODeck (stored at 256 px in --art, a folder of the
    card-images branch, so it is never downloaded again; same rules as build_images.py: slow pace, no
    hotlinking), or uses the art area of the card's thumbnail when YGOPRODeck has no cropped artwork,
  - computes their fingerprint with the model and writes the completed index next to the base one.
The completed index carries a short hash in index-ygo.json: the app fetches index-ygo.bin?h=<hash>, so phones
download it again only when it changed.

Usage: python tools/build_visual_index.py --data app/data/cards.json --models app/models --art imgrepo/art \
       --thumbs imgrepo [--max 3000] [--no-download]
Needs: numpy, pillow, onnxruntime.
"""
import argparse, hashlib, io, json, os, sys, time, urllib.error, urllib.request

import numpy as np
from PIL import Image

SRC = "https://images.ygoprodeck.com/images/cards_cropped/{id}.jpg"
ART_BOX = (0.12, 0.185, 0.76, 0.52)       # artwork inside a Yu-Gi-Oh card (fractions), for thumbnails
MEAN = np.array([0.485, 0.456, 0.406], np.float32)
STD = np.array([0.229, 0.224, 0.225], np.float32)


def artwork(cid, a, missing):
    """The card's artwork (PIL image) or None."""
    path = os.path.join(a.art, f"{cid}.jpg")
    if os.path.exists(path):
        return Image.open(path).convert("RGB")
    if not a.no_download and str(cid) not in missing and a.budget > 0:
        a.budget -= 1
        req = urllib.request.Request(SRC.format(id=cid), headers={"User-Agent": "card-scanner-index/1.0 (one-time download, self-hosted)"})
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                img = Image.open(io.BytesIO(r.read())).convert("RGB").resize((256, 256), Image.BICUBIC)
            img.save(path, quality=90)
            time.sleep(0.2)
            return img
        except urllib.error.HTTPError as e:
            if e.code == 404:
                missing.add(str(cid))
            elif e.code == 429:
                a.budget = 0
                print("YGOPRODeck limite les requêtes : la suite au prochain passage")
        except Exception as e:  # network hiccup: tried again on the next run
            print("téléchargement impossible", cid, e)
        time.sleep(0.2)
    thumb = os.path.join(a.thumbs, f"{cid}.webp")
    if os.path.exists(thumb):                # no cropped artwork: the art area of the 112 px thumbnail
        im = Image.open(thumb).convert("RGB"); w, h = im.size
        return im.crop((w * ART_BOX[0], h * ART_BOX[1], w * (ART_BOX[0] + ART_BOX[2]), h * (ART_BOX[1] + ART_BOX[3])))
    return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", required=True)
    ap.add_argument("--models", required=True)
    ap.add_argument("--art", required=True)
    ap.add_argument("--thumbs", required=True)
    ap.add_argument("--max", type=int, default=3000, help="downloads per run at most")
    ap.add_argument("--no-download", action="store_true")
    a = ap.parse_args()
    a.budget = a.max
    os.makedirs(a.art, exist_ok=True)

    import onnxruntime as ort
    meta = json.load(open(os.path.join(a.models, "index-ygo.json")))
    dim, base_ids = meta["dim"], meta["ids"]
    # base = the vectors of the committed index (first len(base_ids) rows when this runs twice on one folder)
    base = np.fromfile(os.path.join(a.models, "index-ygo.bin"), dtype=np.float16).reshape(-1, dim)[: len(base_ids)]
    if "base" in meta:                       # already completed in this folder: start again from the base
        base_ids = base_ids[: meta["base"]]; base = base[: meta["base"]]
    known = set(base_ids)
    cards = json.load(open(a.data, encoding="utf-8"))["cards"]
    new = sorted({c[2] for c in cards if len(c) > 2 and c[2] and c[2] not in known})
    print(f"{len(base_ids)} cartes dans l'index de base, {len(new)} nouvelles")

    missing_log = os.path.join(a.art, "missing.txt")
    missing = set(open(missing_log).read().split()) if os.path.exists(missing_log) else set()
    sess = ort.InferenceSession(os.path.join(a.models, "card-embed-ygo.onnx"), providers=["CPUExecutionProvider"])
    ids, vecs, batch, bids = [], [], [], []

    def flush():
        if not batch:
            return
        v = sess.run(None, {"image": np.stack(batch)})[0]
        vecs.append(v / np.linalg.norm(v, axis=1, keepdims=True)); ids.extend(bids)
        batch.clear(); bids.clear()

    for cid in new:
        img = artwork(cid, a, missing)
        if img is None:
            continue
        x = np.asarray(img.resize((224, 224), Image.BILINEAR), np.float32) / 255.0
        batch.append(((x - MEAN) / STD).transpose(2, 0, 1)); bids.append(cid)
        if len(batch) == 64:
            flush()
    flush()
    open(missing_log, "w").write("\n".join(sorted(missing)))

    index = np.concatenate([base.astype(np.float16)] + [v.astype(np.float16) for v in vecs]) if vecs else base.astype(np.float16)
    raw = index.tobytes()
    index.tofile(os.path.join(a.models, "index-ygo.bin"))
    out = {"dim": dim, "ids": base_ids + ids, "base": len(base_ids), "hash": hashlib.sha1(raw).hexdigest()[:10]}
    json.dump(out, open(os.path.join(a.models, "index-ygo.json"), "w"))
    print(f"index : {len(out['ids'])} cartes ({len(ids)} ajoutées), {len(raw) / 1e6:.1f} Mo, version {out['hash']}")


if __name__ == "__main__":
    sys.exit(main())
