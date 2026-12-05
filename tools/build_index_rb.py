"""Keep the Riftbound artwork index (app/models/index-rb.*) in step with app/data/riftbound.json.

The app looks a recognised artwork up by its card index in riftbound.json ("ids"). That base is rebuilt each
night and sorted by name, so a new set shifts the indexes of the cards after its new ones. Each vector of the
index is therefore stored with its card image file name ("keys", unique per card); each night this script:
  - gives every vector the index its card has in tonight's base (cards gone from the base are dropped),
  - computes the fingerprint of the cards that are not in the index yet: their image from Riot's CDN (512 px),
    art area cut, model app/models/card-embed-ygo.onnx (the Yu-Gi-Oh model works as is on Riftbound artworks).
    The cut artworks are kept in --art (a folder of the card-images branch): downloaded only once.
The index carries a short hash in index-rb.json: phones download index-rb.bin again only when it changed.
If an image cannot be downloaded, the card is left out tonight and tried again the next night.

Usage: python tools/build_index_rb.py --data app/data/riftbound.json --models app/models --art imgrepo/rb-art
       [--no-download]
Needs: numpy, pillow, onnxruntime.
"""
import argparse, hashlib, io, json, os, sys, time, urllib.request

import numpy as np
from PIL import Image

ART = [0.08, 0.12, 0.84, 0.40]            # artwork inside a Riftbound card (x, y, width, height), fractions
MEAN = np.array([0.485, 0.456, 0.406], np.float32)
STD = np.array([0.229, 0.224, 0.225], np.float32)


def artwork(key, url, a):
    """The card's cut artwork (PIL image) or None."""
    path = os.path.join(a.art, key.rsplit(".", 1)[0] + ".jpg")
    if os.path.exists(path):
        return Image.open(path).convert("RGB")
    if a.no_download:
        return None
    req = urllib.request.Request(url + "?w=512&fm=jpg&q=90", headers={"User-Agent": "card-scanner-index/1.0 (one-time download, self-hosted)"})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            img = Image.open(io.BytesIO(r.read())).convert("RGB")
    except Exception as e:  # network hiccup: tried again on the next run
        print("téléchargement impossible", key, e)
        return None
    w, h = img.size
    art = img.crop((w * ART[0], h * ART[1], w * (ART[0] + ART[2]), h * (ART[1] + ART[3])))
    art.save(path, quality=92)
    time.sleep(0.1)
    return art


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", required=True)
    ap.add_argument("--models", required=True)
    ap.add_argument("--art", required=True)
    ap.add_argument("--no-download", action="store_true")
    a = ap.parse_args()
    os.makedirs(a.art, exist_ok=True)

    meta = json.load(open(os.path.join(a.models, "index-rb.json")))
    dim, keys = meta["dim"], meta["keys"]
    vecs = np.fromfile(os.path.join(a.models, "index-rb.bin"), dtype=np.float16).reshape(-1, dim)[: len(keys)]
    data = json.load(open(a.data, encoding="utf-8"))
    pos = {c[2]: i for i, c in enumerate(data["cards"]) if len(c) > 2 and c[2]}

    keep = [k for k, key in enumerate(keys) if key in pos]
    keys, vecs = [keys[k] for k in keep], vecs[keep]
    known = set(keys)
    new = [key for key in pos if key not in known]
    print(f"{len(keys)} cartes gardées dans l'index ({len(meta['keys']) - len(keys)} retirées), {len(new)} nouvelles")

    if new:
        import onnxruntime as ort
        sess = ort.InferenceSession(os.path.join(a.models, "card-embed-ygo.onnx"), providers=["CPUExecutionProvider"])
        added, batch, bkeys = [], [], []

        def flush():
            if batch:
                v = sess.run(None, {"image": np.stack(batch)})[0]
                added.append((v / np.linalg.norm(v, axis=1, keepdims=True)).astype(np.float16)); keys.extend(bkeys)
                batch.clear(); bkeys.clear()

        for key in new:
            img = artwork(key, data["img"] + key, a)
            if img is None:
                continue
            x = np.asarray(img.resize((224, 224), Image.BILINEAR), np.float32) / 255.0
            batch.append(((x - MEAN) / STD).transpose(2, 0, 1)); bkeys.append(key)
            if len(batch) == 64:
                flush()
        flush()
        if added:
            vecs = np.concatenate([vecs] + added)

    index = vecs.astype(np.float16)
    raw = index.tobytes()
    index.tofile(os.path.join(a.models, "index-rb.bin"))
    out = {"dim": dim, "ids": [pos[k] for k in keys], "keys": keys, "art": ART,
           "hash": hashlib.sha1(raw).hexdigest()[:10]}
    json.dump(out, open(os.path.join(a.models, "index-rb.json"), "w"))
    print(f"index Riftbound : {len(keys)} cartes sur {len(pos)}, {len(raw) / 1e6:.1f} Mo, version {out['hash']}")


if __name__ == "__main__":
    sys.exit(main())
