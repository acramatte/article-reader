export const MODEL_REVISION = "6b4b63629eade4a8fe97304421305ebe1d3e0deb";
export const DEFAULT_MODEL_UPSTREAM = `https://huggingface.co/justdataplz/pocket-tts-web/resolve/${MODEL_REVISION}`;
export const MAX_TEXT_CHARS = 100_000;

export const TTS_CATALOG = {
  engine: "pocket-browser",
  name: "Pocket TTS (in browser)",
  revision: MODEL_REVISION,
  modelBaseUrl: "/api/models",
  voices: [
    { id: "jane", name: "Jane", group: "American English · Female", language: "en", bundle: "english" },
    { id: "michael", name: "Michael", group: "American English · Male", language: "en", bundle: "english" },
    { id: "estelle", name: "Estelle", group: "French · Female", language: "fr", bundle: "french" },
  ],
};

const BUNDLE_FILES = new Map([
  ["bundle.json", "application/json"],
  ["tokenizer.json", "application/json"],
  ["mimi_init.bin", "application/octet-stream"],
  ["text_conditioner.onnx", "application/octet-stream"],
  ["flow_lm_main.onnx", "application/octet-stream"],
  ["flow_lm_flow.onnx", "application/octet-stream"],
  ["mimi_decoder.onnx", "application/octet-stream"],
]);

const BUNDLES = [...new Set(TTS_CATALOG.voices.map((voice) => voice.bundle))];

export const MODEL_ASSETS = new Map([
  ...BUNDLES.flatMap((bundle) =>
    [...BUNDLE_FILES.entries()].map(([file, contentType]) => {
      const relativePath = `${bundle}/${file}`;
      return [relativePath, Object.freeze({ bundle, relativePath, contentType })];
    }),
  ),
  ...TTS_CATALOG.voices.map((voice) => {
    const relativePath = `${voice.bundle}/voices/${voice.id}.bin`;
    return [relativePath, Object.freeze({ bundle: voice.bundle, relativePath, contentType: "application/octet-stream" })];
  }),
]);

export function findVoice(voiceId) {
  return TTS_CATALOG.voices.find((voice) => voice.id === voiceId) ?? null;
}

export function validateModelPath(relativePath) {
  if (typeof relativePath !== "string") return null;
  return MODEL_ASSETS.get(relativePath) ?? null;
}
