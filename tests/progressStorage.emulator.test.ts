import { attemptState } from "./progressFixtures.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { deleteApp, initializeApp } from "firebase-admin/app";
import { getFirestore, Timestamp, type Transaction } from "firebase-admin/firestore";
import { FirestoreProgressStore } from "../src/modules/progress/store.js";
import { createMergeRecordFingerprint } from "../src/modules/users/merge.js";
import { readFileSync } from "node:fs";
import { progressDocumentId } from "../src/infrastructure/firestore/paths.js";

if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error("firebase_emulator_suite_required");
const app = initializeApp({ projectId: "demo-patternly-progress-integrity" }, `progress-integrity-${randomUUID()}`);
const db = getFirestore(app);
const store = new FirestoreProgressStore(db);
const accounts: string[] = [];
const trackId = "coding-interview-dsa-problem-solving";
const deviceId = "00000000-0000-4000-8000-000000000000";

async function account(): Promise<string> {
  const id = randomUUID();
  accounts.push(id);
  await db.collection("users").doc(id).create({ id });
  return id;
}

function mutation(recordType: "review_queue_entry" | "training_attempt", recordId: string, state: Readonly<Record<string, unknown>>, expectedVersion: number | null = null) {
  const base = { recordId, recordType, trackId, state };
  return { mutationId: `mutation-${randomUUID()}`, kind: "item" as const, recordType, trackId, targetId: recordId, expectedVersion, state, fingerprint: createMergeRecordFingerprint(base) };
}

function metadata(index = 0) {
  return { sessionId: "session-1", batchId: `batch-${index}`, highWatermark: index + 1 };
}

function goalState(track: string, targetDate: string, revision = 1) {
  return { schemaVersion: 1, revision, record: { goalType: "prepare_for_a_certification", preferredDays: ["mon"], status: "active", targetDate, trackId: track, weeklySessionTarget: 1 } };
}

function planState(track: string, targetDate: string, goalRevision = 1, planRevision = 1) {
  return { schemaVersion: 1, revision: planRevision, plan: { schemaVersion: 2, planId: `plan-${track}`, trackId: track, goalRevision, status: "accepted", timezone: "Europe/Warsaw", contentVersion: "content-v1", artifactSha256: "a".repeat(64), acceptedTarget: { meaning: "event", targetDate }, createdAt: "2026-09-09T08:00:00.000Z", updatedAt: "2026-09-09T08:00:00.000Z", planRevision, commandId: `command-${planRevision}`, slots: [{ slotId: `slot-${planRevision}`, day: "mon", localTime: "18:00", sessionLength: 25 }], minutesPerStudyDay: 25, executionPolicy: { policyVersion: "patternly-learning-execution-v1", initialDiagnosis: null, practice: { modeId: "coding-interview-guided-practice", requestedLength: 10 } }, planningPolicyIdentity: { contentVersion: "content-v1", artifactSha256: "a".repeat(64), policyVersion: "policy-v1" } } };
}

function goalPlanMutation(recordType: "goal" | "learning_plan", track: string, state: Readonly<Record<string, unknown>>, expectedVersion: number | null = null) {
  const base = { recordId: track, recordType, trackId: track, state };
  return { mutationId: `mutation-${randomUUID()}`, kind: "node" as const, recordType, trackId: track, targetId: track, expectedVersion, state, fingerprint: createMergeRecordFingerprint(base) };
}

function goalPlanPair(track: string, targetDate: string, goalRevision = 1, planRevision = 1) {
  const goal = goalPlanMutation("goal", track, goalState(track, targetDate, goalRevision), goalRevision === 1 ? null : goalRevision - 1);
  const plan = goalPlanMutation("learning_plan", track, planState(track, targetDate, goalRevision, planRevision), planRevision === 1 ? null : planRevision - 1);
  return [goal, plan] as const;
}

function observeTransactionReads() {
  const reads: Array<{ method: "get" | "getAll"; paths: string[] }> = [];
  const observedDb = new Proxy(db, { get(target, property) {
    if (property === "runTransaction") return (callback: (transaction: Transaction) => Promise<unknown>) => target.runTransaction(transaction => {
      const observed = new Proxy(transaction, { get(actual, member) {
        const value: unknown = Reflect.get(actual, member, actual);
        if ((member === "get" || member === "getAll") && typeof value === "function") return (...refs: Array<{ path: string }>) => {
          reads.push({ method: member, paths: refs.map(ref => ref.path) });
          return Reflect.apply(value, actual, refs);
        };
        return typeof value === "function" ? value.bind(actual) : value;
      } });
      return callback(observed);
    });
    const value: unknown = Reflect.get(target, property, target);
    return typeof value === "function" ? value.bind(target) : value;
  } });
  return { store: new FirestoreProgressStore(observedDb), reads };
}

async function syncDocuments(userId: string) {
  const user = db.collection("users").doc(userId);
  const collections = ["progress", "syncMetadata", "syncMutations", "syncBatches"];
  return Promise.all(collections.map(async name => {
    const snapshot = await user.collection(name).get();
    return { name, documents: snapshot.docs.map(doc => ({ id: doc.id, data: doc.data() })).sort((left, right) => left.id.localeCompare(right.id)) };
  }));
}

test.after(async () => {
  for (const id of accounts) await db.recursiveDelete(db.collection("users").doc(id));
  await db.terminate();
  await deleteApp(app);
});

test("canonical sync persists exact identity records and replays by batch metadata", async () => {
  const userId = await account();
  const state = attemptState("attempt-1", trackId);
  const firstMutation = mutation("training_attempt", "attempt-1", state);
  const first = await store.applyBatch(userId, 1, deviceId, 0, [firstMutation], metadata());
  assert.equal(first.applied.length, 1);
  assert.equal(first.accountRevision, 1);
  const snapshot = await store.readSnapshot(userId);
  assert.deepEqual(snapshot.records[0]?.state, state);
  assert.equal(snapshot.records[0]?.fingerprint, firstMutation.fingerprint);
  const replay = await store.applyBatch(userId, 1, deviceId, 0, [firstMutation], metadata());
  assert.equal(replay.applied.length, 1);
  assert.deepEqual(replay.duplicates, []);
  const persisted = (await db.collection("users").doc(userId).collection("progress").get()).docs[0]!.data();
  assert.equal(Object.hasOwn(persisted, "protocolVersion"), false);
  assert.equal(Object.hasOwn(persisted, "contentIdentitySchema"), false);
});

test("long sync identities persist through hashed Firestore document keys", async () => {
  const userId = await account();
  const longTrackId = "track".repeat(60);
  const longTargetId = "target".repeat(100);
  const state = attemptState(longTargetId, longTrackId);
  const base = { recordId: longTargetId, recordType: "training_attempt" as const, trackId: longTrackId, state };
  const longMutation = {
    mutationId: `mutation-${randomUUID()}`,
    kind: "item" as const,
    recordType: base.recordType,
    trackId: longTrackId,
    targetId: longTargetId,
    expectedVersion: null,
    state,
    fingerprint: createMergeRecordFingerprint(base),
  };
  const result = await store.applyBatch(userId, 1, deviceId, 0, [longMutation], metadata(10));
  assert.equal(result.applied.length, 1);
  assert.equal(result.applied[0]?.trackId, longTrackId);
  assert.equal(result.applied[0]?.targetId, longTargetId);
  const documents = await db.collection("users").doc(userId).collection("progress").get();
  assert.equal(documents.size, 1);
  assert.match(documents.docs[0]!.id, /^[a-f0-9]{64}$/u);
});

test("read fails closed for malformed persisted progress identity records", async () => {
  const malformedRows = [
    { label: "empty trackId", trackId: "", targetId: "attempt-empty-track", kind: "item" as const },
    { label: "empty targetId", trackId, targetId: "", kind: "item" as const },
    { label: "kind and recordType mismatch", trackId, targetId: "attempt-kind-mismatch", kind: "node" as const },
  ];
  for (const [index, row] of malformedRows.entries()) {
    const userId = await account();
    const state = { result: "correct" };
    const fingerprint = createMergeRecordFingerprint({ recordId: row.targetId, recordType: "training_attempt", trackId: row.trackId, state });
    await db.collection("users").doc(userId).collection("progress").doc(`malformed-${index}`).set({ kind: row.kind, recordType: "training_attempt", trackId: row.trackId, targetId: row.targetId, version: 1, fingerprint, state, lastMutationId: `mutation-malformed-${index}`, updatedAt: new Date() });
    await assert.rejects(() => store.readSnapshot(userId), /progress_record_invalid/u, row.label);
  }
});

function legacyTerminalSummary() {
  const exported = JSON.parse(readFileSync(new URL("./fixtures/account-wire/acm-actual-export.json", import.meta.url), "utf8")) as { records: Array<{ recordId: string; recordType: string; trackId: string; state: Record<string, unknown> }> };
  const canonical = exported.records.find((record) => record.recordType === "training_session_summary")!;
  const { schemaVersion: _schemaVersion, durationMs, ...facts } = canonical.state;
  const itemCount = (facts.itemOrder as unknown[]).length;
  // Shape persisted before terminal-session-v1: the runtime session object itself.
  const state = { ...facts, actualLength: itemCount, currentItemIndex: itemCount - 1, activeForegroundMs: durationMs };
  return { recordId: canonical.recordId, trackId: canonical.trackId, state };
}

async function persistLegacySummary(userId: string, state: Record<string, unknown>, recordId: string, legacyTrackId: string) {
  const fingerprint = createMergeRecordFingerprint({ recordId, recordType: "training_session_summary", trackId: legacyTrackId, state });
  await db.collection("users").doc(userId).collection("progress").doc(progressDocumentId({ kind: "node", recordType: "training_session_summary", trackId: legacyTrackId, targetId: recordId })).set({ kind: "node", recordType: "training_session_summary", trackId: legacyTrackId, targetId: recordId, version: 1, fingerprint, state, lastMutationId: `mutation-legacy-${randomUUID()}`, updatedAt: new Date() });
  return fingerprint;
}

test("reads return persisted pre-terminal-session-v1 summaries unchanged for client-side normalization", async () => {
  const userId = await account();
  const legacy = legacyTerminalSummary();
  const fingerprint = await persistLegacySummary(userId, legacy.state, legacy.recordId, legacy.trackId);
  const snapshot = await store.readSnapshot(userId);
  assert.equal(snapshot.records.length, 1);
  assert.deepEqual(snapshot.records[0]!.state, legacy.state);
  assert.equal(snapshot.records[0]!.fingerprint, fingerprint);
  const page = await store.readPage(userId, 1, 100, null);
  assert.ok("records" in page);
  assert.deepEqual(page.records[0]!.state, legacy.state);
  assert.equal(page.records[0]!.fingerprint, fingerprint);
});

test("a canonical write can replace a persisted legacy summary at its current version", async () => {
  const userId = await account();
  const legacy = legacyTerminalSummary();
  await persistLegacySummary(userId, legacy.state, legacy.recordId, legacy.trackId);
  const { actualLength: _actualLength, currentItemIndex: _currentItemIndex, activeForegroundMs, ...facts } = legacy.state;
  const canonical = { ...facts, schemaVersion: "terminal-session-v1", durationMs: activeForegroundMs };
  const write = { mutationId: `mutation-${randomUUID()}`, kind: "node" as const, recordType: "training_session_summary" as const, trackId: legacy.trackId, targetId: legacy.recordId, expectedVersion: 1, state: canonical, fingerprint: createMergeRecordFingerprint({ recordId: legacy.recordId, recordType: "training_session_summary", trackId: legacy.trackId, state: canonical }) };
  const result = await store.applyBatch(userId, 1, deviceId, 0, [write], metadata(30));
  assert.deepEqual(result.conflicts, []);
  assert.equal(result.applied.length, 1);
  const snapshot = await store.readSnapshot(userId);
  assert.deepEqual(snapshot.records[0]!.state, canonical);
});

test("legacy summary reads still fail closed for invalid facts, mixed shapes and fingerprints", async () => {
  const legacy = legacyTerminalSummary();
  const cases: Array<{ label: string; state: Record<string, unknown>; error: RegExp; tamperFingerprint?: boolean }> = [
    { label: "active status", state: { ...legacy.state, status: "active" }, error: /progress_record_invalid/u },
    { label: "mixed canonical field", state: { ...legacy.state, durationMs: 1 }, error: /progress_record_invalid/u },
    { label: "unknown legacy field", state: { ...legacy.state, unexpected: true }, error: /progress_record_invalid/u },
    { label: "length mismatch", state: { ...legacy.state, actualLength: (legacy.state.actualLength as number) + 1 }, error: /progress_record_invalid/u },
    { label: "cursor out of range", state: { ...legacy.state, currentItemIndex: legacy.state.actualLength }, error: /progress_record_invalid/u },
    { label: "missing foreground time", state: Object.fromEntries(Object.entries(legacy.state).filter(([key]) => key !== "activeForegroundMs")), error: /progress_record_invalid/u },
    { label: "fingerprint", state: legacy.state, tamperFingerprint: true, error: /progress_fingerprint_mismatch/u },
  ];
  for (const row of cases) {
    const userId = await account();
    const fingerprint = await persistLegacySummary(userId, row.state, legacy.recordId, legacy.trackId);
    if (row.tamperFingerprint) {
      const [document] = (await db.collection("users").doc(userId).collection("progress").get()).docs;
      await document!.ref.update({ fingerprint: fingerprint.replace(/^./u, fingerprint.startsWith("0") ? "1" : "0") });
    }
    await assert.rejects(() => store.readSnapshot(userId), row.error, row.label);
    await assert.rejects(() => store.readPage(userId, 1, 100, null), row.error, `${row.label} (page)`);
  }
});

test("one-shot adoption uses the same exact identity and explicit group choice shape", async () => {
  const userId = await account();
  const state = attemptState("attempt-1", trackId, "mastered");
  const guestUserId = randomUUID();
  const snapshot = { guestSnapshotVersion: 1, guestUserId, records: [{ recordId: "attempt-1", recordType: "training_attempt" as const, trackId, state, version: 0, fingerprint: createMergeRecordFingerprint({ recordId: "attempt-1", recordType: "training_attempt", trackId, state }) }], activeSession: false, pendingJournal: false };
  const preview = await store.previewAdoption(userId, snapshot);
  const confirmation = { operationId: preview.preview.operationId, previewFingerprint: preview.preview.fingerprint, resolutions: [], groupChoices: [] };
  const first = await store.confirmAdoption(userId, 1, deviceId, snapshot, confirmation);
  assert.equal(first.records.length, 1);
  const replay = await store.confirmAdoption(userId, 1, deviceId, snapshot, confirmation);
  assert.deepEqual(replay, first);
});

for (const resolution of ["keep_account", "keep_guest"] as const) {
  test(`one-shot grouped ${resolution} preserves exact v2 pair and replays once`, async () => {
    const userId = await account();
    const pair = goalPlanPair(trackId, "2027-09-09");
    await store.applyBatch(userId, 1, deviceId, 0, pair, metadata(10));
    const source = await store.readSnapshot(userId);
    const guestPair = goalPlanPair(trackId, "2027-10-10", 2, 2);
    const records = guestPair.map((row) => ({ recordId: row.targetId, recordType: row.recordType, trackId: row.trackId, state: row.state, fingerprint: row.fingerprint, version: 8 }));
    const snapshot = { guestSnapshotVersion: 1, guestUserId: randomUUID(), records, activeSession: false, pendingJournal: false };
    const preview = await store.previewAdoption(userId, snapshot);
    assert.deepEqual(preview.preview.conflicts, []);
    assert.equal(preview.preview.goalPlanConflictGroups.length, 1);
    const confirmation = { operationId: preview.preview.operationId, previewFingerprint: preview.preview.fingerprint, resolutions: [], groupChoices: [{ groupId: preview.preview.goalPlanConflictGroups[0]!.groupId, resolution }] };
    const first = await store.confirmAdoption(userId, 1, deviceId, snapshot, confirmation);
    assert.equal(first.accountRevision, resolution === "keep_account" ? 2 : 4);
    assert.equal(first.mutationIds.length, resolution === "keep_account" ? 0 : 2);
    for (const row of first.records) {
      const expected = resolution === "keep_account" ? source.records.find((item) => item.recordType === row.recordType)! : guestPair.find((item) => item.recordType === row.recordType)!;
      assert.deepEqual(row.state, expected.state);
      assert.equal(row.fingerprint, expected.fingerprint);
      assert.equal(row.version, resolution === "keep_account" ? 1 : 2);
    }
    assert.deepEqual(await store.confirmAdoption(userId, 1, deviceId, snapshot, confirmation), first);
    assert.equal((await store.readSnapshot(userId)).accountRevision, first.accountRevision);
  });
}

test("legacy identity leaves are rejected before a write", async () => {
  const userId = await account();
  const state = { identity: { trackId, questionId: "question-1", contentVersion: "2026.09.1", artifactSha256: "a".repeat(64), packagePin: "retired" } };
  const invalid = mutation("training_attempt", "attempt-legacy", state);
  await assert.rejects(() => store.applyBatch(userId, 1, deviceId, 0, [invalid], metadata()), /content_identity_schema_conflict/u);
  assert.equal((await store.readSnapshot(userId)).records.length, 0);
});

test("goal and accepted plan sync as one effective bundle while unrelated tracks stay valid", async () => {
  const userId = await account();
  const sibling = goalPlanPair("coding-interview-dsa-problem-solving", "2027-09-09");
  const siblingResult = await store.applyBatch(userId, 1, deviceId, 0, sibling, metadata(20));
  assert.equal(siblingResult.applied.length, 2);

  const target = goalPlanPair("aws-certified-solutions-architect-associate", "2027-10-10");
  const result = await store.applyBatch(userId, 1, deviceId, 2, target, metadata(21));
  assert.equal(result.applied.length, 2);
  const records = await store.readSnapshot(userId);
  assert.equal(records.records.length, 4);
  assert.deepEqual(records.records.filter((record) => record.trackId === "aws-certified-solutions-architect-associate").map((record) => record.recordType).sort(), ["goal", "learning_plan"]);
  assert.deepEqual(records.records.filter((record) => record.trackId === "coding-interview-dsa-problem-solving").map((record) => record.recordType).sort(), ["goal", "learning_plan"]);
});

test("a changed goal cannot leave its v2 accepted plan pointing at the old target", async () => {
  const userId = await account();
  const track = "aws-certified-solutions-architect-associate";
  await store.applyBatch(userId, 1, deviceId, 0, goalPlanPair(track, "2027-09-09"), metadata(30));
  const changedGoal = goalPlanMutation("goal", track, goalState(track, "2027-10-10", 2), 1);
  await assert.rejects(() => store.applyBatch(userId, 1, deviceId, 2, [changedGoal], metadata(31)), { message: "goal_plan_bundle_invalid" });
  const snapshot = await store.readSnapshot(userId);
  assert.equal(snapshot.accountRevision, 2);
  assert.equal(snapshot.records.find((record) => record.recordType === "goal")?.fingerprint, goalPlanPair(track, "2027-09-09")[0]!.fingerprint);
  assert.equal((await db.collection("users").doc(userId).collection("syncBatches").where("batchId", "==", "batch-31").get()).empty, true);
});

test("duplicate goal identities in one batch are rejected before either bundle write", async () => {
  const userId = await account();
  const track = "aws-certified-solutions-architect-associate";
  const [goal, plan] = goalPlanPair(track, "2027-09-09");
  const duplicateGoal = goalPlanMutation("goal", track, goal.state);
  await assert.rejects(() => store.applyBatch(userId, 1, deviceId, 0, [goal, duplicateGoal, plan], metadata(32)), { message: "goal_plan_bundle_invalid" });
  assert.equal((await store.readSnapshot(userId)).records.length, 0);
  assert.equal((await store.readSnapshot(userId)).accountRevision, 0);
});

test("goal deletion alone is rejected, while deleting both bundle records is accepted", async () => {
  const userId = await account();
  const track = "aws-certified-solutions-architect-associate";
  await store.applyBatch(userId, 1, deviceId, 0, goalPlanPair(track, "2027-09-09"), metadata(40));
  const deleted = { deleted: true };
  const goalDelete = goalPlanMutation("goal", track, deleted, 1);
  await assert.rejects(() => store.applyBatch(userId, 1, deviceId, 2, [goalDelete], metadata(41)), { message: "goal_plan_bundle_invalid" });
  assert.equal((await store.readSnapshot(userId)).accountRevision, 2);

  const bothDeletes = [goalDelete, goalPlanMutation("learning_plan", track, deleted, 1)];
  const result = await store.applyBatch(userId, 1, deviceId, 2, bothDeletes, metadata(42));
  assert.equal(result.applied.length, 2);
  assert.equal(result.accountRevision, 4);
  const records = await store.readSnapshot(userId);
  assert.equal(records.records.length, 2);
  assert.ok(records.records.every((record) => record.state.deleted === true));
});

test("concurrent accepted-pair updates serialize and retain an exact final bundle", async () => {
  const userId = await account();
  const track = "aws-certified-solutions-architect-associate";
  await store.applyBatch(userId, 1, deviceId, 0, goalPlanPair(track, "2027-09-09"), metadata(50));
  const left = goalPlanPair(track, "2027-10-10", 2, 2);
  const right = goalPlanPair(track, "2027-11-11", 2, 2);
  const [leftResult, rightResult] = await Promise.all([
    store.applyBatch(userId, 1, deviceId, 2, left, metadata(51)),
    store.applyBatch(userId, 1, deviceId, 2, right, metadata(52)),
  ]);
  const successful = [leftResult, rightResult].filter((result) => result.applied.length === 2);
  const conflicted = [leftResult, rightResult].filter((result) => result.accountRevisionConflict?.code === "account_revision_conflict");
  assert.equal(successful.length, 1);
  assert.equal(conflicted.length, 1);
  const snapshot = await store.readSnapshot(userId);
  const goal = snapshot.records.find((record) => record.recordType === "goal")!;
  const plan = snapshot.records.find((record) => record.recordType === "learning_plan")!;
  const targetDate = (goal.state.record as { targetDate?: string }).targetDate;
  assert.equal((plan.state.plan as { acceptedTarget: { targetDate: string } }).acceptedTarget.targetDate, targetDate);
  assert.equal((plan.state.plan as { goalRevision: number }).goalRevision, (goal.state as { revision: number }).revision);
});

test("a plan-only update validates against the current goal counterpart", async () => {
  const userId = await account();
  const track = "aws-certified-solutions-architect-associate";
  await store.applyBatch(userId, 1, deviceId, 0, goalPlanPair(track, "2027-09-09"), metadata(55));
  await store.applyBatch(userId, 1, deviceId, 2, goalPlanPair(track, "2027-10-10", 2, 2), metadata(56));
  const stalePlanUpdate = goalPlanMutation("learning_plan", track, planState(track, "2027-09-09", 2, 3), 2);
  const observed = observeTransactionReads();
  await assert.rejects(() => observed.store.applyBatch(userId, 1, deviceId, 4, [stalePlanUpdate], metadata(57)), { message: "goal_plan_bundle_invalid" });
  assert.deepEqual(observed.reads.filter(read => read.method === "getAll").map(read => read.paths.length), [2, 2, 1]);
  const snapshot = await store.readSnapshot(userId);
  assert.equal(snapshot.accountRevision, 4);
  const goal = snapshot.records.find((record) => record.recordType === "goal")!;
  const plan = snapshot.records.find((record) => record.recordType === "learning_plan")!;
  assert.equal((goal.state.record as { targetDate: string }).targetDate, "2027-10-10");
  assert.equal((plan.state.plan as { acceptedTarget: { targetDate: string } }).acceptedTarget.targetDate, "2027-10-10");
});

test("identical batch replay remains stable after a later accepted-pair revision", async () => {
  const userId = await account();
  const track = "aws-certified-solutions-architect-associate";
  const originalMutations = goalPlanPair(track, "2027-09-09");
  const original = await store.applyBatch(userId, 1, deviceId, 0, originalMutations, metadata(60));
  await store.applyBatch(userId, 1, deviceId, 2, goalPlanPair(track, "2027-10-10", 2, 2), metadata(61));
  const replay = await store.applyBatch(userId, 1, deviceId, 0, originalMutations, metadata(60));
  assert.deepEqual(replay, original);
  assert.equal((await store.readSnapshot(userId)).accountRevision, 4);
});

for (const count of [1, 100]) {
  test(`batch replay skips all mutation-dependent reads for ${count} mutations`, async () => {
    const userId = await account();
    const inputs = Array.from({ length: count }, (_, index) => {
      const target = `counted-attempt-${index}`;
      return mutation("training_attempt", target, attemptState(target, trackId));
    });
    const fresh = observeTransactionReads();
    const result = await fresh.store.applyBatch(userId, 1, deviceId, 0, inputs, metadata(70), true);
    assert.equal(result.applied.length, count);
    assert.equal(result.accountRevision, count);
    assert.equal(typeof result.snapshotScope, "string");
    assert.deepEqual(fresh.reads.map(read => [read.method, read.paths.length]), [["get", 1], ["get", 1], ["getAll", 2], ["getAll", 2 * count]]);
    assert.ok(fresh.reads[2]!.paths.every(path => path.includes("/syncBatches/")));
    assert.equal(fresh.reads[3]!.paths.filter(path => path.includes("/progress/")).length, count);
    assert.equal(fresh.reads[3]!.paths.filter(path => path.includes("/syncMutations/")).length, count);

    // A stored result must remain original even when the current revision advances.
    const laterTarget = "later-attempt";
    await store.applyBatch(userId, 1, deviceId, count, [mutation("training_attempt", laterTarget, attemptState(laterTarget, trackId))], metadata(71));
    const before = await syncDocuments(userId);
    const replay = observeTransactionReads();
    const replayed = await replay.store.applyBatch(userId, 1, deviceId, 0, inputs, metadata(70), true);
    const { snapshotScope: _snapshotScope, ...durableResult } = result;
    assert.deepEqual(replayed, durableResult);
    assert.deepEqual(replay.reads.map(read => [read.method, read.paths.length]), [["get", 1], ["get", 1], ["getAll", 2]]);
    assert.ok(replay.reads.every(read => read.paths.every(path => !path.includes("/progress/") && !path.includes("/syncMutations/"))));
    assert.deepEqual(await syncDocuments(userId), before);

    const reused = observeTransactionReads();
    const changedTarget = "changed-attempt";
    const changed = mutation("training_attempt", changedTarget, attemptState(changedTarget, trackId));
    await assert.rejects(reused.store.applyBatch(userId, 1, deviceId, 0, [changed, ...inputs.slice(1)], metadata(70)), { message: "mutation_id_reuse" });
    assert.ok(reused.reads.every(read => read.paths.every(path => !path.includes("/progress/") && !path.includes("/syncMutations/"))));
    assert.deepEqual(await syncDocuments(userId), before);
  });
}

test("batch replay retains authorization, lease and malformed metadata guards", async () => {
  const userId = await account();
  const user = db.collection("users").doc(userId);
  const meta = user.collection("syncMetadata").doc("account");
  const target = "guarded-replay";
  const input = mutation("training_attempt", target, attemptState(target, trackId));
  await store.applyBatch(userId, 1, deviceId, 0, [input], metadata(80));
  const initial = (await meta.get()).data()!;
  for (const [update, message] of [
    [{ accountRevision: "1" }, "account_revision_invalid"],
    [{ generation: -1 }, "account_generation_invalid"],
    [{ adoptionPromotionSessionId: "active-promotion", adoptionPromotionLeaseExpiresAt: Timestamp.fromMillis(Date.now() + 60_000) }, "progress_generation_conflict"],
  ] as const) {
    await meta.set({ ...initial, ...update });
    const before = await syncDocuments(userId);
    const replay = observeTransactionReads();
    await assert.rejects(replay.store.applyBatch(userId, 1, deviceId, 0, [input], metadata(80)), { message });
    assert.ok(replay.reads.every(read => read.paths.every(path => !path.includes("/progress/") && !path.includes("/syncMutations/"))));
    assert.deepEqual(await syncDocuments(userId), before);
  }
  await meta.set(initial);
  await user.update({ authorizationGeneration: 2 });
  const before = await syncDocuments(userId);
  const replay = observeTransactionReads();
  await assert.rejects(replay.store.applyBatch(userId, 1, deviceId, 0, [input], metadata(80)), { message: "authorization_generation_conflict" });
  assert.deepEqual(replay.reads, [{ method: "get", paths: [user.path] }]);
  assert.deepEqual(await syncDocuments(userId), before);
});
