import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { assertEmulatorOnly, publishProgramPlan } from "./publishProgramPlan.mjs";

test("publisher refuses to run without a loopback Firestore emulator", async () => {
  assert.throws(() => assertEmulatorOnly({}), /requires_firestore_emulator/u);
  assert.throws(() => assertEmulatorOnly({ FIRESTORE_EMULATOR_HOST: "firestore.googleapis.com:443" }), /loopback/u);
  assert.doesNotThrow(() => assertEmulatorOnly({ FIRESTORE_EMULATOR_HOST: "127.0.0.1:28181" }));
  await assert.rejects(publishProgramPlan({ environment: {} }), /requires_firestore_emulator/u);
  await assert.rejects(publishProgramPlan({ environment: { FIRESTORE_EMULATOR_HOST: "127.0.0.1:12345", FIREBASE_PROJECT_ID: "real-project" } }), /demo_project/u);
});

test("publisher validates the plan before touching Firestore and never echoes the payload", async () => {
  const dir = await mkdtemp(join(tmpdir(), "program-plan-"));
  try {
    const path = join(dir, "plan.json");
    await writeFile(path, JSON.stringify({ updated: "x", secret: "LEAK-MARKER" }));
    await assert.rejects(
      publishProgramPlan({ path, environment: { FIRESTORE_EMULATOR_HOST: "127.0.0.1:12345", FIREBASE_PROJECT_ID: "demo-x" } }),
      (error) => error.message === "program_plan_invalid" && !error.message.includes("LEAK-MARKER"),
    );
  } finally { await rm(dir, { recursive: true, force: true }); }
});
