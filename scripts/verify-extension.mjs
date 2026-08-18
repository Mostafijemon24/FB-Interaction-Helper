#!/usr/bin/env node
/**
 * Static verification — confirms guard wiring exists in extension sources.
 * Run: node scripts/verify-extension.mjs
 */
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

const checks = [
  {
    file: "feed-overlay.js",
    mustInclude: [
      "getBlockingOverlays",
      "isInsideBlockingOverlay",
      "findCloseButton",
      "looksLikeFeedRoot"
    ]
  },
  {
    file: "content.js",
    mustInclude: [
      "function ensureFeedNotBlocked",
      "function closePostDialog",
      "findInlineFeedCommentComposer",
      "__fbhOverlay",
      "function findPostActionBar",
      "function releaseCommentFocus",
      "eligibleFeedPosts",
      "isInsideCommentThread",
    ]
  },
  {
    file: "manifest.json",
    mustInclude: ['"feed-overlay.js", "content.js"']
  },
  {
    file: "page-actions.js",
    mustInclude: [
      "function findPostActionBar",
      "feedPosts()",
      "isInsideCommentThread"
    ]
  }
];

let failed = 0;

for (const { file, mustInclude } of checks) {
  const src = readFileSync(join(root, file), "utf8");
  for (const needle of mustInclude) {
    if (!src.includes(needle)) {
      console.error(`FAIL ${file}: missing "${needle}"`);
      failed += 1;
    }
  }
}

/**
 * A `state.foo` that was never declared reads as undefined and throws at
 * runtime, which silently stalls the automation loop — catch it statically.
 */
{
  const src = readFileSync(join(root, "content.js"), "utf8");
  const block = src.match(/const state = \{([\s\S]*?)\n {2}\};/);
  if (!block) {
    console.error("FAIL content.js: could not locate the state object");
    failed += 1;
  } else {
    const declared = new Set(
      [...block[1].matchAll(/^\s{4}([A-Za-z_$][\w$]*):/gm)].map((m) => m[1])
    );
    const used = new Set([...src.matchAll(/\bstate\.([A-Za-z_$][\w$]*)/g)].map((m) => m[1]));
    for (const key of used) {
      if (!declared.has(key)) {
        console.error(`FAIL content.js: state.${key} is used but never declared in state`);
        failed += 1;
      }
    }
  }
}

for (const file of ["feed-overlay.js", "content.js", "page-actions.js", "background.js"]) {
  const r = spawnSync(process.execPath, ["--check", join(root, file)], { encoding: "utf8" });
  if (r.status !== 0) {
    console.error(`FAIL syntax ${file}:\n${r.stderr}`);
    failed += 1;
  }
}

const testRun = spawnSync(
  process.execPath,
  ["--test", join(root, "tests/feed-guards.test.mjs")],
  { encoding: "utf8", cwd: root }
);
if (testRun.status !== 0) {
  console.error("FAIL unit tests:\n", testRun.stdout, testRun.stderr);
  failed += 1;
}

if (failed) {
  console.error(`\n${failed} verification step(s) failed.`);
  process.exit(1);
}

console.log("OK — syntax, static wiring, and feed-guard unit tests passed.");
console.log("Manual check still needed: reload extension on facebook.com and watch one like + one comment cycle.");
