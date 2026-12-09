// Publishes the work-plan JSON to the LOCAL Firestore emulator only (adminProgramPlan/current).
// There is intentionally no flag or option for any remote target.
//   FIRESTORE_EMULATOR_HOST=127.0.0.1:28181 FIREBASE_PROJECT_ID=demo-patternly-admin node scripts/publishProgramPlan.mjs [path]
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const DEFAULT_PROGRAM_PLAN_PATH = join(homedir(), "Desktop/Vaults/Patternly/Ogólne/Stan prac/programPlan.json");
const LOOPBACK_HOST = /^(?:127\.0\.0\.1|localhost|\[::1\]):[0-9]{2,5}$/u;

export function assertEmulatorOnly(environment = process.env) {
  const host = environment.FIRESTORE_EMULATOR_HOST;
  if (typeof host !== "string" || host === "") throw new Error("program_plan_publish_requires_firestore_emulator: set FIRESTORE_EMULATOR_HOST (emulator only; remote publishing is not supported)");
  if (!LOOPBACK_HOST.test(host)) throw new Error("program_plan_publish_requires_loopback_emulator");
}

export async function publishProgramPlan({ path = DEFAULT_PROGRAM_PLAN_PATH, environment = process.env } = {}) {
  assertEmulatorOnly(environment);
  const projectId = environment.FIREBASE_PROJECT_ID;
  if (typeof projectId !== "string" || !/^demo-[a-z0-9-]+$/u.test(projectId)) throw new Error("program_plan_publish_requires_demo_project: FIREBASE_PROJECT_ID must start with demo-");
  const { register } = await import("tsx/esm/api");
  const unregister = register();
  try {
    const { serializeProgramPlan, FirestoreProgramPlanStore } = await import("../src/modules/admin/programPlan.ts");
    let plan;
    try { plan = JSON.parse(await readFile(resolve(path), "utf8")); }
    catch (error) { throw new Error(error?.code === "ENOENT" ? "program_plan_file_missing" : "program_plan_file_unreadable"); }
    serializeProgramPlan(plan); // throws program_plan_invalid without echoing content
    const { initializeApp, deleteApp } = await import("firebase-admin/app");
    const { getFirestore } = await import("firebase-admin/firestore");
    const app = initializeApp({ projectId }, `program-plan-publisher-${process.pid}`);
    try {
      await new FirestoreProgramPlanStore(getFirestore(app)).write(plan);
    } finally { await deleteApp(app); }
    return { stages: plan.stages.length, families: plan.families.length, items: plan.items.length, decisions: plan.decisions.length, blockers: plan.blockers.length, portions: plan.portions.length, log: plan.log.length };
  } finally { await unregister(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const counts = await publishProgramPlan({ path: process.argv[2] ?? DEFAULT_PROGRAM_PLAN_PATH });
    console.log(`Program plan published to emulator: ${Object.entries(counts).map(([key, value]) => `${key}=${value}`).join(" ")}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "program_plan_publish_failed");
    process.exitCode = 1;
  }
}
