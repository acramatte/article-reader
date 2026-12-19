// One Content-Security-Policy for every way the UI is served: server.mjs sends it with static files and
// vite.config.js with the dev server, so browser tests run under the production policy.
// The UI needs same-origin script/worker/styles/media/connect/img plus 'wasm-unsafe-eval' for ONNX Runtime
// WebAssembly compilation. All styling ships as external stylesheets, so inline <style> and style="" stay
// denied. Trusted Types allow only the single `tts-worker` policy (createScriptURL only, no createHTML),
// so string-to-HTML assignments remain blocked.
export const contentSecurityPolicy = [
  "default-src 'none'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "worker-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "media-src 'self'",
  "connect-src 'self'",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "object-src 'none'",
  "require-trusted-types-for 'script'",
  "trusted-types tts-worker",
].join("; ");
