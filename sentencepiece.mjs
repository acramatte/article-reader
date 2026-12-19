const encoder = new TextEncoder();

export class SentencePieceTokenizer {
  constructor(model) {
    if (!model || !Array.isArray(model.pieces) || model.pieces.length === 0) {
      throw new Error("Invalid tokenizer model: missing pieces array.");
    }
    this.unkId = Number.isInteger(model.unk) ? model.unk : 0;
    this.byteFallback = Boolean(model.byte_fallback);
    this.addDummyPrefix = model.add_dummy_prefix !== false;
    this.removeExtraWhitespaces = Boolean(model.remove_extra_whitespaces);
    this.pieces = new Map();
    this.byteIds = new Int32Array(256).fill(-1);
    this.maxPieceLength = 1;
    let minScore = 0;

    for (let id = 0; id < model.pieces.length; id++) {
      const [piece, rawScore, type = 1] = model.pieces[id];
      const score = Number.isFinite(rawScore) ? rawScore : 0;
      if (type === 6) {
        const match = /^<0x([0-9A-Fa-f]{2})>$/.exec(piece);
        if (match) this.byteIds[parseInt(match[1], 16)] = id;
        continue;
      }
      if (type === 2 || type === 3) continue; // unk / control tokens are not matched literally.
      if (!this.pieces.has(piece) || score > this.pieces.get(piece).score) {
        this.pieces.set(piece, { id, score });
      }
      const len = Array.from(piece).length;
      if (len > this.maxPieceLength) this.maxPieceLength = len;
      if (score < minScore) minScore = score;
    }
    this.unkScore = minScore - 10;
  }

  normalize(text) {
    let value = String(text ?? "");
    if (this.removeExtraWhitespaces) {
      value = value.trim().replace(/ +/g, " ");
    }
    if (!value) return "";
    value = value.replace(/ /g, "\u2581");
    if (this.addDummyPrefix) {
      value = `\u2581${value}`;
    }
    return value;
  }

  fallbackIds(char) {
    if (this.byteFallback) {
      const bytes = encoder.encode(char);
      const ids = [];
      for (const byte of bytes) {
        const id = this.byteIds[byte];
        if (id < 0) return [this.unkId];
        ids.push(id);
      }
      return ids;
    }
    return [this.unkId];
  }

  encode(text) {
    const normalized = this.normalize(text);
    if (!normalized) return [];
    const chars = Array.from(normalized);
    const n = chars.length;
    const dp = new Float64Array(n + 1).fill(-Infinity);
    const backPrev = new Int32Array(n + 1).fill(-1);
    const backIds = new Array(n + 1);
    dp[0] = 0;

    for (let i = 0; i < n; i++) {
      if (!Number.isFinite(dp[i])) continue;
      let matchedSingle = false;
      const limit = Math.min(this.maxPieceLength, n - i);
      let candidate = "";
      for (let len = 1; len <= limit; len++) {
        candidate += chars[i + len - 1];
        const entry = this.pieces.get(candidate);
        if (!entry) continue;
        if (len === 1) matchedSingle = true;
        const score = dp[i] + entry.score;
        if (score > dp[i + len]) {
          dp[i + len] = score;
          backPrev[i + len] = i;
          backIds[i + len] = [entry.id];
        }
      }
      if (!matchedSingle) {
        const score = dp[i] + this.unkScore;
        if (score > dp[i + 1]) {
          dp[i + 1] = score;
          backPrev[i + 1] = i;
          backIds[i + 1] = this.fallbackIds(chars[i]);
        }
      }
    }

    const segments = [];
    for (let at = n; at > 0; at = backPrev[at]) {
      if (backPrev[at] < 0) {
        throw new Error("SentencePiece tokenization failed to reach start of text.");
      }
      segments.push(backIds[at]);
    }
    const ids = [];
    for (let i = segments.length - 1; i >= 0; i--) {
      for (const id of segments[i]) ids.push(id);
    }
    return ids;
  }
}

const TERMINAL_PUNCTUATION = new Set([".", "!", "?", "\u2026"]);
const WEAK_PUNCTUATION = new Set([",", ";", ":", "-", "\u2013", "\u2014"]);
const CLOSERS = new Set(["\"", "'", "\u201d", "\u2019", ")", "]", "\u00bb"]);

function rstripChars(text, charSet) {
  let end = text.length;
  while (end > 0 && (text[end - 1] === " " || charSet.has(text[end - 1]))) end--;
  return text.slice(0, end);
}

function ensureTerminalPunctuation(text) {
  const core = rstripChars(text, CLOSERS);
  const closers = text.slice(core.length).trim();
  if (!core || TERMINAL_PUNCTUATION.has(core[core.length - 1])) return text;
  if (WEAK_PUNCTUATION.has(core[core.length - 1])) {
    return `${rstripChars(core, WEAK_PUNCTUATION)}.${closers}`;
  }
  return `${text}.`;
}

export function prepareBundleText(text, rules = {}, framesAfterEosOverride = null) {
  let value = String(text ?? "").trim();
  if (!value) return { text: "", framesAfterEos: 3 };

  const replacements = rules.replace_characters && typeof rules.replace_characters === "object"
    ? rules.replace_characters
    : null;
  if (replacements && Object.keys(replacements).length > 0) {
    let translated = "";
    for (const ch of value) {
      translated += Object.hasOwn(replacements, ch) ? replacements[ch] : ch;
    }
    value = translated.trim().split(/\s+/).filter(Boolean).join(" ");
    // Deleted quotes leave '"Hi?", she said' as 'Hi?, she said'; keep the sentence mark only.
    value = value.replace(/([.!?\u2026])\s*[,;:]/g, "$1");
  }
  if (!value) return { text: "", framesAfterEos: 3 };

  value = value.replaceAll("\n", " ").replaceAll("\r", " ").replaceAll("  ", " ");
  if (rules.remove_semicolons) {
    value = value.replaceAll(";", ",");
  }
  const wordCount = value.trim().split(/\s+/).filter(Boolean).length;

  if (rules.capitalize_first_letter) {
    const chars = Array.from(value);
    if (chars.length && chars[0] !== chars[0].toUpperCase()) {
      value = chars[0].toUpperCase() + chars.slice(1).join("");
    }
  }
  if (rules.append_terminal_punctuation) {
    value = ensureTerminalPunctuation(value);
  }
  if (rules.pad_with_spaces_for_short_inputs && value.trim().split(/\s+/).filter(Boolean).length < 5) {
    value = `        ${value}`;
  }

  const framesAfterEos = framesAfterEosOverride != null
    ? framesAfterEosOverride
    : (wordCount <= 4 ? 5 : 3);
  return { text: value, framesAfterEos };
}

function bestBoundarySplit(text, pattern) {
  const midpoint = Math.floor(text.length / 2);
  let best = -1;
  let bestDistance = Infinity;
  for (const match of text.matchAll(pattern)) {
    const cut = match.index + match[0].length;
    if (cut <= 0 || cut >= text.length) continue;
    const distance = Math.abs(cut - midpoint);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = cut;
    }
  }
  return best;
}

export function splitByTokenBudget(text, tokenizer, rules = {}, maxTokens = 44) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed) return [];
  const prepared = prepareBundleText(trimmed, rules);
  if (!prepared.text) return [];
  if (tokenizer.encode(prepared.text).length <= maxTokens) {
    return [trimmed];
  }

  const chars = Array.from(trimmed);
  if (chars.length <= 1) {
    return [trimmed];
  }

  let cut = bestBoundarySplit(trimmed, /(?<=[.!?…])\s+/gu);
  if (cut < 0) cut = bestBoundarySplit(trimmed, /(?<=[;:,—–)\]])\s+/gu);
  if (cut < 0) cut = bestBoundarySplit(trimmed, /\s+/gu);

  let left;
  let right;
  if (cut > 0) {
    left = trimmed.slice(0, cut).trim();
    right = trimmed.slice(cut).trim();
  }
  if (!left || !right) {
    const mid = Math.floor(chars.length / 2);
    left = chars.slice(0, mid).join("").trim();
    right = chars.slice(mid).join("").trim();
  }
  if (!left || !right) {
    return [trimmed];
  }
  return [
    ...splitByTokenBudget(left, tokenizer, rules, maxTokens),
    ...splitByTokenBudget(right, tokenizer, rules, maxTokens),
  ];
}
