import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

test("content package publisher refuses to run without an explicit known project", () => {
  for (const args of [["--check", "/tmp/package"], ["--activate", "patternly-app", "/tmp/package"], ["--activate", "patternly-app-production"]]) {
    const result = spawnSync(process.execPath, ["--import", "tsx", "scripts/qa/activate-content-package.ts", ...args], { encoding: "utf8", env: { ...process.env, GCLOUD_BIN: "/usr/bin/false" } });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /usage: --check\|--activate/u);
  }
});
