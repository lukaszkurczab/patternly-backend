import { seedStagedErasureFixture } from "./stagedErasureFixtures.js";
import { assertFirestoreAccountErasureComplete, type StoredDeletionIdentity } from "../src/modules/account-lifecycle/firestoreAccountErasure.js";
import { attemptState } from "./progressFixtures.js";
import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";
import { getAuth } from "firebase-admin/auth";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { buildApplication, type ApplicationDependencies } from "../src/api/app.js";
import { loadEnvironment } from "../src/config/environment.js";
import { createFirebaseTokenVerifier } from "../src/infrastructure/firebase/verifier.js";
import { COLLECTIONS, identityDocumentId, progressDocumentId } from "../src/infrastructure/firestore/paths.js";
import { addUtcCalendarMonths } from "../src/infrastructure/time/utcCalendar.js";
import { createContentReportSchema } from "../src/modules/content-reports/contracts.js";
import { FixtureAccountLifecycleStore as FirestoreAccountLifecycleStore } from "./revenueCatDeletionFixture.js";
import { parsePseudonymKeyRing } from "../src/infrastructure/security/pseudonymKeyRing.js";
import { createMergeRecordFingerprint } from "../src/modules/users/merge.js";
import { TEST_APP_CHECK_TOKEN, accountRegistrationPayload, clearFirestore, createAuthUser, createEmulatorContext, createRegisteredAuthUser, createVerifiedAuthUser, firestore, registerAuthUser, setAuthCustomClaimsAndSignIn, testEnvironment, sessionRevocationId, type EmulatorContext, verifyAuthUser } from "./support.js";
import type { BackendStores } from "../src/infrastructure/firestore/stores.js";

const reportBody = (clientSubmissionId: string) => createContentReportSchema.parse({
  clientSubmissionId,
  trackId: "coding-interview-dsa-problem-solving",
  contentVersion: "2026.08.25",
  itemId: "two-sum-001",
  reason: "unclear_explanation",
  description: "The explanation does not identify why the invariant is safe.",
  context: {
    releasePackageId: "patternly-launch-2026-08-25-01",
    trackNode: "complexity_and_constraints",
    modeRoute: "practice_feedback_details",
    locale: "en",
    appBuild: "0.1.0",
    platform: "ios",
    occurredAt: "2026-08-25T10:00:00.000Z",
  },
});

const canonicalSyncPayload = (expectedAccountRevision: number, mutations: readonly Record<string, unknown>[], batchId = `batch-${expectedAccountRevision}`) => ({
  canonicalVersion: "canonical-json-v1",
  expectedAccountRevision,
  deviceId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  sessionId: "emulator-sync-session",
  batchId,
  highWatermark: expectedAccountRevision + 1,
  mutations,
});

// Inject only into purchase scenarios that need a successful fresh provider read.
const expiredPurchaseReader: NonNullable<ApplicationDependencies["revenueCatEntitlementReader"]> = {
  read: async () => ({
    entitlement: "premium", productId: "monthly", state: "expired",
    providerExpiresAt: null, providerGraceExpiresAt: null, providerObservedAt: new Date().toISOString(),
    projectId: "projtest", mapVersion: "test-expired-purchase-v1", environment: "SANDBOX", reason: null, sources: [],
  }),
};

let context: EmulatorContext;

function buildAppWithOverrides(overrides: Partial<BackendStores>, extras: Pick<ApplicationDependencies, "legalRequestEmailSender" | "revenueCatEntitlementReader"> = {}) {
  return buildApplication({
    environment: testEnvironment,
    firestore: null,
    verifier: createFirebaseTokenVerifier(testEnvironment),
    appCheckVerifier: { verify: async (token) => { if (token !== TEST_APP_CHECK_TOKEN) throw new Error("app_check_invalid"); } },
    stores: { ...context.stores, ...overrides },
    ...extras,
  });
}

test.before(async () => {
  context = createEmulatorContext();
  await clearFirestore();
});

test.afterEach(async () => {
  await clearFirestore();
});

test.after(async () => {
  await context.close();
});

test("Firebase verifier preserves an optional positive authorization generation and rejects malformed claims", async () => {
  const verifier = createFirebaseTokenVerifier(testEnvironment);
  assert.ok(verifier);
  const user = await createAuthUser();
  const withoutClaim = await verifier.verify(user.idToken);
  assert.equal("authorizationGeneration" in withoutClaim, false);

  const claimed = await setAuthCustomClaimsAndSignIn(user, { authorizationGeneration: 9 });
  assert.equal((await verifier.verify(claimed.idToken)).authorizationGeneration, 9);

  const malformed = await setAuthCustomClaimsAndSignIn(user, { authorizationGeneration: "9" });
  await assert.rejects(verifier.verify(malformed.idToken), { message: "firebase_authorization_generation_invalid" });
});

test("account guards require a current signed authorization generation while optional bearer stays guest without a token", async () => {
  const auth = await createRegisteredAuthUser(context);
  const appCheck = { "x-firebase-appcheck": TEST_APP_CHECK_TOKEN };
  const currentHeaders = { ...appCheck, authorization: `Bearer ${auth.idToken}` };
  assert.equal((await context.app.inject({ method: "GET", url: "/v1/me", headers: currentHeaders })).statusCode, 200);
  const userRef = firestore().collection(COLLECTIONS.users).doc(auth.userId);
  await userRef.update({ authorizationGeneration: FieldValue.delete(), authorizationState: "active" });
  assert.equal((await context.app.inject({ method: "GET", url: "/v1/me", headers: currentHeaders })).statusCode, 200);
  await userRef.update({ authorizationState: "rotating" });
  const inactiveLegacy = await context.app.inject({ method: "GET", url: "/v1/me", headers: currentHeaders });
  assert.equal(inactiveLegacy.statusCode, 401);
  assert.deepEqual(inactiveLegacy.json(), { error: { code: "account_deleted" } });
  await userRef.update({ authorizationState: "active", authorizationGeneration: 1 });

  const claimless = await setAuthCustomClaimsAndSignIn(auth, {});
  const missing = await context.app.inject({ method: "GET", url: "/v1/me", headers: { ...appCheck, authorization: `Bearer ${claimless.idToken}` } });
  assert.equal(missing.statusCode, 401);
  assert.deepEqual(missing.json(), { error: { code: "authorization_generation_required" } });

  const malformed = await setAuthCustomClaimsAndSignIn(auth, { authorizationGeneration: "1" });
  const invalid = await context.app.inject({ method: "GET", url: "/v1/me", headers: { ...appCheck, authorization: `Bearer ${malformed.idToken}` } });
  assert.equal(invalid.statusCode, 401);
  assert.deepEqual(invalid.json(), { error: { code: "authorization_generation_invalid" } });

  const stale = await setAuthCustomClaimsAndSignIn(auth, { authorizationGeneration: 2 });
  const rejected = await context.app.inject({ method: "GET", url: "/v1/me", headers: { ...appCheck, authorization: `Bearer ${stale.idToken}` } });
  assert.equal(rejected.statusCode, 401);
  assert.deepEqual(rejected.json(), { error: { code: "authorization_generation_stale" } });

  const anonymous = await context.app.inject({
    method: "POST", url: "/v1/content/reports", headers: appCheck,
    payload: reportBody("ce938e14-6a1b-4f33-b27e-646b492b1a11"),
  });
  assert.equal(anonymous.statusCode, 201);
  const staleOptional = await context.app.inject({
    method: "POST", url: "/v1/content/reports", headers: { ...appCheck, authorization: `Bearer ${stale.idToken}` },
    payload: reportBody("ce938e14-6a1b-4f33-b27e-646b492b1a12"),
  });
  assert.equal(staleOptional.statusCode, 401);
  assert.deepEqual(staleOptional.json(), { error: { code: "authorization_generation_stale" } });
});

test("session revocation rejects missing or stale generations before calling Firebase", async () => {
  const auth = await createRegisteredAuthUser(context);
  const operationId = sessionRevocationId();
  const before = context.revokedSubjects.length;
  await assert.rejects(context.stores.accountLifecycle.revokeSessions(auth.userId, undefined as unknown as number, operationId), { message: "authorization_generation_required" });
  await assert.rejects(context.stores.accountLifecycle.revokeSessions(auth.userId, 2, operationId), { message: "authorization_generation_conflict" });
  assert.equal(context.revokedSubjects.length, before);
  assert.equal((await firestore().collection(COLLECTIONS.users).doc(auth.userId).get()).get("securityOperation"), undefined);
  assert.equal((await firestore().collection(COLLECTIONS.sessionRevocationOperations).doc(operationId).get()).exists, false);
});

test("session revocation route returns typed 401 and 409 responses", async () => {
  const auth = await createRegisteredAuthUser(context);
  const operationId = sessionRevocationId();
  const headers = { "x-firebase-appcheck": TEST_APP_CHECK_TOKEN };
  const claimless = await setAuthCustomClaimsAndSignIn(auth, {});
  const missing = await context.app.inject({ method: "POST", url: "/v1/account/session/revoke", headers: { ...headers, authorization: `Bearer ${claimless.idToken}` }, payload: { operationId } });
  assert.equal(missing.statusCode, 401);
  assert.deepEqual(missing.json(), { error: { code: "authorization_generation_required" } });

  const stale = await setAuthCustomClaimsAndSignIn(auth, { authorizationGeneration: 2 });
  const staleResponse = await context.app.inject({ method: "POST", url: "/v1/account/session/revoke", headers: { ...headers, authorization: `Bearer ${stale.idToken}` }, payload: { operationId } });
  assert.equal(staleResponse.statusCode, 401);
  assert.deepEqual(staleResponse.json(), { error: { code: "authorization_generation_stale" } });

  const lifecycle = new Proxy(context.stores.accountLifecycle, {
    get(target, property, receiver) {
      if (property === "revokeSessions") return async () => { throw new Error("session_revocation_operation_conflict"); };
      return Reflect.get(target, property, receiver);
    },
  });
  const conflictApp = buildAppWithOverrides({ accountLifecycle: lifecycle });
  try {
    const conflict = await conflictApp.inject({ method: "POST", url: "/v1/account/session/revoke", headers: { ...headers, authorization: `Bearer ${auth.idToken}` }, payload: { operationId } });
    assert.equal(conflict.statusCode, 409);
    assert.deepEqual(conflict.json(), { error: { code: "session_revocation_operation_conflict" } });
  } finally {
    await conflictApp.close();
  }
});

test("session revocation binds a single live operation, reports same-operation progress, and replays completion", async () => {
  const auth = await createRegisteredAuthUser(context);
  const operationId = sessionRevocationId();
  let calls = 0;
  let providerEntered!: () => void;
  let releaseProvider!: () => void;
  const entered = new Promise<void>((resolve) => { providerEntered = resolve; });
  const blocked = new Promise<void>((resolve) => { releaseProvider = resolve; });
  const store = new FirestoreAccountLifecycleStore(firestore(), {
    createCustomToken: async () => "unused",
    revokeRefreshTokens: async () => { calls += 1; providerEntered(); await blocked; },
    deleteUser: async () => undefined,
  }, parsePseudonymKeyRing(testEnvironment.deletionPseudonymKeysJson));

  const first = store.revokeSessions(auth.userId, 1, operationId);
  await entered;
  await assert.rejects(store.revokeSessions(auth.userId, 1, operationId), { message: "session_revocation_in_progress" });
  await assert.rejects(store.revokeSessions(auth.userId, 1, sessionRevocationId()), { message: "session_revocation_operation_conflict" });
  assert.equal(calls, 1);
  releaseProvider();
  assert.deepEqual(await first, { status: "revoked", operationId, customToken: "unused" });
  assert.deepEqual(await store.revokeSessions(auth.userId, 1, operationId), { status: "revoked", operationId, customToken: "unused" });
  assert.equal(calls, 1);
  const operation = (await firestore().collection(COLLECTIONS.sessionRevocationOperations).doc(operationId).get()).data();
  assert.equal(operation?.status, "revoked");
  assert.equal("subject" in (operation ?? {}), false);
  assert.equal("customToken" in (operation ?? {}), false);
  assert.equal((await firestore().collection(COLLECTIONS.users).doc(auth.userId).get()).get("securityOperation"), undefined);
});

test("same-operation replay and finalization reject an altered slot authorization generation", async () => {
  const auth = await createRegisteredAuthUser(context);
  const operationId = sessionRevocationId();
  let providerEntered!: () => void;
  let releaseProvider!: () => void;
  const entered = new Promise<void>((resolve) => { providerEntered = resolve; });
  const blocked = new Promise<void>((resolve) => { releaseProvider = resolve; });
  let calls = 0;
  const store = new FirestoreAccountLifecycleStore(firestore(), {
    createCustomToken: async () => "unused",
    revokeRefreshTokens: async () => { calls += 1; providerEntered(); await blocked; },
    deleteUser: async () => undefined,
  }, parsePseudonymKeyRing(testEnvironment.deletionPseudonymKeysJson));
  const oldOwner = store.revokeSessions(auth.userId, 1, operationId);
  await entered;
  const userRef = firestore().collection(COLLECTIONS.users).doc(auth.userId);
  await userRef.update({ "securityOperation.expectedAuthorizationGeneration": 2 });
  await assert.rejects(store.revokeSessions(auth.userId, 1, operationId), { message: "session_revocation_operation_conflict" });
  assert.equal(calls, 1);
  const alteredSlot = (await userRef.get()).get("securityOperation");
  releaseProvider();
  await assert.rejects(oldOwner, { message: "session_revocation_operation_conflict" });
  assert.deepEqual((await userRef.get()).get("securityOperation"), alteredSlot);
  assert.equal((await firestore().collection(COLLECTIONS.sessionRevocationOperations).doc(operationId).get()).get("status"), "pending");
});

test("session revocation failure can retry and expired owners cannot finalize over a newer fence", async () => {
  const auth = await createRegisteredAuthUser(context);
  const operationId = sessionRevocationId();
  let calls = 0;
  const store = new FirestoreAccountLifecycleStore(firestore(), {
    createCustomToken: async () => "unused",
    revokeRefreshTokens: async () => { calls += 1; if (calls === 1) throw new Error("temporary_provider_failure"); },
    deleteUser: async () => undefined,
  }, parsePseudonymKeyRing(testEnvironment.deletionPseudonymKeysJson));
  await assert.rejects(store.revokeSessions(auth.userId, 1, operationId), { message: "session_revocation_failed" });
  assert.equal((await firestore().collection(COLLECTIONS.sessionRevocationOperations).doc(operationId).get()).get("status"), "failed");
  assert.deepEqual(await store.revokeSessions(auth.userId, 1, operationId), { status: "revoked", operationId, customToken: "unused" });
  assert.equal(calls, 2);

  const racedOperationId = sessionRevocationId();
  let firstEntered!: () => void;
  let releaseFirst!: () => void;
  const entered = new Promise<void>((resolve) => { firstEntered = resolve; });
  const blocked = new Promise<void>((resolve) => { releaseFirst = resolve; });
  let raceCalls = 0;
  const racedStore = new FirestoreAccountLifecycleStore(firestore(), {
    createCustomToken: async () => "unused",
    revokeRefreshTokens: async () => { raceCalls += 1; if (raceCalls === 1) { firstEntered(); await blocked; } },
    deleteUser: async () => undefined,
  }, parsePseudonymKeyRing(testEnvironment.deletionPseudonymKeysJson));
  const oldOwner = racedStore.revokeSessions(auth.userId, 1, racedOperationId);
  await entered;
  const userRef = firestore().collection(COLLECTIONS.users).doc(auth.userId);
  const occupied = (await userRef.get()).get("securityOperation") as Record<string, unknown>;
  await userRef.update({ "securityOperation.leaseUntil": Timestamp.fromMillis(Date.now() - 1) });
  assert.deepEqual(await racedStore.revokeSessions(auth.userId, 1, racedOperationId), { status: "revoked", operationId: racedOperationId, customToken: "unused" });
  releaseFirst();
  await assert.rejects(oldOwner, { message: "session_revocation_operation_conflict" });
  assert.equal(raceCalls, 2);
  assert.equal((await firestore().collection(COLLECTIONS.sessionRevocationOperations).doc(racedOperationId).get()).get("status"), "revoked");
  assert.equal((await userRef.get()).get("securityOperation"), undefined);
  assert.equal(typeof occupied.fence, "string");
});

test("completed session revocation retries replacement-token issuance without revoking twice", async () => {
  const auth = await createRegisteredAuthUser(context);
  const operationId = sessionRevocationId();
  let revokeCalls = 0;
  let mintCalls = 0;
  const store = new FirestoreAccountLifecycleStore(firestore(), {
    createCustomToken: async (_subject, claims) => {
      mintCalls += 1;
      assert.deepEqual(claims, { authorizationGeneration: 1 });
      if (mintCalls === 1) throw new Error("temporary_token_failure");
      return "replacement-token";
    },
    revokeRefreshTokens: async () => { revokeCalls += 1; },
    deleteUser: async () => undefined,
  }, parsePseudonymKeyRing(testEnvironment.deletionPseudonymKeysJson));

  await assert.rejects(store.revokeSessions(auth.userId, 1, operationId), { message: "session_reissue_failed" });
  assert.equal(revokeCalls, 1);
  const operationRef = firestore().collection(COLLECTIONS.sessionRevocationOperations).doc(operationId);
  const completed = (await operationRef.get()).data();
  assert.equal(completed?.status, "revoked");
  assert.equal("subject" in (completed ?? {}), false);
  assert.equal("customToken" in (completed ?? {}), false);

  assert.deepEqual(await store.revokeSessions(auth.userId, 1, operationId), {
    status: "revoked",
    operationId,
    customToken: "replacement-token",
  });
  assert.equal(revokeCalls, 1);
  assert.equal(mintCalls, 2);
});

test("session revocation finalization preserves its slot when account generation or state changes during Firebase work", async () => {
  for (const scenario of [
    { name: "rotation", changes: { authorizationGeneration: 2 }, message: "authorization_generation_conflict" },
    { name: "state", changes: { authorizationState: "rotating" }, message: "account_deleted" },
  ] as const) {
    const auth = await createRegisteredAuthUser(context);
    const operationId = sessionRevocationId();
    let providerEntered!: () => void;
    let releaseProvider!: () => void;
    const entered = new Promise<void>((resolve) => { providerEntered = resolve; });
    const blocked = new Promise<void>((resolve) => { releaseProvider = resolve; });
    const store = new FirestoreAccountLifecycleStore(firestore(), {
      createCustomToken: async () => "unused",
      revokeRefreshTokens: async () => { providerEntered(); await blocked; },
      deleteUser: async () => undefined,
    }, parsePseudonymKeyRing(testEnvironment.deletionPseudonymKeysJson));
    const result = store.revokeSessions(auth.userId, 1, operationId);
    await entered;
    const userRef = firestore().collection(COLLECTIONS.users).doc(auth.userId);
    const slotBefore = (await userRef.get()).get("securityOperation");
    await userRef.update(scenario.changes);
    releaseProvider();
    await assert.rejects(result, { message: scenario.message });
    assert.deepEqual((await userRef.get()).get("securityOperation"), slotBefore);
    assert.equal((await firestore().collection(COLLECTIONS.sessionRevocationOperations).doc(operationId).get()).get("status"), "pending");
  }
});

test("legal case creation fences authenticated and optional-bearer accounts before creating a case or sending email", async () => {
  const sent: string[] = [];
  const sender: import("../src/modules/legal-requests/store.js").LegalRequestEmailSender = { send: async (input) => { sent.push(input.requestId); } };
  for (const route of ["/v1/legal-requests", "/v1/public/legal-requests"] as const) {
    const auth = await registerAuthUser(context, await createVerifiedAuthUser());
    const userRef = firestore().collection(COLLECTIONS.users).doc(auth.userId);
    const original = context.stores.legalRequests;
    const legalRequests = new Proxy(original, {
      get(target, property) {
        const value = Reflect.get(target, property, target) as unknown;
        if (property !== "create" || typeof value !== "function") return value;
        return async (...args: Parameters<BackendStores["legalRequests"]["create"]>) => {
          await userRef.update({ authorizationGeneration: 2 });
          return value.apply(target, args);
        };
      },
    });
    const app = buildAppWithOverrides({ legalRequests }, { legalRequestEmailSender: sender });
    const response = await app.inject({
      method: "POST",
      url: route,
      headers: { authorization: `Bearer ${auth.idToken}`, "x-firebase-appcheck": TEST_APP_CHECK_TOKEN },
      payload: route === "/v1/legal-requests"
        ? { kind: "complaint", narrative: "The paid feature was not available." }
        : { email: auth.email, kind: "complaint", narrative: "The paid feature was not available." },
    });
    await app.close();
    assert.equal(response.statusCode, 409, route);
    assert.deepEqual(response.json(), { error: { code: "authorization_generation_conflict" } });
  }
  assert.equal((await firestore().collection("legalRequests").get()).size, 0);
  assert.equal((await firestore().collection("legalRequestRateLimits").get()).size, 0);
  assert.deepEqual(sent, []);

  const guestApp = buildAppWithOverrides({}, { legalRequestEmailSender: sender });
  const guest = await guestApp.inject({
    method: "POST", url: "/v1/public/legal-requests", headers: { "x-firebase-appcheck": TEST_APP_CHECK_TOKEN },
    payload: { email: "guest-legal@example.com", kind: "withdrawal" },
  });
  await guestApp.close();
  assert.equal(guest.statusCode, 201);
  assert.equal(sent.length, 1);
});

test("legal acceptance and purchase confirmation transactions reject a generation rotated after the request guard", async (t) => {
  const purchaseContext = { app: buildAppWithOverrides({}, { revenueCatEntitlementReader: expiredPurchaseReader }) };
  t.after(() => purchaseContext.app.close());
  async function appThatChangesAccountBefore(method: "recordLegalAcceptance" | "recordPurchaseConfirmation", userId: string, changes: Readonly<Record<string, unknown>> = { authorizationGeneration: 2, authorizationState: "rotating" }) {
    const originalUsers = context.stores.users;
    let rotated = false;
    const users = new Proxy(originalUsers, {
      get(target, property) {
        const value = Reflect.get(target, property, target) as unknown;
        if (property === method && typeof value === "function") {
          return async (...args: unknown[]) => {
            if (!rotated) {
              rotated = true;
              await firestore().collection(COLLECTIONS.users).doc(userId).update(changes);
            }
            return value.apply(target, args);
          };
        }
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    return buildApplication({
      environment: testEnvironment,
      firestore: null,
      verifier: createFirebaseTokenVerifier(testEnvironment),
      appCheckVerifier: { verify: async (token) => { if (token !== TEST_APP_CHECK_TOKEN) throw new Error("app_check_invalid"); } },
      stores: { ...context.stores, users },
      revenueCatEntitlementReader: expiredPurchaseReader,
    });
  }

  const legalAuth = await createRegisteredAuthUser(context);
  const legalApp = await appThatChangesAccountBefore("recordLegalAcceptance", legalAuth.userId);
  const legalResponse = await legalApp.inject({
    method: "POST", url: "/v1/legal-acceptances",
    headers: { authorization: `Bearer ${legalAuth.idToken}`, "x-firebase-appcheck": TEST_APP_CHECK_TOKEN },
    payload: { termsVersion: "generation-race-legal", minimumAgeConfirmed: 18 },
  });
  await legalApp.close();
  assert.equal(legalResponse.statusCode, 409);
  assert.deepEqual(legalResponse.json(), { error: { code: "authorization_generation_conflict" } });
  const legalEvidence = await firestore().collection(COLLECTIONS.users).doc(legalAuth.userId).collection("legalAcceptances").doc("terms-generation-race-legal").get();
  assert.equal(legalEvidence.exists, false);

  const inactiveAuth = await createRegisteredAuthUser(context);
  const inactiveApp = await appThatChangesAccountBefore("recordLegalAcceptance", inactiveAuth.userId, { authorizationState: "deleting" });
  const inactiveResponse = await inactiveApp.inject({
    method: "POST", url: "/v1/legal-acceptances",
    headers: { authorization: `Bearer ${inactiveAuth.idToken}`, "x-firebase-appcheck": TEST_APP_CHECK_TOKEN },
    payload: { termsVersion: "generation-race-inactive", minimumAgeConfirmed: 18 },
  });
  await inactiveApp.close();
  assert.equal(inactiveResponse.statusCode, 401);
  assert.deepEqual(inactiveResponse.json(), { error: { code: "account_deleted" } });
  const inactiveEvidence = await firestore().collection(COLLECTIONS.users).doc(inactiveAuth.userId).collection("legalAcceptances").doc("terms-generation-race-inactive").get();
  assert.equal(inactiveEvidence.exists, false);

  const purchaseAuth = await createRegisteredAuthUser(purchaseContext);
  const purchasePayload = { confirmationId: "00000000-0000-4000-8000-000000000091", termsVersion: "test-baseline-v1", productIdentifier: "monthly", storefrontPrice: "29,99 zł", locale: "pl", immediateStartRequested: true };
  const purchaseHeaders = { authorization: `Bearer ${purchaseAuth.idToken}`, "x-firebase-appcheck": TEST_APP_CHECK_TOKEN };
  const first = await purchaseContext.app.inject({ method: "POST", url: "/v1/purchase-confirmations", headers: purchaseHeaders, payload: purchasePayload });
  assert.equal(first.statusCode, 201);
  const purchaseApp = await appThatChangesAccountBefore("recordPurchaseConfirmation", purchaseAuth.userId);
  const replay = await purchaseApp.inject({ method: "POST", url: "/v1/purchase-confirmations", headers: purchaseHeaders, payload: purchasePayload });
  await purchaseApp.close();
  assert.equal(replay.statusCode, 409);
  assert.deepEqual(replay.json(), { error: { code: "authorization_generation_conflict" } });
  const confirmations = await firestore().collection(COLLECTIONS.users).doc(purchaseAuth.userId).collection("purchaseConfirmations").get();
  assert.equal(confirmations.size, 1);
});

test("privacy request create and response audit reject authorization rotated after the route guard", async () => {
  const auth = await createRegisteredAuthUser(context);
  const headers = { authorization: `Bearer ${auth.idToken}`, "x-firebase-appcheck": TEST_APP_CHECK_TOKEN };
  const userRef = firestore().collection(COLLECTIONS.users).doc(auth.userId);

  async function appThatChangesBefore(method: "createAccount" | "readAccount", changes: Readonly<Record<string, unknown>> = { authorizationGeneration: 2 }) {
    const original = context.stores.privacyRequests;
    let rotated = false;
    const privacyRequests = new Proxy(original, {
      get(target, property) {
        const value = Reflect.get(target, property, target) as unknown;
        if (property === method && typeof value === "function") return async (...args: unknown[]) => {
          if (!rotated) {
            rotated = true;
            await userRef.update(changes);
          }
          return value.apply(target, args);
        };
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    return buildApplication({
      environment: testEnvironment,
      firestore: null,
      verifier: createFirebaseTokenVerifier(testEnvironment),
      appCheckVerifier: { verify: async (token) => { if (token !== TEST_APP_CHECK_TOKEN) throw new Error("app_check_invalid"); } },
      stores: { ...context.stores, privacyRequests },
    });
  }

  const createRaceApp = await appThatChangesBefore("createAccount");
  const rejectedCreate = await createRaceApp.inject({ method: "POST", url: "/v1/privacy-requests", headers, payload: { right: "access" } });
  await createRaceApp.close();
  assert.equal(rejectedCreate.statusCode, 409);
  assert.deepEqual(rejectedCreate.json(), { error: { code: "authorization_generation_conflict" } });
  assert.equal((await firestore().collection(COLLECTIONS.privacyRequests).where("userId", "==", auth.userId).get()).size, 0);
  assert.equal((await firestore().collection(COLLECTIONS.privacyRequestSecrets).get()).size, 0);

  await userRef.update({ authorizationGeneration: 1, authorizationState: "active" });
  const inactiveCreateApp = await appThatChangesBefore("createAccount", { authorizationState: "deleting" });
  const inactiveCreate = await inactiveCreateApp.inject({ method: "POST", url: "/v1/privacy-requests", headers, payload: { right: "access" } });
  await inactiveCreateApp.close();
  assert.equal(inactiveCreate.statusCode, 401);
  assert.deepEqual(inactiveCreate.json(), { error: { code: "account_deleted" } });
  assert.equal((await firestore().collection(COLLECTIONS.privacyRequests).where("userId", "==", auth.userId).get()).size, 0);
  await userRef.update({ authorizationState: "active" });
  const created = await context.app.inject({ method: "POST", url: "/v1/privacy-requests", headers, payload: { right: "access" } });
  assert.equal(created.statusCode, 201);
  const requestId = created.json().request.requestId as string;
  const unavailableRaceApp = await appThatChangesBefore("readAccount");
  const rejectedUnavailableRead = await unavailableRaceApp.inject({ method: "GET", url: `/v1/privacy-requests/${requestId}`, headers });
  await unavailableRaceApp.close();
  assert.equal(rejectedUnavailableRead.statusCode, 409);
  assert.deepEqual(rejectedUnavailableRead.json(), { error: { code: "authorization_generation_conflict" } });
  assert.equal("response" in rejectedUnavailableRead.json(), false);
  assert.equal((await firestore().collection(COLLECTIONS.privacyRequests).doc(requestId).collection(COLLECTIONS.privacyRequestAudit).where("event", "==", "response_read").get()).size, 0);
  await userRef.update({ authorizationGeneration: 1, authorizationState: "active" });
  const noResponseYet = await context.app.inject({ method: "GET", url: `/v1/privacy-requests/${requestId}`, headers });
  assert.equal(noResponseYet.statusCode, 200);
  assert.equal(noResponseYet.json().response, null);
  assert.equal((await firestore().collection(COLLECTIONS.privacyRequests).doc(requestId).collection(COLLECTIONS.privacyRequestAudit).where("event", "==", "response_read").get()).size, 0);

  const admin = await createVerifiedAuthUser("lukasz.kurczab@gmail.com");
  const adminHeaders = { authorization: `Bearer ${admin.idToken}`, "x-firebase-appcheck": TEST_APP_CHECK_TOKEN };
  const start = await context.app.inject({ method: "PATCH", url: `/v1/admin/privacy-requests/${requestId}`, headers: adminHeaders, payload: { action: "start_review", expectedRevision: 0 } });
  assert.equal(start.statusCode, 200);
  const prepare = await context.app.inject({ method: "PATCH", url: `/v1/admin/privacy-requests/${requestId}`, headers: adminHeaders, payload: { action: "prepare_response", expectedRevision: 1, outcome: "refused", response: "No qualifying data is available", reason: "No qualifying data is available", complaintInformationIncluded: true, executionEvidence: "operator_refusal_decision" } });
  assert.equal(prepare.statusCode, 200, prepare.body);
  const deliver = await context.app.inject({ method: "PATCH", url: `/v1/admin/privacy-requests/${requestId}`, headers: adminHeaders, payload: { action: "deliver", expectedRevision: 2 } });
  assert.equal(deliver.statusCode, 200);

  const readRaceApp = await appThatChangesBefore("readAccount");
  const rejectedRead = await readRaceApp.inject({ method: "GET", url: `/v1/privacy-requests/${requestId}`, headers });
  await readRaceApp.close();
  assert.equal(rejectedRead.statusCode, 409);
  assert.deepEqual(rejectedRead.json(), { error: { code: "authorization_generation_conflict" } });
  assert.equal((await firestore().collection(COLLECTIONS.privacyRequests).doc(requestId).collection(COLLECTIONS.privacyRequestAudit).where("event", "==", "response_read").get()).size, 0);
  assert.equal((await firestore().collection(COLLECTIONS.privacyRequests).doc(requestId).collection(COLLECTIONS.privacyRequestAudit).get()).docs.some((document) => document.data().event === "response_read"), false);

  await userRef.update({ authorizationGeneration: 1, authorizationState: "active" });
  const successfulRead = await context.app.inject({ method: "GET", url: `/v1/privacy-requests/${requestId}`, headers });
  assert.equal(successfulRead.statusCode, 200);
  assert.equal(successfulRead.json().response, "No qualifying data is available");
  assert.equal((await firestore().collection(COLLECTIONS.privacyRequests).doc(requestId).collection(COLLECTIONS.privacyRequestAudit).where("event", "==", "response_read").get()).size, 1);
});

test("a new Firebase identity cannot create a Patternly account through bearer or optional-bearer routes", async () => {
  const auth = await createAuthUser();
  const bearer = await context.app.inject({ method: "GET", url: "/v1/me", headers: { authorization: `Bearer ${auth.idToken}`, "x-firebase-appcheck": TEST_APP_CHECK_TOKEN } });
  assert.equal(bearer.statusCode, 404);
  assert.deepEqual(bearer.json(), { error: { code: "account_not_found" } });
  const optionalApp = buildApplication({
    environment: testEnvironment,
    firestore: null,
    verifier: { verify: async () => ({ provider: "firebase", subject: auth.localId, email: auth.email, emailVerified: false, authTime: Math.floor(Date.now() / 1_000) }) },
    appCheckVerifier: { verify: async () => {} },
    stores: context.stores,
  });
  const optionalBearer = await optionalApp.inject({
    method: "POST",
    url: "/v1/content/reports",
    headers: { authorization: "Bearer verified-new-identity", "x-firebase-appcheck": "verified-app" },
    payload: reportBody("1f61e3f3-f23e-467c-b92a-9b8fd0514f25"),
  });
  await optionalApp.close();
  assert.equal(optionalBearer.statusCode, 404);
  assert.deepEqual(optionalBearer.json(), { error: { code: "account_not_found" } });
  const users = await firestore().collection("users").get();
  const identities = await firestore().collection("identityMappings").get();
  assert.equal(users.size, 0);
  assert.equal(identities.size, 0);
  assert.equal((await firestore().collection("contentReports").get()).size, 0);
});

test("explicit registration is atomic under concurrency and replay never changes existing legal evidence", async () => {
  const auth = await createAuthUser();
  const headers = { authorization: `Bearer ${auth.idToken}`, "x-firebase-appcheck": TEST_APP_CHECK_TOKEN };
  const payload = { ...accountRegistrationPayload, termsVersion: "2026-09-05", privacyPolicyVersion: "2026-09-05" };
  const [first, second] = await Promise.all([
    context.app.inject({ method: "POST", url: "/v1/account/registration", headers, payload }),
    context.app.inject({ method: "POST", url: "/v1/account/registration", headers, payload }),
  ]);
  assert.deepEqual([first.statusCode, second.statusCode].sort(), [200, 201]);
  const created = [first, second].find((response) => response.statusCode === 201)!;
  const existing = [first, second].find((response) => response.statusCode === 200)!;
  assert.equal(created.json().registration.created, true);
  assert.equal(existing.json().registration.created, false);
  assert.equal(existing.json().registration.acceptance, null);
  assert.equal(existing.json().registration.user.id, created.json().registration.user.id);
  assert.equal(created.json().registration.acceptance.termsVersion, payload.termsVersion);
  assert.equal(created.json().registration.acceptance.termsLocale, "en");
  assert.equal(created.json().registration.acceptance.privacyPolicyVersion, payload.privacyPolicyVersion);
  assert.equal(created.json().registration.acceptance.privacyPolicyLocale, "en");
  assert.equal(created.json().registration.acceptance.privacyPolicyAcknowledged, true);
  assert.equal(typeof created.json().registration.acceptance.acceptedAt, "string");
  assert.deepEqual(Object.keys(created.json().registration.acceptance).sort(), ["acceptedAt", "privacyPolicyAcknowledged", "privacyPolicyLocale", "privacyPolicyVersion", "termsLocale", "termsVersion"]);
  const replay = await context.app.inject({ method: "POST", url: "/v1/account/registration", headers, payload: { ...payload, termsVersion: "2026-09-06", termsLocale: "pl", privacyPolicyVersion: "2026-09-06", privacyPolicyLocale: "pl" } });
  assert.equal(replay.statusCode, 200);
  assert.equal(replay.json().registration.created, false);
  assert.equal(replay.json().registration.acceptance, null);
  assert.equal(replay.json().registration.user.acceptedTermsVersion, payload.termsVersion);
  const users = await firestore().collection("users").get();
  const identities = await firestore().collection("identityMappings").get();
  assert.equal(users.size, 1);
  assert.equal(identities.size, 1);
  assert.equal(identities.docs[0]?.data().userId, created.json().registration.user.id);
  assert.equal(identities.docs[0]?.data().provider, "firebase");
  assert.equal(identities.docs[0]?.data().subject, auth.localId);
  const registeredUser = (await firestore().collection(COLLECTIONS.users).doc(created.json().registration.user.id).get()).data();
  assert.equal(registeredUser?.authorizationGeneration, 1);
  assert.equal(registeredUser?.authorizationState, "active");
  assert.equal(registeredUser?.authorizationRotatedAtSeconds, 0);
  const evidence = await firestore().collection("users").doc(created.json().registration.user.id).collection("legalAcceptances").get();
  assert.equal(evidence.size, 1);
  assert.deepEqual({
    kind: evidence.docs[0]?.data().kind,
    privacyPolicyAcknowledged: evidence.docs[0]?.data().privacyPolicyAcknowledged,
    privacyPolicyLocale: evidence.docs[0]?.data().privacyPolicyLocale,
    privacyPolicyVersion: evidence.docs[0]?.data().privacyPolicyVersion,
    termsLocale: evidence.docs[0]?.data().termsLocale,
    termsVersion: evidence.docs[0]?.data().termsVersion,
  }, {
    kind: "terms_acceptance_and_privacy_acknowledgement",
    privacyPolicyAcknowledged: true,
    privacyPolicyLocale: "en",
    privacyPolicyVersion: "2026-09-05",
    termsLocale: "en",
    termsVersion: "2026-09-05",
  });
  assert.deepEqual(Object.keys(evidence.docs[0]?.data() ?? {}).sort(), ["acceptedAt", "kind", "privacyPolicyAcknowledged", "privacyPolicyLocale", "privacyPolicyVersion", "termsLocale", "termsVersion"]);
  const currentSession = await setAuthCustomClaimsAndSignIn(auth, { authorizationGeneration: 1 });
  const me = await context.app.inject({ method: "GET", url: "/v1/me", headers: { authorization: `Bearer ${currentSession.idToken}`, "x-firebase-appcheck": TEST_APP_CHECK_TOKEN } });
  assert.equal(me.statusCode, 200);
  assert.equal(me.json().user.id, created.json().registration.user.id);
});

test("session exchange pins the active generation, supports legacy generation one, and rejects barriers or non-active accounts", async () => {
  const auth = await createAuthUser();
  const tokensBeforeExchange = context.customTokenSubjects.length;
  const headers = { authorization: `Bearer ${auth.idToken}`, "x-firebase-appcheck": TEST_APP_CHECK_TOKEN };
  const { userId } = await registerAuthUser(context, auth);
  const userRef = firestore().collection(COLLECTIONS.users).doc(userId);
  const legalEvidenceBefore = (await userRef.collection("legalAcceptances").get()).docs.map((document) => ({ id: document.id, data: document.data() }));
  assert.ok(legalEvidenceBefore.length > 0);

  await userRef.update({ authorizationGeneration: FieldValue.delete(), authorizationState: FieldValue.delete(), authorizationRotatedAtSeconds: FieldValue.delete() });
  const noBody = await context.app.inject({ method: "POST", url: "/v1/account/session/exchange", headers });
  assert.equal(noBody.statusCode, 200);
  assert.deepEqual(context.customTokenClaims.at(-1), { authorizationGeneration: 1 });
  const legacy = await context.app.inject({ method: "POST", url: "/v1/account/session/exchange", headers, payload: {} });
  assert.equal(legacy.statusCode, 200);
  assert.deepEqual(legacy.json(), { customToken: "fixture-custom-token" });
  assert.equal(legacy.headers["cache-control"], "private, no-store");
  assert.equal(context.customTokenSubjects.at(-1), auth.localId);
  assert.equal(context.customTokenSubjects.length, tokensBeforeExchange + 2);
  assert.deepEqual(context.customTokenClaims.at(-1), { authorizationGeneration: 1 });
  assert.deepEqual((await userRef.collection("legalAcceptances").get()).docs.map((document) => ({ id: document.id, data: document.data() })), legalEvidenceBefore);
  const invalidBody = await context.app.inject({ method: "POST", url: "/v1/account/session/exchange", headers, payload: { unexpected: true } });
  assert.equal(invalidBody.statusCode, 400);

  await userRef.update({ authorizationGeneration: 7, authorizationState: "active", authorizationRotatedAtSeconds: 0 });
  const current = await context.app.inject({ method: "POST", url: "/v1/account/session/exchange", headers, payload: {} });
  assert.equal(current.statusCode, 200);
  assert.equal(context.customTokenSubjects.at(-1), auth.localId);
  assert.deepEqual(context.customTokenClaims.at(-1), { authorizationGeneration: 7 });

  const verified = await createFirebaseTokenVerifier(testEnvironment)!.verify(auth.idToken);
  await userRef.update({ authorizationRotatedAtSeconds: verified.authTime });
  const stale = await context.app.inject({ method: "POST", url: "/v1/account/session/exchange", headers, payload: {} });
  assert.equal(stale.statusCode, 401);
  assert.deepEqual(stale.json(), { error: { code: "recent_reauthentication_required" } });

  await userRef.update({ authorizationRotatedAtSeconds: 0, authorizationState: "rotating" });
  const rotating = await context.app.inject({ method: "POST", url: "/v1/account/session/exchange", headers, payload: {} });
  assert.equal(rotating.statusCode, 401);
  assert.deepEqual(rotating.json(), { error: { code: "account_deleted" } });
  await userRef.update({ authorizationState: "deleting" });
  const deleting = await context.app.inject({ method: "POST", url: "/v1/account/session/exchange", headers, payload: {} });
  assert.equal(deleting.statusCode, 401);
  assert.deepEqual(deleting.json(), { error: { code: "account_deleted" } });
  await userRef.update({ authorizationState: "active" });
  const identity = parsePseudonymKeyRing(testEnvironment.deletionPseudonymKeysJson).active("firebase", auth.localId);
  await firestore().collection(COLLECTIONS.deletedIdentities).doc(identity.documentId).set({ deletedAt: Timestamp.now(), expiresAt: Timestamp.fromMillis(Date.now() + 60_000) });
  const tombstoned = await context.app.inject({ method: "POST", url: "/v1/account/session/exchange", headers, payload: {} });
  assert.equal(tombstoned.statusCode, 401);
  assert.deepEqual(tombstoned.json(), { error: { code: "account_deleted" } });
});

test("session exchange classifies an unmapped identity without creating account or legal evidence", async () => {
  const auth = await createAuthUser();
  const response = await context.app.inject({
    method: "POST",
    url: "/v1/account/session/exchange",
    headers: { authorization: `Bearer ${auth.idToken}`, "x-firebase-appcheck": TEST_APP_CHECK_TOKEN },
    payload: {},
  });

  assert.equal(response.statusCode, 404);
  assert.deepEqual(response.json(), { error: { code: "account_not_found" } });
  assert.equal((await firestore().collection(COLLECTIONS.users).get()).size, 0);
  assert.equal((await firestore().collection(COLLECTIONS.identityMappings).get()).size, 0);
  assert.equal((await firestore().collectionGroup("legalAcceptances").get()).size, 0);
});

test("a generation rotated after exchange reads it produces a stale token rejected by account guards", async () => {
  const auth = await createAuthUser();
  const { userId } = await registerAuthUser(context, auth);
  const userRef = firestore().collection(COLLECTIONS.users).doc(userId);
  let mintEntered!: () => void;
  let releaseMint!: () => void;
  const entered = new Promise<void>((resolve) => { mintEntered = resolve; });
  const blocked = new Promise<void>((resolve) => { releaseMint = resolve; });
  const firebaseAuth = {
    ...context.stores.firebaseAuth,
    createCustomToken: async (subject: string, claims?: Readonly<Record<string, unknown>>) => {
      mintEntered();
      await blocked;
      return context.stores.firebaseAuth.createCustomToken(subject, claims);
    },
  };
  const app = buildAppWithOverrides({ firebaseAuth });
  try {
    const exchange = app.inject({
      method: "POST",
      url: "/v1/account/session/exchange",
      headers: { authorization: `Bearer ${auth.idToken}`, "x-firebase-appcheck": TEST_APP_CHECK_TOKEN },
      payload: {},
    });
    await entered;
    await userRef.update({ authorizationGeneration: 2 });
    releaseMint();

    const response = await exchange;
    assert.equal(response.statusCode, 200);
    assert.deepEqual(context.customTokenClaims.at(-1), { authorizationGeneration: 1 });

    const staleSession = await setAuthCustomClaimsAndSignIn(auth, { authorizationGeneration: 1 });
    const guarded = await app.inject({
      method: "GET",
      url: "/v1/me",
      headers: { authorization: `Bearer ${staleSession.idToken}`, "x-firebase-appcheck": TEST_APP_CHECK_TOKEN },
    });
    assert.equal(guarded.statusCode, 401);
    assert.deepEqual(guarded.json(), { error: { code: "authorization_generation_stale" } });
  } finally {
    releaseMint();
    await app.close();
  }
});

test("registration rejects an active deletion tombstone and replaces only an expired tombstone", async () => {
  const auth = await createAuthUser();
  const pseudonym = parsePseudonymKeyRing(testEnvironment.deletionPseudonymKeysJson).active("firebase", auth.localId);
  const tombstoneRef = firestore().collection(COLLECTIONS.deletedIdentities).doc(pseudonym.documentId);
  // One clock anchor and whole-day margins keep the cases away from expiry boundaries.
  const anchorMs = Date.now();
  const dayMs = 24 * 60 * 60 * 1_000;
  const marker = (deletedAtMs: number, expiresAtMs: number) => ({
    provider: "firebase", keyVersion: pseudonym.keyVersion, subjectHmac: pseudonym.subjectHmac,
    deletedAt: Timestamp.fromMillis(deletedAtMs), expiresAt: Timestamp.fromMillis(expiresAtMs),
  });
  const rejectedMarkers = [
    { name: "active seven-day marker", data: marker(anchorMs - dayMs, anchorMs + 6 * dayMs) },
    { name: "malformed short period", data: marker(anchorMs, anchorMs + 60_000) },
    { name: "malformed reversed dates", data: marker(anchorMs, anchorMs - 1) },
  ];
  for (const { name, data } of rejectedMarkers) {
    await tombstoneRef.set(data);
    const blocked = await context.app.inject({ method: "POST", url: "/v1/account/registration", headers: { authorization: `Bearer ${auth.idToken}`, "x-firebase-appcheck": TEST_APP_CHECK_TOKEN }, payload: accountRegistrationPayload });
    assert.equal(blocked.statusCode, 401, name);
    assert.deepEqual(blocked.json(), { error: { code: "account_deleted" } }, name);
    assert.equal((await firestore().collection(COLLECTIONS.users).get()).size, 0, name);
    assert.equal((await firestore().collection(COLLECTIONS.identityMappings).get()).size, 0, name);
    assert.deepEqual((await tombstoneRef.get()).data(), data, name);
  }
  await tombstoneRef.set(marker(anchorMs - 8 * dayMs, anchorMs - dayMs));
  const registered = await registerAuthUser(context, auth);
  assert.match(registered.userId, /^[0-9a-f-]{36}$/u);
  assert.equal((await firestore().collection(COLLECTIONS.users).get()).size, 1);
  assert.equal((await firestore().collection(COLLECTIONS.identityMappings).get()).size, 1);
  assert.equal((await tombstoneRef.get()).exists, false);
});

test("legal acceptance is versioned, immutable, and exposed by the account profile", async () => {
  const auth = await createRegisteredAuthUser(context);
  const headers = { authorization: `Bearer ${auth.idToken}`, "x-firebase-appcheck": TEST_APP_CHECK_TOKEN };
  const created = await context.app.inject({ method: "POST", url: "/v1/legal-acceptances", headers, payload: { termsVersion: "2026-09-05", minimumAgeConfirmed: 18 } });
  assert.equal(created.statusCode, 201);
  const repeated = await context.app.inject({ method: "POST", url: "/v1/legal-acceptances", headers, payload: { termsVersion: "2026-09-05", minimumAgeConfirmed: 18 } });
  assert.deepEqual(repeated.json(), created.json());
  const me = await context.app.inject({ method: "GET", url: "/v1/me", headers });
  assert.equal(me.json().user.acceptedTermsVersion, "2026-09-05");
  const evidence = await firestore().collection("users").doc(me.json().user.id).collection("legalAcceptances").get();
  assert.equal(evidence.size, 2);
  assert.equal(evidence.docs.find((document) => document.data().termsVersion === "2026-09-05")?.data().minimumAgeConfirmed, 18);
  const invalid = await context.app.inject({ method: "POST", url: "/v1/legal-acceptances", headers, payload: { termsVersion: "2026-09-05", minimumAgeConfirmed: 17 } });
  assert.equal(invalid.statusCode, 400);
});

test("purchase confirmation requires current Terms acceptance and preserves the immediate-start evidence", async (t) => {
  const purchaseContext = { app: buildAppWithOverrides({}, { revenueCatEntitlementReader: expiredPurchaseReader }) };
  t.after(() => purchaseContext.app.close());
  const auth = await createRegisteredAuthUser(purchaseContext);
  const headers = { authorization: `Bearer ${auth.idToken}`, "x-firebase-appcheck": TEST_APP_CHECK_TOKEN };
  const payload = { confirmationId: "00000000-0000-4000-8000-000000000059", termsVersion: "2026-09-05", productIdentifier: "monthly", storefrontPrice: "29,99 zł", locale: "pl", immediateStartRequested: true };
  assert.equal((await purchaseContext.app.inject({ method: "POST", url: "/v1/purchase-confirmations", headers, payload: { ...payload, withdrawalLossAcknowledged: false } })).statusCode, 400);
  const missingTerms = await purchaseContext.app.inject({ method: "POST", url: "/v1/purchase-confirmations", headers, payload });
  assert.equal(missingTerms.statusCode, 409);
  assert.deepEqual(missingTerms.json(), { error: { code: "legal_acceptance_required" } });
  await purchaseContext.app.inject({ method: "POST", url: "/v1/legal-acceptances", headers, payload: { termsVersion: payload.termsVersion, minimumAgeConfirmed: 18 } });
  const created = await purchaseContext.app.inject({ method: "POST", url: "/v1/purchase-confirmations", headers, payload });
  assert.equal(created.statusCode, 201);
  assert.equal(typeof created.json().confirmation.attemptExpiresAt, "string");
  assert.equal((await purchaseContext.app.inject({ method: "POST", url: "/v1/purchase-confirmations", headers, payload })).statusCode, 201);
  // A confirmation made without the acknowledgement can never gain it later.
  assert.equal((await purchaseContext.app.inject({ method: "POST", url: "/v1/purchase-confirmations", headers, payload: { ...payload, withdrawalLossAcknowledged: true } })).statusCode, 409);
  const competing = await purchaseContext.app.inject({ method: "POST", url: "/v1/purchase-confirmations", headers, payload: { ...payload, confirmationId: "00000000-0000-4000-8000-000000000060" } });
  assert.equal(competing.statusCode, 409);
  assert.equal(competing.json().error.code, "purchase_attempt_active");
  const me = await purchaseContext.app.inject({ method: "GET", url: "/v1/me", headers });
  const records = await firestore().collection("users").doc(me.json().user.id).collection("purchaseConfirmations").get();
  assert.equal(records.size, 1);
  assert.equal(records.docs[0]?.data().withdrawalLossAcknowledged, undefined);
  assert.deepEqual({ autoRenews: records.docs[0]?.data().autoRenews, immediateStartRequested: records.docs[0]?.data().immediateStartRequested, trialOffered: records.docs[0]?.data().trialOffered }, { autoRenews: true, immediateStartRequested: true, trialOffered: false });
});

test("invalid Firebase bearer tokens fail closed without exposing identity details", async () => {
  const response = await context.app.inject({ method: "GET", url: "/v1/me", headers: { authorization: "Bearer invalid-emulator-bearer", "x-firebase-appcheck": TEST_APP_CHECK_TOKEN } });
  assert.equal(response.statusCode, 401);
  assert.deepEqual(response.json(), { error: { code: "authentication_required" } });
});

test("production excludes hosted admin origin while local admin requires loopback", () => {
  const production = {
    NODE_ENV: "production",
    FIREBASE_PROJECT_ID: "patternly-app-sandbox",
    FIREBASE_AUTH_ISSUER: "https://securetoken.google.com/patternly-app-sandbox",
    ADMINISTRATOR_EMAIL: "admin@example.com",
    REPORT_RATE_LIMIT_HASH_SECRET: "test-only-report-rate-limit-secret-0123456789",
    DELETION_PSEUDONYM_KEYS_JSON: JSON.stringify([{ version: "test-v1", status: "active", keyBase64: Buffer.alloc(32, 7).toString("base64") }]),
    PRIVACY_RESPONSE_KEY_BASE64: Buffer.alloc(32, 11).toString("base64"),
    PRIVACY_AUDIT_HMAC_SECRET: "test-only-privacy-audit-hmac-secret-0123456789",
    SMTP_HOST: "smtp-relay.gmail.com",
    SMTP_PORT: "465",
    SMTP_USERNAME: "sender@example.com",
    SMTP_PASSWORD: "test-secret",
    SMTP_FROM_EMAIL: "privacy@example.com",
    SMTP_FROM_NAME: "Patternly",
    REVENUECAT_WEBHOOK_SECRET: "Bearer test-revenuecat-secret",
    REVENUECAT_PROJECT_ID: "proj8ae78267",
    REVENUECAT_APP_ID: "app7b06e9a4c1",
    REVENUECAT_ENTITLEMENT_ID: "premium",
    REVENUECAT_PRODUCT_ID: "prod8d07384c8c",
    REVENUECAT_WEBHOOK_ENVIRONMENT: "PRODUCTION",
  };
  assert.equal(loadEnvironment(production).adminWebOrigin, undefined);
  for (const ADMIN_WEB_ORIGIN of ["https://admin.example.com", "http://admin.example.com", "http://127.0.0.1:4173", "https://admin.example.com/", "https://admin.example.com/admin", "https://admin.example.com?query=value", "https://user:password@admin.example.com"]) {
    assert.throws(() => loadEnvironment({ ...production, ADMIN_WEB_ORIGIN }), { message: "invalid_admin_web_origin" });
  }
  const localAdmin = {
    ...production,
    NODE_ENV: "test",
    HOST: "127.0.0.1",
    ADMIN_WEB_ORIGIN: "http://127.0.0.1:4173",
    FIREBASE_AUTH_EMULATOR_HOST: process.env.FIREBASE_AUTH_EMULATOR_HOST,
    FIRESTORE_EMULATOR_HOST: process.env.FIRESTORE_EMULATOR_HOST,
  };
  assert.equal(loadEnvironment(localAdmin).adminWebOrigin, localAdmin.ADMIN_WEB_ORIGIN);
  for (const invalid of [
    { HOST: "0.0.0.0" },
    { HOST: "192.168.1.2" },
    { FIREBASE_AUTH_EMULATOR_HOST: undefined },
    { FIRESTORE_EMULATOR_HOST: undefined },
    { FIREBASE_AUTH_EMULATOR_HOST: "firebase.example:9099" },
    { FIRESTORE_EMULATOR_HOST: "firestore.example:8080" },
    { ADMIN_WEB_ORIGIN: "https://admin.example.com" },
  ]) assert.throws(() => loadEnvironment({ ...localAdmin, ...invalid }), { message: "invalid_admin_web_origin" });
  assert.throws(() => loadEnvironment({ ...localAdmin, NODE_ENV: "development" }), { message: "invalid_admin_web_origin" });
  assert.equal(loadEnvironment({ ...localAdmin, NODE_ENV: "development", FIREBASE_PROJECT_ID: "demo-patternly-admin" }).adminWebOrigin, localAdmin.ADMIN_WEB_ORIGIN);
});

test("administrator routes are unavailable in production before Firebase verification", async () => {
  const app = buildApplication({
    environment: { ...testEnvironment, nodeEnv: "production", adminWebOrigin: undefined },
    firestore: null,
    verifier: { verify: async () => { throw new Error("verifier_must_not_run"); } },
    appCheckVerifier: null,
    stores: context.stores,
  });
  const response = await app.inject({ method: "GET", url: "/v1/admin/overview", headers: { authorization: "Bearer any-token", origin: "https://admin.example.com" } });
  assert.equal(response.statusCode, 404);
  assert.deepEqual(response.json(), { error: { code: "admin_unavailable" } });
  assert.equal(response.headers["access-control-allow-origin"], undefined);
  const options = await app.inject({ method: "OPTIONS", url: "/v1/admin/overview", headers: { origin: "https://admin.example.com" } });
  assert.equal(options.statusCode, 404);
  assert.deepEqual(options.json(), { error: { code: "admin_unavailable" } });
  await app.close();
});

test("revoked Firebase verifier results fail closed at the backend boundary", async () => {
  const revokedApp = buildApplication({
    environment: testEnvironment,
    firestore: null,
    verifier: { verify: async () => { throw new Error("firebase_token_invalid"); } },
    appCheckVerifier: { verify: async (token) => { if (token !== TEST_APP_CHECK_TOKEN) throw new Error("app_check_invalid"); } },
    stores: context.stores,
  });
  const response = await revokedApp.inject({ method: "GET", url: "/v1/me", headers: { authorization: "Bearer revoked-session", "x-firebase-appcheck": TEST_APP_CHECK_TOKEN } });
  await revokedApp.close();
  assert.equal(response.statusCode, 401);
  assert.deepEqual(response.json(), { error: { code: "authentication_required" } });
});

test("Firestore transaction preserves sync CAS and idempotency under concurrent retries", async (t) => {
  const safeError = (error: unknown) => {
    const value = error as { code?: unknown; message?: unknown } | null;
    const code = typeof value?.code === "number" && Number.isInteger(value.code) && value.code >= 0 && value.code <= 16 ? value.code : null;
    const message = typeof value?.message === "string" ? value.message : "";
    const category = /transaction is invalid or closed/iu.test(message) ? "transaction_invalid_or_closed"
      : /transaction lock timeout/iu.test(message) ? "transaction_lock_timeout"
      : /transaction has expired/iu.test(message) ? "transaction_expired"
      : code === 10 ? "aborted" : code === 4 ? "deadline_exceeded" : code === 14 ? "unavailable"
      : ["mutation_id_reuse", "sync_batch_invalid", "progress_record_invalid", "progress_fingerprint_mismatch"].includes(message) ? message : "other";
    return { code, category };
  };
  let calls = 0;
  const escaped: Array<{ invocation: number; stage: string; code: number | null; category: string }> = [];
  const progress = new Proxy(context.stores.progress, { get(target, property) {
    if (property === "applyBatch") return async (...args: Parameters<typeof target.applyBatch>) => {
      const invocation = ++calls;
      try { return await target.applyBatch(...args); } catch (error) {
        if (escaped.length < 2) escaped.push({ invocation, stage: "progress.applyBatch_rejection", ...safeError(error) });
        throw error;
      }
    };
    const value: unknown = Reflect.get(target, property, target);
    return typeof value === "function" ? value.bind(target) : value;
  } });
  const diagnosticApp = buildAppWithOverrides({ progress });
  t.after(() => diagnosticApp.close());
  await diagnosticApp.ready();
  const auth = await createRegisteredAuthUser(context);
  const mutation = {
    mutationId: `mutation-${Date.now()}-0001`,
    kind: "item" as const,
    recordType: "training_attempt" as const,
    trackId: "coding-interview-dsa-problem-solving",
    targetId: "item-1",
    expectedVersion: null,
    state: attemptState("item-1", "coding-interview-dsa-problem-solving", "learning"),
    fingerprint: createMergeRecordFingerprint({ recordId: "item-1", recordType: "training_attempt", state: attemptState("item-1", "coding-interview-dsa-problem-solving", "learning"), trackId: "coding-interview-dsa-problem-solving" }),
  };
  const headers = { authorization: `Bearer ${auth.idToken}`, "x-firebase-appcheck": TEST_APP_CHECK_TOKEN };
  const userId = (await context.app.inject({ method: "GET", url: "/v1/me", headers })).json().user.id as string;
  const [first, second] = await Promise.all([
    diagnosticApp.inject({ method: "POST", url: "/v1/progress/sync", headers, payload: canonicalSyncPayload(0, [mutation]) }),
    diagnosticApp.inject({ method: "POST", url: "/v1/progress/sync", headers, payload: canonicalSyncPayload(0, [mutation]) }),
  ]);
  if (first.statusCode !== 200 || second.statusCode !== 200) {
    // Read only after both requests settle, before assertions/afterEach erase evidence.
    let readback: object;
    try {
      const userRef = firestore().collection("users").doc(userId);
      const [metadata, record, receipt] = await firestore().getAll(
        userRef.collection("syncMetadata").doc("account"),
        userRef.collection("progress").doc(progressDocumentId(mutation)),
        userRef.collection("syncMutations").doc(mutation.mutationId),
      );
      const batches = await userRef.collection("syncBatches").limit(2).get();
      const matching = batches.docs.filter((document) => document.get("sessionId") === "emulator-sync-session" && document.get("batchId") === "batch-0");
      const batch = matching.length === 1 ? matching[0]!.data() : undefined;
      const current = record!.data();
      const receiptData = receipt!.data();
      const acknowledged = first.statusCode === 200 ? first.json() : second.statusCode === 200 ? second.json() : undefined;
      const integer = (value: unknown) => Number.isSafeInteger(value) ? value : null;
      const receiptTimestampsValid = receiptData?.createdAt instanceof Timestamp && receiptData.expiresAt instanceof Timestamp;
      readback = {
        accountRevision: integer(metadata!.get("accountRevision")),
        recordExists: record!.exists, version: integer(current?.version),
        recordBindingMatches: current?.kind === mutation.kind && current?.recordType === mutation.recordType && current?.trackId === mutation.trackId && current?.targetId === mutation.targetId && current?.fingerprint === mutation.fingerprint && current?.lastMutationId === mutation.mutationId,
        stateMatches: isDeepStrictEqual(current?.state, mutation.state),
        receiptExists: receipt!.exists, appliedVersion: integer(receiptData?.appliedVersion),
        receiptBindingMatches: receiptData?.mutationId === mutation.mutationId && receiptData?.fingerprint === mutation.fingerprint && receiptData?.targetId === mutation.targetId && receiptData?.recordType === mutation.recordType && receiptData?.trackId === mutation.trackId,
        receiptTimestampsValid, receiptTTLms: receiptTimestampsValid ? receiptData.expiresAt.toMillis() - receiptData.createdAt.toMillis() : null,
        batchScanCount: batches.size, matchingBatchCount: matching.length,
        batchExpectedRevisionMatches: batch?.expectedAccountRevision === 0,
        batchResultMatchesAcknowledgement: acknowledged !== undefined && isDeepStrictEqual(batch?.result, acknowledged),
      };
    } catch (error) { readback = { stage: "post_pair_readback_unavailable", ...safeError(error) }; }
    t.diagnostic(JSON.stringify({ stage: "concurrent_sync_failure", statuses: [first.statusCode, second.statusCode], calls, escaped, readback }));
  }
  assert.equal(first.statusCode, 200, first.body);
  assert.equal(second.statusCode, 200, second.body);
  assert.equal(first.json().applied.length, 1);
  assert.equal(second.json().applied.length, 1);
  const persistedMutation = (await firestore().collection("users").doc(userId).collection("syncMutations").doc(mutation.mutationId).get()).data();
  assert.ok(persistedMutation?.createdAt instanceof Timestamp);
  assert.ok(persistedMutation?.expiresAt instanceof Timestamp);
  assert.equal(persistedMutation.expiresAt.toMillis() - persistedMutation.createdAt.toMillis(), 30 * 24 * 60 * 60 * 1_000);
  const retryCreatedAt = persistedMutation.createdAt.toMillis();
  const retryExpiresAt = persistedMutation.expiresAt.toMillis();
  const replay = await diagnosticApp.inject({ method: "POST", url: "/v1/progress/sync", headers, payload: canonicalSyncPayload(0, [mutation]) });
  assert.equal(replay.statusCode, 200);
  assert.equal(replay.json().applied.length, 1);
  const replayedMutation = (await firestore().collection("users").doc(userId).collection("syncMutations").doc(mutation.mutationId).get()).data();
  assert.equal(replayedMutation?.createdAt.toMillis(), retryCreatedAt);
  assert.equal(replayedMutation?.expiresAt.toMillis(), retryExpiresAt);
  const conflictState = attemptState("item-1", mutation.trackId, "mastered");
  const conflict = await diagnosticApp.inject({ method: "POST", url: "/v1/progress/sync", headers, payload: canonicalSyncPayload(1, [{ ...mutation, mutationId: `${mutation.mutationId}-conflict`, expectedVersion: null, state: conflictState, fingerprint: createMergeRecordFingerprint({ recordId: "item-1", recordType: "training_attempt", state: conflictState, trackId: mutation.trackId }) }]) });
  assert.equal(conflict.statusCode, 409);
  assert.deepEqual(conflict.json(), { error: { code: "version_conflict" } });
  const latest = await context.stores.progress.readSnapshot(userId);
  assert.equal(latest.records[0]?.version, 1);
  assert.equal((latest.records[0]?.state.response as { optionId: string }).optionId, "learning");
});

test("progress sync rejects fresh writes and batch replays when authorization rotates after the request guard", async () => {
  const auth = await createRegisteredAuthUser(context);
  const headers = { authorization: `Bearer ${auth.idToken}`, "x-firebase-appcheck": TEST_APP_CHECK_TOKEN };
  const userRef = firestore().collection(COLLECTIONS.users).doc(auth.userId);
  const trackId = "coding-interview-dsa-problem-solving";
  const state = attemptState("generation-race-attempt", trackId, "learning");
  const syncMutation = {
    mutationId: `generation-race-sync-${Date.now()}`,
    kind: "item" as const,
    recordType: "training_attempt" as const,
    trackId,
    targetId: "generation-race-attempt",
    expectedVersion: null,
    state,
    fingerprint: createMergeRecordFingerprint({ recordId: "generation-race-attempt", recordType: "training_attempt", state, trackId }),
  };
  const payload = canonicalSyncPayload(0, [syncMutation], "authorization-generation-race-sync");

  async function appThatChangesBeforeSync(changes: Readonly<Record<string, unknown>> = { authorizationGeneration: 2 }) {
    const originalProgress = context.stores.progress;
    let rotated = false;
    const progress = new Proxy(originalProgress, {
      get(target, property) {
        const value = Reflect.get(target, property, target) as unknown;
        if (property === "applyBatch" && typeof value === "function") return async (...args: unknown[]) => {
          if (!rotated) {
            rotated = true;
            await userRef.update(changes);
          }
          return value.apply(target, args);
        };
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    return buildApplication({ environment: testEnvironment, firestore: null, verifier: createFirebaseTokenVerifier(testEnvironment), appCheckVerifier: { verify: async (token) => { if (token !== TEST_APP_CHECK_TOKEN) throw new Error("app_check_invalid"); } }, stores: { ...context.stores, progress } });
  }

  const freshRaceApp = await appThatChangesBeforeSync();
  const fresh = await freshRaceApp.inject({ method: "POST", url: "/v1/progress/sync", headers, payload });
  await freshRaceApp.close();
  assert.equal(fresh.statusCode, 409);
  assert.deepEqual(fresh.json(), { error: { code: "authorization_generation_conflict" } });
  assert.equal((await userRef.collection("progress").get()).size, 0);
  assert.equal((await userRef.collection("syncMutations").get()).size, 0);
  assert.equal((await userRef.collection("syncBatches").get()).size, 0);

  await userRef.update({ authorizationGeneration: 1 });
  const first = await context.app.inject({ method: "POST", url: "/v1/progress/sync", headers, payload });
  assert.equal(first.statusCode, 200, first.body);
  const replayRaceApp = await appThatChangesBeforeSync();
  const replay = await replayRaceApp.inject({ method: "POST", url: "/v1/progress/sync", headers, payload });
  await replayRaceApp.close();
  assert.equal(replay.statusCode, 409);
  assert.deepEqual(replay.json(), { error: { code: "authorization_generation_conflict" } });
  assert.equal((await userRef.collection("progress").get()).size, 1);
  assert.equal((await userRef.collection("syncMutations").get()).size, 1);
  assert.equal((await userRef.collection("syncBatches").get()).size, 1);

  await userRef.update({ authorizationGeneration: 1, authorizationState: "active" });
  const inactiveRaceApp = await appThatChangesBeforeSync({ authorizationState: "rotating" });
  const inactive = await inactiveRaceApp.inject({ method: "POST", url: "/v1/progress/sync", headers, payload });
  await inactiveRaceApp.close();
  assert.equal(inactive.statusCode, 401);
  assert.deepEqual(inactive.json(), { error: { code: "account_deleted" } });
  assert.equal((await userRef.collection("progress").get()).size, 1);
  assert.equal((await userRef.collection("syncMutations").get()).size, 1);
  assert.equal((await userRef.collection("syncBatches").get()).size, 1);
});

test("one-shot adoption rejects fresh confirmation and operation replay when authorization rotates after the request guard", async () => {
  const auth = await createRegisteredAuthUser(context);
  const headers = { authorization: `Bearer ${auth.idToken}`, "x-firebase-appcheck": TEST_APP_CHECK_TOKEN };
  const userRef = firestore().collection(COLLECTIONS.users).doc(auth.userId);
  const state = { trackId: "coding-interview-dsa-problem-solving" };
  const guestUserId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const snapshot = {
    guestSnapshotVersion: 1,
    guestUserId,
    records: [{ fingerprint: createMergeRecordFingerprint({ recordId: "current", recordType: "active_track", state, trackId: state.trackId }), recordId: "current", recordType: "active_track" as const, state, trackId: state.trackId, version: 0 }],
    activeSession: false,
    pendingJournal: false,
  };
  const previewResponse = await context.app.inject({ method: "POST", url: "/v1/account-data/adoption/preview", headers, payload: snapshot });
  assert.equal(previewResponse.statusCode, 200, previewResponse.body);
  const preview = previewResponse.json().preview;
  const payload = { deviceId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", snapshot, confirmation: { operationId: preview.operationId, previewFingerprint: preview.fingerprint, resolutions: [], groupChoices: [] } };

  async function appThatChangesBeforeConfirm(changes: Readonly<Record<string, unknown>> = { authorizationGeneration: 2 }) {
    const originalProgress = context.stores.progress;
    let rotated = false;
    const progress = new Proxy(originalProgress, {
      get(target, property) {
        const value = Reflect.get(target, property, target) as unknown;
        if (property === "confirmAdoption" && typeof value === "function") return async (...args: unknown[]) => {
          if (!rotated) {
            rotated = true;
            await userRef.update(changes);
          }
          return value.apply(target, args);
        };
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    return buildApplication({ environment: testEnvironment, firestore: null, verifier: createFirebaseTokenVerifier(testEnvironment), appCheckVerifier: { verify: async (token) => { if (token !== TEST_APP_CHECK_TOKEN) throw new Error("app_check_invalid"); } }, stores: { ...context.stores, progress } });
  }

  const freshRaceApp = await appThatChangesBeforeConfirm();
  const fresh = await freshRaceApp.inject({ method: "POST", url: "/v1/account-data/adoption/confirm", headers, payload });
  await freshRaceApp.close();
  assert.equal(fresh.statusCode, 409);
  assert.deepEqual(fresh.json(), { error: { code: "authorization_generation_conflict" } });
  assert.equal((await userRef.collection("progress").get()).size, 0);
  assert.equal((await userRef.collection("syncMutations").get()).size, 0);
  assert.equal((await userRef.collection("syncOperations").get()).size, 0);

  await userRef.update({ authorizationGeneration: 1 });
  const first = await context.app.inject({ method: "POST", url: "/v1/account-data/adoption/confirm", headers, payload });
  assert.equal(first.statusCode, 200, first.body);
  const replayRaceApp = await appThatChangesBeforeConfirm();
  const replay = await replayRaceApp.inject({ method: "POST", url: "/v1/account-data/adoption/confirm", headers, payload });
  await replayRaceApp.close();
  assert.equal(replay.statusCode, 409);
  assert.deepEqual(replay.json(), { error: { code: "authorization_generation_conflict" } });
  assert.equal((await userRef.collection("progress").get()).size, 1);
  assert.equal((await userRef.collection("syncMutations").get()).size, 1);
  assert.equal((await userRef.collection("syncOperations").get()).size, 1);

  await userRef.update({ authorizationGeneration: 1, authorizationState: "active" });
  const inactiveRaceApp = await appThatChangesBeforeConfirm({ authorizationState: "rotating" });
  const inactive = await inactiveRaceApp.inject({ method: "POST", url: "/v1/account-data/adoption/confirm", headers, payload });
  await inactiveRaceApp.close();
  assert.equal(inactive.statusCode, 401);
  assert.deepEqual(inactive.json(), { error: { code: "account_deleted" } });
  assert.equal((await userRef.collection("progress").get()).size, 1);
  assert.equal((await userRef.collection("syncMutations").get()).size, 1);
  assert.equal((await userRef.collection("syncOperations").get()).size, 1);
});

test("sync rejects duplicate mutations before writing and applies distinct targets", async () => {
  const auth = await createRegisteredAuthUser(context);
  const headers = { authorization: `Bearer ${auth.idToken}`, "x-firebase-appcheck": TEST_APP_CHECK_TOKEN };
  const userId = auth.userId;
  const mutation = (mutationId: string, targetId: string, mastery: string) => ({
    mutationId,
    kind: "item" as const,
    recordType: "training_attempt" as const,
    trackId: "coding-interview-dsa-problem-solving",
    targetId,
    expectedVersion: null,
    state: attemptState(targetId, "coding-interview-dsa-problem-solving", mastery),
    fingerprint: createMergeRecordFingerprint({ recordId: targetId, recordType: "training_attempt", state: attemptState(targetId, "coding-interview-dsa-problem-solving", mastery), trackId: "coding-interview-dsa-problem-solving" }),
  });
  const original = mutation(`duplicate-id-${Date.now()}-001`, "item-1", "learning");
  const duplicateId = { ...mutation(`duplicate-id-${Date.now()}-002`, "item-2", "mastered"), mutationId: original.mutationId };
  const duplicateTarget = mutation(`duplicate-target-${Date.now()}-001`, "item-1", "mastered");
  for (const [index, mutations] of [[0, [original, duplicateId]], [1, [original, duplicateTarget]]] as const) {
    const response = await context.app.inject({ method: "POST", url: "/v1/progress/sync", headers, payload: canonicalSyncPayload(0, mutations, `duplicate-batch-${index}-${Date.now()}`) });
    assert.equal(response.statusCode, 400, response.body);
    assert.equal(response.json().error.code, "invalid_request");
    assert.equal((await firestore().collection("users").doc(userId).collection("progress").get()).size, 0);
    assert.equal((await firestore().collection("users").doc(userId).collection("syncMutations").get()).size, 0);
    assert.equal((await firestore().collection("users").doc(userId).collection("syncBatches").get()).size, 0);
    assert.equal((await firestore().collection("users").doc(userId).collection("syncMetadata").doc("account").get()).exists, false);
  }

  const valid = await context.app.inject({
    method: "POST",
    url: "/v1/progress/sync",
    headers,
    payload: canonicalSyncPayload(0, [mutation(`distinct-target-${Date.now()}-001`, "item-1", "learning"), mutation(`distinct-target-${Date.now()}-002`, "item-2", "mastered")], "distinct-target-batch"),
  });
  assert.equal(valid.statusCode, 200, valid.body);
  assert.equal(valid.json().applied.length, 2);
  assert.equal((await firestore().collection("users").doc(userId).collection("progress").get()).size, 2);
});

test("account adoption is previewed, explicitly confirmed, materialized idempotently, and guarded by account CAS", async () => {
  const auth = await createRegisteredAuthUser(context);
  const me = await context.app.inject({ method: "GET", url: "/v1/me", headers: { authorization: `Bearer ${auth.idToken}`, "x-firebase-appcheck": TEST_APP_CHECK_TOKEN } });
  const headers = { authorization: `Bearer ${auth.idToken}`, "x-firebase-appcheck": TEST_APP_CHECK_TOKEN };
  const recordState = { trackId: "coding-interview-dsa-problem-solving" };
  const snapshot = {
    guestSnapshotVersion: 1,
    guestUserId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    records: [{ fingerprint: createMergeRecordFingerprint({ recordId: "current", recordType: "active_track", state: recordState, trackId: "coding-interview-dsa-problem-solving" }), recordId: "current", recordType: "active_track", state: recordState, trackId: "coding-interview-dsa-problem-solving", version: 0 }],
    activeSession: false,
    pendingJournal: false,
  };
  const previewResponse = await context.app.inject({ method: "POST", url: "/v1/account-data/adoption/preview", headers, payload: snapshot });
  assert.equal(previewResponse.statusCode, 200);
  assert.equal(previewResponse.json().plan.caseId, "populatedLocalEmptyRemote");
  const preview = previewResponse.json().preview;
  const confirmation = { operationId: preview.operationId, previewFingerprint: preview.fingerprint, resolutions: [], groupChoices: [] };
  const request = { deviceId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", snapshot, confirmation };
  const first = await context.app.inject({ method: "POST", url: "/v1/account-data/adoption/confirm", headers, payload: request });
  const replay = await context.app.inject({ method: "POST", url: "/v1/account-data/adoption/confirm", headers, payload: request });
  assert.equal(first.statusCode, 200);
  assert.equal(replay.statusCode, 200);
  assert.equal(first.json().accountRevision, 1);
  assert.deepEqual(replay.json().mutationIds, first.json().mutationIds);
  const remote = await context.app.inject({ method: "GET", url: "/v1/progress", headers });
  assert.equal(remote.json().accountRevision, 1);
  assert.equal(remote.json().records[0].recordType, "active_track");
  const operation = (await firestore().collection("users").doc(me.json().user.id).collection("syncOperations").doc(confirmation.operationId).get()).data();
  assert.ok(operation?.createdAt instanceof Timestamp);
  assert.ok(operation?.expiresAt instanceof Timestamp);
  assert.equal(operation.expiresAt.toMillis() - operation.createdAt.toMillis(), 30 * 24 * 60 * 60 * 1_000);
  const adoptionMutation = (await firestore().collection("users").doc(me.json().user.id).collection("syncMutations").doc(first.json().mutationIds[0]).get()).data();
  assert.ok(adoptionMutation?.createdAt instanceof Timestamp);
  assert.ok(adoptionMutation?.expiresAt instanceof Timestamp);
  assert.equal(adoptionMutation.expiresAt.toMillis() - adoptionMutation.createdAt.toMillis(), 30 * 24 * 60 * 60 * 1_000);

  const staleMutationState = { trackId: "google-cloud-associate-cloud-engineer" };
  const staleMutation = { mutationId: `mutation-${Date.now()}-stale`, kind: "node" as const, recordType: "active_track" as const, trackId: "google-cloud-associate-cloud-engineer", targetId: "current", expectedVersion: null, state: staleMutationState, fingerprint: createMergeRecordFingerprint({ recordId: "current", recordType: "active_track", state: staleMutationState, trackId: "google-cloud-associate-cloud-engineer" }) };
  const stale = await context.app.inject({ method: "POST", url: "/v1/progress/sync", headers, payload: canonicalSyncPayload(0, [staleMutation], "stale-batch") });
  assert.equal(stale.statusCode, 409);
  assert.equal(stale.json().error.code, "account_revision_conflict");
  const switchedTrack = await context.app.inject({ method: "POST", url: "/v1/progress/sync", headers, payload: canonicalSyncPayload(1, [staleMutation], "switched-batch") });
  assert.equal(switchedTrack.statusCode, 200);
  const switchedRemote = await context.app.inject({ method: "GET", url: "/v1/progress", headers });
  assert.equal(switchedRemote.json().records.length, 2);
  assert.ok(switchedRemote.json().records.some((record: { state: { trackId?: string } }) => record.state.trackId === "google-cloud-associate-cloud-engineer"));

  const blockedPreview = await context.app.inject({ method: "POST", url: "/v1/account-data/adoption/preview", headers, payload: { ...snapshot, guestSnapshotVersion: 2, activeSession: true } });
  assert.equal(blockedPreview.statusCode, 200);
  assert.equal(blockedPreview.json().plan.blockingReason, "active_session");
  const blockedConfirmation = await context.app.inject({ method: "POST", url: "/v1/account-data/adoption/confirm", headers, payload: { deviceId: request.deviceId, snapshot: { ...snapshot, guestSnapshotVersion: 2, activeSession: true }, confirmation: { operationId: blockedPreview.json().preview.operationId, previewFingerprint: blockedPreview.json().preview.fingerprint, resolutions: [], groupChoices: [] } } });
  assert.equal(blockedConfirmation.statusCode, 409);
  assert.equal(blockedConfirmation.json().error.code, "active_session_adoption_blocked");
  assert.equal(me.statusCode, 200);
});

test("anonymous reports require Firebase App Check before persistence", async () => {
  const response = await context.app.inject({ method: "POST", url: "/v1/content/reports", payload: reportBody("7f61e3f3-f23e-467c-b92a-9b8fd0514f25") });
  assert.equal(response.statusCode, 401);
  assert.deepEqual(response.json(), { error: { code: "app_check_required" } });
  assert.equal((await firestore().collection("contentReports").get()).size, 0);
});

test("report persistence keeps default submissions unlinked and excludes response-shaped fields", async () => {
  const input = reportBody("8f61e3f3-f23e-467c-b92a-9b8fd0514f25");
  const result = await context.stores.contentReports.create(undefined, undefined, input, { rateLimitKey: "anonymous-test-client" });
  assert.equal(result.duplicate, false);
  assert.equal(result.report.linkage, "unlinked");
  const stored = (await firestore().collection("contentReports").doc(input.clientSubmissionId).get()).data();
  assert.ok(stored);
  for (const forbiddenField of ["accountId", "contactEmail", "email", "learnerResponse", "prompt", "feedback"]) assert.equal(forbiddenField in stored, false, forbiddenField);
  assert.equal(stored.description, input.description);
  assert.equal(stored.itemId, input.itemId);
  assert.deepEqual(stored.context, input.context);
  assert.ok(stored.expiresAt);
  assert.equal(stored.expiresAt.toMillis() - stored.createdAt.toMillis(), 30 * 24 * 60 * 60 * 1_000);
});

test("all new content reports expire 30 days after receipt and reject linkage", async () => {
  const anonymous = reportBody("3f61e3f3-f23e-467c-b92a-9b8fd0514f25");
  assert.equal(createContentReportSchema.safeParse({ ...reportBody("3f61e3f3-f23e-467c-b92a-9b8fd0514f26"), contactEmail: "contact@example.com" }).success, false);
  assert.equal(createContentReportSchema.safeParse({ ...reportBody("3f61e3f3-f23e-467c-b92a-9b8fd0514f28"), linkAccount: true }).success, false);
  await context.stores.contentReports.create(undefined, undefined, anonymous, { rateLimitKey: "anonymous-expiry" });
  const auth = await createRegisteredAuthUser(context);
  const me = await context.app.inject({ method: "GET", url: "/v1/me", headers: { authorization: `Bearer ${auth.idToken}`, "x-firebase-appcheck": TEST_APP_CHECK_TOKEN } });
  const userId = me.json().user.id as string;
  const authenticated = reportBody("3f61e3f3-f23e-467c-b92a-9b8fd0514f27");
  await context.stores.contentReports.create(userId, 1, authenticated, { rateLimitKey: "account-expiry" });
  const anonymousStored = (await firestore().collection("contentReports").doc(anonymous.clientSubmissionId).get()).data();
  assert.equal(anonymousStored?.expiresAt.toMillis() - anonymousStored?.createdAt.toMillis(), 30 * 24 * 60 * 60 * 1_000);
  const authenticatedStored = (await firestore().collection("contentReports").doc(authenticated.clientSubmissionId).get()).data();
  assert.equal(authenticatedStored?.expiresAt.toMillis() - authenticatedStored?.createdAt.toMillis(), 30 * 24 * 60 * 60 * 1_000);
  for (const stored of [anonymousStored, authenticatedStored]) {
    assert.equal("accountId" in (stored ?? {}), false);
    assert.equal("contactEmail" in (stored ?? {}), false);
  }
});

test("content reports canonicalize an empty description without persisting learner-provided text", async () => {
  const input = createContentReportSchema.parse({ ...reportBody("1f61e3f3-f23e-467c-b92a-9b8fd0514f25"), reason: "technical_issue", description: "   " });
  const result = await context.stores.contentReports.create(undefined, undefined, input, { rateLimitKey: "empty-description-client" });
  assert.equal(result.report.description, "No additional details provided.");
  const stored = (await firestore().collection("contentReports").doc(input.clientSubmissionId).get()).data();
  assert.equal(stored?.description, result.report.description);
});

test("content report descriptions reject contact data and obvious secrets before persistence", async () => {
  const base = reportBody("2f61e3f3-f23e-467c-b92a-9b8fd0514f25");
  const app = buildApplication({
    environment: testEnvironment,
    firestore: null,
    verifier: { verify: async () => { throw new Error("authentication_required"); } },
    appCheckVerifier: { verify: async () => {} },
    stores: context.stores,
  });
  for (const description of [
    "Please reply to learner@example.com.",
    "Call me on +48 600 700 800.",
    "The issue is shown at https://example.com/report.",
    "password: hunter2",
    "kod jednorazowy: 123456",
    "ABCD-EFGH-IJKL-MNOP",
  ]) {
    const parsed = createContentReportSchema.safeParse({ ...base, description });
    assert.equal(parsed.success, false, description);
    const response = await app.inject({ method: "POST", url: "/v1/content/reports", headers: { "x-firebase-appcheck": "test-app-check" }, payload: { ...base, description } });
    assert.equal(response.statusCode, 400, description);
  }
  await app.close();
  assert.equal((await firestore().collection("contentReports").get()).size, 0);
});

test("content report retries are idempotent and do not consume the rate-limit bucket twice", async () => {
  const app = buildApplication({
    environment: testEnvironment,
    firestore: null,
    verifier: { verify: async () => { throw new Error("authentication_required"); } },
    appCheckVerifier: { verify: async () => {} },
    stores: context.stores,
  });
  const input = reportBody("6f61e3f3-f23e-467c-b92a-9b8fd0514f25");
  const headers = { "x-firebase-appcheck": "test-app-check" };
  const first = await app.inject({ method: "POST", url: "/v1/content/reports", headers, payload: input });
  const second = await app.inject({ method: "POST", url: "/v1/content/reports", headers, payload: input });
  await app.close();
  assert.equal(first.statusCode, 201);
  assert.equal(first.json().duplicate, false);
  assert.equal(second.statusCode, 200);
  assert.equal(second.json().duplicate, true);
  assert.equal(second.json().report.id, first.json().report.id);
  const reports = await firestore().collection("contentReports").get();
  assert.equal(reports.size, 1);
  const buckets = await firestore().collection("rateLimitBuckets").get();
  assert.equal(buckets.size, 1);
  assert.equal(buckets.docs[0]?.data().count, 1);
});

test("optional-bearer content report writes fence authenticated and anonymous requests before rate limits", async () => {
  for (const submissionId of ["a261e3f3-f23e-467c-b92a-9b8fd0514f25", "a161e3f3-f23e-467c-b92a-9b8fd0514f25"]) {
    const auth = await createRegisteredAuthUser(context);
    const input = createContentReportSchema.parse(reportBody(submissionId));
    const original = context.stores.contentReports;
    const contentReports = new Proxy(original, {
      get(target, property) {
        const value = Reflect.get(target, property, target) as unknown;
        if (property !== "create" || typeof value !== "function") return value;
        return async (...args: Parameters<BackendStores["contentReports"]["create"]>) => {
          await firestore().collection(COLLECTIONS.users).doc(auth.userId).update({ authorizationGeneration: 2 });
          return value.apply(target, args);
        };
      },
    });
    const app = buildAppWithOverrides({ contentReports });
    const response = await app.inject({
      method: "POST", url: "/v1/content/reports",
      headers: { authorization: `Bearer ${auth.idToken}`, "x-firebase-appcheck": TEST_APP_CHECK_TOKEN },
      payload: input,
    });
    await app.close();
    assert.equal(response.statusCode, 409, `submission=${submissionId}`);
    assert.deepEqual(response.json(), { error: { code: "authorization_generation_conflict" } });
    assert.equal((await firestore().collection(COLLECTIONS.contentReports).doc(input.clientSubmissionId).get()).exists, false);
  }
  assert.equal((await firestore().collection(COLLECTIONS.rateLimitBuckets).get()).size, 0);

  const auth = await createRegisteredAuthUser(context);
  const duplicateInput = reportBody("a361e3f3-f23e-467c-b92a-9b8fd0514f25");
  let createCount = 0;
  const original = context.stores.contentReports;
  const contentReports = new Proxy(original, {
    get(target, property) {
      const value = Reflect.get(target, property, target) as unknown;
      if (property !== "create" || typeof value !== "function") return value;
      return async (...args: Parameters<BackendStores["contentReports"]["create"]>) => {
        createCount += 1;
        if (createCount === 2) await firestore().collection(COLLECTIONS.users).doc(auth.userId).update({ authorizationGeneration: 2 });
        return value.apply(target, args);
      };
    },
  });
  const app = buildAppWithOverrides({ contentReports });
  const headers = { authorization: `Bearer ${auth.idToken}`, "x-firebase-appcheck": TEST_APP_CHECK_TOKEN };
  const first = await app.inject({ method: "POST", url: "/v1/content/reports", headers, payload: duplicateInput });
  const replay = await app.inject({ method: "POST", url: "/v1/content/reports", headers, payload: duplicateInput });
  await app.close();
  assert.equal(first.statusCode, 201);
  assert.equal(replay.statusCode, 409);
  assert.deepEqual(replay.json(), { error: { code: "authorization_generation_conflict" } });
  assert.equal((await firestore().collection(COLLECTIONS.contentReports).doc(duplicateInput.clientSubmissionId).get()).exists, true);
  const buckets = await firestore().collection(COLLECTIONS.rateLimitBuckets).get();
  assert.equal(buckets.size, 1);
  assert.equal(buckets.docs[0]?.data().count, 1);
});

test("administrator report triage uses an idempotent monotonic state machine and records an audit event", async () => {
  const input = reportBody("4f61e3f3-f23e-467c-b92a-9b8fd0514f25");
  await context.stores.contentReports.create(undefined, undefined, input, { rateLimitKey: "triage-test-client" });
  const first = await context.stores.contentReports.transitionStatus(input.clientSubmissionId, "admin-user-id", "in_review");
  const duplicate = await context.stores.contentReports.transitionStatus(input.clientSubmissionId, "admin-user-id", "in_review");
  assert.equal(first.report.status, "in_review");
  assert.equal(first.duplicate, false);
  assert.equal(duplicate.duplicate, true);
  await assert.rejects(context.stores.contentReports.transitionStatus(input.clientSubmissionId, "admin-user-id", "closed"), { message: "content_report_transition_invalid" });
  const audit = await firestore().collection("contentReports").doc(input.clientSubmissionId).collection("audit").get();
  assert.equal(audit.size, 1);
  assert.deepEqual(audit.docs[0]?.data().toStatus, "in_review");
  assert.equal(audit.docs[0]?.data().actorId, undefined);
  assert.equal(audit.docs[0]?.data().actorPseudonym, createHmac("sha256", testEnvironment.reportRateLimitHashSecret).update("content-report-actor\0admin-user-id", "utf8").digest("base64url"));
  const report = (await firestore().collection("contentReports").doc(input.clientSubmissionId).get()).data();
  assert.equal(audit.docs[0]?.data().expiresAt.toMillis(), report?.expiresAt.toMillis());
  const queue = await context.stores.contentReports.listQueue();
  assert.equal(queue.length, 1);
  assert.equal(queue[0]?.status, "in_review");
});

test("legacy linked report with a 180-day provider TTL is logically capped at 30 days", async () => {
  const input = reportBody("7f61e3f3-f23e-467c-b92a-9b8fd0514f25");
  await context.stores.contentReports.create(undefined, undefined, input, { rateLimitKey: "legacy-retention-client" });
  const oldCreatedAt = Timestamp.fromMillis(Date.now() - 31 * 24 * 60 * 60 * 1_000);
  const providerExpiry = Timestamp.fromMillis(Date.now() + 120 * 24 * 60 * 60 * 1_000);
  await firestore().collection("contentReports").doc(input.clientSubmissionId).update({ createdAt: oldCreatedAt, expiresAt: providerExpiry, accountId: "legacy-account", contactEmail: "legacy@example.test" });
  assert.equal(await context.stores.contentReports.readOperator(input.clientSubmissionId, "operator"), null);
  assert.deepEqual(await context.stores.contentReports.listQueue(), []);
  assert.equal((await firestore().collection("contentReports").doc(input.clientSubmissionId).get()).exists, true);
});

test("administrator report routes require a current verified administrator token and allow only the full state machine", async () => {
  const input = reportBody("5f61e3f3-f23e-467c-b92a-9b8fd0514f25");
  await context.stores.contentReports.create(undefined, undefined, input, { rateLimitKey: "admin-route-test-client" });
  const patch = { method: "PATCH" as const, url: `/v1/admin/content-reports/${input.clientSubmissionId}`, payload: { status: "in_review" } };
  const protectedRoutes = [{ method: "GET" as const, url: "/v1/admin/content-reports" }, patch];
  const nonAdmin = await createVerifiedAuthUser();
  const unverifiedAdmin = await createAuthUser("lukasz.kurczab@gmail.com");
  for (const route of protectedRoutes) {
    const missing = await context.app.inject(route);
    assert.equal(missing.statusCode, 401);
    const invalid = await context.app.inject({ ...route, headers: { authorization: "Bearer invalid-emulator-bearer" } });
    assert.equal(invalid.statusCode, 401);
    const denied = await context.app.inject({ ...route, headers: { authorization: `Bearer ${nonAdmin.idToken}` } });
    assert.equal(denied.statusCode, 403);
    const unverified = await context.app.inject({ ...route, headers: { authorization: `Bearer ${unverifiedAdmin.idToken}` } });
    assert.equal(unverified.statusCode, 403);
  }

  const admin = await verifyAuthUser(unverifiedAdmin);
  const headers = { authorization: `Bearer ${admin.idToken}` };
  const overview = await context.app.inject({ method: "GET", url: "/v1/admin/overview", headers });
  assert.equal(overview.statusCode, 200);
  assert.equal(overview.json().questionBank.status, "unavailable");
  const unavailableQuestions = await context.app.inject({ method: "GET", url: "/v1/admin/questions?page=1&pageSize=25", headers });
  assert.equal(unavailableQuestions.statusCode, 503);
  assert.deepEqual(unavailableQuestions.json(), { error: { code: "question_inspection_unavailable", reason: "canonical_package_inspection_not_configured" } });
  const accepted = await context.app.inject({ method: "GET", url: "/v1/admin/content-reports", headers });
  assert.equal(accepted.statusCode, 200);
  assert.equal(accepted.json().reports[0]?.clientSubmissionId, input.clientSubmissionId);

  const inReview = await context.app.inject({ ...patch, headers });
  assert.equal(inReview.statusCode, 200);
  assert.equal(inReview.json().report.status, "in_review");
  const resolved = await context.app.inject({ method: "PATCH", url: patch.url, headers, payload: { status: "resolved" } });
  assert.equal(resolved.statusCode, 200);
  const resolvedQueue = await context.app.inject({ method: "GET", url: "/v1/admin/content-reports", headers });
  assert.equal(resolvedQueue.statusCode, 200);
  assert.equal(resolvedQueue.json().reports[0]?.status, "resolved");
  const closed = await context.app.inject({ method: "PATCH", url: patch.url, headers, payload: { status: "closed" } });
  assert.equal(closed.statusCode, 200);
  const repeated = await context.app.inject({ method: "PATCH", url: patch.url, headers, payload: { status: "closed" } });
  assert.equal(repeated.statusCode, 200);
  assert.equal(repeated.json().duplicate, true);
  const queueAfterClose = await context.app.inject({ method: "GET", url: "/v1/admin/content-reports", headers });
  assert.equal(queueAfterClose.statusCode, 200);
  assert.equal(queueAfterClose.json().reports.length, 0);
  const audit = await firestore().collection("contentReports").doc(input.clientSubmissionId).collection("audit").get();
  assert.equal(audit.size, 3);
  const invalidTransition = await context.app.inject({ method: "PATCH", url: patch.url, headers, payload: { status: "resolved" } });
  assert.equal(invalidTransition.statusCode, 409);

  const preflight = await context.app.inject({
    method: "OPTIONS",
    url: "/v1/admin/content-reports",
    headers: { origin: "http://127.0.0.1:4173" },
  });
  assert.equal(preflight.statusCode, 204);
  assert.equal(preflight.headers["access-control-allow-origin"], "http://127.0.0.1:4173");
  assert.equal(preflight.headers["access-control-allow-methods"], "GET, POST, PATCH, OPTIONS");
  assert.equal(preflight.headers["access-control-allow-credentials"], undefined);

  const corsGet = await context.app.inject({ method: "GET", url: "/v1/admin/content-reports", headers: { ...headers, origin: "http://127.0.0.1:4173" } });
  assert.equal(corsGet.headers["access-control-allow-origin"], "http://127.0.0.1:4173");
  assert.equal(corsGet.headers["access-control-allow-credentials"], undefined);

  const wrongOrigin = await context.app.inject({
    method: "OPTIONS",
    url: "/v1/admin/content-reports",
    headers: { origin: "http://malicious.example" },
  });
  assert.equal(wrongOrigin.statusCode, 403);
  assert.deepEqual(wrongOrigin.json(), { error: { code: "origin_not_allowed" } });
  assert.equal((await firestore().collection(COLLECTIONS.users).get()).size, 0);
  assert.equal((await firestore().collection(COLLECTIONS.identityMappings).get()).size, 0);
});

test("anonymous report rate limiting is transactionally enforced without storing the client key", async () => {
  await context.stores.contentReports.create(undefined, undefined, reportBody("af61e3f3-f23e-467c-b92a-9b8fd0514f25"), { rateLimitKey: "rate-limited-client" });
  await context.stores.contentReports.create(undefined, undefined, reportBody("bf61e3f3-f23e-467c-b92a-9b8fd0514f25"), { rateLimitKey: "rate-limited-client" });
  await assert.rejects(
    context.stores.contentReports.create(undefined, undefined, reportBody("cf61e3f3-f23e-467c-b92a-9b8fd0514f25"), { rateLimitKey: "rate-limited-client" }),
    { message: "report_rate_limited" },
  );
  const buckets = await firestore().collection("rateLimitBuckets").get();
  assert.equal(buckets.size, 1);
  assert.equal("rateLimitKey" in (buckets.docs[0]?.data() ?? {}), false);
});

test("destructive deletion rejects an old authenticated session before touching Firestore", async () => {
  const auth = await createRegisteredAuthUser(context);
  const staleApp = buildApplication({
    environment: testEnvironment,
    firestore: null,
    verifier: { verify: async () => ({ provider: "firebase", subject: auth.localId, email: auth.email, emailVerified: true, authTime: Math.floor(Date.now() / 1000) - 301, authorizationGeneration: 1 }) },
    appCheckVerifier: { verify: async (token) => { if (token !== TEST_APP_CHECK_TOKEN) throw new Error("app_check_invalid"); } },
    stores: context.stores,
  });
  const response = await staleApp.inject({ method: "POST", url: "/v1/account/deletion", headers: { authorization: "Bearer stale-but-otherwise-valid", "x-firebase-appcheck": TEST_APP_CHECK_TOKEN }, payload: { operationId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" } });
  await staleApp.close();
  assert.equal(response.statusCode, 401);
  assert.deepEqual(response.json(), { error: { code: "recent_reauthentication_required" } });
  assert.equal((await firestore().collection("accountDeletionOperations").get()).size, 0);
});

test("deletion route reports a typed conflict when authorization rotates after the request guard", async () => {
  const auth = await createRegisteredAuthUser(context);
  const userRef = firestore().collection(COLLECTIONS.users).doc(auth.userId);
  const operationId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbf";
  const accountLifecycle = {
    ...context.stores.accountLifecycle,
    deleteAccount: async (userId: string, expectedGeneration: number, id: string, secret: string) => {
      await userRef.update({ authorizationGeneration: 2 });
      return context.stores.accountLifecycle.deleteAccount(userId, expectedGeneration, id, secret);
    },
  };
  const app = buildAppWithOverrides({ accountLifecycle });
  try {
    const response = await app.inject({
      method: "POST",
      url: "/v1/account/deletion",
      headers: { authorization: `Bearer ${auth.idToken}`, "x-firebase-appcheck": TEST_APP_CHECK_TOKEN },
      payload: { operationId, operationSecret: "a".repeat(64) },
    });
    assert.equal(response.statusCode, 409);
    assert.deepEqual(response.json(), { error: { code: "authorization_generation_conflict" } });
    const user = (await userRef.get()).data();
    assert.equal(user?.authorizationGeneration, 2);
    assert.equal(user?.authorizationState, "active");
    assert.equal(user?.securityOperation, undefined);
    assert.equal((await firestore().collection("accountDeletionOperations").doc(operationId).get()).exists, false);
  } finally {
    await app.close();
  }
});

test("deletion requires the current generation and advances it before any provider call", async () => {
  const auth = await createRegisteredAuthUser(context);
  let providerCalls = 0;
  const lifecycle = new FirestoreAccountLifecycleStore(firestore(), {
    createCustomToken: async () => "unused",
    revokeRefreshTokens: async () => { providerCalls += 1; throw new Error("fixture_provider_failure"); },
    deleteUser: async () => { providerCalls += 1; },
  }, parsePseudonymKeyRing(testEnvironment.deletionPseudonymKeysJson));
  const operationId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbc";
  await assert.rejects(lifecycle.deleteAccount(auth.userId, undefined as unknown as number, operationId, "a".repeat(64)), { message: "authorization_generation_required" });
  await assert.rejects(lifecycle.deleteAccount(auth.userId, 2, operationId, "a".repeat(64)), { message: "authorization_generation_conflict" });
  assert.equal(providerCalls, 0);
  assert.equal((await firestore().collection("accountDeletionOperations").doc(operationId).get()).exists, false);

  await assert.rejects(lifecycle.deleteAccount(auth.userId, 1, operationId, "a".repeat(64)), { message: "session_revocation_failed" });
  assert.equal(providerCalls, 1);
  const user = (await firestore().collection(COLLECTIONS.users).doc(auth.userId).get()).data();
  const operation = (await firestore().collection("accountDeletionOperations").doc(operationId).get()).data();
  assert.equal(user?.authorizationState, "deleting");
  assert.equal(user?.authorizationGeneration, 2);
  assert.equal((user?.securityOperation as Record<string, unknown>).kind, "account_delete");
  assert.equal((user?.securityOperation as Record<string, unknown>).operationId, operationId);
  assert.equal(operation?.phase, "sessions_revoking");
  assert.equal(operation?.fence, (user?.securityOperation as Record<string, unknown>).fence);
});

test("deletion supersedes an in-flight session revoke and the stale revoker cannot clear its slot", async () => {
  const auth = await createRegisteredAuthUser(context);
  let releaseRevocation!: () => void;
  let markRevocationStarted!: () => void;
  const holdRevocation = new Promise<void>((resolve) => { releaseRevocation = resolve; });
  const revocationStarted = new Promise<void>((resolve) => { markRevocationStarted = resolve; });
  const oldRevoker = new FirestoreAccountLifecycleStore(firestore(), {
    createCustomToken: async () => "unused",
    revokeRefreshTokens: async () => { markRevocationStarted(); await holdRevocation; },
    deleteUser: async () => undefined,
  }, parsePseudonymKeyRing(testEnvironment.deletionPseudonymKeysJson));
  const operationId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbd";
  const pendingRevoke = oldRevoker.revokeSessions(auth.userId, 1, sessionRevocationId());
  await revocationStarted;

  const deleting = new FirestoreAccountLifecycleStore(firestore(), {
    createCustomToken: async () => "unused",
    revokeRefreshTokens: async () => { throw new Error("fixture_delete_revoke_failure"); },
    deleteUser: async () => undefined,
  }, parsePseudonymKeyRing(testEnvironment.deletionPseudonymKeysJson));
  await assert.rejects(deleting.deleteAccount(auth.userId, 1, operationId, "b".repeat(64)), { message: "session_revocation_failed" });
  const userRef = firestore().collection(COLLECTIONS.users).doc(auth.userId);
  const slotBefore = (await userRef.get()).get("securityOperation") as Record<string, unknown>;
  assert.equal(slotBefore.kind, "account_delete");
  assert.equal(slotBefore.operationId, operationId);
  releaseRevocation();
  await assert.rejects(pendingRevoke, { message: "authorization_generation_conflict" });
  const slotAfter = (await userRef.get()).get("securityOperation") as Record<string, unknown>;
  assert.deepEqual(slotAfter, slotBefore);
});

test("account deletion removes owned Firestore documents, preserves a tombstone, and redacts report account contact fields", async () => {
  const auth = await createRegisteredAuthUser(context);
  const me = await context.app.inject({ method: "GET", url: "/v1/me", headers: { authorization: `Bearer ${auth.idToken}`, "x-firebase-appcheck": TEST_APP_CHECK_TOKEN } });
  const userId = me.json().user.id as string;
  const state = attemptState("delete-item", "coding-interview-dsa-problem-solving");
  const mutation = { mutationId: `mutation-${Date.now()}-delete`, kind: "item" as const, recordType: "training_attempt" as const, trackId: "coding-interview-dsa-problem-solving", targetId: "delete-item", expectedVersion: null, state, fingerprint: createMergeRecordFingerprint({ recordId: "delete-item", recordType: "training_attempt", state, trackId: "coding-interview-dsa-problem-solving" }) };
  await context.app.inject({ method: "POST", url: "/v1/progress/sync", headers: { authorization: `Bearer ${auth.idToken}`, "x-firebase-appcheck": TEST_APP_CHECK_TOKEN }, payload: canonicalSyncPayload(0, [mutation], "deletion-batch") });
  const linked = createContentReportSchema.parse(reportBody("9f61e3f3-f23e-467c-b92a-9b8fd0514f25"));
  await context.stores.contentReports.create(userId, 1, linked, { rateLimitKey: "account-test-client" });
  await firestore().collection(COLLECTIONS.contentReports).doc(linked.clientSubmissionId).update({ accountId: userId, contactEmail: "learner@example.com" });
  for (const [requestId, status] of [["privacy-active-delete", "in_review"], ["privacy-closed-delete", "closed"]] as const) {
    await firestore().collection(COLLECTIONS.privacyRequests).doc(requestId).set({ requestId, userId, subjectPseudonym: `stable-${requestId}`, channel: "account", status, receivedAt: Timestamp.now(), expiresAt: status === "closed" ? Timestamp.fromMillis(Date.now() + 86400000) : null });
    await firestore().collection(COLLECTIONS.privacyRequestSecrets).doc(requestId).set({ requestId, payload: "preserved-case-evidence" });
  }
  const batchReportRefs = Array.from({ length: 401 }, (_, index) => firestore().collection(COLLECTIONS.contentReports).doc(`deletion-batch-${String(index).padStart(3, "0")}`));
  const reportBatch = firestore().batch();
  for (let index = 0; index < batchReportRefs.length; index += 1) {
    reportBatch.set(batchReportRefs[index]!, { accountId: userId, contactEmail: `learner-${index}@example.com`, retainedField: index });
  }
  await reportBatch.commit();
  const exportAuditTimestamp = Timestamp.now();
  await firestore().collection(COLLECTIONS.accountDataExportAudits).doc("deletion-export-audit").set({ exportId: "deletion-export-audit", userId, createdAt: exportAuditTimestamp, status: "completed", schemaVersion: "account-data-export-v1", scope: [], expiresAt: Timestamp.fromMillis(exportAuditTimestamp.toMillis() + 30 * 86_400_000) });
  await firestore().collection(COLLECTIONS.accountDataExportRateLimits).doc(userId).set({ windowStartedAt: exportAuditTimestamp, count: 1, updatedAt: exportAuditTimestamp, expiresAt: Timestamp.fromMillis(exportAuditTimestamp.toMillis() + 3_600_000) });
  const purchaseIndex = firestore().collection("revenueCatTransactions").doc("deletion-purchase-index");
  await purchaseIndex.set({ ownerAccountId: userId, status: "bound" });
  await purchaseIndex.collection("resolutions").doc("operation").set({ evidenceReference: "private-evidence", actor: "operator" });
  const deleted = await context.app.inject({ method: "POST", url: "/v1/account/deletion", headers: { authorization: `Bearer ${auth.idToken}`, "x-firebase-appcheck": TEST_APP_CHECK_TOKEN }, payload: { operationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", operationSecret: "a".repeat(64) } });
  assert.equal(deleted.statusCode, 200);
  assert.equal(deleted.json().status, "deleted");
  assert.equal(context.revokedSubjects.includes(auth.localId), true);
  assert.equal(context.deletedSubjects.includes(auth.localId), true);
  const proof = await context.app.inject({ method: "GET", url: `/v1/public/deletion-proofs/${deleted.json().proofId}`, headers: { "x-firebase-appcheck": TEST_APP_CHECK_TOKEN } });
  assert.equal(proof.statusCode, 200);
  assert.equal((await firestore().collection("users").doc(userId).get()).exists, false);
  assert.equal((await firestore().collection("users").doc(userId).collection("progress").get()).size, 0);
  assert.equal((await firestore().collection("identityMappings").where("userId", "==", userId).get()).size, 0);
  assert.equal((await firestore().collection(COLLECTIONS.accountDataExportAudits).where("userId", "==", userId).get()).size, 0);
  assert.equal((await firestore().collection(COLLECTIONS.accountDataExportRateLimits).doc(userId).get()).exists, false);
  assert.equal((await purchaseIndex.get()).exists, false);
  assert.equal((await purchaseIndex.collection("resolutions").get()).size, 0);
  const tombstoneId = parsePseudonymKeyRing(testEnvironment.deletionPseudonymKeysJson).active("firebase", auth.localId).documentId;
  const tombstone = (await firestore().collection("deletedIdentities").doc(tombstoneId).get()).data();
  assert.ok(tombstone?.deletedAt instanceof Timestamp);
  assert.ok(tombstone?.expiresAt instanceof Timestamp);
  assert.equal(tombstone.expiresAt.toMillis() - tombstone.deletedAt.toMillis(), 7 * 24 * 60 * 60 * 1_000);
  assert.equal("subject" in (tombstone ?? {}), false);
  const report = (await firestore().collection("contentReports").doc(linked.clientSubmissionId).get()).data();
  assert.ok(report);
  assert.equal("accountId" in report, false);
  assert.equal("contactEmail" in report, false);
  assert.equal(report.description, linked.description);
  assert.deepEqual(report.context, linked.context);
  for (const requestId of ["privacy-active-delete", "privacy-closed-delete"]) {
    const retained = await firestore().collection(COLLECTIONS.privacyRequests).doc(requestId).get();
    assert.ok(retained.exists);
    assert.equal(retained.get("userId"), undefined);
    assert.equal(retained.get("subjectPseudonym"), undefined);
    assert.equal((await firestore().collection(COLLECTIONS.privacyRequestSecrets).doc(requestId).get()).exists, true);
  }
  const batchReports = await firestore().getAll(...batchReportRefs);
  assert.equal(batchReports.length, 401);
  assert.ok(batchReports.every((document, index) => document.exists && document.get("accountId") === undefined && document.get("contactEmail") === undefined && document.get("retainedField") === index));
  const operation = (await firestore().collection("accountDeletionOperations").doc(deleted.json().operationId).get()).data();
  const deletionProof = (await firestore().collection("deletionProofs").doc(deleted.json().proofId).get()).data();
  assert.ok(operation?.completedAt instanceof Timestamp);
  assert.ok(operation?.expiresAt instanceof Timestamp);
  assert.equal(operation.expiresAt.toMillis(), addUtcCalendarMonths(operation.completedAt.toDate(), 12).getTime());
  assert.equal(deletionProof?.expiresAt.toMillis(), operation.expiresAt.toMillis());
  const oldTokenResponse = await context.app.inject({ method: "GET", url: "/v1/me", headers: { authorization: `Bearer ${auth.idToken}`, "x-firebase-appcheck": TEST_APP_CHECK_TOKEN } });
  assert.equal(oldTokenResponse.statusCode, 401);
});

test("website page views become daily totals without any trace of the visitor", async () => {
  const url = "/v1/web/analytics/page-views";
  const origin = testEnvironment.publicWebOrigin!;
  const send = (payload: object, from = origin) => context.app.inject({ method: "POST", url, headers: { origin: from }, payload });
  assert.equal((await send({ page: "/", channel: "Direct" }, "https://example.com")).statusCode, 403);
  assert.equal((await send({ page: "/", channel: "https://example.com/private?q=1" })).statusCode, 400);
  assert.equal((await send({ page: "/", channel: "Direct", visitorId: "v-1" })).statusCode, 400);
  const before = Date.now();
  assert.equal((await send({ page: "/", channel: "Direct" })).statusCode, 202);
  assert.equal((await send({ page: "/privacy", channel: null })).statusCode, 202);
  assert.equal((await send({ page: "/someone@example.com", channel: "Referral" })).statusCode, 202);
  const answer = (payload: object, from = origin) => context.app.inject({ method: "POST", url: "/v1/web/analytics/demo-answers", headers: { origin: from }, payload });
  assert.equal((await answer({}, "https://example.com")).statusCode, 403);
  assert.equal((await answer({ correct: true })).statusCode, 400);
  assert.equal((await answer({})).statusCode, 202);

  const rows = await firestore().collection(COLLECTIONS.webAnalyticsDays).where("views", ">", 0).get();
  const stored = rows.docs.filter((row) => row.id >= new Date(before).toISOString().slice(0, 10)).map((row) => row.data());
  assert.deepEqual(stored, [{ views: 3, visits: 2, pages: { "/": 1, "/privacy": 1, other: 1 }, channels: { Direct: 1, Referral: 1 }, demoAnswers: 1 }]);

  const store = context.stores.webAnalytics;
  const at = new Date("2020-03-14T10:00:00.000Z");
  const day = (date: string) => new Date(`${date}T23:59:59.000Z`);
  await store.record({ page: "/", channel: "Organic Search" }, day("2020-03-14"));
  await store.record({ page: "/privacy", channel: null }, day("2020-03-14"));
  await store.record({ page: "/", channel: "Organic Search" }, day("2020-03-08"));
  await store.record({ page: "/", channel: "Direct" }, day("2020-03-07"));
  await store.record({ page: "/", channel: "Direct" }, day("2020-02-29"));
  await store.record({ page: "/", channel: "Direct" }, day("2020-03-15"));
  await store.recordDemoAnswer(day("2020-03-14"));
  await store.recordDemoAnswer(day("2020-03-07"));
  const report = await store.report(7, at);
  assert.deepEqual(report.now, { visits: 2, views: 3, demoAnswers: 1 });
  assert.deepEqual(report.before, { visits: 1, views: 1, demoAnswers: 1 });
  assert.equal(report.days.length, 7);
  assert.deepEqual(report.days[0], { date: "2020-03-08", visits: 1, views: 1, demoAnswers: 0 });
  assert.deepEqual(report.days[1], { date: "2020-03-09", visits: 0, views: 0, demoAnswers: 0 });
  assert.deepEqual(report.days[6], { date: "2020-03-14", visits: 1, views: 2, demoAnswers: 1 });
  assert.deepEqual(report.channels, [{ name: "Organic Search", value: 2 }]);
  assert.deepEqual(report.pages, [{ name: "/", value: 2 }, { name: "/privacy", value: 1 }]);
});

test("app counts become daily totals without any trace of the person", async () => {
  const send = (payload: object, headers: Record<string, string> = { "x-firebase-appcheck": TEST_APP_CHECK_TOKEN }) => context.app.inject({ method: "POST", url: "/v1/app/analytics/counts", headers, payload });
  const session = { trackId: "microsoft-azure-ai-fundamentals-ai-901", modeId: "certification-focus-practice" };
  assert.equal((await send({ event: "device_active" }, {})).statusCode, 401);
  assert.equal((await send({ event: "answer_given" })).statusCode, 400);
  assert.equal((await send({ event: "session_started" })).statusCode, 400);
  assert.equal((await send({ event: "device_active", accountId: "u-1" })).statusCode, 400);
  assert.equal((await send({ event: "session_completed", ...session, score: 80 })).statusCode, 400);
  const before = Date.now();
  assert.equal((await send({ event: "device_active" })).statusCode, 202);
  assert.equal((await send({ event: "session_started", ...session })).statusCode, 202);
  assert.equal((await send({ event: "session_started", trackId: "someone@example.com", modeId: "private note" })).statusCode, 202);
  const rows = await firestore().collection(COLLECTIONS.appAnalyticsDays).where("device_active", ">", 0).get();
  const stored = rows.docs.filter((row) => row.id >= new Date(before).toISOString().slice(0, 10)).map((row) => row.data());
  assert.deepEqual(stored, [{ device_active: 1, session_started: 2, sessions: {
    [session.trackId]: { [session.modeId]: { session_started: 1 } }, other: { other: { session_started: 1 } },
  } }]);

  const store = context.stores.appAnalytics;
  const day = (date: string) => new Date(`${date}T23:59:59.000Z`);
  await store.record({ event: "device_active" }, day("2020-03-14"));
  await store.record({ event: "returned_after_seven_days" }, day("2020-03-14"));
  await store.record({ event: "session_started", ...session }, day("2020-03-14"));
  await store.record({ event: "session_started", ...session }, day("2020-03-08"));
  await store.record({ event: "session_completed", ...session }, day("2020-03-08"));
  await store.record({ event: "first_session_completed" }, day("2020-03-07"));
  await store.record({ event: "premium_opened" }, day("2020-02-29"));
  const report = await store.report(7, new Date("2020-03-14T10:00:00.000Z"));
  assert.deepEqual(report.now, { activeDevices: 1, firstSessions: 0, returns: 1, sessionsStarted: 2, sessionsCompleted: 1, premiumOpens: 0 });
  assert.deepEqual(report.before, { activeDevices: 0, firstSessions: 1, returns: 0, sessionsStarted: 0, sessionsCompleted: 0, premiumOpens: 0 });
  assert.equal(report.days.length, 7);
  assert.equal(report.days[0]!.date, "2020-03-08");
  assert.deepEqual(report.sessions, [{ ...session, started: 2, completed: 1 }]);
});

test("website deletion needs only a fresh browser sign-in, refuses a sign-in older than the last revocation, and resumes by operation secret", async () => {
  const origin = testEnvironment.publicWebOrigin!;
  const url = "/v1/web/account/deletion";
  const payload = { operationId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", operationSecret: "c".repeat(64) };
  // A browser sign-in: a plain Firebase ID token, no App Check header and no generation claim.
  const browser = await createAuthUser();
  const { userId } = await registerAuthUser(context, browser);
  const headers = { origin, authorization: `Bearer ${browser.idToken}` };
  const userRef = firestore().collection(COLLECTIONS.users).doc(userId);

  const preflight = await context.app.inject({ method: "OPTIONS", url, headers: { origin, "access-control-request-method": "POST" } });
  assert.equal(preflight.statusCode, 204);
  assert.equal(preflight.headers["access-control-allow-origin"], origin);
  const foreignPreflight = await context.app.inject({ method: "OPTIONS", url, headers: { origin: "https://example.com" } });
  assert.equal(foreignPreflight.statusCode, 403);
  assert.equal(foreignPreflight.headers["access-control-allow-origin"], undefined);

  const anonymous = await context.app.inject({ method: "POST", url, headers: { origin }, payload });
  assert.equal(anonymous.statusCode, 401);
  assert.equal(anonymous.json().error.code, "authentication_required");
  const stranger = await context.app.inject({ method: "POST", url, headers: { origin, authorization: `Bearer ${(await createAuthUser()).idToken}` }, payload });
  assert.equal(stranger.statusCode, 404);
  assert.equal(stranger.json().error.code, "account_not_found");
  const malformed = await context.app.inject({ method: "POST", url, headers, payload: { operationId: payload.operationId } });
  assert.equal(malformed.statusCode, 400);

  // Sessions were revoked after this sign-in: the stolen-token case must not delete anything.
  await userRef.update({ authorizationRotatedAtSeconds: Math.floor(Date.now() / 1000) + 60 });
  const revoked = await context.app.inject({ method: "POST", url, headers, payload });
  assert.equal(revoked.statusCode, 401);
  assert.equal(revoked.json().error.code, "recent_reauthentication_required");
  assert.equal((await userRef.get()).exists, true);
  await userRef.update({ authorizationRotatedAtSeconds: 0 });

  const deleted = await context.app.inject({ method: "POST", url, headers, payload });
  assert.equal(deleted.statusCode, 200, deleted.body);
  assert.equal(deleted.json().status, "deleted");
  assert.equal(deleted.headers["access-control-allow-origin"], origin);
  assert.equal(deleted.headers["cache-control"], "private, no-store");
  assert.equal((await userRef.get()).exists, false);
  assert.equal(context.deletedSubjects.includes(browser.localId), true);

  const status = await context.app.inject({ method: "POST", url: `${url}/status`, headers: { origin }, payload });
  assert.equal(status.statusCode, 200);
  assert.deepEqual(status.json(), { status: "complete", operationId: payload.operationId, proofId: deleted.json().proofId });
  const wrongSecret = await context.app.inject({ method: "POST", url: `${url}/status`, headers: { origin }, payload: { ...payload, operationSecret: "d".repeat(64) } });
  assert.equal(wrongSecret.statusCode, 404);
  // The Firebase user is gone with the account, so the old token no longer verifies at all.
  const again = await context.app.inject({ method: "POST", url, headers, payload });
  assert.equal(again.statusCode, 401);
  assert.equal(again.json().error.code, "authentication_required");
});

test("account deletion persists subjects and phases, resumes through the bound status route, and accepts Auth user-not-found", async () => {
  const auth = await createRegisteredAuthUser(context);
  const me = await context.app.inject({ method: "GET", url: "/v1/me", headers: { authorization: `Bearer ${auth.idToken}`, "x-firebase-appcheck": TEST_APP_CHECK_TOKEN } });
  const userId = me.json().user.id as string;
  const linked = createContentReportSchema.parse(reportBody("af61e3f3-f23e-467c-b92a-9b8fd0514f25"));
  await context.stores.contentReports.create(userId, 1, linked, { rateLimitKey: "resume-deletion-client" });
  await firestore().collection(COLLECTIONS.contentReports).doc(linked.clientSubmissionId).update({ accountId: userId, contactEmail: "resume@example.com" });
  await firestore().collection(COLLECTIONS.recoveryCodeIndex).doc("resume-recovery-code").set({ userId, usedAt: null });
  await firestore().collection("sessionRevocationOperations").doc("resume-session-revocation").set({ userId, status: "revoked" });
  await firestore().collection("users").doc(userId).collection("drafts").doc("resume-draft").set({ value: "private" });

  let failAuthDeletion = true;
  let deleteAttempts = 0;
  const lifecycle = new FirestoreAccountLifecycleStore(firestore(), {
    createCustomToken: async () => "unused-custom-token",
    revokeRefreshTokens: async () => undefined,
    deleteUser: async (subject) => {
      deleteAttempts += 1;
      if (failAuthDeletion) throw new Error("fixture_auth_delete_failed");
      await getAuth().deleteUser(subject);
    },
  }, parsePseudonymKeyRing(testEnvironment.deletionPseudonymKeysJson));
  const operationId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  await assert.rejects(lifecycle.deleteAccount(userId, 1, operationId, "a".repeat(64)), { message: "remote_deletion_pending" });
  assert.equal(deleteAttempts, 1);
  const pendingOperation = await firestore().collection("accountDeletionOperations").doc(operationId).get();
  assert.equal(pendingOperation.data()?.phase, "auth_deleting");
  assert.equal((await firestore().collection(COLLECTIONS.users).doc(userId).get()).get("authorizationState"), "deleting");
  assert.equal((await firestore().collection(COLLECTIONS.users).doc(userId).get()).get("authorizationGeneration"), 2);
  assert.equal("authSubjects" in (pendingOperation.data() ?? {}), false);
  assert.equal("subjectHashes" in (pendingOperation.data() ?? {}), false);
  assert.equal((await firestore().collection(COLLECTIONS.recoveryCodeIndex).where("userId", "==", userId).get()).size, 1);
  assert.equal((await firestore().collection("sessionRevocationOperations").where("userId", "==", userId).get()).size, 1);
  assert.equal((await firestore().collection("users").doc(userId).collection("drafts").get()).size, 1);
  const report = (await firestore().collection("contentReports").doc(linked.clientSubmissionId).get()).data();
  assert.ok(report);
  assert.equal(report.accountId, userId);
  assert.equal(report.contactEmail, "resume@example.com");
  assert.equal(report.description, linked.description);
  assert.deepEqual(report.context, linked.context);
  assert.equal((await firestore().collection("deletionProofs").get()).size, 0);

  const resumeApp = buildApplication({ environment: testEnvironment, firestore: null, verifier: null, appCheckVerifier: { verify: async (token) => { if (token !== TEST_APP_CHECK_TOKEN) throw new Error("app_check_invalid"); } }, stores: { ...context.stores, accountLifecycle: lifecycle } });
  try {
    const operationSecret = "a".repeat(64);
    const wrongBinding = await resumeApp.inject({ method: "POST", url: "/v1/public/deletion-operations/status", headers: { "x-firebase-appcheck": TEST_APP_CHECK_TOKEN }, payload: { operationId, operationSecret: "d".repeat(64) } });
    assert.equal(wrongBinding.statusCode, 404);
    assert.equal(deleteAttempts, 1);

    await getAuth().deleteUser(auth.localId);
    failAuthDeletion = false;
    const resumed = await resumeApp.inject({ method: "POST", url: "/v1/public/deletion-operations/status", headers: { "x-firebase-appcheck": TEST_APP_CHECK_TOKEN }, payload: { operationId, operationSecret } });
    assert.equal(resumed.statusCode, 200);
    assert.equal(resumed.json().status, "complete");
    assert.equal(deleteAttempts, 2);
    const completedOperation = (await firestore().collection("accountDeletionOperations").doc(operationId).get()).data();
    assert.equal(completedOperation?.phase, "complete");
    assert.equal("authSubjects" in (completedOperation ?? {}), false);
    assert.equal("userId" in (completedOperation ?? {}), false);
    assert.equal("identityRefs" in (completedOperation ?? {}), false);
    const completedReport = (await firestore().collection("contentReports").doc(linked.clientSubmissionId).get()).data();
    assert.ok(completedReport);
    assert.equal("accountId" in completedReport, false);
    assert.equal("contactEmail" in completedReport, false);
    const pseudonym = parsePseudonymKeyRing(testEnvironment.deletionPseudonymKeysJson).active("firebase", auth.localId);
    const completedTombstone = (await firestore().collection("deletedIdentities").doc(pseudonym.documentId).get()).data();
    assert.ok(completedTombstone);
    assert.equal("subject" in completedTombstone, false);
    assert.equal((await firestore().collection("deletionProofs").doc(resumed.json().proofId).get()).data()?.status, "deleted");
    await assert.rejects(getAuth().getUser(auth.localId), (error: unknown) => {
      const code = typeof error === "object" && error !== null && "code" in error ? (error as { code?: unknown }).code : undefined;
      return code === "auth/user-not-found";
    });
  } finally {
    await resumeApp.close();
  }
});

test("expired deletion phase lease rotates its fence and the stale provider worker cannot advance", async () => {
  const auth = await createRegisteredAuthUser(context);
  const me = await context.app.inject({ method: "GET", url: "/v1/me", headers: { authorization: `Bearer ${auth.idToken}`, "x-firebase-appcheck": TEST_APP_CHECK_TOKEN } });
  const userId = me.json().user.id as string;
  const operationId = "cccccccc-cccc-4ccc-8ccc-cccccccccccd";
  let releaseRevocation!: () => void;
  let markRevocationStarted!: () => void;
  const holdRevocation = new Promise<void>((resolve) => { releaseRevocation = resolve; });
  const revocationStarted = new Promise<void>((resolve) => { markRevocationStarted = resolve; });
  const staleWorker = new FirestoreAccountLifecycleStore(firestore(), {
    createCustomToken: async () => "unused",
    revokeRefreshTokens: async () => { markRevocationStarted(); await holdRevocation; },
    deleteUser: async () => undefined,
  }, parsePseudonymKeyRing(testEnvironment.deletionPseudonymKeysJson));
  const staleAttempt = staleWorker.deleteAccount(userId, 1, operationId, "c".repeat(64));
  await revocationStarted;
  const userRef = firestore().collection(COLLECTIONS.users).doc(userId);
  const operationRef = firestore().collection("accountDeletionOperations").doc(operationId);
  const expired = Timestamp.fromMillis(Date.now() - 1);
  await userRef.update({ "securityOperation.leaseUntil": expired });
  await operationRef.update({ leaseUntil: expired });
  const resumed = await context.stores.accountLifecycle.resumeDeletion(operationId, "c".repeat(64));
  assert.equal(resumed?.status, "complete");
  const completedFence = (await operationRef.get()).get("fence");
  releaseRevocation();
  await assert.rejects(staleAttempt, { message: "account_deletion_conflict" });
  const completed = (await operationRef.get()).data();
  assert.equal(completed?.phase, "complete");
  assert.equal(completed?.fence, completedFence);
  assert.equal((await context.stores.accountLifecycle.readDeletionProof(completed?.proofId as string))?.status, "deleted");
});

test("a stale deletion worker cannot mutate a user subtree after cleanup fence takeover", async () => {
  const auth = await createRegisteredAuthUser(context);
  const operationId = "cccccccc-cccc-4ccc-8ccc-cccccccccccf";
  const staleFence = "stale-cleanup-fence";
  const currentFence = "current-cleanup-fence";
  const operationSecret = "e".repeat(64);
  const userRef = firestore().collection(COLLECTIONS.users).doc(auth.userId);
  const childRef = userRef.collection("privateCleanupFixture").doc("nested");
  const nowTimestamp = Timestamp.now();
  const leaseUntil = Timestamp.fromMillis(Date.now() + 60_000);
  const pseudonym = parsePseudonymKeyRing(testEnvironment.deletionPseudonymKeysJson).active("firebase", auth.localId);
  await childRef.set({ retainedForAssertion: true });
  await userRef.update({
    authorizationState: "deleting",
    authorizationGeneration: 2,
    securityOperation: { kind: "account_delete", operationId, expectedAuthorizationGeneration: 1, phase: "firestore_deleting", fence: currentFence, leaseUntil },
  });
  await firestore().collection("accountDeletionOperations").doc(operationId).set({
    operationId,
    userId: auth.userId,
    status: "remote_deleting",
    phase: "firestore_deleting",
    // This current-operation fixture has already passed the provider stage.
    revenueCatDeletion: { projectId: "projtest", status: "accepted" },
    proofId: "proof_cleanup_fence_takeover_fixture_12345",
    operationSecretHash: createHash("sha256").update(operationSecret, "utf8").digest("hex"),
    identityRefs: [{ identityId: pseudonym.documentId, provider: "firebase", keyVersion: pseudonym.keyVersion, subjectHmac: pseudonym.subjectHmac }],
    expectedAuthorizationGeneration: 1,
    fence: currentFence,
    leaseUntil,
    createdAt: nowTimestamp,
    updatedAt: nowTimestamp,
  });

  const staleOperation = {
    operationId,
    userId: auth.userId,
    proofId: "proof_cleanup_fence_takeover_fixture_12345",
    status: "remote_deleting",
    phase: "firestore_deleting" as const,
    operationSecretHash: createHash("sha256").update(operationSecret, "utf8").digest("hex"),
    identityRefs: [{ identityId: pseudonym.documentId, provider: "firebase", keyVersion: pseudonym.keyVersion, subjectHmac: pseudonym.subjectHmac }],
    expectedAuthorizationGeneration: 1,
    fence: staleFence,
    leaseUntil,
  };
  const privateCleanup = context.stores.accountLifecycle as unknown as {
    deleteFirestoreOwnedData(userId: string, identities: readonly StoredDeletionIdentity[], operation: typeof staleOperation, fence: string): Promise<void>;
  };
  const operationRef = firestore().collection(COLLECTIONS.accountDeletionOperations).doc(operationId);
  const userBefore = (await userRef.get()).data();
  const operationBefore = (await operationRef.get()).data();
  await assert.rejects(privateCleanup.deleteFirestoreOwnedData(auth.userId, staleOperation.identityRefs, staleOperation, staleFence), { message: "account_deletion_conflict" });
  assert.deepEqual((await childRef.get()).data(), { retainedForAssertion: true });
  assert.deepEqual((await userRef.get()).data(), userBefore);
  assert.deepEqual((await operationRef.get()).data(), operationBefore);
});

test("deletion resumes to proof when a crash follows recursive user deletion", async () => {
  const auth = await createRegisteredAuthUser(context);
  const me = await context.app.inject({ method: "GET", url: "/v1/me", headers: { authorization: `Bearer ${auth.idToken}`, "x-firebase-appcheck": TEST_APP_CHECK_TOKEN } });
  const userId = me.json().user.id as string;
  const operationId = "cccccccc-cccc-4ccc-8ccc-ccccccccccce";
  const operationSecret = "d".repeat(64);
  const proofId = "proof_post_recursive_delete_fixture_12345";
  const fence = "post-recursive-delete-fence";
  const timestamp = Timestamp.now();
  const pseudonym = parsePseudonymKeyRing(testEnvironment.deletionPseudonymKeysJson).active("firebase", auth.localId);
  const identityId = pseudonym.documentId;
  const mappings = await firestore().collection("identityMappings").where("userId", "==", userId).get();
  for (const mapping of mappings.docs) await mapping.ref.delete();
  await firestore().collection("deletedIdentities").doc(identityId).set({ provider: "firebase", keyVersion: pseudonym.keyVersion, subjectHmac: pseudonym.subjectHmac, deletedAt: timestamp, expiresAt: Timestamp.fromMillis(timestamp.toMillis() + 45 * 24 * 60 * 60 * 1000) });
  await firestore().collection("accountDeletionOperations").doc(operationId).set({
    operationId,
    userId,
    status: "remote_deleting",
    phase: "firestore_deleting",
    // This current-operation fixture has already passed the provider stage.
    revenueCatDeletion: { projectId: "projtest", status: "accepted" },
    proofId,
    operationSecretHash: createHash("sha256").update(operationSecret, "utf8").digest("hex"),
    identityRefs: [{ identityId, provider: "firebase", keyVersion: pseudonym.keyVersion, subjectHmac: pseudonym.subjectHmac }],
    expectedAuthorizationGeneration: 1,
    fence,
    leaseUntil: Timestamp.fromMillis(Date.now() - 1),
    authDeletedAt: timestamp,
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  await firestore().recursiveDelete(firestore().collection(COLLECTIONS.users).doc(userId));

  const resumed = await context.stores.accountLifecycle.resumeDeletion(operationId, operationSecret);
  assert.deepEqual(resumed, { status: "complete", operationId, proofId });
  const operation = (await firestore().collection("accountDeletionOperations").doc(operationId).get()).data();
  assert.equal(operation?.phase, "complete");
  assert.equal("userId" in (operation ?? {}), false);
  assert.deepEqual(await context.stores.accountLifecycle.readDeletionProof(proofId), { status: "deleted", operationId, proofId });
});

test("live deletion retry uses its original checkpoint after tombstone TTL removal", async () => {
  const auth = await createRegisteredAuthUser(context);
  const userId = auth.userId;
  const operationId = "cccccccc-cccc-4ccc-8ccc-cccccccccccd";
  const secret = "f".repeat(64);
  const lifecycle = context.stores.accountLifecycle as unknown as {
    advanceDeletionPhase: (ref: FirebaseFirestore.DocumentReference, operation: unknown, fence: string, target: string) => Promise<unknown>;
  };
  const originalAdvance = lifecycle.advanceDeletionPhase;
  const originalDateNow = Date.now;
  lifecycle.advanceDeletionPhase = async function (ref, operation, fence, target) {
    if (target === "remote_deleted") throw new Error("injected_crash_after_firestore_cleanup");
    return originalAdvance.call(this, ref, operation, fence, target);
  };
  try {
    await assert.rejects(context.stores.accountLifecycle.deleteAccount(userId, 1, operationId, secret), { message: "remote_deletion_pending" });
  } finally {
    lifecycle.advanceDeletionPhase = originalAdvance;
  }
  const pseudonym = parsePseudonymKeyRing(testEnvironment.deletionPseudonymKeysJson).active("firebase", auth.localId);
  const markerRef = firestore().collection(COLLECTIONS.deletedIdentities).doc(pseudonym.documentId);
  const operationRef = firestore().collection(COLLECTIONS.accountDeletionOperations).doc(operationId);
  const operationBeforeTtl = (await operationRef.get()).data();
  const markerBeforeTtl = (await markerRef.get()).data();
  assert.equal(operationBeforeTtl?.phase, "firestore_deleting");
  assert.ok(operationBeforeTtl?.firestoreErasureDeletedAt instanceof Timestamp);
  assert.ok(operationBeforeTtl?.firestoreErasureExpiresAt instanceof Timestamp);
  assert.equal(operationBeforeTtl?.firestoreErasureDeletedAt.toMillis(), markerBeforeTtl?.deletedAt.toMillis());
  const expiresAt = markerBeforeTtl?.expiresAt.toMillis() as number;
  assert.equal(expiresAt - (markerBeforeTtl?.deletedAt as Timestamp).toMillis(), 7 * 24 * 60 * 60 * 1000);
  await markerRef.delete();

  try {
    Date.now = () => expiresAt - 1;
    const beforeExpiry = await context.stores.accountLifecycle.resumeDeletion(operationId, secret);
    assert.equal(beforeExpiry?.status, "pending", "a missing marker before its logical expiry keeps the operation pending");
    assert.equal((await markerRef.get()).exists, false, "a failed pre-expiry retry does not silently recreate the marker");
    Date.now = () => expiresAt;
    const resumed = await context.stores.accountLifecycle.resumeDeletion(operationId, secret);
    assert.equal(resumed?.status, "complete");
    assert.equal((await markerRef.get()).exists, false, "an expired marker is not recreated as a new seven-day block");
  } finally {
    Date.now = originalDateNow;
  }
  assert.equal((await operationRef.get()).get("phase"), "complete");
  assert.equal((await firestore().collection(COLLECTIONS.users).doc(userId).get()).exists, false);
});

test("simultaneous deletion operation IDs conflict so only one can own account deletion", async () => {
  const auth = await createRegisteredAuthUser(context);
  const me = await context.app.inject({ method: "GET", url: "/v1/me", headers: { authorization: `Bearer ${auth.idToken}`, "x-firebase-appcheck": TEST_APP_CHECK_TOKEN } });
  const userId = me.json().user.id as string;
  const firstOperationId = "11111111-1111-4111-8111-111111111111";
  const secondOperationId = "22222222-2222-4222-8222-222222222222";
  const lifecycle = context.stores.accountLifecycle;
  const outcomes = await Promise.allSettled([
    lifecycle.deleteAccount(userId, 1, firstOperationId, "a".repeat(64)),
    lifecycle.deleteAccount(userId, 1, secondOperationId, "b".repeat(64)),
  ]);
  const winners = outcomes.filter((outcome): outcome is PromiseFulfilledResult<Awaited<ReturnType<typeof lifecycle.deleteAccount>>> => outcome.status === "fulfilled");
  const losers = outcomes.filter((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected");
  assert.equal(winners.length, 1);
  assert.equal(losers.length, 1);
  assert.ok(["account_deleted", "authorization_generation_conflict", "security_operation_conflict"].includes((losers[0]?.reason as Error).message));
  const winner = winners[0]!.value;
  assert.equal(winner.status, "remote_deleted");
  await lifecycle.completeDeletion(winner.operationId, winner.proofId);
  const winnerOperation = (await firestore().collection("accountDeletionOperations").doc(winner.operationId).get()).data();
  assert.equal(winnerOperation?.phase, "complete");
  const otherOperationId = winner.operationId === firstOperationId ? secondOperationId : firstOperationId;
  assert.equal((await firestore().collection("accountDeletionOperations").doc(otherOperationId).get()).exists, false);
  assert.equal((await firestore().collection("deletionProofs").get()).size, 1);
  const pseudonym = parsePseudonymKeyRing(testEnvironment.deletionPseudonymKeysJson).active("firebase", auth.localId);
  const tombstone = (await firestore().collection("deletedIdentities").doc(pseudonym.documentId).get()).data();
  assert.ok(tombstone);
  assert.equal(tombstone?.provider, "firebase");
  assert.equal(tombstone?.subjectHmac, pseudonym.subjectHmac);
  assert.equal(tombstone?.keyVersion, pseudonym.keyVersion);
  assert.ok(tombstone?.expiresAt);
  assert.equal("subject" in tombstone, false);
  assert.equal("operationId" in tombstone, false);
  assert.equal("proofId" in tombstone, false);
});

test("a redacted tombstone is never repopulated by a later operation", async () => {
  const auth = await createRegisteredAuthUser(context);
  const me = await context.app.inject({ method: "GET", url: "/v1/me", headers: { authorization: `Bearer ${auth.idToken}`, "x-firebase-appcheck": TEST_APP_CHECK_TOKEN } });
  const userId = me.json().user.id as string;
  const operationId = "33333333-3333-4333-8333-333333333333";
  const proofId = "proof_redacted_tombstone_fixture_123456";
  const pseudonym = parsePseudonymKeyRing(testEnvironment.deletionPseudonymKeysJson).active("firebase", auth.localId);
  const identityId = pseudonym.documentId;
  const timestamp = Timestamp.now();
  await firestore().collection("accountDeletionOperations").doc(operationId).set({
    operationId,
    userId,
    status: "remote_deleting",
    phase: "firestore_deleting",
    // This current-operation fixture has already passed the provider stage.
    revenueCatDeletion: { projectId: "projtest", status: "accepted" },
    proofId,
    operationSecretHash: createHash("sha256").update("a".repeat(64), "utf8").digest("hex"),
    identityRefs: [{ identityId, provider: "firebase", keyVersion: pseudonym.keyVersion, subjectHmac: pseudonym.subjectHmac }],
    expectedAuthorizationGeneration: 1,
    fence: "redacted-tombstone-owner",
    leaseUntil: Timestamp.fromMillis(Date.now() - 1),
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  await firestore().collection(COLLECTIONS.users).doc(userId).update({
    authorizationState: "deleting",
    authorizationGeneration: 2,
    securityOperation: { kind: "account_delete", operationId, expectedAuthorizationGeneration: 1, phase: "firestore_deleting", fence: "redacted-tombstone-owner", leaseUntil: Timestamp.fromMillis(Date.now() - 1) },
  });
  await firestore().collection("deletedIdentities").doc(identityId).set({ provider: "firebase", keyVersion: pseudonym.keyVersion, subjectHmac: pseudonym.subjectHmac, deletedAt: timestamp, expiresAt: Timestamp.fromMillis(timestamp.toMillis() + 45 * 24 * 60 * 60 * 1000) });
  const result = await context.stores.accountLifecycle.resumeDeletion(operationId, "a".repeat(64));
  assert.equal(result?.status, "complete");
  const tombstone = (await firestore().collection("deletedIdentities").doc(identityId).get()).data();
  assert.ok(tombstone);
  assert.equal("subject" in tombstone, false);
  assert.equal(tombstone?.provider, "firebase");
  assert.equal(tombstone?.subjectHmac, pseudonym.subjectHmac);
});

test("legacy terminal records without phase and auth deletion marker never report proof", async () => {
  const auth = await createRegisteredAuthUser(context);
  const me = await context.app.inject({ method: "GET", url: "/v1/me", headers: { authorization: `Bearer ${auth.idToken}`, "x-firebase-appcheck": TEST_APP_CHECK_TOKEN } });
  const userId = me.json().user.id as string;
  const operationId = "55555555-5555-4555-8555-555555555555";
  const proofId = "proof_legacy_terminal_fixture_123456";
  const subjectHash = createHash("sha256").update(auth.localId, "utf8").digest("hex");
  await firestore().collection("accountDeletionOperations").doc(operationId).set({ operationId, userId, status: "complete", proofId, subjectHashes: [subjectHash] });
  await firestore().collection("deletionProofs").doc(proofId).set({ status: "deleted", operationId, proofId, completedAt: Timestamp.now() });
  assert.equal(await context.stores.accountLifecycle.readDeletionProof(proofId), null);
  assert.equal(await context.stores.accountLifecycle.readDeletionOperationStatus(operationId, subjectHash), null);
  assert.equal(await context.stores.accountLifecycle.resumeDeletion(operationId, subjectHash), null);
  await assert.rejects(context.stores.accountLifecycle.deleteAccount(userId, 1, operationId, "a".repeat(64)), { message: "account_deletion_conflict" });
  await firestore().collection("accountDeletionOperations").doc(operationId).update({ phase: "complete", authDeletedAt: Timestamp.now() });
  assert.equal(await context.stores.accountLifecycle.readDeletionProof(proofId), null);
  assert.equal(await context.stores.accountLifecycle.readDeletionOperationStatus(operationId, subjectHash), null);
  await assert.rejects(context.stores.accountLifecycle.completeDeletion(operationId, proofId), { message: "remote_deletion_pending" });
});

test("expired deletion proofs fail closed while provider TTL owns physical cleanup", async () => {
  const operationId = "66666666-6666-4666-8666-666666666666";
  const proofId = "proof_expired_fixture_123456";
  const timestamp = Timestamp.now();
  await firestore().collection("accountDeletionOperations").doc(operationId).set({ operationId, status: "complete", phase: "complete", proofId, operationSecretHash: "a".repeat(64), authDeletedAt: timestamp, completedAt: timestamp });
  await firestore().collection("deletionProofs").doc(proofId).set({ status: "deleted", operationId, proofId, completedAt: timestamp, expiresAt: Timestamp.fromMillis(Date.now() - 1) });
  assert.equal(await context.stores.accountLifecycle.readDeletionProof(proofId), null);
  assert.equal((await firestore().collection("deletionProofs").doc(proofId).get()).exists, true);
  assert.equal(await context.stores.accountLifecycle.readDeletionOperationStatus(operationId, "a".repeat(64)), null);
  assert.equal((await firestore().collection("accountDeletionOperations").doc(operationId).get()).exists, true);
});

test("legacy three-year deletion proof and operation are logically capped at 12 calendar months", async () => {
  const operationId = "77777777-7777-4777-8777-777777777777";
  const proofId = "proof_legacy_three_year_fixture_1234";
  const secret = "d".repeat(64);
  const completedAt = Timestamp.fromMillis(Date.now() - 31 * 24 * 60 * 60 * 1_000);
  const legacyExpiry = Timestamp.fromDate(addUtcCalendarMonths(completedAt.toDate(), 36));
  await firestore().collection("accountDeletionOperations").doc(operationId).set({ operationId, status: "complete", phase: "complete", proofId, operationSecretHash: createHash("sha256").update(secret, "utf8").digest("hex"), completedAt, expiresAt: legacyExpiry });
  await firestore().collection("deletionProofs").doc(proofId).set({ status: "deleted", operationId, proofId, completedAt, expiresAt: legacyExpiry });
  assert.equal(await context.stores.accountLifecycle.readDeletionProof(proofId), null);
  assert.equal(await context.stores.accountLifecycle.readDeletionOperationStatus(operationId, secret), null);
  assert.equal((await firestore().collection("deletionProofs").doc(proofId).get()).exists, true);
  assert.equal((await firestore().collection("accountDeletionOperations").doc(operationId).get()).exists, true);
});

test("a verify-only predecessor key completes an Auth-deleted operation after rotation", async () => {
  const auth = await createRegisteredAuthUser(context);
  const me = await context.app.inject({ method: "GET", url: "/v1/me", headers: { authorization: `Bearer ${auth.idToken}`, "x-firebase-appcheck": TEST_APP_CHECK_TOKEN } });
  const userId = me.json().user.id as string;
  const operationId = "88888888-8888-4888-8888-888888888888";
  const secret = "c".repeat(64);
  const v1 = Buffer.alloc(32, 11).toString("base64");
  const v2 = Buffer.alloc(32, 12).toString("base64");
  const ringV1 = parsePseudonymKeyRing(JSON.stringify([{ version: "v1", status: "active", keyBase64: v1 }]));
  const first = new FirestoreAccountLifecycleStore(firestore(), { createCustomToken: async () => "unused", revokeRefreshTokens: async () => undefined, deleteUser: async () => { throw new Error("fixture_auth_delete_failed"); } }, ringV1);
  await assert.rejects(first.deleteAccount(userId, 1, operationId, secret), { message: "remote_deletion_pending" });
  await getAuth().deleteUser(auth.localId);
  const ringV2 = parsePseudonymKeyRing(JSON.stringify([{ version: "v2", status: "active", keyBase64: v2 }, { version: "v1", status: "verify_only", keyBase64: v1 }]));
  const rotated = new FirestoreAccountLifecycleStore(firestore(), { createCustomToken: async () => "unused", revokeRefreshTokens: async () => undefined, deleteUser: async () => undefined }, ringV2);
  const result = await rotated.resumeDeletion(operationId, secret);
  assert.equal(result?.status, "complete");
  const original = ringV1.active("firebase", auth.localId);
  assert.equal((await firestore().collection("deletedIdentities").doc(original.documentId).get()).exists, true);
});

test("account-owned writers reject a tombstoned or missing user after authentication", async () => {
  const auth = await createRegisteredAuthUser(context);
  const me = await context.app.inject({ method: "GET", url: "/v1/me", headers: { authorization: `Bearer ${auth.idToken}`, "x-firebase-appcheck": TEST_APP_CHECK_TOKEN } });
  const userId = me.json().user.id as string;
  const userRef = firestore().collection("users").doc(userId);
  const snapshot = { guestSnapshotVersion: 1, guestUserId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", records: [], activeSession: false, pendingJournal: false };
  const preview = await context.stores.progress.previewAdoption(userId, snapshot);
  const confirmation = { operationId: preview.preview.operationId, previewFingerprint: preview.preview.fingerprint, resolutions: [], groupChoices: [] };
  for (const state of ["tombstoned", "missing"]) {
    if (state === "tombstoned") await userRef.update({ deletedAt: Timestamp.now() });
    else await userRef.delete();
    await assert.rejects(context.stores.progress.applyBatch(userId, 1, "fixture-device", 0, [], { sessionId: "fixture-session", batchId: `fixture-${state}`, highWatermark: 0 }), { message: "account_deleted" });
    await assert.rejects(context.stores.progress.confirmAdoption(userId, 1, "fixture-device", snapshot, confirmation), { message: "account_deleted" });
    await assert.rejects(context.stores.devices.touch(userId, { deviceKey: "fixture-device", platform: "ios", appVersion: "test" }), { message: "account_deleted" });
    await assert.rejects(context.stores.contentReports.create(userId, 1, reportBody("88888888-8888-4888-8888-888888888888"), { rateLimitKey: "late-write" }), { message: "account_deleted" });
    await assert.rejects(context.stores.accountLifecycle.revokeSessions(userId, 1, sessionRevocationId()), { message: "account_deleted" });
  }
  assert.deepEqual((await userRef.listCollections()).map((collection) => collection.id), ["legalAcceptances"]);
  assert.equal((await firestore().collection("contentReports").get()).size, 0);
  assert.equal((await firestore().collection("sessionRevocationOperations").get()).size, 0);
});


for (const missingParents of [false, true]) test(`staged erasure removes account tree and blocks proof on residual data (missing parents: ${missingParents})`, async () => {
  const auth = await createRegisteredAuthUser(context);
  const staged = await seedStagedErasureFixture(firestore(), auth.userId, { missingParents });
  const foreign = await seedStagedErasureFixture(firestore(), "unrelated-staged-account");
  const foreignBefore = await firestore().getAll(...foreign.refs);
  const operationId = randomUUID();
  const result = await context.stores.accountLifecycle.deleteAccount(auth.userId, 1, operationId, "a".repeat(64));
  assert.equal(result.status, "remote_deleted");
  for (const snapshot of await firestore().getAll(...staged.refs)) assert.equal(snapshot.exists, false, snapshot.ref.path);
  assert.equal((await staged.root.get()).exists, false);
  assert.deepEqual(await staged.root.listCollections(), []);
  const operationRef = firestore().collection(COLLECTIONS.accountDeletionOperations).doc(operationId);
  const operation = (await operationRef.get()).data()!;
  const identities = operation.identityRefs as StoredDeletionIdentity[];
  const proofRef = firestore().collection("deletionProofs").doc(result.proofId);
  // Root-only and orphan-only residuals must each prevent a success receipt.
  for (const residual of [staged.root, staged.root.collection("adoptionTransfers").doc("missing").collection("records").doc("orphan")]) {
    await residual.set({ private: true });
    await assert.rejects(assertFirestoreAccountErasureComplete(firestore(), auth.userId, identities), /remote_deletion_pending/u);
    await assert.rejects(context.stores.accountLifecycle.completeDeletion(operationId, result.proofId), /remote_deletion_pending/u);
    assert.equal((await operationRef.get()).get("phase"), "remote_deleted");
    assert.equal((await proofRef.get()).exists, false);
    await residual.delete();
  }
  assert.equal((await context.stores.accountLifecycle.completeDeletion(operationId, result.proofId)).status, "deleted");
  assert.equal((await proofRef.get()).get("status"), "deleted");
  const foreignAfter = await firestore().getAll(...foreign.refs);
  assert.deepEqual(foreignAfter.map((snapshot) => snapshot.data()), foreignBefore.map((snapshot) => snapshot.data()));
});

test("staged erasure resumes partial cleanup and rejects the old worker after fence takeover", async () => {
  const auth = await createRegisteredAuthUser(context);
  const staged = await seedStagedErasureFixture(firestore(), auth.userId, { recordCount: 205 });
  const lifecycle = context.stores.accountLifecycle as unknown as {
    assertDeletionOwnerInTransaction(transaction: FirebaseFirestore.Transaction, operation: { operationId: string }, fence: string, phase: string): Promise<void>;
    deleteFirestoreOwnedData(userId: string, identities: StoredDeletionIdentity[], operation: { operationId: string }, fence: string): Promise<void>;
  };
  const originalGate = lifecycle.assertDeletionOwnerInTransaction;
  let oldOperation: { operationId: string } | undefined;
  let oldFence = "";
  let interrupted = false;
  let rejectedStale = false;
  const operationId = randomUUID();
  lifecycle.assertDeletionOwnerInTransaction = async function (transaction, operation, fence, phase) {
    await originalGate.call(this, transaction, operation, fence, phase);
    if (!oldOperation) { oldOperation = operation; oldFence = fence; }
    if (!interrupted) {
      const documents = await firestore().getAll(...staged.refs);
      const remaining = documents.filter((snapshot) => snapshot.exists).length;
      if (remaining > 0 && remaining < staged.refs.length) {
        interrupted = true;
        throw new Error("injected_staged_cleanup_interruption");
      }
    } else if (!rejectedStale && fence !== oldFence) {
      const before = await firestore().getAll(...staged.refs);
      const identities = (await firestore().collection(COLLECTIONS.accountDeletionOperations).doc(operationId).get()).get("identityRefs") as StoredDeletionIdentity[];
      await assert.rejects(this.deleteFirestoreOwnedData(auth.userId, identities, oldOperation!, oldFence), /account_deletion_conflict/u);
      rejectedStale = true;
      const after = await firestore().getAll(...staged.refs);
      assert.deepEqual(after.map((snapshot) => snapshot.data()), before.map((snapshot) => snapshot.data()));
    }
  };
  try {
    await assert.rejects(context.stores.accountLifecycle.deleteAccount(auth.userId, 1, operationId, "b".repeat(64)), /remote_deletion_pending/u);
    assert.equal(interrupted, true);
    const operationRef = firestore().collection(COLLECTIONS.accountDeletionOperations).doc(operationId);
    const operation = (await operationRef.get()).data()!;
    assert.equal(operation.phase, "firestore_deleting");
    assert.equal((await firestore().collection("deletionProofs").doc(operation.proofId as string).get()).exists, false);
    const remaining = (await firestore().getAll(...staged.refs)).filter((snapshot) => snapshot.exists).length;
    assert.ok(remaining > 0 && remaining < staged.refs.length);
    const resumed = await context.stores.accountLifecycle.resumeDeletion(operationId, "b".repeat(64));
    assert.equal(resumed?.status, "complete");
    assert.equal(rejectedStale, true);
    for (const snapshot of await firestore().getAll(...staged.refs)) assert.equal(snapshot.exists, false, snapshot.ref.path);
    assert.deepEqual(await staged.root.listCollections(), []);
  } finally { lifecycle.assertDeletionOwnerInTransaction = originalGate; }
});


test("staged erasure refuses conflicting root ownership without changing its descendants", async () => {
  const auth = await createRegisteredAuthUser(context);
  const staged = await seedStagedErasureFixture(firestore(), auth.userId);
  await staged.root.update({ accountId: "different-account" });
  const before = await firestore().getAll(...staged.refs);
  const operationId = randomUUID();
  await assert.rejects(context.stores.accountLifecycle.deleteAccount(auth.userId, 1, operationId, "c".repeat(64)), /remote_deletion_pending/u);
  const after = await firestore().getAll(...staged.refs);
  assert.deepEqual(after.map((snapshot) => snapshot.data()), before.map((snapshot) => snapshot.data()));
  const operation = (await firestore().collection(COLLECTIONS.accountDeletionOperations).doc(operationId).get()).data()!;
  assert.equal(operation.phase, "firestore_deleting");
  assert.equal((await firestore().collection("deletionProofs").doc(operation.proofId as string).get()).exists, false);
});
