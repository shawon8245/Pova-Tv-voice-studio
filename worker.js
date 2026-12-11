// worker.js — loads the MMS Bengali VITS model and runs inference entirely
// on-device via ONNX Runtime Web (WASM). Runs in a module Worker so mobile
// Safari's main thread (and its UI) never blocks during download or inference.
//
// Pinned to a specific transformers.js v4 build for reproducibility; bump
// deliberately if you need a newer release.
import { pipeline, env } from "https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.2.0";

// Never attempt to resolve models from a local /models/ folder — everything
// comes from the Hugging Face Hub CDN and is cached by the browser itself.
env.allowLocalModels = false;

let synthesizer = null;
let loadedKey = "";

function post(msg, transfer) {
  if (transfer) self.postMessage(msg, transfer);
  else self.postMessage(msg);
}

function describeError(err) {
  const msg = (err && err.message) || String(err);
  if (/404|not found|failed to fetch|does not appear to have a file/i.test(msg)) {
    return (
      "Model not found at this repo ID (" + msg + "). " +
      "No public ONNX build may exist there — see README for how to convert " +
      "facebook/mms-tts-ben yourself and point this field at your own HF repo."
    );
  }
  return msg;
}

self.onmessage = async (event) => {
  const data = event.data || {};

  if (data.type === "load") {
    const { modelId, dtype } = data;
    const key = modelId + "::" + dtype;

    if (synthesizer && loadedKey === key) {
      post({ type: "ready", cached: true });
      return;
    }

    synthesizer = null;
    loadedKey = "";
    try {
      synthesizer = await pipeline("text-to-speech", modelId, {
        dtype,
        device: "wasm", // wasm, not webgpu: reliable on mobile Safari
        progress_callback: (e) => {
          if (e.status === "progress") {
            post({
              type: "progress",
              file: e.file,
              loaded: e.loaded,
              total: e.total,
              progress: e.progress,
            });
          } else if (e.status) {
            post({ type: "status", status: e.status, file: e.file || "" });
          }
        },
      });
      loadedKey = key;
      post({ type: "ready", cached: false });
    } catch (err) {
      synthesizer = null;
      loadedKey = "";
      post({ type: "error", message: describeError(err) });
    }
    return;
  }

  if (data.type === "generate") {
    if (!synthesizer) {
      post({ type: "error", message: "Model is not loaded yet — press LOAD MODEL first." });
      return;
    }
    try {
      const output = await synthesizer(data.text);
      // Fresh copy: output.audio may be a view over a larger/aligned buffer,
      // and we're about to transfer ownership of its ArrayBuffer.
      const audio = Float32Array.from(output.audio);
      post(
        { type: "result", audio, sampling_rate: output.sampling_rate },
        [audio.buffer]
      );
    } catch (err) {
      post({ type: "error", message: describeError(err) });
    }
  }
};
