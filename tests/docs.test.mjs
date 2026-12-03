import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { limits } from "../streaming-api.mjs";

const root = new URL("..", import.meta.url).pathname;
const read = path => readFileSync(join(root, path), "utf8");

// The backend configuration table in docs/development.md: variable → documented default.
const table = new Map([...read("docs/development.md").matchAll(/^\| `([A-Z_]+)` \| ([^|]+?) \|/gm)]
  .map(([, name, fallback]) => [name, fallback.replace(/^`|`$/g, "")]));

test("the backend configuration table documents every environment variable the reader reads", () => {
  const runtime = readdirSync(root).filter(name => name.endsWith(".mjs") && !name.startsWith("playwright"));
  const used = new Set(runtime.flatMap(name => [...read(name).matchAll(/process\.env\.([A-Z_]+)/g)].map(match => match[1])));
  for (const [name] of Object.values(limits)) used.add(name);
  assert.deepEqual([...used].filter(name => !table.has(name)), [], "add these to docs/development.md#backend-configuration");
  assert.deepEqual([...table.keys()].filter(name => !used.has(name)), [], "the table documents variables nothing reads");
});

test("the table's defaults are the code's defaults", () => {
  for (const [name, fallback] of Object.values(limits)) assert.equal(table.get(name), String(fallback), name);
  // server.mjs is the reader's entry point; the diagnostic streaming-server.mjs has its own port.
  const defaults = [...read("server.mjs").matchAll(/process\.env\.([A-Z_]+) \|\| "?([^"\s)]+)"?/g)];
  assert.ok(defaults.length >= 4);
  for (const [, name, fallback] of defaults) assert.equal(table.get(name), fallback, name);
});

// Every Markdown guide's links, npm scripts and repository paths point at something that exists.
const guides = ["README.md", "AGENTS.md", ...readdirSync(join(root, "docs")).filter(name => name.endsWith(".md")).map(name => `docs/${name}`)]
  .filter(path => existsSync(join(root, path)));
// GitHub's heading anchors: lowercase, punctuation dropped, spaces to hyphens.
const anchors = path => new Set([...read(path).matchAll(/^#+ (.+)$/gm)]
  .map(([, heading]) => heading.toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, "").replace(/ /g, "-")));

test("guides link only to files and headings that exist", () => {
  const broken = [];
  for (const guide of guides) {
    for (const [, target, anchor] of read(guide).matchAll(/\]\((?!https?:|mailto:)([^)#\s]*)(?:#([^)\s]+))?\)/g)) {
      const path = target ? join(dirname(guide), target) : guide;
      if (!existsSync(join(root, path))) broken.push(`${guide}: ${target}`);
      else if (anchor && path.endsWith(".md") && !anchors(path).has(anchor)) broken.push(`${guide}: ${target}#${anchor}`);
    }
  }
  assert.deepEqual(broken, []);
});

test("guides name only npm scripts and repository files that exist", () => {
  const { scripts } = JSON.parse(read("package.json"));
  const missing = [];
  for (const guide of guides) {
    const text = read(guide);
    for (const [, script] of text.matchAll(/npm run ([\w:-]+)/g)) if (!scripts[script]) missing.push(`${guide}: npm run ${script}`);
    for (const [path] of text.matchAll(/(?<![\w./-])(?:(?:scripts|tests|pocket-tts-service|kokoro-service)(?:\/[\w-][\w.-]*)+\.\w+|[\w.-]+\.config\.mjs)/g)) {
      if (!existsSync(join(root, path))) missing.push(`${guide}: ${path}`);
    }
  }
  assert.deepEqual(missing, []);
});
