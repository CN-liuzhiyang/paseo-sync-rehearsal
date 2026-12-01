#!/usr/bin/env node
// Guards the two invariants that keep this fork mergeable with upstream.
//
//   1. Red line — nothing project-specific may reach `next`. Team-specific
//      behaviour belongs in a private plugin, never in core.
//   2. Budget — the delta stays small enough that a weekly sync is mechanical.
//      Crossing the budget is not a failure, it is a prompt to ask which
//      patches should have been plugins or upstream PRs by now.
//
//   node fork-tools/check-delta.mjs
//
// This fork is public, and so are its CI logs. forbidden-patterns.txt stays
// generic on purpose: internal hostnames and project names do not belong
// there, and must not be fed in through FORK_GUARD_EXTRA_PATTERNS either. That
// file's header explains why, and what catches them instead.

import { execFileSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";

const MIRROR = process.env.FORK_GUARD_MIRROR ?? "main";
const WORK = process.env.FORK_GUARD_WORK ?? "HEAD";

// Raised twice. From 40/1000 to 90/4000 on 2026-09-24 for two extension points, server.paseo and
// schedule delivery with outbound channels, which are meant for upstream but not yet submitted:
// upstream asks for a Discussions thread first. Then from 90/4000 to 130/7500 on 2026-10-15 for
// running a schedule in an existing workspace (upstream Discussion #4729, submitted upstream as a
// PR). When upstream takes that PR, revert the local copy and take the budget back down; do the
// same for the other two as they land. Lines raised to 10000 on 2026-10-28: upstream 0.13 added
// zh-CN docs that must mirror every English section, so the fork's docs for those three extension
// points are carried twice. Raised to 175/11200 on 2026-11-10 for cumulative Codex session
// tokens and estimated API cost, a generic upstreamable provider usage change. Reduce the
// budget when upstream absorbs this patch. Current delta: 169 files / 10881 lines. Raised to 180/11400
// on 2026-11-10 for `paseo workspace label`, a generic CLI for the daemon's existing workspace labels.
// Raised to 210/16000 on 2026-11-11 for approved automation extension points: plugin actions,
// event sources and project definitions (stages 1a/1b). Raised to 218/17800 on 2026-11-12 for
// stage 2: app forms for triggers, plugin actions and project sources. Raised to 218/18100 on
// 2026-11-12 for reviewed form fixes and regression coverage. Reduce when upstream absorbs them.
// Reduced to 216/18100 on 2026-11-23 after the v0.16.2 sync removed an obsolete signing
// backport and a comment-only patch. The remaining 216 files / 18086 lines include interface
// adaptations and agent-loading assertions for restored usage; reduce as upstream absorbs them.
// The v0.18.1 sync includes Metro and rewind fixture fixes and an upstream
// workspace restore fix with its tests, plus CLI and website test fixes.
// Reduce when upstream absorbs these paths.
const MAX_FILES = Number(process.env.FORK_GUARD_MAX_FILES ?? 230);
const MAX_LINES = Number(process.env.FORK_GUARD_MAX_LINES ?? 18100);

// Paths that exist only because this is a fork. They never go upstream and
// never sit where upstream edits, so they cost nothing at merge time and are
// not part of the budget. The red line still applies to them.
const FORK_OWN = [
  /^fork-tools\//,
  /^localdocs\//,
  /^\.github\/workflows\/fork-[^/]+\.yml$/,
  /^FORK-CHANGELOG\.md$/,
];
const isForkOwn = (file) => FORK_OWN.some((pattern) => pattern.test(file));

const git = (...args) =>
  execFileSync("git", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });

// Stable patch releases may be cut from a release branch and never become
// ancestors of upstream/main. Use the newest absorbed release as the delta
// base so its patches do not count as fork changes. CI fetches upstream tags.
const releaseBase = git("tag", "--list", "v*", "--sort=-creatordate", "--merged", WORK)
  .trim()
  .split("\n")
  .find(Boolean);
const base = releaseBase ?? MIRROR;

function patterns() {
  const file = new URL("./forbidden-patterns.txt", import.meta.url);
  const committed = existsSync(file) ? readFileSync(file, "utf8") : "";
  const extra = process.env.FORK_GUARD_EXTRA_PATTERNS ?? "";
  return [committed, extra]
    .join("\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"))
    .map((line) => new RegExp(line, "i"));
}

function addedLines() {
  const diff = git("diff", "--unified=0", `${base}...${WORK}`);
  const results = [];
  let file = "";
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ b/")) file = line.slice(6);
    else if (line.startsWith("+") && !line.startsWith("+++"))
      results.push({ file, text: line.slice(1) });
  }
  return results;
}

const IS_CI = Boolean(process.env.CI ?? process.env.GITHUB_ACTIONS);

let failed = false;

// --- Red line -------------------------------------------------------------
const rules = patterns();
const hits = [];
if (rules.length > 0) {
  for (const { file, text } of addedLines()) {
    const rule = rules.find((pattern) => pattern.test(text));
    if (rule) hits.push({ file, rule: rule.source, text: text.trim().slice(0, 120) });
  }
}

if (hits.length > 0) {
  failed = true;
  console.error(`RED LINE: ${hits.length} project-specific reference(s) in the fork delta.\n`);
  // CI logs on this repository are public. Naming the pattern that matched, or
  // echoing the line, would publish the thing the red line exists to keep out.
  // Report the file and let the author run this locally for the detail.
  if (IS_CI) {
    for (const file of new Set(hits.map((hit) => hit.file))) console.error(`  ${file}`);
    console.error("\nRun `node fork-tools/check-delta.mjs` locally to see which lines matched.");
  } else {
    for (const hit of hits) console.error(`  ${hit.file}\n    /${hit.rule}/  ${hit.text}`);
  }
  console.error(
    "\nThis belongs in a private plugin, not in core. See localdocs/fork-strategy.md.\n",
  );
} else {
  console.log(`Red line: clean (${rules.length} pattern${rules.length === 1 ? "" : "s"} checked).`);
}

// --- Budget ---------------------------------------------------------------
const stat = git("diff", "--numstat", `${base}...${WORK}`).split("\n").filter(Boolean);
let files = 0;
let lines = 0;
let ownFiles = 0;
for (const row of stat) {
  const [added, removed, file] = row.split("\t");
  if (added === "-") continue; // binary
  if (isForkOwn(file)) {
    ownFiles += 1;
    continue;
  }
  files += 1;
  lines += Number(added) + Number(removed);
}

const over = files > MAX_FILES || lines > MAX_LINES;
console.log(`Base:      ${base}`);
console.log(
  `Budget:    ${files}/${MAX_FILES} files, ${lines}/${MAX_LINES} lines${over ? "  OVER" : ""}` +
    (ownFiles > 0 ? `  (+${ownFiles} fork-own, not counted)` : ""),
);

if (over) {
  failed = true;
  console.error(`
The delta outgrew its budget. Before raising the limit, check each patch:

  git log --oneline ${base}..${WORK}

  - Landed upstream already?       revert the local copy
  - Could it be a plugin?          move it, shrink core to the extension point
  - Never submitted upstream?      open the PR from a branch off ${MIRROR}
`);
}

process.exit(failed ? 1 : 0);
