import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { branchProblems, commitProblems, pullRequestProblems } from "../scripts/check-commits.mjs";

const root = new URL("..", import.meta.url).pathname;

test("commit messages need a known type prefix, a reason and a Tests: line", () => {
  const tested = "\n\nAdd X so that Y.\n\nTests: npm test; npm run build\n";
  for (const subject of ["fix: refuse a spool", "fix(security): hash-lock dependencies", "feat!: drop the WAV route", "chore(deps): npm audit fix"]) {
    assert.deepEqual(commitProblems(subject + tested), [], subject);
  }
  // Trailers may follow the Tests: line.
  assert.deepEqual(commitProblems("docs: x\n\nWhy.\n\nTests: docs-only change\n\nCo-Authored-By: A <a@example.com>\n"), []);
  for (const subject of ["Speak \"/\" as per", "feature: add X", "Fix: refuse a spool", "fix(Security): x", "fix:no space", "fix: ", "Merge pull request #29 from a/b"]) {
    assert.equal(commitProblems(subject + tested).length, 1, subject);
  }
  for (const body of ["\n\nWhy.\n", "\n\nWhy.\n\nTests:\n", "\n\nWhy. Tests: npm test\n", "\n\nWhy.\n\ntests: npm test\n"]) {
    assert.match(commitProblems("fix: x" + body).join(), /Tests:/, JSON.stringify(body));
  }
  for (const body of ["\n\nTests: npm test\n", "\n\n\n\nTests: npm test\nWhy after the fact.\n"]) {
    assert.match(commitProblems("fix: x" + body).join(), /why/, JSON.stringify(body));
  }
});

test("changes to the untrusted-input and resource-cap modules come with a test change", () => {
  const message = "fix: x\n\nWhy.\n\nTests: npm test\n";
  assert.match(commitProblems(message, ["article.mjs", "docs/architecture.md"]).join(), /article\.mjs changed without a change under tests/);
  assert.deepEqual(commitProblems(message, ["article.mjs", "tests/article.test.mjs"]), []);
  assert.deepEqual(commitProblems(message, ["speech-text.mjs", "main.js"]), []);
});

test("release-please's release commit and branch skip the conventions, and nothing else does", () => {
  const files = ["CHANGELOG.md", "package.json", "package-lock.json", ".release-please-manifest.json"];
  for (const subject of ["chore(main): release 1.0.1", "chore(main): release 1.1.0 (#42)", "chore(main): release tts 2.0.0-rc.1"]) {
    assert.deepEqual(commitProblems(subject + "\n", files), [], subject);
  }
  // Without files (no diff to judge) or with any other file, a release subject gets the usual rules.
  assert.equal(commitProblems("chore(main): release 1.0.1\n").length, 1);
  assert.match(commitProblems("chore(main): release 1.0.1\n", [...files, "server.mjs"]).join(), /Tests:[\s\S]*server\.mjs changed without/);
  assert.equal(commitProblems("chore: release 1.0.1\n", files).length, 1);
  assert.deepEqual(branchProblems("release-please--branches--main"), []);
  assert.deepEqual(branchProblems("release-please--branches--main--components--tts"), []);
  assert.equal(branchProblems("release-please--branches--feature").length, 1);
  assert.deepEqual(pullRequestProblems(":robot: I have created a release", "release-please--branches--main"), []);
  assert.equal(pullRequestProblems(":robot: I have created a release", "chore/release").length, 1);
});

test("pull requests need a <type>/<slug> branch and a Tests: line", () => {
  for (const name of ["fix/spool-limit", "feat/voices", "chore/agent-text-audit"]) assert.deepEqual(branchProblems(name), [], name);
  for (const name of ["main", "spool-limit", "fix/Spool", "bugfix/x", "fix/", "fix/a/b"]) assert.equal(branchProblems(name).length, 1, name);
  assert.deepEqual(pullRequestProblems("Why.\n\nTests: npm test"), []);
  for (const body of [undefined, "", "Why."]) assert.equal(pullRequestProblems(body).length, 1, String(body));
});

test("the commit-msg hook refuses a commit that breaks the conventions", () => {
  const repo = mkdtempSync(join(tmpdir(), "commit-hook-"));
  const git = (...args) => execFileSync("git", ["-C", repo, "-c", "user.name=T", "-c", "user.email=t@example.com",
    "-c", `core.hooksPath=${join(root, ".githooks")}`, ...args], { cwd: root, encoding: "utf8", stdio: "pipe" });
  git("init", "-q");
  writeFileSync(join(repo, "article.mjs"), "x\n");
  git("add", "article.mjs");
  assert.throws(() => git("commit", "-q", "-m", "Fix article"), /type prefix[\s\S]*article\.mjs changed without/);
  git("commit", "-q", "-m", "chore: x", "-m", "Add x so that y.", "-m", "Tests: none", "--no-verify");
  writeFileSync(join(repo, "notes.txt"), "x\n");
  git("add", "notes.txt");
  git("commit", "-q", "-m", "docs: add notes", "-m", "Add notes so that y.", "-m", "Tests: docs-only change");
});
