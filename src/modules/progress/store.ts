import { FieldPath, FieldValue, Timestamp, type Firestore, type DocumentReference, type CollectionReference, type DocumentSnapshot } from "firebase-admin/firestore";
import { createHash } from "node:crypto";
import { canonicalJson, canonicalJsonBytes } from "../../infrastructure/identity/canonicalJson.js";
import {
  COLLECTIONS,
  adoptionTransferChunkDocumentId,
  adoptionTransferDecisionDocumentId,
  adoptionTransferIdempotencyDocumentId,
  adoptionTransferRecordDocumentId,
  progressDocumentId,
} from "../../infrastructure/firestore/paths.js";
import { asIsoString, asRecord, now } from "../../infrastructure/firestore/values.js";
import {
  assertGoalPlanBundles,
  assertGoalPlanRecordShapes,
  buildGuestMergePreview,
  createMergeRecordFingerprint,
  guestMergeConfirmationSchema,
  guestMergeSnapshotSchema,
  mergeRecordKey,
  progressRecordToMergeRecord,
  validateGuestMergeConfirmation,
  type AdoptionExecution,
  type AdoptionPreview,
  type GuestMergeConfirmation,
  type GuestMergeRecord,
  type GuestMergeSnapshot,
} from "../users/merge.js";
import {
  ADOPTION_TRANSFER_MAX_CANONICAL_BYTES,
  ADOPTION_TRANSFER_FIRESTORE_BATCH_SIZE,
  ADOPTION_TRANSFER_MAX_RECORDS,
  ADOPTION_TRANSFER_TTL_MS,
  adoptionTransferApplySchema,
  adoptionTransferChunkSchema,
  adoptionTransferConfirmSchema,
  adoptionTransferPreviewSchema,
  adoptionTransferRecordSchema,
  adoptionTransferSealSchema,
  adoptionTransferStateSchema,
  adoptionTransferStartSchema,
  adoptionTransferUploadSchema,
  appendAdoptionTransferChunk,
  appendAdoptionTransferRecord,
  adoptionTransferRecordKey,
  beginAdoptionApply,
  buildAdoptionResultChunks,
  completeAdoptionTransfer,
  createAdoptionSnapshotSeal,
  createAdoptionTransfer,
  createAdoptionTransferChunkFingerprint,
  markAdoptionPreviewReady,
  sealAdoptionTransfer,
  type AdoptionTransfer,
  type AdoptionTransferApply,
  type AdoptionTransferConfirm,
  type AdoptionTransferPreviewRequest,
  type AdoptionTransferRecord,
  type AdoptionTransferSeal,
  type AdoptionTransferStart,
  type AdoptionTransferUpload,
} from "../users/adoptionTransfer.js";
import { assertExpectedAuthorizationGeneration } from "../auth/authorizationGeneration.js";
import {
  assertContentIdentityState,
  createProgressPageToken,
  progressMutationSchema,
  syncableRecordTypeSchema,
  type ProgressMutation,
  type ProgressPage,
  type ProgressReadCondition,
  type UnchangedProgressSnapshot,
  type ProgressPageToken,
  type ProgressRecord,
  type ProgressSnapshot,
  type ProgressStore,
  type SyncBatchMetadata,
  type SyncBatchResult,
  type SyncableRecordType,
} from "./contracts.js";

const ACCOUNT_METADATA_ID = "account";
const SYNC_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;
const ADOPTION_RECORDS_SUBCOLLECTION = "records";
const ADOPTION_CHUNKS_SUBCOLLECTION = "chunks";
const ADOPTION_DECISIONS_SUBCOLLECTION = "decisions";
const ADOPTION_RESULTS_SUBCOLLECTION = "results";
const ADOPTION_GENERATIONS_SUBCOLLECTION = "progressGenerations";
const ADOPTION_PROMOTION_LEASE_MS = 5 * 60 * 1_000;
const ADOPTION_APPLY_MAX_TRANSACTION_BYTES = 6 * 1024 * 1024;

function adoptionPromotionLease(): Timestamp { return Timestamp.fromMillis(Date.now() + ADOPTION_PROMOTION_LEASE_MS); }
function hasActiveAdoptionPromotionLease(data: Record<string, unknown> | undefined): boolean {
  const sessionId = data?.adoptionPromotionSessionId;
  const expiresAt = data?.adoptionPromotionLeaseExpiresAt;
  return typeof sessionId === "string" && expiresAt instanceof Timestamp && expiresAt.toMillis() > Date.now();
}
function assertAdoptionApplySource(metadata: Record<string, unknown> | undefined, generation: number, revision: number): void {
  if (readAccountGeneration(metadata) !== generation || readAccountRevision(metadata) !== revision) throw new Error("adoption_transfer_generation_conflict");
}
function adoptionApplyLeaseIsValid(metadata: Record<string, unknown> | undefined, sessionId: string): boolean {
  return metadata?.adoptionPromotionSessionId === sessionId
    && metadata.adoptionPromotionLeaseExpiresAt instanceof Timestamp
    && metadata.adoptionPromotionLeaseExpiresAt.toMillis() > Date.now();
}
function expiresAfterSyncRetention(createdAt: Timestamp): Timestamp { return Timestamp.fromMillis(createdAt.toMillis() + SYNC_RETENTION_MS); }

function mutationReceiptBinding(mutation: ProgressMutation) {
  return { fingerprint: mutation.fingerprint, targetId: mutation.targetId, recordType: mutation.recordType, trackId: mutation.trackId };
}

function assertMutationReplay(mutation: ProgressMutation, receipt: Record<string, unknown>, current: ProgressRecord | null): void {
  const binding = Object.entries(mutationReceiptBinding(mutation));
  // A present field is evidence, even when malformed. Never replace it with
  // the incoming request or the latest record's identity.
  if (binding.some(([key, value]) => receipt[key] !== undefined && receipt[key] !== value)) throw new Error("mutation_id_reuse");
  if (binding.every(([key]) => receipt[key] !== undefined)) return;
  // Old receipts (or TTL-deleted receipts) need an exact surviving witness.
  // A newer record cannot prove what the old mutation ID originally wrote.
  if (!current || current.lastMutationId !== mutation.mutationId
    || binding.some(([key, value]) => current[key as keyof ProgressRecord] !== value)) throw new Error("mutation_id_reuse");
}

function rejectRetiredMarkers(data: Record<string, unknown>): void {
  if (Object.prototype.hasOwnProperty.call(data, "protocolVersion") || Object.prototype.hasOwnProperty.call(data, "contentIdentitySchema")) throw new Error("content_identity_schema_conflict");
}

const LEGACY_TERMINAL_RUNTIME_FIELDS = ["actualLength", "currentItemIndex", "activeForegroundMs"] as const;

/**
 * GET-only compatibility for terminal summaries persisted before terminal-session-v1:
 * the runtime session object itself. Mirrors APP `normalizeLegacyTerminalSessionRead`:
 * the legacy facts must project into the closed canonical wire shape and the stored
 * fingerprint must cover the legacy state, which is returned unchanged for the client
 * to normalize. Writes, merges and adoption stay strict.
 */
function legacyTerminalSummaryView(data: Record<string, unknown>): ProgressRecord | null {
  if (data.recordType !== "training_session_summary") return null;
  const state = asRecord(data.state, "progress_state");
  if (Object.hasOwn(state, "schemaVersion") || Object.hasOwn(state, "deleted")) return null;
  if (Object.hasOwn(state, "durationMs") || !LEGACY_TERMINAL_RUNTIME_FIELDS.every((field) => Object.hasOwn(state, field))) throw new Error("progress_record_invalid");
  const { actualLength, currentItemIndex, activeForegroundMs, ...facts } = state;
  const itemCount = Array.isArray(facts.itemOrder) ? facts.itemOrder.length : -1;
  if (actualLength !== itemCount || typeof currentItemIndex !== "number" || !Number.isSafeInteger(currentItemIndex)
    || currentItemIndex < 0 || currentItemIndex >= itemCount
    || typeof activeForegroundMs !== "number" || !Number.isFinite(activeForegroundMs) || activeForegroundMs < 0) throw new Error("progress_record_invalid");
  const canonical = { ...facts, schemaVersion: "terminal-session-v1", durationMs: activeForegroundMs };
  // Validate identity, kind and the closed canonical wire shape through the strict path.
  const projected = toView({ ...data, state: canonical, fingerprint: createMergeRecordFingerprint({ recordId: String(data.targetId), recordType: "training_session_summary", trackId: String(data.trackId), state: canonical }) });
  if (createMergeRecordFingerprint({ recordId: projected.targetId, recordType: projected.recordType, trackId: projected.trackId, state }) !== data.fingerprint) throw new Error("progress_fingerprint_mismatch");
  return Object.freeze({ ...projected, fingerprint: data.fingerprint as string, state: Object.freeze({ ...state }) });
}

function toReadView(data: Record<string, unknown>): ProgressRecord {
  return legacyTerminalSummaryView(data) ?? toView(data);
}

function toView(data: Record<string, unknown>): ProgressRecord {
  rejectRetiredMarkers(data);
  const { kind, trackId, targetId, version, fingerprint, lastMutationId } = data;
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 0 || typeof lastMutationId !== "string") throw new Error("progress_record_invalid");
  const state = asRecord(data.state, "progress_state");
  const parsedMutation = progressMutationSchema.safeParse({ mutationId: lastMutationId, kind, recordType: data.recordType, trackId, targetId, expectedVersion: null, fingerprint, state });
  if (!parsedMutation.success) {
    if (parsedMutation.error.issues.some((issue) => issue.message === "content_identity_schema_conflict")) throw new Error("content_identity_schema_conflict");
    throw new Error("progress_record_invalid");
  }
  if (createMergeRecordFingerprint({ recordId: parsedMutation.data.targetId, recordType: parsedMutation.data.recordType, state: parsedMutation.data.state, trackId: parsedMutation.data.trackId }) !== parsedMutation.data.fingerprint) throw new Error("progress_fingerprint_mismatch");
  return Object.freeze({ kind: parsedMutation.data.kind, recordType: parsedMutation.data.recordType, trackId: parsedMutation.data.trackId, targetId: parsedMutation.data.targetId, version, fingerprint: parsedMutation.data.fingerprint, state: parsedMutation.data.state, lastMutationId: parsedMutation.data.mutationId, updatedAt: asIsoString(data.updatedAt, "progress_updated_at") });
}

function toStoredBatchView(data: Record<string, unknown>): ProgressRecord {
  if (typeof data.updatedAt === "string") {
    const updatedAt = new Date(data.updatedAt);
    if (!Number.isNaN(updatedAt.getTime())) return toView({ ...data, updatedAt: Timestamp.fromDate(updatedAt) });
  }
  return toView(data);
}

function mergeRecordToMutation(record: GuestMergeRecord, mutationId: string, expectedVersion: number | null): ProgressMutation {
  const kind = record.recordType === "training_attempt" || record.recordType === "review_queue_entry" ? "item" : "node";
  return { mutationId, kind, recordType: record.recordType, trackId: record.trackId, targetId: record.recordId, expectedVersion, fingerprint: record.fingerprint, state: record.state };
}

function accountMetadataRef(db: Firestore, userId: string): DocumentReference { return db.collection(COLLECTIONS.users).doc(userId).collection("syncMetadata").doc(ACCOUNT_METADATA_ID); }
function progressCollectionRef(db: Firestore, userId: string, generation: number): CollectionReference {
  const userRef = db.collection(COLLECTIONS.users).doc(userId);
  return generation === 0 ? userRef.collection("progress") : userRef.collection(ADOPTION_GENERATIONS_SUBCOLLECTION).doc(String(generation)).collection(ADOPTION_RECORDS_SUBCOLLECTION);
}
function progressGenerationRef(db: Firestore, userId: string, generation: number): DocumentReference { return db.collection(COLLECTIONS.users).doc(userId).collection(ADOPTION_GENERATIONS_SUBCOLLECTION).doc(String(generation)); }
function accountAdoptionCollectionRef(db: Firestore, accountId: string): CollectionReference { return db.collection(COLLECTIONS.accounts).doc(accountId).collection("adoptionTransfers"); }
function accountAdoptionRef(db: Firestore, accountId: string, sessionId: string): DocumentReference { return accountAdoptionCollectionRef(db, accountId).doc(sessionId); }
function adoptionTransferIdempotencyRef(db: Firestore, accountId: string, idempotencyKey: string): DocumentReference { return db.collection(COLLECTIONS.accounts).doc(accountId).collection("adoptionTransferIdempotency").doc(adoptionTransferIdempotencyDocumentId(idempotencyKey)); }
function adoptionChildRef(db: Firestore, accountId: string, sessionId: string, collection: string, id: string): DocumentReference { return accountAdoptionRef(db, accountId, sessionId).collection(collection).doc(id); }
function adoptionExpiresAt(createdAt: Timestamp): Timestamp { return Timestamp.fromMillis(createdAt.toMillis() + ADOPTION_TRANSFER_TTL_MS); }

function adoptionRecordFingerprint(record: Readonly<{ recordType: string; recordId: string; trackId: string; state: Readonly<Record<string, unknown>> }>): string {
  return createMergeRecordFingerprint({ recordId: record.recordId, recordType: record.recordType as import("./contracts.js").SyncableRecordType, state: record.state, trackId: record.trackId });
}
function adoptionSnapshotEnvelopeBytes(guestUserId: string, snapshotVersion: number, recordCount: number, recordPayloadBytes: number): number {
  const empty = canonicalJsonBytes({ schema: "canonical-json-v1", guestUserId, records: [], snapshotVersion });
  return empty - 2 + recordPayloadBytes + Math.max(0, recordCount - 1);
}
function recordPayloadBytes(record: Readonly<{ recordType: string; recordId: string; trackId: string; fingerprint: string; state: Readonly<Record<string, unknown>>; version: number }>): number { return canonicalJsonBytes(record); }
function adoptionKind(recordType: string): "node" | "item" { return recordType === "training_attempt" || recordType === "review_queue_entry" ? "item" : "node"; }

function readStoredAdoptionTransfer(data: Record<string, unknown>): AdoptionTransfer {
  rejectRetiredMarkers(data);
  const accountId = typeof data.accountId === "string" ? data.accountId : "";
  const sessionId = typeof data.sessionId === "string" ? data.sessionId : "";
  const guestUserId = typeof data.guestUserId === "string" ? data.guestUserId : "";
  const state = adoptionTransferStateSchema.safeParse(data.state);
  const expectedGeneration = data.expectedGeneration;
  const generation = data.generation;
  const targetGeneration = data.targetGeneration;
  const snapshotVersion = data.snapshotVersion;
  const recordCount = data.recordCount;
  const chunkCount = data.chunkCount;
  const operationFingerprint = data.operationFingerprint;
  const idempotencyKey = data.idempotencyKey;
  if (!accountId || !sessionId || !guestUserId || !state.success || !Number.isSafeInteger(expectedGeneration) || !Number.isSafeInteger(generation) || !Number.isSafeInteger(targetGeneration) || Number(targetGeneration) <= Number(expectedGeneration) || !Number.isSafeInteger(snapshotVersion) || !Number.isSafeInteger(recordCount) || !Number.isSafeInteger(chunkCount) || typeof operationFingerprint !== "string" || typeof idempotencyKey !== "string") throw new Error("adoption_transfer_invalid");
  return Object.freeze({ accountId, sessionId, guestUserId, state: state.data, expectedGeneration: Number(expectedGeneration), generation: Number(generation), targetGeneration: Number(targetGeneration), snapshotVersion: Number(snapshotVersion), recordCount: Number(recordCount), chunkCount: Number(chunkCount), snapshotFingerprint: typeof data.snapshotFingerprint === "string" ? data.snapshotFingerprint : null, records: Object.freeze([]), chunks: Object.freeze([]), decisions: Object.freeze([]), resultChunks: Object.freeze([]), failureCode: typeof data.failureCode === "string" ? data.failureCode : null, operationFingerprint, idempotencyKey, updatedAt: data.updatedAt instanceof Timestamp ? data.updatedAt.toDate().toISOString() : typeof data.updatedAt === "string" ? data.updatedAt : new Date(0).toISOString() });
}

function parseAdoptionRecord(data: Record<string, unknown>): AdoptionTransferRecord {
  rejectRetiredMarkers(data);
  const parsed = adoptionTransferRecordSchema.safeParse({ recordType: data.recordType, recordId: data.recordId, trackId: data.trackId, fingerprint: data.fingerprint, state: data.state, version: data.version });
  if (!parsed.success) throw new Error("adoption_transfer_record_invalid");
  if (adoptionRecordFingerprint(parsed.data) !== parsed.data.fingerprint) throw new Error("progress_fingerprint_mismatch");
  return Object.freeze(parsed.data);
}

function parseStoredOneShotRecords(data: Record<string, unknown>, guestUserId: string): readonly GuestMergeRecord[] {
  if (!Array.isArray(data.records)) throw new Error("sync_operation_invalid");
  const parsed = guestMergeSnapshotSchema.safeParse({ guestSnapshotVersion: 0, guestUserId, records: data.records, activeSession: false, pendingJournal: false });
  if (!parsed.success) throw new Error("sync_operation_invalid");
  const records = parsed.data.records.map((record) => {
    if (createMergeRecordFingerprint(record) !== record.fingerprint) throw new Error("progress_fingerprint_mismatch");
    return Object.freeze(record);
  });
  assertGoalPlanBundles(records);
  return Object.freeze(records);
}

function parseAdoptionChunk(data: Record<string, unknown>): import("../users/adoptionTransfer.js").AdoptionTransferChunk {
  rejectRetiredMarkers(data);
  const parsed = adoptionTransferChunkSchema.safeParse({ chunkId: data.chunkId, index: data.index, recordKeys: data.recordKeys, fingerprint: data.fingerprint, bytes: data.bytes });
  if (!parsed.success || createAdoptionTransferChunkFingerprint(parsed.data) !== parsed.data.fingerprint) throw new Error("adoption_transfer_chunk_invalid");
  return Object.freeze(parsed.data);
}

function adoptionStatusFromData(data: Record<string, unknown>): Readonly<Record<string, unknown>> {
  rejectRetiredMarkers(data);
  return Object.freeze({ accountId: data.accountId, sessionId: data.sessionId, guestUserId: data.guestUserId, state: data.state, expectedGeneration: data.expectedGeneration, generation: data.generation, targetGeneration: data.targetGeneration ?? (typeof data.expectedGeneration === "number" ? data.expectedGeneration + 1 : null), snapshotVersion: data.snapshotVersion, recordCount: data.recordCount, chunkCount: data.chunkCount, snapshotFingerprint: data.snapshotFingerprint ?? null, previewFingerprint: data.previewFingerprint ?? null, operationId: data.previewOperationId ?? null, decisionFingerprint: data.decisionFingerprint ?? null, applyCursor: data.applyCursor ?? 0, applyTotal: data.applyTotal ?? null, accountRevision: data.accountRevision ?? null, failureCode: data.failureCode ?? null });
}

function adoptionOperationFields(transfer: AdoptionTransfer, createdAt: Timestamp, expiresAt: Timestamp, input: AdoptionTransferStart): Record<string, unknown> {
  return { accountId: transfer.accountId, sessionId: transfer.sessionId, guestUserId: transfer.guestUserId, state: transfer.state, expectedGeneration: transfer.expectedGeneration, generation: transfer.generation, targetGeneration: transfer.targetGeneration, snapshotVersion: transfer.snapshotVersion, recordCount: transfer.recordCount, chunkCount: transfer.chunkCount, snapshotFingerprint: null, failureCode: null, operationFingerprint: transfer.operationFingerprint, idempotencyKey: transfer.idempotencyKey, deviceId: input.deviceId, activeSession: input.activeSession, pendingJournal: input.pendingJournal, canonicalRecordBytes: 0, createdAt, updatedAt: createdAt, expiresAt };
}

export function createAdoptionDecisionFingerprint(input: AdoptionTransferConfirm): string {
  return createHash("sha256").update(canonicalJson({ schema: "adoption-transfer-decision", deviceId: input.deviceId, previewFingerprint: input.previewFingerprint, resolutions: [...input.resolutions].sort((left, right) => left.conflictId.localeCompare(right.conflictId)), groupChoices: [...input.groupChoices].sort((left, right) => left.groupId.localeCompare(right.groupId)) }), "utf8").digest("hex");
}

function adoptionPreviewSnapshot(input: Readonly<{ guestUserId: string; snapshotVersion: number; activeSession: boolean; pendingJournal: boolean }>, records: readonly AdoptionTransferRecord[]): GuestMergeSnapshot {
  return { guestSnapshotVersion: input.snapshotVersion, guestUserId: input.guestUserId, activeSession: input.activeSession, pendingJournal: input.pendingJournal, records: records.map((record) => ({ fingerprint: record.fingerprint, recordId: record.recordId, recordType: record.recordType as import("./contracts.js").SyncableRecordType, state: record.state, trackId: record.trackId, version: record.version })) };
}

function ensureFullIdentityUniqueness(records: readonly Readonly<{ recordType: SyncableRecordType; recordId: string; trackId: string }>[]): void {
  const keys = new Set<string>();
  for (const record of records) { const key = adoptionTransferRecordKey(record); if (keys.has(key)) throw new Error("adoption_transfer_duplicate_record_key"); keys.add(key); }
}

function parseAdoptionDecisionRows(rows: readonly DocumentSnapshot[]): AdoptionTransferConfirm | null {
  if (rows.length === 0) return null;
  const first = asRecord(rows[0]!.data(), "adoption_decision");
  const resolutions = rows.filter((row) => row.get("kind") === "resolution").map((row) => { const data = asRecord(row.data(), "adoption_resolution"); return { conflictId: String(data.conflictId), resolution: data.resolution as "keep_guest" | "keep_account" | "manual_required" }; });
  const groupChoices = rows.filter((row) => row.get("kind") === "group_choice").map((row) => { const data = asRecord(row.data(), "adoption_group_choice"); return { groupId: String(data.groupId), resolution: data.resolution as "keep_guest" | "keep_account" }; });
  const parsed = adoptionTransferConfirmSchema.safeParse({ canonicalVersion: "canonical-json-v1", deviceId: first.deviceId, previewFingerprint: first.previewFingerprint, decisionFingerprint: first.decisionFingerprint, resolutions, groupChoices });
  if (!parsed.success) throw new Error("adoption_transfer_decision_invalid");
  return parsed.data;
}

type AdoptionMaterialization = Readonly<{ records: readonly GuestMergeRecord[]; changes: readonly Readonly<{ record: GuestMergeRecord; remote: GuestMergeRecord | undefined; mutationId: string }>[] }>;

function buildAdoptionMaterialization(operationId: string, guestRecords: readonly GuestMergeRecord[], remoteRecords: readonly GuestMergeRecord[], confirmation: GuestMergeConfirmation): AdoptionMaterialization {
  ensureFullIdentityUniqueness(guestRecords);
  ensureFullIdentityUniqueness(remoteRecords);
  const remoteByKey = new Map(remoteRecords.map((record) => [mergeRecordKey(record), record]));
  const localByKey = new Map(guestRecords.map((record) => [mergeRecordKey(record), record]));
  const resolved = new Map(remoteByKey);
  const changes: Array<{ record: GuestMergeRecord; remote: GuestMergeRecord | undefined; mutationId: string }> = [];
  const preview = buildGuestMergePreview({ accountUserId: "00000000-0000-4000-8000-000000000000", accountSnapshotVersion: 0, guestSnapshot: { guestSnapshotVersion: 0, guestUserId: "11111111-1111-4111-8111-111111111111", records: [...guestRecords], activeSession: false, pendingJournal: false }, remoteRecords });
  const groupedKeys = new Set(preview.preview.goalPlanConflictGroups.flatMap((group) => [...group.localRecordIds, ...group.accountRecordIds]));
  for (const group of preview.preview.goalPlanConflictGroups) {
    const choice = confirmation.groupChoices.find((candidate) => candidate.groupId === group.groupId);
    if (!choice || choice.resolution === "keep_account") continue;
    for (const recordType of ["goal", "learning_plan"] as const) {
      const key = mergeRecordKey({ recordType, recordId: group.trackId, trackId: group.trackId });
      const local = localByKey.get(key);
      const remote = remoteByKey.get(key);
      if (local && local.state.deleted !== true) queue(local, remote, key);
      else if (remote && remote.state.deleted !== true) {
        const tombstoneState = Object.freeze({ deleted: true });
        const tombstone: GuestMergeRecord = Object.freeze({ fingerprint: createMergeRecordFingerprint({ recordId: group.trackId, recordType, state: tombstoneState, trackId: group.trackId }), recordId: group.trackId, recordType, state: tombstoneState, trackId: group.trackId, version: remote.version });
        queue(tombstone, remote, key);
      }
    }
  }
  for (const record of guestRecords) {
    const key = mergeRecordKey(record);
    if (groupedKeys.has(key)) continue;
    const remote = remoteByKey.get(key);
    if (remote?.fingerprint === record.fingerprint) continue;
    const resolution = confirmation.resolutions.find((candidate) => candidate.conflictId === key);
    if (remote && resolution?.resolution === "keep_account") continue;
    queue(record, remote, key);
  }
  assertGoalPlanBundles([...resolved.values()]);
  return Object.freeze({ records: Object.freeze([...resolved.values()].sort((left, right) => mergeRecordKey(left).localeCompare(mergeRecordKey(right)))), changes: Object.freeze(changes) });

  function queue(record: GuestMergeRecord, remote: GuestMergeRecord | undefined, key: string): void {
    if (remote?.fingerprint === record.fingerprint) return;
    const nextVersion = (remote?.version ?? 0) + 1;
    const updated = Object.freeze({ ...record, version: nextVersion });
    resolved.set(key, updated);
    changes.push({ record: updated, remote, mutationId: adoptionMutationId(operationId, key, updated.fingerprint) });
  }
}

// A resumed prefix is safe only for the exact materialization built from this captured source.
function assertAdoptionApplyCheckpoint(data: Record<string, unknown>, materialization: AdoptionMaterialization, sourceGeneration: number, sourceRevision: number): Readonly<{ cursor: number; total: number; accountRevision: number }> {
  function counter(field: string): number {
    const value = data[field];
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new Error("adoption_transfer_apply_cursor_conflict");
    return value;
  }
  const total = counter("applyTotal");
  const count = counter("applyChangeCount");
  const generation = counter("applySourceGeneration");
  const revision = counter("applySourceRevision");
  const accountRevision = counter("applyAccountRevision");
  const cursor = counter("applyCursor");
  const expectedRevision = sourceRevision + materialization.changes.length;
  if (total !== materialization.records.length || count !== materialization.changes.length || generation !== sourceGeneration || revision !== sourceRevision || !Number.isSafeInteger(expectedRevision) || accountRevision !== expectedRevision || cursor > total) throw new Error("adoption_transfer_apply_cursor_conflict");
  return { cursor, total, accountRevision };
}

function operationRef(db: Firestore, userId: string, operationId: string): DocumentReference { return db.collection(COLLECTIONS.users).doc(userId).collection("syncOperations").doc(operationId); }
function syncBatchRef(db: Firestore, userId: string, metadata: SyncBatchMetadata): DocumentReference {
  const identity = JSON.stringify(["sync-batch-v2", metadata.sessionId, metadata.batchId]);
  const documentId = `v2_${createHash("sha256").update(identity, "utf8").digest("hex")}`;
  return db.collection(COLLECTIONS.users).doc(userId).collection("syncBatches").doc(documentId);
}
function legacySyncBatchId(sessionId: string, batchId: string): string {
  return createHash("sha256").update(`${sessionId}:${batchId}`, "utf8").digest("hex");
}
function legacySyncBatchRef(db: Firestore, userId: string, metadata: SyncBatchMetadata): DocumentReference {
  return db.collection(COLLECTIONS.users).doc(userId).collection("syncBatches").doc(legacySyncBatchId(metadata.sessionId, metadata.batchId));
}
function syncBatchFingerprint(metadata: SyncBatchMetadata, expectedAccountRevision: number, mutations: readonly ProgressMutation[]): string { return createHash("sha256").update(canonicalJson({ metadata, expectedAccountRevision, mutations }), "utf8").digest("hex"); }
function readAccountRevision(data: Record<string, unknown> | undefined): number { if (!data || data.accountRevision === undefined) return 0; if (!Number.isSafeInteger(data.accountRevision) || Number(data.accountRevision) < 0) throw new Error("account_revision_invalid"); return Number(data.accountRevision); }
async function readProgressTransaction<T>(operation: () => Promise<T>): Promise<T> {
  try { return await operation(); }
  catch (error) {
    const candidate = error as { code?: unknown; details?: unknown; message?: unknown } | null;
    const closed = candidate?.code === 3 && (candidate.details === "Transaction is invalid or closed."
      || (candidate.details === undefined && (candidate.message === "Transaction is invalid or closed." || candidate.message === "3 INVALID_ARGUMENT: Transaction is invalid or closed.")));
    if (!closed) throw error;
    // A closed read cannot continue. Let the SDK roll back and retry the whole
    // callback within its existing attempt/backoff budget; never retry a commit.
    throw Object.assign(new Error("progress_transaction_closed", { cause: error }), { code: 10 });
  }
}
function progressSnapshotScope(userId: string, authorizationGeneration: number, generation: number): string {
  return createHash("sha256").update(canonicalJson({ schema: "progress-scope-v1", userId, authorizationGeneration, generation }), "utf8").digest("hex");
}
function readAccountGeneration(data: Record<string, unknown> | undefined): number { if (!data || data.generation === undefined) return 0; if (!Number.isSafeInteger(data.generation) || Number(data.generation) < 0) throw new Error("account_generation_invalid"); return Number(data.generation); }
function readAdoptionGenerationCounter(data: Record<string, unknown> | undefined, activeGeneration: number): number { if (!data || data.adoptionGenerationCounter === undefined) return activeGeneration; if (!Number.isSafeInteger(data.adoptionGenerationCounter) || Number(data.adoptionGenerationCounter) < activeGeneration) throw new Error("account_generation_invalid"); return Number(data.adoptionGenerationCounter); }

export class FirestoreProgressStore implements ProgressStore {
  public constructor(private readonly db: Firestore) {}

  public async read(userId: string): Promise<readonly ProgressRecord[]> { return (await this.readSnapshot(userId)).records; }

  public async readSnapshot(userId: string): Promise<ProgressSnapshot> {
    const meta = await accountMetadataRef(this.db, userId).get();
    const metadata = meta.data() as Record<string, unknown> | undefined;
    const generation = readAccountGeneration(metadata);
    const snapshot = await progressCollectionRef(this.db, userId, generation).get();
    const records = snapshot.docs.map((document) => toReadView(asRecord(document.data(), "progress")));
    return Object.freeze({ accountRevision: readAccountRevision(metadata), generation, records: Object.freeze(records) });
  }

  public async readPage(userId: string, expectedAuthorizationGeneration: number, pageSize: number, token: ProgressPageToken | null): Promise<ProgressPage>;
  public async readPage(userId: string, expectedAuthorizationGeneration: number, pageSize: number, token: ProgressPageToken | null, condition?: ProgressReadCondition): Promise<ProgressPage | UnchangedProgressSnapshot>;
  public async readPage(userId: string, expectedAuthorizationGeneration: number, pageSize: number, token: ProgressPageToken | null, condition?: ProgressReadCondition): Promise<ProgressPage | UnchangedProgressSnapshot> {
    if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100) throw new Error("invalid_request");
    if (condition?.knownSnapshot !== undefined && (token !== null || !/^[a-f0-9]{64}$/u.test(condition.knownSnapshot))) throw new Error("invalid_request");
    if (condition && ((condition.knownScope === undefined) !== (condition.knownRevision === undefined)
      || (condition.knownScope !== undefined && (token !== null || condition.knownSnapshot !== undefined
        || !/^[a-f0-9]{64}$/u.test(condition.knownScope) || !Number.isSafeInteger(condition.knownRevision) || condition.knownRevision! < 0)))) throw new Error("invalid_request");
    const userRef = this.db.collection(COLLECTIONS.users).doc(userId);
    const metaRef = accountMetadataRef(this.db, userId);
    const [user, meta] = await this.db.getAll(userRef, metaRef);
    if (!user?.exists) throw new Error("account_deleted");
    assertExpectedAuthorizationGeneration(asRecord(user.data(), "user"), expectedAuthorizationGeneration);
    const metadata = meta!.data();
    if (hasActiveAdoptionPromotionLease(metadata)) throw new Error("progress_generation_conflict");
    const generation = readAccountGeneration(metadata);
    const accountRevision = readAccountRevision(metadata);
    if (token && (token.userId !== userId || token.accountRevision !== accountRevision || token.generation !== generation)) throw new Error("progress_generation_conflict");
    // This validator is account/authorization scoped; it grants no authority.
    // Canonical writes advance revision or generation. Metadata updateTime also
    // invalidates a validator after same-revision metadata rewrites.
    const snapshotToken = createHash("sha256").update(canonicalJson({ schema: "progress-snapshot-v1", userId,
      authorizationGeneration: expectedAuthorizationGeneration, generation, accountRevision,
      metadataUpdateTime: meta!.exists ? { seconds: meta!.updateTime!.seconds, nanoseconds: meta!.updateTime!.nanoseconds } : null,
    }), "utf8").digest("hex");
    const snapshotScope = progressSnapshotScope(userId, expectedAuthorizationGeneration, generation);
    const unchanged = condition?.knownSnapshot === snapshotToken
      || (condition?.knownScope === snapshotScope && condition.knownRevision === accountRevision);
    let snapshot;
    if (!unchanged) {
      let query = progressCollectionRef(this.db, userId, generation).orderBy(FieldPath.documentId()).limit(pageSize + 1);
      if (token) query = query.startAt(token.cursor);
      snapshot = await query.get();
    }
    const [currentUser, currentMeta] = await this.db.getAll(userRef, metaRef);
    if (!currentUser?.exists) throw new Error("account_deleted");
    assertExpectedAuthorizationGeneration(asRecord(currentUser.data(), "user"), expectedAuthorizationGeneration);
    const currentMetadata = currentMeta!.data();
    if (readAccountRevision(currentMetadata) !== accountRevision || readAccountGeneration(currentMetadata) !== generation
      || hasActiveAdoptionPromotionLease(currentMetadata)
      || meta!.exists !== currentMeta!.exists
      || (meta!.exists && !meta!.updateTime!.isEqual(currentMeta!.updateTime!))) throw new Error("progress_generation_conflict");
    if (unchanged) return Object.freeze({ accountRevision, generation, snapshotToken, snapshotScope, unchanged: true });
    if (!snapshot) throw new Error("progress_snapshot_missing");
    if (token && snapshot.docs[0]?.id !== token.cursor) throw new Error("progress_generation_conflict");
    // Validate the lookahead too; malformed persisted facts never become a token.
    const validated = snapshot.docs.map((document) => toReadView(asRecord(document.data(), "progress")));
    const lookahead = snapshot.docs[pageSize];
    return Object.freeze({ accountRevision, generation, ...(condition ? { snapshotToken, snapshotScope } : {}), records: Object.freeze(validated.slice(0, pageSize)),
      nextPageToken: lookahead ? createProgressPageToken({ version: 2, userId, generation, accountRevision, cursor: lookahead.id }) : null });
  }

  public async previewAdoption(userId: string, guestSnapshot: GuestMergeSnapshot): Promise<AdoptionPreview> {
    const parsedSnapshot = guestMergeSnapshotSchema.parse(guestSnapshot);
    const remote = await this.readSnapshot(userId);
    return buildGuestMergePreview({ accountUserId: userId, accountSnapshotVersion: remote.accountRevision, guestSnapshot: parsedSnapshot, remoteRecords: remote.records.map(progressRecordToMergeRecord) });
  }

  public async confirmAdoption(userId: string, expectedAuthorizationGeneration: number, deviceId: string, guestSnapshot: GuestMergeSnapshot, confirmation: GuestMergeConfirmation): Promise<AdoptionExecution> {
    const parsedGuestSnapshot = guestMergeSnapshotSchema.parse(guestSnapshot);
    const parsedConfirmation = guestMergeConfirmationSchema.parse(confirmation);
    const db = this.db;
    return this.db.runTransaction(async (transaction) => {
      const userRef = db.collection(COLLECTIONS.users).doc(userId);
      const user = await transaction.get(userRef);
      if (!user.exists) throw new Error("account_deleted");
      assertExpectedAuthorizationGeneration(asRecord(user.data(), "user"), expectedAuthorizationGeneration);
      const metaRef = accountMetadataRef(db, userId);
      const operation = operationRef(db, userId, parsedConfirmation.operationId);
      const metaSnapshot = await transaction.get(metaRef);
      const metadata = metaSnapshot.data() as Record<string, unknown> | undefined;
      const activeGeneration = readAccountGeneration(metadata);
      const progressSnapshot = await transaction.get(progressCollectionRef(db, userId, activeGeneration));
      const operationSnapshot = await transaction.get(operation);
      if (operationSnapshot.exists) {
        const stored = asRecord(operationSnapshot.data(), "sync_operation");
        rejectRetiredMarkers(stored);
        if (stored.previewFingerprint !== parsedConfirmation.previewFingerprint || stored.guestUserId !== parsedGuestSnapshot.guestUserId || (stored.confirmation !== undefined && JSON.stringify(stored.confirmation) !== JSON.stringify(parsedConfirmation))) throw new Error("mutation_id_reuse");
        if (!Number.isSafeInteger(stored.accountRevision) || Number(stored.accountRevision) < 0 || !Array.isArray(stored.mutationIds)) throw new Error("sync_operation_invalid");
        const records = parseStoredOneShotRecords(stored, parsedGuestSnapshot.guestUserId);
        return Object.freeze({ accountRevision: Number(stored.accountRevision), operationId: parsedConfirmation.operationId, mutationIds: Object.freeze(stored.mutationIds.filter((value): value is string => typeof value === "string")), records });
      }
      const accountRevision = readAccountRevision(metadata);
      const remoteRecords = progressSnapshot.docs.map((document) => progressRecordToMergeRecord(toView(asRecord(document.data(), "progress"))));
      const adoption = buildGuestMergePreview({ accountUserId: userId, accountSnapshotVersion: accountRevision, guestSnapshot: parsedGuestSnapshot, remoteRecords });
      if (adoption.preview.fingerprint !== parsedConfirmation.previewFingerprint || adoption.preview.operationId !== parsedConfirmation.operationId) throw new Error("merge_preview_mismatch");
      if (adoption.plan.blockingReason === "active_session") throw new Error("active_session_adoption_blocked");
      if (adoption.plan.blockingReason === "journal_recovery") throw new Error("journal_recovery_required");
      const ready = validateGuestMergeConfirmation(adoption.preview, parsedConfirmation);
      const remoteByKey = new Map(remoteRecords.map((record) => [mergeRecordKey(record), record]));
      const resolved = new Map(remoteByKey);
      const localByKey = new Map(parsedGuestSnapshot.records.map((record) => [mergeRecordKey(record), record]));
      const mutationIds: string[] = [];
      const progressWrites: Array<{ mutation: ProgressMutation; ref: DocumentReference; mutationRef: DocumentReference; nextVersion: number; updatedAt: ReturnType<typeof now> }> = [];
      const groupedKeys = new Set<string>();
      for (const group of adoption.preview.goalPlanConflictGroups) {
        for (const key of [...group.localRecordIds, ...group.accountRecordIds]) groupedKeys.add(key);
        const choice = ready.confirmation.groupChoices.find((candidate) => candidate.groupId === group.groupId)!;
        if (choice.resolution === "keep_account") continue;
        for (const recordType of ["goal", "learning_plan"] as const) {
          const key = mergeRecordKey({ recordType, recordId: group.trackId, trackId: group.trackId });
          const local = localByKey.get(key);
          const remote = remoteByKey.get(key);
          if (local && local.state.deleted !== true) { if (remote?.fingerprint !== local.fingerprint) queueWrite(local, remote, key); }
          else if (remote && remote.state.deleted !== true) {
            const tombstoneState = Object.freeze({ deleted: true });
            queueWrite({ fingerprint: createMergeRecordFingerprint({ recordId: group.trackId, recordType, state: tombstoneState, trackId: group.trackId }), recordId: group.trackId, recordType, state: tombstoneState, trackId: group.trackId, version: remote.version }, remote, key);
          }
        }
      }
      for (const record of parsedGuestSnapshot.records) {
        const key = mergeRecordKey(record); if (groupedKeys.has(key)) continue;
        const remote = remoteByKey.get(key);
        if (remote?.fingerprint === record.fingerprint) continue;
        if (remote && ready.confirmation.resolutions.find((resolution) => resolution.conflictId === key)?.resolution === "keep_account") continue;
        queueWrite(record, remote, key);
      }
      assertGoalPlanBundles([...resolved.values()]);
      for (const write of progressWrites) {
        transaction.set(write.ref, { kind: write.mutation.kind, recordType: write.mutation.recordType, trackId: write.mutation.trackId, targetId: write.mutation.targetId, version: write.nextVersion, fingerprint: write.mutation.fingerprint, state: write.mutation.state, lastMutationId: write.mutation.mutationId, updatedAt: write.updatedAt });
        transaction.create(write.mutationRef, { deviceId, mutationId: write.mutation.mutationId, ...mutationReceiptBinding(write.mutation), appliedVersion: write.nextVersion, createdAt: write.updatedAt, expiresAt: expiresAfterSyncRetention(write.updatedAt), operationId: parsedConfirmation.operationId });
      }
      const nextAccountRevision = accountRevision + progressWrites.length;
      if (progressWrites.length > 0) transaction.set(metaRef, { accountRevision: nextAccountRevision, updatedAt: now() }, { merge: true });
      const records = [...resolved.values()].sort((left, right) => mergeRecordKey(left).localeCompare(mergeRecordKey(right)));
      const createdAt = now();
      transaction.create(operation, { accountRevision: nextAccountRevision, createdAt, expiresAt: expiresAfterSyncRetention(createdAt), deviceId, guestUserId: parsedGuestSnapshot.guestUserId, mutationIds, previewFingerprint: parsedConfirmation.previewFingerprint, confirmation: parsedConfirmation, records });
      return Object.freeze({ accountRevision: nextAccountRevision, operationId: parsedConfirmation.operationId, mutationIds: Object.freeze(mutationIds), records: Object.freeze(records) });

      function queueWrite(record: GuestMergeRecord, remote: GuestMergeRecord | undefined, key: string): void {
        const mutationId = adoptionMutationId(parsedConfirmation.operationId, key, record.fingerprint);
        const mutation = mergeRecordToMutation(record, mutationId, remote?.version ?? null);
        const nextVersion = (remote?.version ?? 0) + 1;
        const updatedAt = now();
        progressWrites.push({ mutation, ref: progressCollectionRef(db, userId, activeGeneration).doc(progressDocumentId(mutation)), mutationRef: userRef.collection("syncMutations").doc(mutationId), nextVersion, updatedAt });
        mutationIds.push(mutationId);
        resolved.set(key, { ...record, version: nextVersion });
      }
    });
  }

  public async startAdoptionTransfer(userId: string, expectedAuthorizationGeneration: number, input: AdoptionTransferStart): Promise<Readonly<Record<string, unknown>>> {
    const parsed = adoptionTransferStartSchema.parse(input);
    const idempotencyKey = parsed.idempotencyKey;
    const sessionId = parsed.sessionId ?? `transfer_${createHash("sha256").update(idempotencyKey, "utf8").digest("hex").slice(0, 48)}`;
    const createdAt = now();
    const expiresAt = adoptionExpiresAt(createdAt);
    const operation = accountAdoptionRef(this.db, userId, sessionId);
    const metadataRef = accountMetadataRef(this.db, userId);
    const idempotencyRef = adoptionTransferIdempotencyRef(this.db, userId, idempotencyKey);
    return this.db.runTransaction(async (transaction) => {
      const userRef = this.db.collection(COLLECTIONS.users).doc(userId);
      const user = await transaction.get(userRef);
      if (!user.exists) throw new Error("account_deleted");
      assertExpectedAuthorizationGeneration(asRecord(user.data(), "user"), expectedAuthorizationGeneration);
      const metadata = await transaction.get(metadataRef);
      const existing = await transaction.get(operation);
      const idempotency = await transaction.get(idempotencyRef);
      const metadataData = metadata.data() as Record<string, unknown> | undefined;
      const currentGeneration = readAccountGeneration(metadataData);
      const idempotencyData = idempotency.exists ? asRecord(idempotency.data(), "adoption_transfer_idempotency") : undefined;
      if (idempotencyData && (idempotencyData.accountId !== userId || idempotencyData.idempotencyKey !== idempotencyKey || idempotencyData.sessionId !== sessionId)) throw new Error("adoption_transfer_idempotency_mismatch");
      if (existing.exists) {
        const stored = asRecord(existing.data(), "adoption_transfer");
        rejectRetiredMarkers(stored);
        if (stored.idempotencyKey !== idempotencyKey || stored.guestUserId !== parsed.guestUserId || stored.snapshotVersion !== parsed.snapshotVersion || stored.expectedGeneration !== parsed.expectedGeneration || stored.deviceId !== parsed.deviceId) throw new Error("adoption_transfer_idempotency_mismatch");
        if (!idempotency.exists) transaction.create(idempotencyRef, { accountId: userId, idempotencyKey, sessionId, targetGeneration: stored.targetGeneration, createdAt, updatedAt: createdAt, expiresAt: stored.expiresAt ?? expiresAt });
        return adoptionStatusFromData(stored);
      }
      if (currentGeneration !== parsed.expectedGeneration) throw new Error("adoption_transfer_generation_conflict");
      if (idempotency.exists) throw new Error("adoption_transfer_idempotency_mismatch");
      const targetGeneration = Math.max(currentGeneration, readAdoptionGenerationCounter(metadataData, currentGeneration)) + 1;
      const transfer = createAdoptionTransfer({ accountId: userId, sessionId, guestUserId: parsed.guestUserId, snapshotVersion: parsed.snapshotVersion, expectedGeneration: parsed.expectedGeneration, targetGeneration, idempotencyKey });
      transaction.set(this.db.collection(COLLECTIONS.accounts).doc(userId), { accountId: userId, updatedAt: createdAt }, { merge: true });
      transaction.set(metadataRef, { adoptionGenerationCounter: targetGeneration, updatedAt: createdAt }, { merge: true });
      transaction.create(idempotencyRef, { accountId: userId, idempotencyKey, sessionId, targetGeneration, createdAt, updatedAt: createdAt, expiresAt });
      const fields = adoptionOperationFields(transfer, createdAt, expiresAt, { ...parsed, sessionId, idempotencyKey });
      transaction.create(operation, fields);
      return adoptionStatusFromData({ ...fields, updatedAt: createdAt });
    });
  }

  public async uploadAdoptionTransfer(userId: string, expectedAuthorizationGeneration: number, sessionId: string, input: AdoptionTransferUpload): Promise<Readonly<Record<string, unknown>>> {
    const parsed = adoptionTransferUploadSchema.parse(input);
    const records = parsed.records.map((record) => adoptionTransferRecordSchema.parse(record));
    const fullKeys = records.map(adoptionTransferRecordKey);
    if (new Set(fullKeys).size !== fullKeys.length) throw new Error("adoption_transfer_duplicate_record_key");
    const expectedKeys = [...fullKeys].sort();
    const declaredKeys = [...parsed.chunk.recordKeys].sort();
    if (expectedKeys.length !== declaredKeys.length || expectedKeys.some((key, index) => key !== declaredKeys[index])) throw new Error("adoption_transfer_chunk_records_mismatch");
    if (parsed.chunk.fingerprint !== createAdoptionTransferChunkFingerprint(parsed.chunk)) throw new Error("adoption_transfer_chunk_fingerprint_mismatch");
    for (const record of records) if (adoptionRecordFingerprint(record) !== record.fingerprint) throw new Error("progress_fingerprint_mismatch");
    const operation = accountAdoptionRef(this.db, userId, sessionId);
    return this.db.runTransaction(async (transaction) => {
      const user = await transaction.get(this.db.collection(COLLECTIONS.users).doc(userId));
      if (!user.exists) throw new Error("account_deleted");
      assertExpectedAuthorizationGeneration(asRecord(user.data(), "user"), expectedAuthorizationGeneration);
      const operationSnapshot = await transaction.get(operation);
      if (!operationSnapshot.exists) throw new Error("adoption_transfer_not_found");
      const storedData = asRecord(operationSnapshot.data(), "adoption_transfer");
      const transfer = readStoredAdoptionTransfer(storedData);
      if (storedData.deviceId !== parsed.deviceId) throw new Error("adoption_transfer_device_mismatch");
      if (transfer.state !== "collecting") {
        const existingChunk = await transaction.get(adoptionChildRef(this.db, userId, sessionId, ADOPTION_CHUNKS_SUBCOLLECTION, adoptionTransferChunkDocumentId(parsed.chunk.chunkId)));
        if (existingChunk.exists && parseAdoptionChunk(asRecord(existingChunk.data(), "adoption_chunk")).fingerprint === parsed.chunk.fingerprint) return adoptionStatusFromData(storedData);
        throw new Error("adoption_transfer_precondition_failed");
      }
      let candidate = appendAdoptionTransferChunk(transfer, parsed.chunk, parsed.idempotencyKey ?? parsed.chunk.chunkId);
      for (const record of records) candidate = appendAdoptionTransferRecord(candidate, record, parsed.idempotencyKey ?? record.fingerprint);
      const chunkRef = adoptionChildRef(this.db, userId, sessionId, ADOPTION_CHUNKS_SUBCOLLECTION, adoptionTransferChunkDocumentId(parsed.chunk.chunkId));
      const existingChunk = await transaction.get(chunkRef);
      if (existingChunk.exists) {
        const oldChunk = parseAdoptionChunk(asRecord(existingChunk.data(), "adoption_chunk"));
        if (oldChunk.fingerprint !== parsed.chunk.fingerprint || oldChunk.index !== parsed.chunk.index || canonicalJson(oldChunk.recordKeys) !== canonicalJson(parsed.chunk.recordKeys) || oldChunk.bytes !== parsed.chunk.bytes) throw new Error("adoption_transfer_chunk_conflict");
        return adoptionStatusFromData(storedData);
      }
      if (transfer.recordCount + records.length > ADOPTION_TRANSFER_MAX_RECORDS) throw new Error("adoption_transfer_record_limit");
      const recordRefs = records.map((record) => adoptionChildRef(this.db, userId, sessionId, ADOPTION_RECORDS_SUBCOLLECTION, adoptionTransferRecordDocumentId(record)));
      const existingRecords = await transaction.getAll(...recordRefs);
      for (let index = 0; index < records.length; index += 1) {
        if (existingRecords[index]!.exists) {
          const oldRecord = parseAdoptionRecord(asRecord(existingRecords[index]!.data(), "adoption_record"));
          if (oldRecord.fingerprint !== records[index]!.fingerprint || oldRecord.version !== records[index]!.version || canonicalJson(oldRecord.state) !== canonicalJson(records[index]!.state)) throw new Error("adoption_transfer_record_conflict");
          throw new Error("adoption_transfer_duplicate_record_key");
        }
      }
      const canonicalRecordBytes = Number(storedData.canonicalRecordBytes ?? 0) + records.reduce((sum, record) => sum + recordPayloadBytes(record), 0);
      if (adoptionSnapshotEnvelopeBytes(transfer.guestUserId, transfer.snapshotVersion, transfer.recordCount + records.length, canonicalRecordBytes) > ADOPTION_TRANSFER_MAX_CANONICAL_BYTES) throw new Error("adoption_transfer_envelope_too_large");
      const createdAt = now();
      for (let index = 0; index < records.length; index += 1) transaction.create(recordRefs[index]!, { ...records[index], recordKey: fullKeys[index], createdAt, updatedAt: createdAt, expiresAt: storedData.expiresAt });
      transaction.create(chunkRef, { ...parsed.chunk, recordKeys: expectedKeys, createdAt, updatedAt: createdAt, expiresAt: storedData.expiresAt });
      const update = { recordCount: transfer.recordCount + records.length, chunkCount: transfer.chunkCount + 1, canonicalRecordBytes, updatedAt: createdAt };
      transaction.update(operation, update);
      return adoptionStatusFromData({ ...storedData, ...update });
    });
  }

  public async sealAdoptionTransfer(userId: string, expectedAuthorizationGeneration: number, sessionId: string, input: AdoptionTransferSeal): Promise<Readonly<Record<string, unknown>>> {
    const parsed = adoptionTransferSealSchema.parse(input);
    const operation = accountAdoptionRef(this.db, userId, sessionId);
    const first = await this.db.runTransaction(async (transaction) => {
      const user = await transaction.get(this.db.collection(COLLECTIONS.users).doc(userId));
      if (!user.exists) throw new Error("account_deleted");
      assertExpectedAuthorizationGeneration(asRecord(user.data(), "user"), expectedAuthorizationGeneration);
      const snapshot = await transaction.get(operation);
      if (!snapshot.exists) throw new Error("adoption_transfer_not_found");
      const data = asRecord(snapshot.data(), "adoption_transfer");
      const storedTransfer = readStoredAdoptionTransfer(data);
      if (data.deviceId !== parsed.deviceId) throw new Error("adoption_transfer_device_mismatch");
      if (["sealed", "result_building", "preview_ready", "applying", "complete"].includes(storedTransfer.state)) {
        if (data.snapshotFingerprint !== parsed.snapshotFingerprint) throw new Error("adoption_transfer_snapshot_seal_mismatch");
        return false;
      }
      if (storedTransfer.state !== "collecting" && storedTransfer.state !== "sealing") throw new Error("adoption_transfer_precondition_failed");
      if (storedTransfer.state === "collecting") transaction.update(operation, { state: "sealing", updatedAt: now() });
      return true;
    });
    if (!first) return adoptionStatusFromData(asRecord((await operation.get()).data(), "adoption_transfer"));
    const operationData = asRecord((await operation.get()).data(), "adoption_transfer");
    const transfer = readStoredAdoptionTransfer(operationData);
    const records = (await operation.collection(ADOPTION_RECORDS_SUBCOLLECTION).get()).docs.map((document) => parseAdoptionRecord(asRecord(document.data(), "adoption_record"))).sort((left, right) => adoptionTransferRecordKey(left).localeCompare(adoptionTransferRecordKey(right)));
    const chunks = (await operation.collection(ADOPTION_CHUNKS_SUBCOLLECTION).get()).docs.map((document) => parseAdoptionChunk(asRecord(document.data(), "adoption_chunk"))).sort((left, right) => left.index - right.index);
    if (records.length !== parsed.recordCount || chunks.length !== parsed.chunkCount || records.length !== transfer.recordCount || chunks.length !== transfer.chunkCount) throw new Error("adoption_transfer_snapshot_incomplete");
    ensureFullIdentityUniqueness(records);
    const seenChunkKeys = new Set<string>();
    for (let index = 0; index < chunks.length; index += 1) {
      if (chunks[index]!.index !== index) throw new Error("adoption_transfer_chunk_sequence_invalid");
      for (const key of chunks[index]!.recordKeys) { if (seenChunkKeys.has(key)) throw new Error("adoption_transfer_duplicate_record_key"); seenChunkKeys.add(key); }
    }
    if (seenChunkKeys.size !== records.length || records.some((record) => !seenChunkKeys.has(adoptionTransferRecordKey(record)))) throw new Error("adoption_transfer_chunk_records_mismatch");
    if (createAdoptionSnapshotSeal({ guestUserId: transfer.guestUserId, snapshotVersion: transfer.snapshotVersion, records, chunks }) !== parsed.snapshotFingerprint) throw new Error("adoption_transfer_snapshot_seal_mismatch");
    const sealed = sealAdoptionTransfer(Object.freeze({ ...transfer, records, chunks, recordCount: records.length, chunkCount: chunks.length }), { snapshotFingerprint: parsed.snapshotFingerprint, recordCount: parsed.recordCount, chunkCount: parsed.chunkCount, expectedState: "sealing", ...(parsed.idempotencyKey === undefined ? {} : { idempotencyKey: parsed.idempotencyKey }) });
    await this.db.runTransaction(async (transaction) => {
      const user = await transaction.get(this.db.collection(COLLECTIONS.users).doc(userId));
      if (!user.exists) throw new Error("account_deleted");
      assertExpectedAuthorizationGeneration(asRecord(user.data(), "user"), expectedAuthorizationGeneration);
      const current = await transaction.get(operation);
      if (!current.exists) throw new Error("adoption_transfer_not_found");
      const data = asRecord(current.data(), "adoption_transfer");
      if (["sealed", "result_building", "preview_ready", "applying", "complete"].includes(String(data.state))) { if (data.snapshotFingerprint !== parsed.snapshotFingerprint) throw new Error("adoption_transfer_snapshot_seal_mismatch"); return; }
      if (data.state !== "sealing") throw new Error("adoption_transfer_precondition_failed");
      transaction.update(operation, { state: sealed.state, snapshotFingerprint: sealed.snapshotFingerprint, recordCount: sealed.recordCount, chunkCount: sealed.chunkCount, updatedAt: now() });
    });
    return adoptionStatusFromData(asRecord((await operation.get()).data(), "adoption_transfer"));
  }

  public async previewAdoptionTransfer(userId: string, expectedAuthorizationGeneration: number, sessionId: string, input: AdoptionTransferPreviewRequest): Promise<Readonly<Record<string, unknown>>> {
    const parsed = adoptionTransferPreviewSchema.parse(input);
    const operation = accountAdoptionRef(this.db, userId, sessionId);
    const userRef = this.db.collection(COLLECTIONS.users).doc(userId);
    const operationData = await this.db.runTransaction(async (transaction) => {
      const user = await transaction.get(userRef);
      if (!user.exists) throw new Error("account_deleted");
      assertExpectedAuthorizationGeneration(asRecord(user.data(), "user"), expectedAuthorizationGeneration);
      const current = await transaction.get(operation);
      if (!current.exists) throw new Error("adoption_transfer_not_found");
      const data = asRecord(current.data(), "adoption_transfer");
      const state = readStoredAdoptionTransfer(data).state;
      if (data.deviceId !== parsed.deviceId) throw new Error("adoption_transfer_device_mismatch");
      if (!["sealed", "result_building", "preview_ready", "applying", "complete"].includes(state)) throw new Error("adoption_transfer_precondition_failed");
      if (typeof data.snapshotFingerprint !== "string") throw new Error("adoption_transfer_snapshot_seal_mismatch");
      if (state === "sealed") transaction.update(operation, { state: "result_building", updatedAt: now() });
      return { ...data, ...(state === "sealed" ? { state: "result_building" } : {}) } as Record<string, unknown>;
    });
    const transfer = readStoredAdoptionTransfer(operationData);
    const records = (await operation.collection(ADOPTION_RECORDS_SUBCOLLECTION).get()).docs.map((document) => parseAdoptionRecord(asRecord(document.data(), "adoption_record"))).sort((left, right) => adoptionTransferRecordKey(left).localeCompare(adoptionTransferRecordKey(right)));
    const active = await this.readSnapshot(userId);
    ensureFullIdentityUniqueness(records);
    ensureFullIdentityUniqueness(active.records.map(progressRecordToMergeRecord));
    const guestSnapshot = adoptionPreviewSnapshot({ guestUserId: transfer.guestUserId, snapshotVersion: transfer.snapshotVersion, activeSession: operationData.activeSession === true, pendingJournal: operationData.pendingJournal === true }, records);
    const adoption = buildGuestMergePreview({ accountUserId: userId, accountSnapshotVersion: active.accountRevision, guestSnapshot, remoteRecords: active.records.map(progressRecordToMergeRecord) });
    if (operationData.snapshotFingerprint !== transfer.snapshotFingerprint) throw new Error("adoption_transfer_snapshot_seal_mismatch");
    if (typeof operationData.previewFingerprint === "string" && operationData.previewFingerprint !== adoption.preview.fingerprint) throw new Error("adoption_transfer_preview_mismatch");
    if (operationData.previewAccountRevision !== undefined && operationData.previewAccountRevision !== active.accountRevision) throw new Error("adoption_transfer_preview_stale");
    if (operationData.previewGeneration !== undefined && operationData.previewGeneration !== (active.generation ?? 0)) throw new Error("adoption_transfer_preview_stale");
    if (typeof operationData.previewFingerprint === "string") return Object.freeze({ ...adoptionStatusFromData(operationData), preview: adoption.preview, plan: adoption.plan, remoteRecords: adoption.remoteRecords });
    const resultChunks = buildAdoptionResultChunks(records);
    if (resultChunks.length > 1) throw new Error("adoption_transfer_result_chunk_limit");
    const resultRefs = resultChunks.map((_, index) => adoptionChildRef(this.db, userId, sessionId, ADOPTION_RESULTS_SUBCOLLECTION, String(index).padStart(8, "0")));
    const resultManifest = resultChunks.map((result, index) => {
      const recordKeys = result.map(adoptionTransferRecordKey);
      const fingerprint = createHash("sha256").update(canonicalJson({ index, recordKeys, records: result.map((record) => record.fingerprint) }), "utf8").digest("hex");
      return { recordKeys, fingerprint };
    });
    const createdAt = now();
    for (let start = 0; start < resultChunks.length; start += ADOPTION_TRANSFER_FIRESTORE_BATCH_SIZE) {
      const end = Math.min(start + ADOPTION_TRANSFER_FIRESTORE_BATCH_SIZE, resultChunks.length);
      const indexes = Array.from({ length: end - start }, (_, offset) => start + offset);
      await this.db.runTransaction(async (transaction) => {
        const snapshots = await transaction.getAll(userRef, operation, ...indexes.map((index) => resultRefs[index]!));
        const [user, current, ...existingResults] = snapshots;
        if (!user?.exists) throw new Error("account_deleted");
        assertExpectedAuthorizationGeneration(asRecord(user.data(), "user"), expectedAuthorizationGeneration);
        if (!current?.exists) throw new Error("adoption_transfer_not_found");
        const currentData = asRecord(current.data(), "adoption_transfer");
        if (currentData.deviceId !== parsed.deviceId || currentData.snapshotFingerprint !== transfer.snapshotFingerprint) throw new Error("adoption_transfer_snapshot_seal_mismatch");
        const isReadyReplay = ["preview_ready", "applying", "complete"].includes(String(currentData.state));
        if (currentData.state !== "result_building" && !isReadyReplay) throw new Error("adoption_transfer_precondition_failed");
        if (isReadyReplay && currentData.previewFingerprint !== adoption.preview.fingerprint) throw new Error("adoption_transfer_preview_mismatch");
        for (let offset = 0; offset < indexes.length; offset += 1) {
          const index = indexes[offset]!;
          const expected = resultManifest[index]!;
          if (currentData.previewResultChunkFingerprint !== undefined && currentData.previewResultChunkFingerprint !== expected.fingerprint) throw new Error("adoption_transfer_result_chunk_conflict");
          const existing = existingResults[offset]!;
          if (existing.exists) {
            const stored = asRecord(existing.data(), "adoption_result");
            if (stored.index !== index || stored.fingerprint !== expected.fingerprint || canonicalJson(stored.recordKeys) !== canonicalJson(expected.recordKeys)) throw new Error("adoption_transfer_result_chunk_conflict");
          } else {
            if (isReadyReplay) throw new Error("adoption_transfer_result_chunk_incomplete");
            transaction.create(resultRefs[index]!, { index, recordKeys: expected.recordKeys, fingerprint: expected.fingerprint, createdAt, updatedAt: createdAt, expiresAt: operationData.expiresAt });
          }
        }
        if (!isReadyReplay) transaction.update(operation, { previewResultChunkFingerprint: resultManifest[0]!.fingerprint, updatedAt: now() });
      });
    }
    const previewReady = await this.db.runTransaction(async (transaction) => {
      const snapshots = await transaction.getAll(userRef, operation, ...resultRefs);
      const [user, current, ...resultSnapshots] = snapshots;
      if (!user?.exists) throw new Error("account_deleted");
      assertExpectedAuthorizationGeneration(asRecord(user.data(), "user"), expectedAuthorizationGeneration);
      if (!current?.exists) throw new Error("adoption_transfer_not_found");
      const currentData = asRecord(current.data(), "adoption_transfer");
      if (currentData.deviceId !== parsed.deviceId || currentData.snapshotFingerprint !== transfer.snapshotFingerprint) throw new Error("adoption_transfer_snapshot_seal_mismatch");
      if (typeof currentData.previewFingerprint === "string") { if (currentData.previewFingerprint !== adoption.preview.fingerprint) throw new Error("adoption_transfer_preview_mismatch"); return currentData; }
      if (currentData.state !== "result_building") throw new Error("adoption_transfer_precondition_failed");
      for (let index = 0; index < resultManifest.length; index += 1) {
        const expected = resultManifest[index]!;
        if (currentData.previewResultChunkFingerprint !== expected.fingerprint) throw new Error("adoption_transfer_result_chunk_incomplete");
        const stored = resultSnapshots[index]!;
        if (!stored.exists) throw new Error("adoption_transfer_result_chunk_incomplete");
        const data = asRecord(stored.data(), "adoption_result");
        if (data.index !== index || data.fingerprint !== expected.fingerprint || canonicalJson(data.recordKeys) !== canonicalJson(expected.recordKeys)) throw new Error("adoption_transfer_result_chunk_conflict");
      }
      const transferWithChildren = Object.freeze({ ...readStoredAdoptionTransfer(currentData), records, chunks: Object.freeze([]), resultChunks: Object.freeze([]) });
      const marked = markAdoptionPreviewReady(transferWithChildren, parsed.idempotencyKey ?? transferWithChildren.idempotencyKey);
      const update = { state: marked.state, previewFingerprint: adoption.preview.fingerprint, previewOperationId: adoption.preview.operationId, previewAccountRevision: active.accountRevision, previewGeneration: active.generation ?? 0, previewConflictCount: adoption.preview.conflicts.length, previewRecordCount: adoption.remoteRecords.length, previewPlanCaseId: adoption.plan.caseId, previewBlockingReason: adoption.plan.blockingReason, previewUploadCount: adoption.plan.uploadRecordIds.length, previewRestoreCount: adoption.plan.restoreRecordIds.length, previewDeduplicatedCount: adoption.plan.deduplicatedRecordIds.length, previewUpdatedAt: now(), updatedAt: now() };
      transaction.update(operation, update);
      return { ...currentData, ...update };
    });
    return Object.freeze({ ...adoptionStatusFromData(previewReady), preview: adoption.preview, plan: adoption.plan, remoteRecords: adoption.remoteRecords });
  }

  public async confirmAdoptionTransfer(userId: string, expectedAuthorizationGeneration: number, sessionId: string, input: AdoptionTransferConfirm): Promise<Readonly<Record<string, unknown>>> {
    const parsed = adoptionTransferConfirmSchema.parse(input);
    const operation = accountAdoptionRef(this.db, userId, sessionId);
    const userRef = this.db.collection(COLLECTIONS.users).doc(userId);
    const operationSnapshot = await operation.get();
    if (!operationSnapshot.exists) throw new Error("adoption_transfer_not_found");
    const operationData = asRecord(operationSnapshot.data(), "adoption_transfer");
    const transfer = readStoredAdoptionTransfer(operationData);
    if (operationData.deviceId !== parsed.deviceId) throw new Error("adoption_transfer_device_mismatch");
    if (parsed.operationId !== undefined && operationData.previewOperationId !== parsed.operationId) throw new Error("adoption_transfer_preview_mismatch");
    if (typeof operationData.previewFingerprint !== "string" || operationData.previewFingerprint !== parsed.previewFingerprint) throw new Error("adoption_transfer_preview_mismatch");
    if (!["preview_ready", "applying", "complete"].includes(transfer.state)) throw new Error("adoption_transfer_precondition_failed");
    const suppliedDecisionFingerprint = createAdoptionDecisionFingerprint(parsed);
    if (parsed.decisionFingerprint !== undefined && parsed.decisionFingerprint !== suppliedDecisionFingerprint) throw new Error("adoption_transfer_decision_mismatch");
    if (typeof operationData.decisionFingerprint !== "string") {
      const records = (await operation.collection(ADOPTION_RECORDS_SUBCOLLECTION).get()).docs.map((document) => parseAdoptionRecord(asRecord(document.data(), "adoption_record"))).sort((left, right) => adoptionTransferRecordKey(left).localeCompare(adoptionTransferRecordKey(right)));
      const active = await this.readSnapshot(userId);
      const guestSnapshot = adoptionPreviewSnapshot({ guestUserId: transfer.guestUserId, snapshotVersion: transfer.snapshotVersion, activeSession: operationData.activeSession === true, pendingJournal: operationData.pendingJournal === true }, records);
      const adoption = buildGuestMergePreview({ accountUserId: userId, accountSnapshotVersion: active.accountRevision, guestSnapshot, remoteRecords: active.records.map(progressRecordToMergeRecord) });
      if (adoption.preview.fingerprint !== parsed.previewFingerprint || adoption.preview.operationId !== operationData.previewOperationId) throw new Error("adoption_transfer_preview_mismatch");
      if (adoption.plan.blockingReason === "active_session") throw new Error("active_session_adoption_blocked");
      if (adoption.plan.blockingReason === "journal_recovery") throw new Error("journal_recovery_required");
      validateGuestMergeConfirmation(adoption.preview, { operationId: adoption.preview.operationId, previewFingerprint: parsed.previewFingerprint, resolutions: parsed.resolutions, groupChoices: parsed.groupChoices });
    }
    const createdAt = now();
    const decisionWrites: Array<Readonly<{ id: string; ref: DocumentReference; value: Record<string, unknown> }>> = [];
    const addDecisionWrite = (id: string, value: Record<string, unknown>): void => { decisionWrites.push({ id, ref: adoptionChildRef(this.db, userId, sessionId, ADOPTION_DECISIONS_SUBCOLLECTION, adoptionTransferDecisionDocumentId(id)), value }); };
    addDecisionWrite("meta", { kind: "meta", deviceId: parsed.deviceId, previewFingerprint: parsed.previewFingerprint, decisionFingerprint: suppliedDecisionFingerprint, createdAt, updatedAt: createdAt, expiresAt: operationData.expiresAt });
    for (const resolution of parsed.resolutions) addDecisionWrite(`resolution:${resolution.conflictId}`, { kind: "resolution", conflictId: resolution.conflictId, resolution: resolution.resolution, deviceId: parsed.deviceId, previewFingerprint: parsed.previewFingerprint, decisionFingerprint: suppliedDecisionFingerprint, createdAt, updatedAt: createdAt, expiresAt: operationData.expiresAt });
    for (const choice of parsed.groupChoices) addDecisionWrite(`group:${choice.groupId}`, { kind: "group_choice", groupId: choice.groupId, resolution: choice.resolution, deviceId: parsed.deviceId, previewFingerprint: parsed.previewFingerprint, decisionFingerprint: suppliedDecisionFingerprint, createdAt, updatedAt: createdAt, expiresAt: operationData.expiresAt });
    decisionWrites.sort((left, right) => left.ref.id.localeCompare(right.ref.id));
    const manifestFingerprint = createHash("sha256").update(canonicalJson(decisionWrites.map((write) => [write.ref.id, write.value.kind, write.value.conflictId ?? null, write.value.groupId ?? null, write.value.resolution ?? null, write.value.deviceId, write.value.previewFingerprint, write.value.decisionFingerprint])), "utf8").digest("hex");
    const confirmed = await this.db.runTransaction(async (transaction) => {
      const [user, current] = await transaction.getAll(userRef, operation);
      if (!user?.exists) throw new Error("account_deleted");
      assertExpectedAuthorizationGeneration(asRecord(user.data(), "user"), expectedAuthorizationGeneration);
      if (!current?.exists) throw new Error("adoption_transfer_not_found");
      const currentData = asRecord(current.data(), "adoption_transfer");
      if (currentData.deviceId !== parsed.deviceId || currentData.previewFingerprint !== parsed.previewFingerprint || currentData.previewOperationId !== (parsed.operationId ?? currentData.previewOperationId)) throw new Error("adoption_transfer_preview_mismatch");
      if (typeof currentData.decisionFingerprint === "string" && currentData.decisionFingerprint !== suppliedDecisionFingerprint) throw new Error("adoption_transfer_decision_mismatch");
      if (currentData.state !== "preview_ready" && !["applying", "complete"].includes(String(currentData.state))) throw new Error("adoption_transfer_precondition_failed");
      if (currentData.decisionManifestFingerprint !== undefined && currentData.decisionManifestFingerprint !== manifestFingerprint) throw new Error("adoption_transfer_decision_mismatch");
      const update = {
        decisionFingerprint: suppliedDecisionFingerprint,
        decisionDeviceId: parsed.deviceId,
        decisionManifestFingerprint: manifestFingerprint,
        decisionRowCount: decisionWrites.length,
        decisionChunkCount: Math.ceil(decisionWrites.length / ADOPTION_TRANSFER_FIRESTORE_BATCH_SIZE),
        decisionChunkFingerprints: currentData.decisionChunkFingerprints ?? {},
        ...(typeof currentData.decisionFingerprint === "string" ? {} : { decisionAt: now() }),
        updatedAt: now(),
      };
      transaction.update(operation, update);
      return { ...currentData, ...update };
    });

    let lastConfirmed: Record<string, unknown> = confirmed;
    for (let start = 0; start < decisionWrites.length; start += ADOPTION_TRANSFER_FIRESTORE_BATCH_SIZE) {
      const chunk = decisionWrites.slice(start, start + ADOPTION_TRANSFER_FIRESTORE_BATCH_SIZE);
      const chunkIndex = Math.floor(start / ADOPTION_TRANSFER_FIRESTORE_BATCH_SIZE);
      const chunkFingerprint = createHash("sha256").update(canonicalJson(chunk.map((write) => [write.ref.id, write.value.kind, write.value.conflictId ?? null, write.value.groupId ?? null, write.value.resolution ?? null])), "utf8").digest("hex");
      lastConfirmed = await this.db.runTransaction(async (transaction) => {
        const snapshots = await transaction.getAll(userRef, operation, ...chunk.map((write) => write.ref));
        const [user, current, ...existingRows] = snapshots;
        if (!user?.exists) throw new Error("account_deleted");
        assertExpectedAuthorizationGeneration(asRecord(user.data(), "user"), expectedAuthorizationGeneration);
        if (!current?.exists) throw new Error("adoption_transfer_not_found");
        const currentData = asRecord(current.data(), "adoption_transfer");
        if (currentData.decisionFingerprint !== suppliedDecisionFingerprint || currentData.decisionDeviceId !== parsed.deviceId || currentData.previewFingerprint !== parsed.previewFingerprint || currentData.decisionManifestFingerprint !== manifestFingerprint) throw new Error("adoption_transfer_decision_mismatch");
        if (!["preview_ready", "applying", "complete"].includes(String(currentData.state))) throw new Error("adoption_transfer_precondition_failed");
        const markers = currentData.decisionChunkFingerprints && typeof currentData.decisionChunkFingerprints === "object" ? currentData.decisionChunkFingerprints as Record<string, unknown> : {};
        if (markers[String(chunkIndex)] !== undefined && markers[String(chunkIndex)] !== chunkFingerprint) throw new Error("adoption_transfer_decision_mismatch");
        for (let offset = 0; offset < chunk.length; offset += 1) {
          const expected = chunk[offset]!;
          const existing = existingRows[offset]!;
          if (existing?.exists) {
            const stored = asRecord(existing.data(), "adoption_decision");
            if (stored.decisionFingerprint !== suppliedDecisionFingerprint || stored.deviceId !== parsed.deviceId || stored.previewFingerprint !== parsed.previewFingerprint || stored.kind !== expected.value.kind || (expected.value.kind === "resolution" && (stored.conflictId !== expected.value.conflictId || stored.resolution !== expected.value.resolution)) || (expected.value.kind === "group_choice" && (stored.groupId !== expected.value.groupId || stored.resolution !== expected.value.resolution))) throw new Error("adoption_transfer_decision_mismatch");
          } else {
            transaction.create(expected.ref, expected.value);
          }
        }
        const update = { decisionChunkFingerprints: { ...markers, [String(chunkIndex)]: chunkFingerprint }, updatedAt: now() };
        transaction.update(operation, update);
        return { ...currentData, ...update };
      });
    }
    return Object.freeze({ ...adoptionStatusFromData(lastConfirmed), decisionFingerprint: suppliedDecisionFingerprint });
  }

  public async applyAdoptionTransfer(userId: string, expectedAuthorizationGeneration: number, sessionId: string, input: AdoptionTransferApply): Promise<Readonly<Record<string, unknown>>> {
    const parsed = adoptionTransferApplySchema.parse(input);
    const operation = accountAdoptionRef(this.db, userId, sessionId);
    const userRef = this.db.collection(COLLECTIONS.users).doc(userId);
    const metadataRef = accountMetadataRef(this.db, userId);
    const initial = await operation.get();
    if (!initial.exists) throw new Error("adoption_transfer_not_found");
    let operationData = asRecord(initial.data(), "adoption_transfer");
    let transfer = readStoredAdoptionTransfer(operationData);
    if (operationData.deviceId !== parsed.deviceId) throw new Error("adoption_transfer_device_mismatch");
    if (typeof operationData.decisionFingerprint !== "string") throw new Error("adoption_transfer_confirmation_required");
    if (parsed.decisionFingerprint !== undefined && parsed.decisionFingerprint !== operationData.decisionFingerprint) throw new Error("adoption_transfer_decision_mismatch");
    if (parsed.expectedGeneration !== undefined && parsed.expectedGeneration !== transfer.expectedGeneration) throw new Error("adoption_transfer_generation_conflict");

    // Even a completed replay must re-read the account in the same transaction as the result.
    if (transfer.state === "complete") {
      const completedReplay = await this.db.runTransaction(async (transaction) => {
        const [user, current] = await transaction.getAll(userRef, operation);
        if (!user?.exists) throw new Error("account_deleted");
        assertExpectedAuthorizationGeneration(asRecord(user.data(), "user"), expectedAuthorizationGeneration);
        if (!current?.exists) throw new Error("adoption_transfer_not_found");
        const data = asRecord(current.data(), "adoption_transfer");
        if (data.state !== "complete" || data.deviceId !== parsed.deviceId || data.decisionFingerprint !== operationData.decisionFingerprint) throw new Error("adoption_transfer_apply_cursor_conflict");
        return data;
      });
      return adoptionStatusFromData(completedReplay);
    }
    if (transfer.state !== "preview_ready" && transfer.state !== "applying") throw new Error("adoption_transfer_precondition_failed");

    const decisions = await operation.collection(ADOPTION_DECISIONS_SUBCOLLECTION).get();
    const storedConfirmation = parseAdoptionDecisionRows(decisions.docs);
    if (!storedConfirmation || createAdoptionDecisionFingerprint(storedConfirmation) !== operationData.decisionFingerprint) throw new Error("adoption_transfer_decision_incomplete");
    const records = (await operation.collection(ADOPTION_RECORDS_SUBCOLLECTION).get()).docs.map((document) => parseAdoptionRecord(asRecord(document.data(), "adoption_record"))).sort((left, right) => adoptionTransferRecordKey(left).localeCompare(adoptionTransferRecordKey(right)));
    const active = await this.readSnapshot(userId);
    if (operationData.previewAccountRevision !== undefined && operationData.previewAccountRevision !== active.accountRevision) throw new Error("adoption_transfer_preview_stale");
    if (operationData.previewGeneration !== undefined && operationData.previewGeneration !== (active.generation ?? 0)) throw new Error("adoption_transfer_preview_stale");
    const guestSnapshot = adoptionPreviewSnapshot({ guestUserId: transfer.guestUserId, snapshotVersion: transfer.snapshotVersion, activeSession: operationData.activeSession === true, pendingJournal: operationData.pendingJournal === true }, records);
    const adoption = buildGuestMergePreview({ accountUserId: userId, accountSnapshotVersion: active.accountRevision, guestSnapshot, remoteRecords: active.records.map(progressRecordToMergeRecord) });
    if (adoption.preview.fingerprint !== operationData.previewFingerprint || adoption.preview.operationId !== operationData.previewOperationId) throw new Error("adoption_transfer_preview_stale");
    if (adoption.plan.blockingReason === "active_session") throw new Error("active_session_adoption_blocked");
    if (adoption.plan.blockingReason === "journal_recovery") throw new Error("journal_recovery_required");
    const domainConfirmation: GuestMergeConfirmation = { operationId: adoption.preview.operationId, previewFingerprint: String(operationData.previewFingerprint), resolutions: storedConfirmation.resolutions, groupChoices: storedConfirmation.groupChoices };
    validateGuestMergeConfirmation(adoption.preview, domainConfirmation);
    const materialization = buildAdoptionMaterialization(sessionId, guestSnapshot.records, active.records.map(progressRecordToMergeRecord), domainConfirmation);
    const sourceGeneration = active.generation ?? 0;
    const sourceRevision = active.accountRevision;
    if (transfer.state === "applying") assertAdoptionApplyCheckpoint(operationData, materialization, sourceGeneration, sourceRevision);
    const targetGeneration = transfer.targetGeneration;
    const targetGenerationRef = progressGenerationRef(this.db, userId, targetGeneration);

    operationData = await this.db.runTransaction(async (transaction) => {
      const [user, current, metadataSnapshot, targetGenerationSnapshot] = await transaction.getAll(userRef, operation, metadataRef, targetGenerationRef);
      if (!user?.exists) throw new Error("account_deleted");
      assertExpectedAuthorizationGeneration(asRecord(user.data(), "user"), expectedAuthorizationGeneration);
      if (!current?.exists) throw new Error("adoption_transfer_not_found");
      const currentData = asRecord(current.data(), "adoption_transfer");
      const currentTransfer = readStoredAdoptionTransfer(currentData);
      const metadata = metadataSnapshot?.data() as Record<string, unknown> | undefined;
      if (currentData.deviceId !== parsed.deviceId || currentData.decisionFingerprint !== operationData.decisionFingerprint) throw new Error("adoption_transfer_decision_mismatch");
      if (currentTransfer.state === "complete") return currentData;
      const previewGeneration = currentData.previewGeneration ?? currentTransfer.expectedGeneration;
      const previewRevision = currentData.previewAccountRevision;
      if (typeof previewGeneration !== "number" || typeof previewRevision !== "number") throw new Error("adoption_transfer_apply_cursor_conflict");
      if (!Number.isSafeInteger(previewRevision) || previewRevision < 0) throw new Error("adoption_transfer_revision_invalid");
      if (currentTransfer.state === "preview_ready") {
        assertAdoptionApplySource(metadata, previewGeneration, previewRevision);
        if (hasActiveAdoptionPromotionLease(metadata) && metadata?.adoptionPromotionSessionId !== sessionId) throw new Error("adoption_transfer_generation_conflict");
        const applying = beginAdoptionApply(Object.freeze({ ...currentTransfer, records: [], chunks: [], decisions: [], resultChunks: [] }), currentTransfer.expectedGeneration, parsed.idempotencyKey ?? currentTransfer.idempotencyKey);
        const startedAt = now();
        const update = { state: applying.state, targetGeneration, applyCursor: 0, applyTotal: materialization.records.length, applyAccountRevision: previewRevision + materialization.changes.length, applyChangeCount: materialization.changes.length, applySourceGeneration: previewGeneration, applySourceRevision: previewRevision, applyStartedAt: startedAt, updatedAt: startedAt };
        assertAdoptionApplyCheckpoint(update, materialization, sourceGeneration, sourceRevision);
        transaction.set(targetGenerationRef, { userId, generation: targetGeneration, sourceSessionId: sessionId, state: "building", createdAt: currentData.createdAt ?? startedAt, updatedAt: startedAt, expiresAt: currentData.expiresAt }, { merge: true });
        transaction.set(metadataRef, { adoptionPromotionSessionId: sessionId, adoptionPromotionTargetGeneration: targetGeneration, adoptionPromotionSourceGeneration: previewGeneration, adoptionPromotionSourceRevision: previewRevision, adoptionPromotionLeaseExpiresAt: adoptionPromotionLease(), updatedAt: startedAt }, { merge: true });
        transaction.update(operation, update);
        return { ...currentData, ...update };
      }
      if (currentTransfer.state !== "applying") throw new Error("adoption_transfer_precondition_failed");
      assertAdoptionApplyCheckpoint(currentData, materialization, sourceGeneration, sourceRevision);
      assertAdoptionApplySource(metadata, sourceGeneration, sourceRevision);
      const metadataLeaseOwner = metadata?.adoptionPromotionSessionId;
      if (metadataLeaseOwner !== sessionId || Number(metadata?.adoptionPromotionTargetGeneration) !== targetGeneration) throw new Error("adoption_transfer_generation_conflict");
      if (!targetGenerationSnapshot?.exists) throw new Error("adoption_transfer_generation_conflict");
      const generationData = asRecord(targetGenerationSnapshot.data(), "progress_generation");
      if (generationData.state !== "building" || generationData.sourceSessionId !== sessionId || Number(generationData.generation) !== targetGeneration) throw new Error("adoption_transfer_generation_conflict");
      // Re-acquisition after expiry is a CAS over the pinned source generation and revision above.
      const updatedAt = now();
      transaction.set(metadataRef, { adoptionPromotionLeaseExpiresAt: adoptionPromotionLease(), updatedAt }, { merge: true });
      transaction.update(operation, { updatedAt });
      return { ...currentData, updatedAt };
    });
    transfer = readStoredAdoptionTransfer(operationData);
    if (transfer.state === "complete") return adoptionStatusFromData(operationData);
    const checkpoint = assertAdoptionApplyCheckpoint(operationData, materialization, sourceGeneration, sourceRevision);
    const applyTotal = checkpoint.total;
    let cursor = checkpoint.cursor;
    const applyAccountRevision = checkpoint.accountRevision;
    const applySourceGeneration = sourceGeneration;
    const applySourceRevision = sourceRevision;
    const changedMutationIds = new Map(materialization.changes.map((change) => [adoptionTransferRecordKey(change.record), change.mutationId]));
    while (cursor < materialization.records.length) {
      const chunk: Array<{ ref: DocumentReference; value: Record<string, unknown> }> = [];
      let chunkBytes = 0;
      const chunkUpdatedAt = now();
      for (const record of materialization.records.slice(cursor, cursor + ADOPTION_TRANSFER_FIRESTORE_BATCH_SIZE)) {
        const key = adoptionTransferRecordKey(record);
        const mutationId = changedMutationIds.get(key) ?? `adoption_carry_${sessionId.replaceAll("-", "")}_${createHash("sha256").update(key, "utf8").digest("hex").slice(0, 24)}`;
        const value = { kind: adoptionKind(record.recordType), recordType: record.recordType, trackId: record.trackId, targetId: record.recordId, version: record.version, fingerprint: record.fingerprint, state: record.state, lastMutationId: mutationId, generation: targetGeneration, sourceSessionId: sessionId, updatedAt: chunkUpdatedAt };
        const bytes = canonicalJsonBytes({ ...value, updatedAt: chunkUpdatedAt.toDate().toISOString() }) + 512;
        if (chunk.length > 0 && chunkBytes + bytes > ADOPTION_APPLY_MAX_TRANSACTION_BYTES) break;
        if (bytes > ADOPTION_APPLY_MAX_TRANSACTION_BYTES) throw new Error("adoption_transfer_record_too_large");
        chunk.push({ ref: progressCollectionRef(this.db, userId, targetGeneration).doc(progressDocumentId({ kind: adoptionKind(record.recordType), recordType: record.recordType as ProgressMutation["recordType"], targetId: record.recordId, trackId: record.trackId })), value });
        chunkBytes += bytes;
      }
      if (chunk.length === 0) throw new Error("adoption_transfer_record_too_large");
      const nextCursor = cursor + chunk.length;
      await this.db.runTransaction(async (transaction) => {
        const [user, current, metadataSnapshot, targetGenerationSnapshot] = await transaction.getAll(userRef, operation, metadataRef, targetGenerationRef);
        if (!user?.exists) throw new Error("account_deleted");
        assertExpectedAuthorizationGeneration(asRecord(user.data(), "user"), expectedAuthorizationGeneration);
        if (!current?.exists) throw new Error("adoption_transfer_not_found");
        const data = asRecord(current.data(), "adoption_transfer");
        const metadata = metadataSnapshot?.data() as Record<string, unknown> | undefined;
        assertAdoptionApplyCheckpoint(data, materialization, sourceGeneration, sourceRevision);
        if (data.state !== "applying" || data.applyCursor !== cursor || data.applyTotal !== applyTotal) throw new Error("adoption_transfer_apply_cursor_conflict");
        if (data.applySourceGeneration !== applySourceGeneration || data.applySourceRevision !== applySourceRevision || Number(data.targetGeneration) !== targetGeneration) throw new Error("adoption_transfer_generation_conflict");
        assertAdoptionApplySource(metadata, applySourceGeneration, applySourceRevision);
        if (!adoptionApplyLeaseIsValid(metadata, sessionId) || Number(metadata?.adoptionPromotionTargetGeneration) !== targetGeneration || Number(metadata?.adoptionPromotionSourceGeneration) !== applySourceGeneration || Number(metadata?.adoptionPromotionSourceRevision) !== applySourceRevision) throw new Error("adoption_transfer_generation_conflict");
        if (!targetGenerationSnapshot?.exists) throw new Error("adoption_transfer_generation_conflict");
        const generationData = asRecord(targetGenerationSnapshot.data(), "progress_generation");
        if (generationData.state !== "building" || generationData.sourceSessionId !== sessionId || Number(generationData.generation) !== targetGeneration) throw new Error("adoption_transfer_generation_conflict");
        const updatedAt = now();
        for (const row of chunk) transaction.set(row.ref, { ...row.value, updatedAt });
        transaction.update(operation, { applyCursor: nextCursor, updatedAt });
        transaction.set(metadataRef, { adoptionPromotionLeaseExpiresAt: adoptionPromotionLease(), updatedAt }, { merge: true });
      });
      cursor = nextCursor;
    }
    const completed = await this.db.runTransaction(async (transaction) => {
      const [user, current, metadataSnapshot, targetGenerationSnapshot] = await transaction.getAll(userRef, operation, metadataRef, targetGenerationRef);
      if (!user?.exists) throw new Error("account_deleted");
      assertExpectedAuthorizationGeneration(asRecord(user.data(), "user"), expectedAuthorizationGeneration);
      if (!current?.exists) throw new Error("adoption_transfer_not_found");
      const data = asRecord(current.data(), "adoption_transfer");
      if (data.state === "complete") return data;
      const metadata = metadataSnapshot?.data() as Record<string, unknown> | undefined;
      assertAdoptionApplyCheckpoint(data, materialization, sourceGeneration, sourceRevision);
      if (data.state !== "applying" || data.applyCursor !== data.applyTotal || data.applyTotal !== applyTotal) throw new Error("adoption_transfer_apply_incomplete");
      if (data.applySourceGeneration !== applySourceGeneration || data.applySourceRevision !== applySourceRevision || Number(data.targetGeneration) !== targetGeneration) throw new Error("adoption_transfer_generation_conflict");
      assertAdoptionApplySource(metadata, applySourceGeneration, applySourceRevision);
      if (!adoptionApplyLeaseIsValid(metadata, sessionId) || Number(metadata?.adoptionPromotionTargetGeneration) !== targetGeneration || Number(metadata?.adoptionPromotionSourceGeneration) !== applySourceGeneration || Number(metadata?.adoptionPromotionSourceRevision) !== applySourceRevision) throw new Error("adoption_transfer_generation_conflict");
      if (!targetGenerationSnapshot?.exists) throw new Error("adoption_transfer_generation_conflict");
      const generationData = asRecord(targetGenerationSnapshot.data(), "progress_generation");
      if (generationData.state !== "building" || generationData.sourceSessionId !== sessionId || Number(generationData.generation) !== targetGeneration) throw new Error("adoption_transfer_generation_conflict");
      const complete = completeAdoptionTransfer(Object.freeze({ ...readStoredAdoptionTransfer(data), records: [], chunks: [], decisions: [], resultChunks: [] }), transfer.expectedGeneration, targetGeneration);
      const updatedAt = now();
      transaction.set(metadataRef, { generation: targetGeneration, activeGeneration: targetGeneration, accountRevision: applyAccountRevision, adoptionPromotionSessionId: FieldValue.delete(), adoptionPromotionTargetGeneration: FieldValue.delete(), adoptionPromotionSourceGeneration: FieldValue.delete(), adoptionPromotionSourceRevision: FieldValue.delete(), adoptionPromotionLeaseExpiresAt: FieldValue.delete(), updatedAt }, { merge: true });
      transaction.set(targetGenerationRef, { userId, generation: targetGeneration, sourceSessionId: sessionId, state: "active", updatedAt, expiresAt: FieldValue.delete() }, { merge: true });
      transaction.set(operation.collection("markers").doc(String(targetGeneration)), { sessionId, targetGeneration, accountRevision: applyAccountRevision, committedAt: updatedAt, expiresAt: data.expiresAt });
      const update = { state: complete.state, generation: complete.generation, activeGeneration: targetGeneration, accountRevision: applyAccountRevision, committedAt: updatedAt, updatedAt };
      transaction.update(operation, update);
      return { ...data, ...update };
    });
    return adoptionStatusFromData(completed);
  }

  public async statusAdoptionTransfer(userId: string, sessionId: string, deviceId: string): Promise<Readonly<Record<string, unknown>> | null> {
    const snapshot = await accountAdoptionRef(this.db, userId, sessionId).get();
    if (!snapshot.exists) return null;
    const data = asRecord(snapshot.data(), "adoption_transfer");
    if (data.deviceId !== deviceId) throw new Error("adoption_transfer_device_mismatch");
    readStoredAdoptionTransfer(data);
    return adoptionStatusFromData(data);
  }

  public async applyBatch(userId: string, expectedAuthorizationGeneration: number, deviceId: string, expectedAccountRevision: number, mutations: readonly ProgressMutation[], metadata: SyncBatchMetadata, includeSnapshotScope = false): Promise<SyncBatchResult> {
    for (const mutation of mutations) {
      const parsedMutation = progressMutationSchema.safeParse(mutation);
      if (!parsedMutation.success) {
        if (parsedMutation.error.issues.some((issue) => issue.message === "content_identity_schema_conflict")) throw new Error("content_identity_schema_conflict");
        throw new Error("invalid_request");
      }
      try { assertContentIdentityState(mutation.state); } catch { throw new Error("content_identity_schema_conflict"); }
      if (createMergeRecordFingerprint({ recordId: mutation.targetId, recordType: mutation.recordType, state: mutation.state, trackId: mutation.trackId }) !== mutation.fingerprint) throw new Error("progress_fingerprint_mismatch");
    }
    assertGoalPlanRecordShapes(mutations.map((mutation) => ({ fingerprint: mutation.fingerprint, recordId: mutation.targetId, recordType: mutation.recordType, state: mutation.state, trackId: mutation.trackId, version: mutation.expectedVersion ?? 0 })));
    return this.db.runTransaction(async (transaction) => {
      const userRef = this.db.collection(COLLECTIONS.users).doc(userId);
      const user = await readProgressTransaction(() => transaction.get(userRef));
      if (!user.exists) throw new Error("account_deleted");
      assertExpectedAuthorizationGeneration(asRecord(user.data(), "user"), expectedAuthorizationGeneration);
      const metaRef = accountMetadataRef(this.db, userId);
      const metaSnapshot = await readProgressTransaction(() => transaction.get(metaRef));
      const metadataSnapshot = metaSnapshot.data() as Record<string, unknown> | undefined;
      if (hasActiveAdoptionPromotionLease(metadataSnapshot)) throw new Error("progress_generation_conflict");
      const activeGeneration = readAccountGeneration(metadataSnapshot);
      const batchRef = syncBatchRef(this.db, userId, metadata);
      const legacyBatchRef = legacySyncBatchRef(this.db, userId, metadata);
      // One round-trip for both receipt keys. The v1 receipt is still consulted
      // only when the v2 receipt is absent, exactly as before.
      const [batchSnapshot, legacyBatchSnapshot] = await readProgressTransaction(() => transaction.getAll(batchRef, legacyBatchRef));
      const accountRevision = readAccountRevision(metadataSnapshot);
      if (batchSnapshot!.exists) {
        const stored = asRecord(batchSnapshot!.data(), "sync_batch");
        if (stored.sessionId !== metadata.sessionId || stored.batchId !== metadata.batchId) throw new Error("sync_batch_invalid");
        if (stored.fingerprint !== syncBatchFingerprint(metadata, expectedAccountRevision, mutations)) throw new Error("mutation_id_reuse");
        return parseStoredBatchResult(stored.result as object);
      }
      if (legacyBatchSnapshot!.exists) {
        const stored = asRecord(legacyBatchSnapshot!.data(), "sync_batch");
        if (typeof stored.sessionId !== "string" || stored.sessionId.length < 1 || stored.sessionId.length > 128
          || typeof stored.batchId !== "string" || stored.batchId.length < 1 || stored.batchId.length > 128) throw new Error("sync_batch_invalid");
        // A v1 key may belong to another legal pair that shares its ambiguous
        // delimiter preimage. Only an exact stored pair can prove this replay.
        if (legacySyncBatchId(stored.sessionId, stored.batchId) !== legacyBatchRef.id) throw new Error("sync_batch_invalid");
        if (stored.sessionId === metadata.sessionId && stored.batchId === metadata.batchId) {
          if (stored.fingerprint !== syncBatchFingerprint(metadata, expectedAccountRevision, mutations)) throw new Error("mutation_id_reuse");
          return parseStoredBatchResult(stored.result as object);
        }
      }
      const progressCollection = progressCollectionRef(this.db, userId, activeGeneration);
      const currentRefs = mutations.map((mutation) => progressCollection.doc(progressDocumentId(mutation)));
      const mutationRefs = mutations.map((mutation) => userRef.collection("syncMutations").doc(mutation.mutationId));
      const snapshots = await readProgressTransaction(() => transaction.getAll(...currentRefs, ...mutationRefs));
      const applied: ProgressRecord[] = [];
      const duplicates: string[] = [];
      const conflicts: Array<SyncBatchResult["conflicts"][number]> = [];
      const newMutations: Array<{ mutation: ProgressMutation; index: number; current: ProgressRecord | null; ref: DocumentReference }> = [];
      for (let index = 0; index < mutations.length; index += 1) {
        const mutation = mutations[index]!;
        // A persisted legacy summary may be the current version; the incoming state is still validated strictly.
        const current = snapshots[index]!.exists ? toReadView(asRecord(snapshots[index]!.data(), "progress")) : null;
        const mutationSnapshot = snapshots[mutations.length + index]!;
        if (mutationSnapshot.exists || current?.lastMutationId === mutation.mutationId) {
          const stored = mutationSnapshot.exists ? asRecord(mutationSnapshot.data(), "sync_mutation") : {};
          assertMutationReplay(mutation, stored, current);
          duplicates.push(mutation.mutationId);
          continue;
        }
        newMutations.push({ mutation, index, current, ref: currentRefs[index]! });
      }
      if (newMutations.length > 0 && expectedAccountRevision !== accountRevision) return Object.freeze({ accountRevision, applied: Object.freeze([]), duplicates: Object.freeze(duplicates), conflicts: Object.freeze(conflicts), accountRevisionConflict: { code: "account_revision_conflict", currentAccountRevision: accountRevision } });
      for (const { mutation, current } of newMutations) if ((current?.version ?? null) !== mutation.expectedVersion) conflicts.push({ mutationId: mutation.mutationId, code: "version_conflict", current });
      if (conflicts.length > 0) return Object.freeze({ accountRevision, applied: Object.freeze([]), duplicates: Object.freeze(duplicates), conflicts: Object.freeze(conflicts) });

      const changedGoalPlanTracks = new Set(newMutations
        .map(({ mutation }) => mutation)
        .filter((mutation) => mutation.recordType === "goal" || mutation.recordType === "learning_plan")
        .map((mutation) => mutation.trackId));
      if (changedGoalPlanTracks.size > 0) {
        const incomingByTrack = new Map<string, Map<"goal" | "learning_plan", ProgressMutation[]>>();
        // Receipt replays do not write state; validate only the actual writes
        // together with their current persisted counterparts.
        for (const { mutation } of newMutations) {
          if (mutation.recordType !== "goal" && mutation.recordType !== "learning_plan") continue;
          const trackMutations = incomingByTrack.get(mutation.trackId) ?? new Map<"goal" | "learning_plan", ProgressMutation[]>();
          const sameTypeMutations = trackMutations.get(mutation.recordType) ?? [];
          sameTypeMutations.push(mutation);
          trackMutations.set(mutation.recordType, sameTypeMutations);
          incomingByTrack.set(mutation.trackId, trackMutations);
        }
        const counterpartRefs: Array<{ trackId: string; recordType: "goal" | "learning_plan"; ref: DocumentReference }> = [];
        for (const trackId of changedGoalPlanTracks) {
          const incoming = incomingByTrack.get(trackId)!;
          for (const recordType of ["goal", "learning_plan"] as const) {
            if (incoming.has(recordType)) continue;
            counterpartRefs.push({ trackId, recordType, ref: progressCollection.doc(progressDocumentId({ kind: "node", recordType, trackId, targetId: trackId })) });
          }
        }
        const counterpartSnapshots = counterpartRefs.length > 0
          ? await readProgressTransaction(() => transaction.getAll(...counterpartRefs.map(({ ref }) => ref)))
          : [];
        const counterpartByKey = new Map(counterpartRefs.map(({ trackId, recordType }, index) => [canonicalJson({ trackId, recordType }), counterpartSnapshots[index]! ]));
        const prospectiveRecords: GuestMergeRecord[] = [];
        for (const trackId of changedGoalPlanTracks) {
          const incoming = incomingByTrack.get(trackId)!;
          for (const recordType of ["goal", "learning_plan"] as const) {
            const typeMutations = incoming.get(recordType);
            if (typeMutations) {
              for (const mutation of typeMutations) prospectiveRecords.push({ fingerprint: mutation.fingerprint, recordId: mutation.targetId, recordType, state: mutation.state, trackId, version: mutation.expectedVersion ?? 0 });
              continue;
            }
            const snapshot = counterpartByKey.get(canonicalJson({ trackId, recordType }));
            if (snapshot?.exists) prospectiveRecords.push(progressRecordToMergeRecord(toView(asRecord(snapshot.data(), "progress"))));
          }
        }
        assertGoalPlanBundles(prospectiveRecords);
      }

      for (const { mutation, current, index, ref } of newMutations) {
        const nextVersion = (current?.version ?? 0) + 1;
        const updatedAt = now();
        const updated: ProgressRecord = Object.freeze({ kind: mutation.kind, recordType: mutation.recordType, trackId: mutation.trackId, targetId: mutation.targetId, version: nextVersion, fingerprint: mutation.fingerprint, state: mutation.state, lastMutationId: mutation.mutationId, updatedAt: updatedAt.toDate().toISOString() });
        transaction.set(ref, { kind: mutation.kind, recordType: mutation.recordType, trackId: mutation.trackId, targetId: mutation.targetId, version: nextVersion, fingerprint: mutation.fingerprint, state: mutation.state, lastMutationId: mutation.mutationId, updatedAt, ...(activeGeneration === 0 ? {} : { generation: activeGeneration }) });
        transaction.create(mutationRefs[index]!, { deviceId, mutationId: mutation.mutationId, ...mutationReceiptBinding(mutation), appliedVersion: nextVersion, createdAt: updatedAt, expiresAt: expiresAfterSyncRetention(updatedAt) });
        applied.push(updated);
      }
      const nextAccountRevision = accountRevision + applied.length;
      if (applied.length > 0) transaction.set(metaRef, { accountRevision: nextAccountRevision, updatedAt: now() }, { merge: true });
      const result = Object.freeze({ accountRevision: nextAccountRevision, applied: Object.freeze(applied), duplicates: Object.freeze(duplicates), conflicts: Object.freeze(conflicts) });
      const createdAt = now();
      transaction.create(batchRef, { sessionId: metadata.sessionId, batchId: metadata.batchId, highWatermark: metadata.highWatermark, fingerprint: syncBatchFingerprint(metadata, expectedAccountRevision, mutations), expectedAccountRevision, result, createdAt, expiresAt: expiresAfterSyncRetention(createdAt) });
      // Only fresh writes have provenance for the active generation. A stored
      // batch replay above deliberately cannot promote an APP snapshot, and
      // receipts retain their original durable shape.
      return includeSnapshotScope && applied.length > 0 && duplicates.length === 0
        ? Object.freeze({ ...result, snapshotScope: progressSnapshotScope(userId, expectedAuthorizationGeneration, activeGeneration) })
        : result;
    });
  }
}

function parseStoredBatchResult(value: object): SyncBatchResult {
  const candidate = value as Record<string, unknown>;
  if (!Number.isSafeInteger(candidate.accountRevision) || !Array.isArray(candidate.applied) || !Array.isArray(candidate.duplicates) || !Array.isArray(candidate.conflicts)) throw new Error("sync_batch_invalid");
  const applied = candidate.applied.map((item) => toStoredBatchView(asRecord(item, "sync_batch_applied")));
  const duplicates = candidate.duplicates.map((item) => { if (typeof item !== "string") throw new Error("sync_batch_invalid"); return item; });
  const conflicts = candidate.conflicts.map((item) => {
    const data = asRecord(item, "sync_batch_conflict");
    if (typeof data.mutationId !== "string" || data.code !== "version_conflict") throw new Error("sync_batch_invalid");
    const current = data.current === null ? null : toStoredBatchView(asRecord(data.current, "sync_batch_conflict_current"));
    return Object.freeze({ mutationId: data.mutationId, code: "version_conflict" as const, current });
  });
  const base = { accountRevision: Number(candidate.accountRevision), applied: Object.freeze(applied), duplicates: Object.freeze(duplicates), conflicts: Object.freeze(conflicts) };
  if (candidate.accountRevisionConflict === undefined) return Object.freeze(base);
  const accountRevisionConflict = asRecord(candidate.accountRevisionConflict, "sync_batch_account_revision_conflict");
  if (accountRevisionConflict.code !== "account_revision_conflict" || !Number.isSafeInteger(accountRevisionConflict.currentAccountRevision)) throw new Error("sync_batch_invalid");
  return Object.freeze({ ...base, accountRevisionConflict: { code: "account_revision_conflict" as const, currentAccountRevision: Number(accountRevisionConflict.currentAccountRevision) } });
}

function adoptionMutationId(operationId: string, key: string, fingerprint: string): string {
  return `adoption_${operationId.replaceAll("-", "")}_${createMergeRecordFingerprint({ recordId: key, recordType: "active_track", state: { fingerprint }, trackId: key }).slice(0, 24)}`;
}
