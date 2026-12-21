// Commit, branch and pull-request conventions, checked in CI (Commits workflow) and on every local
// commit (.githooks/commit-msg, installed by `npm ci`).
// Usage: node scripts/check-commits.mjs BASE HEAD   (BASE may be all zeros or unknown: HEAD alone is checked)
//        node scripts/check-commits.mjs --message FILE   (commit-msg hook: checks the message and the staged files)
// On pull requests CI also passes HEAD_REF (the branch), PR_BODY (the description) and PR_AUTHOR (the opener's
// login) through the environment.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const types = ["feat", "fix", "refactor", "docs", "test", "chore"];

// The backend fetches and parses untrusted URLs and HTML: the SSRF filter, parsing isolation, the CSP and
// host allowlist, and the resource caps live in these modules, and every change to them comes with a test.
export const guarded = ["article.mjs", "isolate.mjs", "isolated-worker.mjs", "csp.mjs", "server.mjs", "model-assets.mjs"];

// release-please (.github/workflows/release.yml) commits and opens pull requests on its own: its release
// commit, which only bumps the version and the changelog, and its pull request, which GitHub Actions opens
// from its release branch, skip the rules for people.
const releaseFiles = ["CHANGELOG.md", "package.json", "package-lock.json", ".release-please-manifest.json"];
const releaseSubject = /^chore\(main\): release(?: [a-z0-9@/._-]+)? \d+\.\d+\.\d+\S*(?: \(#\d+\))?$/;
const releaseBranch = /^release-please--branches--main(?:--components--[a-z0-9]+(?:-[a-z0-9]+)*)?$/;
const releaseAuthor = "github-actions[bot]";
const isReleasePullRequest = (branch, author) => author === releaseAuthor && releaseBranch.test(branch);

export function commitProblems(message, files = []) {
  const problems = [];
  const lines = message.split("\n");
  if (releaseSubject.test(lines[0]) && files.length && files.every(file => releaseFiles.includes(file))) return problems;
  if (!new RegExp(`^(?:${types.join("|")})(?:\\([a-z0-9-]+\\))?!?: \\S`).test(lines[0])) {
    problems.push(`subject needs a type prefix (${types.join(", ")}), e.g. "fix(scope): imperative summary"`);
  }
  const tests = lines.findIndex(line => /^Tests: \S/.test(line));
  if (tests < 0) problems.push('body needs a "Tests:" line listing the checks that were run');
  else if (!lines.slice(1, tests).some(line => line.trim())) {
    problems.push('body needs a paragraph before the "Tests:" line saying why: "Add X so that Y"');
  }
  const changed = files.filter(file => guarded.includes(file));
  if (changed.length && !files.some(file => file.startsWith("tests/"))) {
    problems.push(`${changed.join(", ")} changed without a change under tests/: changes to the SSRF filter, parsing isolation, CSP and resource caps need a test`);
  }
  return problems;
}

export function branchProblems(name, author = "") {
  return isReleasePullRequest(name, author) || new RegExp(`^(?:${types.join("|")})/[a-z0-9][a-z0-9-]*$`).test(name)
    ? [] : [`branch "${name}" should be named <type>/<slug>, e.g. fix/spool-limit`];
}

export function pullRequestProblems(body, branch = "", author = "") {
  return isReleasePullRequest(branch, author) || /^Tests: \S/m.test(body ?? "") ? [] : ['pull request description needs a "Tests:" line listing the checks that were run'];
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const git = (...args) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const lines = text => text.split("\n").filter(Boolean);
  const failures = [];
  let checked;
  if (process.argv[2] === "--message") {
    const message = readFileSync(process.argv[3], "utf8").split("\n").filter(line => !line.startsWith("#")).join("\n");
    failures.push(...commitProblems(message, lines(git("diff", "--cached", "--name-only", "--no-renames"))));
    checked = "this commit";
  } else {
    const [base, head] = process.argv.slice(2);
    if (!head) throw new Error("Usage: node scripts/check-commits.mjs BASE HEAD | --message FILE");
    let known = !/^0+$/.test(base);
    try { if (known) git("cat-file", "-e", `${base}^{commit}`); } catch { known = false; }
    const range = known ? `${base}..${head}` : `${head}^!`; // HEAD^! is HEAD alone, without its ancestors.
    for (const sha of lines(git("rev-list", "--merges", range))) {
      failures.push(`${sha.slice(0, 7)}: merge commit; rebase onto the target branch instead`);
    }
    for (const sha of lines(git("rev-list", "--no-merges", range))) {
      const problems = commitProblems(git("log", "-1", "--format=%B", sha), lines(git("show", "--name-only", "--no-renames", "--format=", sha)));
      for (const problem of problems) failures.push(`${sha.slice(0, 7)}: ${problem}`);
    }
    if (process.env.HEAD_REF) {
      const { HEAD_REF: branch, PR_BODY: body, PR_AUTHOR: author } = process.env;
      failures.push(...branchProblems(branch, author), ...pullRequestProblems(body, branch, author));
    }
    checked = known ? `${base.slice(0, 7)}..${head.slice(0, 7)}` : head.slice(0, 7);
  }
  if (failures.length) {
    console.error(`Commit conventions not met:\n${failures.join("\n")}\n(rules: scripts/check-commits.mjs)`);
    process.exitCode = 1;
  } else console.log(`Commit conventions met for ${checked}.`);
}
