import assert from "node:assert/strict";
import test from "node:test";
import { buildApplication } from "../src/api/app.js";
import { loadEnvironment } from "../src/config/environment.js";
import type { BackendStores } from "../src/infrastructure/firestore/stores.js";
import { InMemoryProgramPlanStore, parseProgramPlanPayload, serializeProgramPlan } from "../src/modules/admin/programPlan.js";

const environment = loadEnvironment({
  NODE_ENV: "test",
  HOST: "127.0.0.1",
  PORT: "8080",
  LOG_LEVEL: "silent",
  FIREBASE_PROJECT_ID: "demo-program-plan",
  FIREBASE_AUTH_ISSUER: "https://securetoken.google.com/demo-program-plan",
  FIREBASE_AUTH_EMULATOR_HOST: "127.0.0.1:29199",
  FIRESTORE_EMULATOR_HOST: "127.0.0.1:28181",
  ADMINISTRATOR_EMAIL: "admin@local.patternly.test",
  ADMIN_WEB_ORIGIN: "http://127.0.0.1:4173",
  REPORT_RATE_LIMIT_HASH_SECRET: "test-only-report-rate-limit-secret-0123456789",
  DELETION_PSEUDONYM_KEYS_JSON: JSON.stringify([{ version: "test-v1", status: "active", keyBase64: Buffer.alloc(32, 7).toString("base64") }]),
  PRIVACY_RESPONSE_KEY_BASE64: Buffer.alloc(32, 11).toString("base64"),
  PRIVACY_AUDIT_HMAC_SECRET: "test-only-privacy-audit-hmac-secret-0123456789",
});

const plan = () => ({
  updated: "2026-12-09", source: "plan", note: "note",
  stages: [{ id: "S0", name: "Teraz", order: 0, desc: "opis" }],
  families: [{ id: "UI", name: "Program UI", desc: "opis" }],
  items: [
    { id: "UI-1", title: "Zadanie", family: "UI", stage: "S0", status: "w_toku", blocker: "", depends_on: [], note: "", ref: "" },
    { id: "UI-2", title: "Zadanie 2", family: "UI", stage: "S0", status: "zaplanowane", blocker: "", depends_on: ["UI-1"], note: "n", ref: "r", priority: "P1", size: "M", points: 3, group: "g", wave: null, flags: ["szkic"] },
  ],
  decisions: [{ id: "O1", question: "Q", blocks: "UI-2", status: "otwarta", rec: "A", source: "plan" }],
  blockers: [{ id: "B1", text: "T", blocks: "UI-2", who: "wykonawca", status: "otwarty", source: "plan" }],
  portions: [{ id: "0", name: "P", wave: 1, thread: 1, depends_on: [], goal: "cel" }],
  log: [{ date: "2026-12-09", text: "wpis" }],
});

function application(store: InMemoryProgramPlanStore, identity: { email: string; emailVerified: boolean } | null = { email: "admin@local.patternly.test", emailVerified: true }) {
  return buildApplication({
    environment,
    firestore: null,
    verifier: { verify: async () => {
      if (identity === null) throw new Error("firebase_token_invalid");
      return { provider: "firebase", subject: "admin-subject", email: identity.email, emailVerified: identity.emailVerified, authTime: Math.floor(Date.now() / 1000) };
    } },
    appCheckVerifier: null,
    stores: { programPlan: store } as unknown as BackendStores,
  });
}
const headers = { authorization: "Bearer test-token" };

test("administrator reads the published program plan", async () => {
  const store = new InMemoryProgramPlanStore();
  await store.write(plan());
  const app = application(store);
  try {
    const response = await app.inject({ method: "GET", url: "/v1/admin/program-plan", headers });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), plan());
  } finally { await app.close(); }
});

test("missing program plan answers 503 program_plan_unavailable", async () => {
  const app = application(new InMemoryProgramPlanStore());
  try {
    const response = await app.inject({ method: "GET", url: "/v1/admin/program-plan", headers });
    assert.equal(response.statusCode, 503);
    assert.deepEqual(response.json(), { error: { code: "program_plan_unavailable" } });
  } finally { await app.close(); }
});

test("malformed stored program plan answers 503 without leaking the payload", async () => {
  const bad = { ...plan(), items: [{ ...plan().items[0], status: "nieznany" }] };
  for (const payload of ["{not json", JSON.stringify(bad), JSON.stringify({ ...plan(), extra: "SECRET-MARKER" }), 42, "x".repeat(210 * 1024)]) {
    const app = application(new InMemoryProgramPlanStore(payload));
    try {
      const response = await app.inject({ method: "GET", url: "/v1/admin/program-plan", headers });
      assert.equal(response.statusCode, 503);
      assert.deepEqual(response.json(), { error: { code: "program_plan_unavailable" } });
      assert.equal(response.body.includes("SECRET-MARKER"), false);
    } finally { await app.close(); }
  }
});

test("program plan requires authentication and the verified administrator", async () => {
  const store = new InMemoryProgramPlanStore();
  await store.write(plan());
  const rejected = application(store, null);
  try {
    assert.equal((await rejected.inject({ method: "GET", url: "/v1/admin/program-plan" })).statusCode, 401);
    assert.equal((await rejected.inject({ method: "GET", url: "/v1/admin/program-plan", headers })).statusCode, 401);
  } finally { await rejected.close(); }
  for (const identity of [{ email: "other@example.com", emailVerified: true }, { email: "admin@local.patternly.test", emailVerified: false }]) {
    const app = application(store, identity);
    try {
      const response = await app.inject({ method: "GET", url: "/v1/admin/program-plan", headers });
      assert.equal(response.statusCode, 403);
      assert.deepEqual(response.json(), { error: { code: "administrator_required" } });
    } finally { await app.close(); }
  }
});

test("validator accepts the documented shape and rejects unknown fields, statuses and oversized payloads", () => {
  assert.deepEqual(parseProgramPlanPayload(serializeProgramPlan(plan())), plan());
  assert.throws(() => serializeProgramPlan({ ...plan(), stages: undefined }), { message: "program_plan_invalid" });
  assert.throws(() => serializeProgramPlan({ ...plan(), items: [{ ...plan().items[0], status: "done" }] }), { message: "program_plan_invalid" });
  assert.throws(() => serializeProgramPlan({ ...plan(), items: [{ ...plan().items[0], title: "x".repeat(401) }] }), { message: "program_plan_invalid" });
  assert.throws(() => serializeProgramPlan({ ...plan(), log: Array.from({ length: 201 }, () => ({ date: "d", text: "t" })) }), { message: "program_plan_invalid" });
});
