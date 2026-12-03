async function initialize() {
  importScripts("vendor/pyodide.js");
  self.postMessage({ type: "progress", message: "Démarrage de WebAssembly…" });
  const runtime = await loadPyodide({ indexURL: new URL("vendor/", self.location.href).href });
  self.postMessage({ type: "progress", message: "Chargement d’OpenCV…" });
  const response = await fetch("engine.zip?v=11");
  if (!response.ok) throw new Error("Moteur visuel indisponible");
  await runtime.loadPackage(["opencv-python", "pillow"]);
  runtime.unpackArchive(await response.arrayBuffer(), "zip");
  runtime.runPython("from engine import engine");
  return runtime.globals.get("engine");
}

let ready;

self.onmessage = async ({ data }) => {
  try {
    ready ??= initialize();
    const engine = await ready;
    if (data.type === "init") {
      if (typeof data.recoverLocal === "boolean") engine.recover_local = data.recoverLocal;
      self.postMessage({ type: "ready" });
    } else if (data.type === "reset") {
      engine.reset(data.holdout);
    } else if (data.type === "strips") {
      const output = engine.code_strips(data.pixels, data.width, data.height, data.corners);
      try {
        const strips = output.toJs({ create_pyproxies: false });
        self.postMessage({ type: "strips", session: data.session, strips }, strips.map(strip => strip[2].buffer));
      } finally {
        output.destroy();
      }
    } else {
      const result = JSON.parse(engine.step(data.pixels, data.width, data.height));
      self.postMessage({ type: "result", session: data.session, ...result });
    }
  } catch (error) {
    self.postMessage({ type: data.type === "strips" ? "ocr-error" : "error", session: data.session,
      message: String(error) });
  }
};
