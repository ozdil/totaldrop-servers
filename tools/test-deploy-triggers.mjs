// SPDX-FileCopyrightText: 2026 The TotalDrop Contributors
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// node --test tools/test-deploy-triggers.mjs
//
// Verifies that .github/workflows/deploy-workers.yml only triggers Cloudflare
// Worker deploys on deployable Worker inputs (src/**, wrangler.jsonc,
// tsconfig.json), skips devDependency/test/doc-only updates that would
// otherwise block the cloudflare environment queue, fails loudly if any Worker
// adds runtime dependencies without re-evaluating lockfile triggers, and stays
// enforced by CI even when only deploy-workers.yml changes (totaldrop#706).

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";

const root = new URL("../", import.meta.url);
const read = (rel) => readFileSync(new URL(rel, root), "utf8");

const WORKERS = [
  { dir: "cloudflare-rendezvous", target: "rendezvous" },
  { dir: "cloudflare-relay", target: "relay" },
];

function extractPushPaths(workflow) {
  const match = workflow.match(/\n\s+paths:\n((?:\s+-\s+.+\n)+)/);
  assert.ok(match, "deploy-workers.yml must define on.push.paths");
  return match[1]
    .trim()
    .split("\n")
    .map((line) => line.replace(/^\s*-\s*/, "").trim());
}

function extractAwkScript(workflow) {
  const match = workflow.match(/list=\$\(printf '%s\\n' "\$files" \| awk '([\s\S]*?)'\)/);
  assert.ok(match, "deploy-workers.yml must define the targets awk script");
  return match[1];
}

function runDeployAwk(awkScript, paths) {
  const stdout = execFileSync("awk", [awkScript], {
    input: `${paths.join("\n")}\n`,
    encoding: "utf8",
  });
  return JSON.parse(stdout.trim()).sort();
}

function extractTopLevelBlock(yaml, key) {
  const start = yaml.search(new RegExp(`^${key}:\\r?\\n`, "m"));
  assert.notEqual(start, -1, `missing top-level YAML key "${key}:"`);
  const rest = yaml.slice(start);
  const next = rest.slice(key.length + 2).search(/^[A-Za-z0-9_-]+:/m);
  return next === -1 ? rest : rest.slice(0, key.length + 2 + next);
}

function extractJobBlock(yaml, jobName) {
  const start = yaml.search(new RegExp(`^  ${jobName}:\\r?\\n`, "m"));
  assert.notEqual(start, -1, `missing job "${jobName}:"`);
  const rest = yaml.slice(start);
  const bodyOffset = jobName.length + 4;
  const next = rest.slice(bodyOffset).search(/^  [A-Za-z0-9_-]+:/m);
  return next === -1 ? rest : rest.slice(0, bodyOffset + next);
}

test("Cloudflare Workers declare zero runtime dependencies (totaldrop#706)", () => {
  for (const { dir } of WORKERS) {
    const pkg = JSON.parse(read(`${dir}/package.json`));
    const runtimeDeps = [
      ...Object.keys(pkg.dependencies || {}),
      ...Object.keys(pkg.optionalDependencies || {}),
    ];
    assert.deepEqual(
      runtimeDeps,
      [],
      `${dir}/package.json gained runtime or optional dependencies (${runtimeDeps.join(", ")}); ` +
        "update .github/workflows/deploy-workers.yml to deploy on package-lock.json changes",
    );
  }
});

test("deploy-workers.yml push paths exclude devDependencies, tests, and docs for every Worker (totaldrop#706)", () => {
  const paths = extractPushPaths(read(".github/workflows/deploy-workers.yml"));
  const expected = ["rust-shared/tools/probe.mjs"];
  for (const { dir } of WORKERS) {
    assert.ok(!paths.includes(`${dir}/**`), `on.push.paths must not use broad ${dir}/**`);
    assert.ok(paths.includes(`${dir}/src/**`), `missing ${dir}/src/**`);
    assert.ok(paths.includes(`${dir}/wrangler.jsonc`), `missing ${dir}/wrangler.jsonc`);
    assert.ok(paths.includes(`${dir}/tsconfig.json`), `missing ${dir}/tsconfig.json`);
    expected.push(`${dir}/src/**`, `${dir}/wrangler.jsonc`, `${dir}/tsconfig.json`);
  }
  assert.ok(paths.includes("rust-shared/tools/probe.mjs"), "missing rust-shared/tools/probe.mjs");
  assert.deepEqual(
    [...paths].sort(),
    expected.sort(),
    "deploy-workers.yml on.push.paths must stay in exact lockstep with deployable inputs",
  );
});

test("deploy-workers.yml targets awk selects exact targets for deployable files and skips non-runtime edits (totaldrop#706)", () => {
  const workflow = read(".github/workflows/deploy-workers.yml");
  const awkScript = extractAwkScript(workflow);

  for (const { dir, target } of WORKERS) {
    // Deployable Worker inputs must trigger that exact Worker.
    assert.deepEqual(runDeployAwk(awkScript, [`${dir}/src/index.ts`]), [target]);
    assert.deepEqual(runDeployAwk(awkScript, [`${dir}/src/nested/helper.ts`]), [target]);
    assert.deepEqual(runDeployAwk(awkScript, [`${dir}/wrangler.jsonc`]), [target]);
    assert.deepEqual(runDeployAwk(awkScript, [`${dir}/tsconfig.json`]), [target]);

    // Non-deployable files (Dependabot devDeps, tests, READMEs, anchored siblings) must produce [].
    assert.deepEqual(runDeployAwk(awkScript, [`${dir}/package.json`]), []);
    assert.deepEqual(runDeployAwk(awkScript, [`${dir}/package-lock.json`]), []);
    assert.deepEqual(runDeployAwk(awkScript, [`${dir}/README.md`]), []);
    assert.deepEqual(runDeployAwk(awkScript, [`${dir}/test/unit.test.ts`]), []);
    assert.deepEqual(runDeployAwk(awkScript, [`${dir}/tsconfig.test.json`]), []);
    assert.deepEqual(runDeployAwk(awkScript, [`${dir}/.gitignore`]), []);
    assert.deepEqual(runDeployAwk(awkScript, [`${dir}/wrangler.jsonc.bak`]), []);
    assert.deepEqual(runDeployAwk(awkScript, [`${dir}/tsconfig.json.bak`]), []);
  }

  // Health probe triggers both Workers and stays strictly anchored.
  assert.deepEqual(runDeployAwk(awkScript, ["rust-shared/tools/probe.mjs"]), [
    "relay",
    "rendezvous",
  ]);
  assert.deepEqual(runDeployAwk(awkScript, ["rust-shared/tools/probe.mjs.bak"]), []);

  // Unrelated repository edits must produce [].
  assert.deepEqual(
    runDeployAwk(awkScript, [
      "README.md",
      "Cargo.toml",
      "rust-shared/totaldrop-rendezvous/src/lib.rs",
      ".github/workflows/deploy-workers.yml",
    ]),
    [],
  );

  // workflow_dispatch target mapping and unknown-base fallback must match the awk rules.
  const dispatchCases = {
    rendezvous: "cloudflare-rendezvous/src/",
    relay: "cloudflare-relay/src/",
  };
  for (const [target, sentinel] of Object.entries(dispatchCases)) {
    assert.ok(
      workflow.includes(`${target}) echo ${sentinel} ;;`),
      `workflow_dispatch case for ${target} must emit ${sentinel}`,
    );
    assert.deepEqual(runDeployAwk(awkScript, [sentinel]), [target]);
  }
  assert.ok(
    workflow.includes("both) printf '%s\\n' cloudflare-rendezvous/src/ cloudflare-relay/src/ ;;"),
    "workflow_dispatch case for both must emit both Worker src sentinels",
  );
  assert.ok(
    workflow.includes("files=$(printf '%s\\n' cloudflare-rendezvous/src/ cloudflare-relay/src/)"),
    "unknown-base fallback must emit both Worker src sentinels",
  );
  assert.deepEqual(runDeployAwk(awkScript, Object.values(dispatchCases)), ["relay", "rendezvous"]);
});

test("ci.yml and deploy-workers.yml always run this lockstep test, including on deploy-workers.yml-only PRs (totaldrop#706)", () => {
  const ci = read(".github/workflows/ci.yml");
  const onBlock = extractTopLevelBlock(ci, "on");
  assert.match(onBlock, /^\s+pull_request:/m, "ci.yml must run on pull_request");
  assert.match(onBlock, /^\s+push:/m, "ci.yml must run on push");
  assert.doesNotMatch(
    onBlock,
    /^\s+paths(?:-ignore)?:/m,
    "ci.yml must not filter paths in a way that could skip deploy-workers.yml-only PRs without updating this test",
  );

  const workersJob = extractJobBlock(ci, "workers");
  assert.doesNotMatch(
    workersJob,
    /^    if:/m,
    "ci.yml workers job must run unconditionally so deploy-workers.yml-only PRs always run the lockstep test",
  );
  assert.ok(
    workersJob.includes("node --test tools/test-deploy-triggers.mjs"),
    "ci.yml workers job must run node --test tools/test-deploy-triggers.mjs",
  );

  const gateJob = extractJobBlock(ci, "gate");
  assert.match(
    gateJob,
    /needs:\s*\[[^\]]*\bworkers\b[^\]]*\]/,
    "ci.yml gate job must require the workers job",
  );

  const deployWorkflow = read(".github/workflows/deploy-workers.yml");
  const verifyJob = extractJobBlock(deployWorkflow, "verify");
  assert.ok(
    verifyJob.includes("node --test tools/test-deploy-triggers.mjs"),
    "deploy-workers.yml verify job must run node --test tools/test-deploy-triggers.mjs",
  );
});
