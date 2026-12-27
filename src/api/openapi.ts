import { CONSUMER_SCOPES, SECURITY_PROFILES, securityRequirementNames, type SecurityProfile } from "./openapi-validator.js";
import { APP_COUNTS, APP_SESSION_COUNTS } from "../modules/app-analytics/contracts.js";
import { WEB_ANALYTICS_CHANNELS } from "../modules/web-analytics/contracts.js";

const SECURITY_INCIDENT_ACTIONS = ["acknowledge_awareness", "classify", "correct_assessment", "decide_authority", "prepare_authority_export", "record_authority_submission", "decide_subject", "prepare_subject_notification", "send_subject_notification", "resolve_subject_notification_unknown", "reconcile_subject_notifications", "set_legal_hold", "release_legal_hold", "review_retention", "close"] as const;
const incidentRevision = { type: "integer", minimum: 0 };
const incidentText = (max: number) => ({ type: "string", minLength: 1, maxLength: max });
const assessmentProperties = { details: incidentText(50_000), detectedAt: { type: "string", format: "date-time" }, occurredAt: { type: "string", format: "date-time" }, containedAt: { type: "string", format: "date-time" }, categories: incidentText(4_000), dataSubjectCount: incidentText(256), recordCount: incidentText(256), specialData: { type: "boolean" }, confidentialityImpact: incidentText(2_000), integrityImpact: incidentText(2_000), availabilityImpact: incidentText(2_000), consequences: incidentText(8_000), likelihood: incidentText(1_000), severity: incidentText(1_000), containment: incidentText(8_000), remediation: incidentText(8_000), prevention: incidentText(8_000), postmortem: incidentText(8_000) };
const incidentAction = (action: string, required: readonly string[], properties: Record<string, unknown>) => ({ type: "object", additionalProperties: false, required: ["action", "expectedRevision", ...required], properties: { action: { const: action }, expectedRevision: incidentRevision, ...properties } });
const SECURITY_INCIDENT_ACTION_SCHEMAS = [
  incidentAction("acknowledge_awareness", [], {}),
  incidentAction("classify", ["classification", "reason"], { classification: { type: "string", enum: ["triage", "breach_confirmed", "not_a_breach"] }, reason: incidentText(4_000) }),
  incidentAction("correct_assessment", ["reason", ...Object.keys(assessmentProperties).filter((key) => key !== "occurredAt" && key !== "containedAt")], { reason: incidentText(4_000), ...assessmentProperties }),
  incidentAction("decide_authority", ["decision", "reason"], { decision: { type: "string", enum: ["required", "not_required"] }, reason: incidentText(4_000), legalException: { type: "string", maxLength: 4_000 } }),
  incidentAction("prepare_authority_export", ["payload"], { payload: incidentText(100_000) }),
  incidentAction("record_authority_submission", ["channel", "reference", "evidence"], { channel: incidentText(128), reference: incidentText(512), evidence: incidentText(20_000), supplementary: { type: "boolean", default: false }, delayReason: { type: "string", minLength: 1, maxLength: 4_000 } }),
  incidentAction("decide_subject", ["decision", "reason"], { decision: { type: "string", enum: ["required", "not_required"] }, reason: incidentText(4_000), legalException: { type: "string", maxLength: 4_000 } }),
  incidentAction("prepare_subject_notification", ["recipients", "subject", "text"], { recipients: { type: "array", minItems: 1, maxItems: 500, items: { type: "string", format: "email", maxLength: 320 } }, subject: incidentText(300), text: incidentText(50_000) }),
  incidentAction("send_subject_notification", ["recipientPseudonym", "snapshotVersion"], { recipientPseudonym: { type: "string", pattern: "^[A-Za-z0-9_-]{16,128}$" }, snapshotVersion: { type: "integer", minimum: 1 } }),
  incidentAction("resolve_subject_notification_unknown", ["deliveryId", "outcome", "reason"], { deliveryId: { type: "string", format: "uuid" }, outcome: { type: "string", enum: ["sent", "failed"] }, reason: incidentText(4_000) }),
  incidentAction("reconcile_subject_notifications", [], {}), incidentAction("set_legal_hold", ["reason", "reviewBy"], { reason: incidentText(4_000), reviewBy: { type: "string", format: "date-time" } }), incidentAction("release_legal_hold", ["reason"], { reason: incidentText(4_000) }), incidentAction("review_retention", ["reason", "nextReviewAt"], { reason: incidentText(4_000), nextReviewAt: { type: "string", format: "date-time" } }), incidentAction("close", ["reason"], { reason: incidentText(4_000) }),
] as const;

const progressMutationProperties = {
  mutationId: { type: "string", pattern: "^[A-Za-z0-9_-]{16,128}$" },
  trackId: { type: "string", minLength: 1 },
  targetId: { type: "string", minLength: 1 },
  expectedVersion: { anyOf: [{ type: "integer", minimum: 0 }, { type: "null" }] },
  fingerprint: { type: "string", pattern: "^[a-f0-9]{64}$" },
  state: { type: "object", additionalProperties: true },
};
const progressMutationRequired = ["mutationId", "kind", "recordType", "trackId", "targetId", "expectedVersion", "fingerprint", "state"];
const progressMutationVariant = (recordType: string, kind: "node" | "item") => ({
  type: "object",
  additionalProperties: false,
  required: progressMutationRequired,
  properties: { ...progressMutationProperties, recordType: { const: recordType }, kind: { const: kind } },
});
const allProgressMutationVariants = [
  ["active_track", "node"],
  ["training_session_summary", "node"],
  ["training_session_result", "node"],
  ["training_attempt", "item"],
  ["review_queue_entry", "item"],
  ["goal", "node"],
  ["learning_plan", "node"],
] as const;

const adoptionTransferRecordBaseProperties = {
  recordType: { type: "string", enum: ["active_track", "training_session_summary", "training_session_result", "training_attempt", "review_queue_entry", "goal", "learning_plan"] },
  recordId: { type: "string", minLength: 1 },
  trackId: { type: "string", minLength: 1 },
  fingerprint: { type: "string", pattern: "^[a-f0-9]{64}$" },
  state: { type: "object", additionalProperties: true },
  version: { type: "integer", minimum: 0 },
};
const adoptionTransferRecordOpenApi = {
  type: "object",
  additionalProperties: false,
  required: ["recordType", "recordId", "trackId", "fingerprint", "state", "version"],
  properties: adoptionTransferRecordBaseProperties,
};
const adoptionTransferStartOpenApi = {
  type: "object",
  additionalProperties: false,
  required: ["canonicalVersion", "idempotencyKey", "guestUserId", "snapshotVersion", "deviceId"],
  properties: {
    canonicalVersion: { type: "string", const: "canonical-json-v1", default: "canonical-json-v1" },
    sessionId: { type: "string", minLength: 1, maxLength: 128 },
    idempotencyKey: { type: "string", minLength: 1, maxLength: 128 },
    guestUserId: { type: "string", format: "uuid" },
    snapshotVersion: { type: "integer", minimum: 0 },
    expectedGeneration: { type: "integer", minimum: 0, default: 0 },
    deviceId: { type: "string", format: "uuid" },
    activeSession: { type: "boolean", default: false },
    pendingJournal: { type: "boolean", default: false },
  },
};
const adoptionTransferUploadOpenApi = {
  type: "object",
  additionalProperties: false,
  required: ["canonicalVersion", "deviceId", "chunk", "records"],
  properties: {
    canonicalVersion: { type: "string", const: "canonical-json-v1", default: "canonical-json-v1" },
    idempotencyKey: { type: "string", minLength: 1, maxLength: 128 },
    deviceId: { type: "string", format: "uuid" },
    chunk: { "$ref": "#/components/schemas/AdoptionTransferChunk" },
    records: { type: "array", maxItems: 450, items: { "$ref": "#/components/schemas/AdoptionTransferRecord" } },
  },
};
const adoptionTransferSealOpenApi = {
  type: "object",
  additionalProperties: false,
  required: ["canonicalVersion", "deviceId", "snapshotFingerprint", "recordCount", "chunkCount"],
  properties: {
    canonicalVersion: { type: "string", const: "canonical-json-v1", default: "canonical-json-v1" },
    idempotencyKey: { type: "string", minLength: 1, maxLength: 128 },
    deviceId: { type: "string", format: "uuid" },
    snapshotFingerprint: { type: "string", pattern: "^[a-f0-9]{64}$" },
    recordCount: { type: "integer", minimum: 0, maximum: 1000 },
    chunkCount: { type: "integer", minimum: 0, maximum: 1000 },
  },
};
const adoptionTransferPreviewOpenApi = {
  type: "object",
  additionalProperties: false,
  required: ["canonicalVersion", "deviceId"],
  properties: {
    canonicalVersion: { type: "string", const: "canonical-json-v1", default: "canonical-json-v1" },
    idempotencyKey: { type: "string", minLength: 1, maxLength: 128 },
    deviceId: { type: "string", format: "uuid" },
  },
};

const adoptionTransferResolutionItems = { type: "array", maxItems: 1000, items: { type: "object", additionalProperties: false, required: ["conflictId", "resolution"], properties: { conflictId: { type: "string" }, resolution: { type: "string", enum: ["keep_guest", "keep_account", "manual_required"] } } } };
const adoptionTransferGroupChoiceItems = { type: "array", maxItems: 1000, items: { type: "object", additionalProperties: false, required: ["groupId", "resolution"], properties: { groupId: { type: "string" }, resolution: { type: "string", enum: ["keep_guest", "keep_account"] } } } };
const adoptionTransferConfirmOpenApi = {
  type: "object",
  additionalProperties: false,
  required: ["canonicalVersion", "deviceId", "previewFingerprint", "resolutions", "groupChoices"],
  properties: {
    canonicalVersion: { type: "string", const: "canonical-json-v1", default: "canonical-json-v1" },
    idempotencyKey: { type: "string", minLength: 1, maxLength: 128 },
    deviceId: { type: "string", format: "uuid" },
    operationId: { type: "string", format: "uuid" },
    previewFingerprint: { type: "string", pattern: "^[a-f0-9]{64}$" },
    decisionFingerprint: { type: "string", pattern: "^[a-f0-9]{64}$" },
    resolutions: adoptionTransferResolutionItems,
    groupChoices: adoptionTransferGroupChoiceItems,
  },
};
const adoptionTransferApplyOpenApi = {
  type: "object",
  additionalProperties: false,
  required: ["canonicalVersion", "deviceId"],
  properties: {
    canonicalVersion: { type: "string", const: "canonical-json-v1", default: "canonical-json-v1" },
    idempotencyKey: { type: "string", minLength: 1, maxLength: 128 },
    deviceId: { type: "string", format: "uuid" },
    decisionFingerprint: { type: "string", pattern: "^[a-f0-9]{64}$" },
    expectedGeneration: { type: "integer", minimum: 0 },
  },
};

const adoptionTransferStatusBaseProperties = {
  accountId: { type: "string" },
  sessionId: { type: "string" },
  guestUserId: { type: "string" },
  state: { type: "string", enum: ["collecting", "sealing", "sealed", "result_building", "preview_ready", "applying", "complete", "failed"] },
  expectedGeneration: { type: "integer", minimum: 0 },
  generation: { type: "integer", minimum: 0 },
  snapshotVersion: { type: "integer", minimum: 0 },
  recordCount: { type: "integer", minimum: 0, maximum: 1000 },
  chunkCount: { type: "integer", minimum: 0, maximum: 1000 },
  snapshotFingerprint: { anyOf: [{ type: "string", pattern: "^[a-f0-9]{64}$" }, { type: "null" }] },
  previewFingerprint: { anyOf: [{ type: "string", pattern: "^[a-f0-9]{64}$" }, { type: "null" }] },
  operationId: { anyOf: [{ type: "string", format: "uuid" }, { type: "null" }] },
  decisionFingerprint: { anyOf: [{ type: "string", pattern: "^[a-f0-9]{64}$" }, { type: "null" }] },
  targetGeneration: { anyOf: [{ type: "integer", minimum: 0 }, { type: "null" }] },
  applyCursor: { type: "integer", minimum: 0 },
  applyTotal: { anyOf: [{ type: "integer", minimum: 0 }, { type: "null" }] },
  accountRevision: { anyOf: [{ type: "integer", minimum: 0 }, { type: "null" }] },
  failureCode: { anyOf: [{ type: "string" }, { type: "null" }] },
};
const adoptionTransferStatusOpenApi = { type: "object", additionalProperties: false, required: ["accountId", "sessionId", "guestUserId", "state", "expectedGeneration", "generation", "targetGeneration", "snapshotVersion", "recordCount", "chunkCount", "snapshotFingerprint", "previewFingerprint", "operationId", "decisionFingerprint", "applyCursor", "applyTotal", "accountRevision", "failureCode"], properties: adoptionTransferStatusBaseProperties };

const OPENAPI_DOCUMENT_RAW = {
  openapi: "3.1.0",
  info: { title: "Patternly Backend API", version: "1.0.0" },
  servers: [{ url: "/" }],
  security: [{ bearerAuth: [] }],
  paths: {
    "/health": { "x-patternly-security-profile": "public", "x-patternly-consumer-scope": "diagnostic", get: { security: [], responses: { "200": { description: "Process is alive" } } } },
    "/ready": { "x-patternly-security-profile": "public", "x-patternly-consumer-scope": "diagnostic", get: { security: [], responses: { "200": { description: "Dependencies are ready" }, "503": { description: "Dependency unavailable" } } } },
    "/openapi.json": { "x-patternly-security-profile": "public", "x-patternly-consumer-scope": "diagnostic", get: { security: [], responses: { "200": { description: "OpenAPI document" } } } },
    "/v1/webhooks/revenuecat": { "x-patternly-security-profile": "webhook", "x-patternly-consumer-scope": "backend-only", post: { security: [], description: "Receive one authenticated, idempotent RevenueCat lifecycle event, bind an initial purchase to the active attempt, deliver its durable receipt, and update the canonical Premium projection.", parameters: [{ name: "Authorization", in: "header", required: true, schema: { type: "string", minLength: 1 } }], requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["event"], properties: { event: { type: "object", additionalProperties: true } } } } } }, responses: { "200": { description: "Event processed, ignored, or replayed" }, "400": { description: "Malformed event" }, "401": { description: "Webhook authorization failed" }, "503": { description: "Webhook or durable receipt delivery is unavailable; sender should retry" } } } },
    "/v1/account/registration": { "x-patternly-security-profile": "app_check_verify_only_bearer", "x-patternly-consumer-scope": "mobile", post: { description: "Atomically register the verified identity and immutable Terms acceptance plus Privacy Policy acknowledgement. Replays for an existing account never alter legal evidence.", responses: { "200": { description: "Identity already has a Patternly account; no legal evidence changed" }, "201": { description: "Account and registration evidence created atomically" }, "400": { description: "Invalid registration evidence" }, "401": { description: "Authentication failed or an active deletion tombstone blocks registration" } } } },
    "/v1/account/session/exchange": { "x-patternly-security-profile": "app_check_verify_only_bearer", "x-patternly-consumer-scope": "mobile", post: { description: "Exchange a recently authenticated Firebase identity for a custom token pinned to the active account's authorization generation.", requestBody: { required: false, content: { "application/json": { schema: { "$ref": "#/components/schemas/EmptyRequest" } } } }, responses: { "200": { description: "Generation-pinned Firebase custom token issued" }, "400": { description: "Invalid request" }, "401": { description: "Account is deleted or Firebase authentication is not newer than its rotation barrier" }, "404": { description: "Verified identity has no Patternly account" } } } },
    "/v1/me": { "x-patternly-security-profile": "app_check_bearer", "x-patternly-consumer-scope": "backend-only", get: { responses: { "200": { description: "Canonical account identity" }, "401": { description: "Authentication required, account deleted, or authorization generation claim missing, malformed, or stale", "x-patternly-error-codes": ["authentication_required", "account_deleted", "authorization_generation_required", "authorization_generation_invalid", "authorization_generation_stale"] }, "404": { description: "Verified identity has no Patternly account" } } } },
    "/v1/bootstrap": { "x-patternly-security-profile": "app_check_bearer", "x-patternly-consumer-scope": "mobile", get: { description: "Start-up aggregate of GET /v1/me, GET /v1/entitlements, the first conditional GET /v1/progress page (pageSize=100, conditional=1) and GET /v1/tracks, read concurrently for the authenticated account. Each selected component is {status, body}: exactly the HTTP status and JSON body its standalone route returns for the same request, so one failing component (e.g. entitlements 503) never fails the others. include selects components (comma-separated, default all; absent components are not read). progressKnownSnapshot or progressKnownScope+progressKnownRevision behave like knownSnapshot / knownScope+knownRevision on GET /v1/progress and may yield {unchanged:true}. A progress body with nextPageToken!=null is continued with GET /v1/progress?pageSize=100&conditional=1&pageToken=. Server-Timing reports per-component and total server time. Clients fall back to the standalone routes on 404.", parameters: [{ name: "include", in: "query", required: false, schema: { type: "string", pattern: "^(me|entitlements|progress|tracks)(,(me|entitlements|progress|tracks)){0,3}$" } }, { name: "progressKnownSnapshot", in: "query", required: false, schema: { type: "string", pattern: "^[a-f0-9]{64}$" } }, { name: "progressKnownScope", in: "query", required: false, schema: { type: "string", pattern: "^[a-f0-9]{64}$" } }, { name: "progressKnownRevision", in: "query", required: false, schema: { type: "integer", minimum: 0 } }], responses: { "200": { description: "Per-component start-up state", headers: { "Cache-Control": { schema: { type: "string", const: "private, no-store" } }, "Server-Timing": { schema: { type: "string" } } } }, "400": { description: "Unknown, repeated or malformed query parameter, or a progress condition without the progress component", "x-patternly-error-codes": ["invalid_request"] }, "401": { description: "App Check or authentication required, account deleted, or authorization generation claim missing, malformed, or stale", "x-patternly-error-codes": ["app_check_required", "app_check_invalid", "authentication_required", "account_deleted", "authorization_generation_required", "authorization_generation_invalid", "authorization_generation_stale"] } } } },
    "/v1/legal-acceptances": { "x-patternly-security-profile": "app_check_bearer", "x-patternly-consumer-scope": "mobile", post: { description: "Record an immutable, versioned Terms and minimum-age acceptance for the authenticated account.", responses: { "201": { description: "Acceptance recorded" }, "400": { description: "Invalid acceptance" }, "401": { description: "Authentication or authorization generation claim is invalid", "x-patternly-error-codes": ["authentication_required", "account_deleted", "authorization_generation_required", "authorization_generation_invalid", "authorization_generation_stale"] }, "409": { description: "Account authorization generation changed after request authentication", "x-patternly-error-codes": ["authorization_generation_conflict"] } } } },
    "/v1/purchase-confirmations": { "x-patternly-security-profile": "app_check_bearer", "x-patternly-consumer-scope": "mobile", post: { description: "Record the immutable pre-contract offer and express immediate-start request before opening the selected store checkout.", responses: { "201": { description: "Confirmation recorded" }, "503": { description: "RevenueCat purchase namespace is not configured" }, "400": { description: "Invalid confirmation" }, "401": { description: "Authentication or authorization generation claim is invalid", "x-patternly-error-codes": ["authentication_required", "account_deleted", "authorization_generation_required", "authorization_generation_invalid", "authorization_generation_stale"] }, "409": { description: "Legal acceptance, purchase attempt, or account authorization generation conflict", "x-patternly-error-codes": ["legal_acceptance_required", "purchase_attempt_active", "purchase_confirmation_conflict", "purchase_product_invalid", "identity_reconciliation_required", "authorization_generation_conflict"] } } } },
    "/v1/purchase-attempts/{attemptId}": {"x-patternly-security-profile": "app_check_bearer", "x-patternly-consumer-scope": "mobile", "get": {"description": "Read durable purchase status or apply an exact, fenced purchase command. SDK data never grants access; operator bind requires verified exact original-operation/provider evidence.", "responses": {"200": {"description": "Durable purchase result"}, "400": {"description": "Invalid request"}, "401": {"description": "Authentication required"}, "404": {"description": "Purchase unavailable"}, "409": {"description": "Purchase state or revision conflict"}, "503": {"description": "Purchase or delivery unavailable"}}}, "post": {"description": "Read durable purchase status or apply an exact, fenced purchase command. SDK data never grants access; operator bind requires verified exact original-operation/provider evidence.", "responses": {"200": {"description": "Durable purchase result"}, "400": {"description": "Invalid request"}, "401": {"description": "Authentication required"}, "404": {"description": "Purchase unavailable"}, "409": {"description": "Purchase state or revision conflict"}, "503": {"description": "Purchase or delivery unavailable"}}}},
    "/v1/purchase-cases": {"x-patternly-security-profile": "app_check_bearer", "x-patternly-consumer-scope": "mobile", "get": {"description": "Read durable purchase status or apply an exact, fenced purchase command. SDK data never grants access; operator bind requires verified exact original-operation/provider evidence.", "responses": {"200": {"description": "Durable purchase result"}, "400": {"description": "Invalid request"}, "401": {"description": "Authentication required"}, "404": {"description": "Purchase unavailable"}, "409": {"description": "Purchase state or revision conflict"}, "503": {"description": "Purchase or delivery unavailable"}}}},
    "/v1/operator/purchase-cases/{transactionKey}": {"x-patternly-security-profile": "operator", "x-patternly-consumer-scope": "backend-only", "get": {"description": "Read durable purchase status or apply an exact, fenced purchase command. SDK data never grants access; operator bind requires verified exact original-operation/provider evidence.", "responses": {"200": {"description": "Durable purchase result"}, "400": {"description": "Invalid request"}, "401": {"description": "Authentication required"}, "404": {"description": "Purchase unavailable"}, "409": {"description": "Purchase state or revision conflict"}, "503": {"description": "Purchase or delivery unavailable"}}}, "patch": {"description": "Read durable purchase status or apply an exact, fenced purchase command. SDK data never grants access; operator bind requires verified exact original-operation/provider evidence.", "responses": {"200": {"description": "Durable purchase result"}, "400": {"description": "Invalid request"}, "401": {"description": "Authentication required"}, "404": {"description": "Purchase unavailable"}, "409": {"description": "Purchase state or revision conflict"}, "503": {"description": "Purchase or delivery unavailable"}}}},
    "/v1/operator/purchase-cases/{transactionKey}/receipt-reconciliation": {
      "x-patternly-security-profile": "operator", "x-patternly-consumer-scope": "backend-only",
      post: { description: "Preview (default, zero writes) or atomically record a trusted operator's exact-attempt SMTP acceptance attestation. Requires purchase_receipts:reconcile. Does not contact the provider, prove inbox delivery, claim or resend mail.",
        responses: { "200": { description: "Preview, reconciled, exact replay or already sent" }, "400": { description: "Invalid strict request" }, "401": { description: "Operator purpose authorization required" }, "409": { description: "Scope, authority, identity, state, attestation, operation or snapshot conflict" }, "503": { description: "Operator or configured receipt reconciliation unavailable" } } },
    },
    "/v1/entitlements": { "x-patternly-security-profile": "app_check_bearer", "x-patternly-consumer-scope": "mobile", get: { responses: { "200": { description: "Fresh RevenueCat entitlement for the authenticated account" }, "503": { description: "RevenueCat read unavailable" } } } },
    "/v1/progress": { "x-patternly-security-profile": "app_check_bearer", "x-patternly-consumer-scope": "mobile", get: { parameters: [{ name: "pageSize", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 100, default: 100 } }, { name: "pageToken", in: "query", required: false, schema: { type: "string", minLength: 1 } }, { name: "conditional", in: "query", required: false, schema: { type: "string", enum: ["1"] } }, { name: "knownSnapshot", in: "query", required: false, schema: { type: "string", pattern: "^[a-f0-9]{64}$" } }, { name: "knownScope", in: "query", required: false, schema: { type: "string", pattern: "^[a-f0-9]{64}$" } }, { name: "knownRevision", in: "query", required: false, schema: { type: "integer", minimum: 0 } }], responses: { "200": { description: "Bounded progress page; omitted pageSize defaults to 100. Full pages include generation and nextPageToken. conditional=1 opts into snapshotToken and snapshotScope; knownSnapshot is first-page only and requires conditional=1. Alternatively first-page knownScope+knownRevision revalidates a complete snapshot composed from fresh same-scope ACKs; it cannot be combined with knownSnapshot/pageToken. Matching authenticated snapshots return {accountRevision,generation,snapshotToken,snapshotScope,unchanged:true} after authorization and metadata readback. Full-sweep tokens must match on every page. Page tokens are opaque and valid only for one account revision and generation." }, "400": { description: "Invalid pagination request or token" }, "409": { description: "Progress generation, account revision, or persisted content identity conflict" } } } },
    "/v1/account-data/export": { "x-patternly-security-profile": "app_check_bearer", "x-patternly-consumer-scope": "mobile", get: { description: "Download a bounded JSON account-data export after recent reauthentication and a final authorization-generation check. The response is an attachment and is never persisted as a payload.", responses: { "200": { description: "JSON account-data attachment", headers: { "Cache-Control": { schema: { type: "string", const: "private, no-store" } }, "Content-Disposition": { schema: { type: "string" } } }, content: { "application/json": { schema: { "$ref": "#/components/schemas/AccountDataExport" } } } }, "401": { description: "Authentication, recent reauthentication, or active account required", "x-patternly-error-codes": ["account_deleted", "authorization_generation_required", "authorization_generation_invalid", "recent_reauthentication_required"], headers: { "Cache-Control": { schema: { type: "string", const: "private, no-store" } } } }, "409": { description: "Account authorization generation changed before export completion", "x-patternly-error-codes": ["authorization_generation_conflict"], content: { "application/json": { schema: { "$ref": "#/components/schemas/ErrorEnvelope" } } } }, "413": { description: "Serialized export exceeds the configured maximum" }, "429": { description: "Per-account export rate limit exceeded", headers: { "Retry-After": { schema: { type: "integer", minimum: 1 } } } } } } },
    "/v1/privacy-requests": { "x-patternly-security-profile": "app_check_bearer", "x-patternly-consumer-scope": "mobile", post: { description: "Create one authenticated privacy-right case", requestBody: { required: true, content: { "application/json": { schema: { "$ref": "#/components/schemas/CreateAccountPrivacyRequest" } } } }, responses: { "201": { description: "Privacy request created" }, "401": { description: "Authentication, recent reauthentication, or active account required", "x-patternly-error-codes": ["account_deleted", "authorization_generation_required", "authorization_generation_invalid", "authorization_generation_stale"] }, "409": { description: "Account authorization generation changed before the request was created", "x-patternly-error-codes": ["authorization_generation_conflict"] } } }, get: { description: "List minimal metadata for the authenticated subject's own privacy requests", responses: { "200": { description: "Privacy request list" } } } },
    "/v1/privacy-requests/{requestId}": { "x-patternly-security-profile": "app_check_bearer", "x-patternly-consumer-scope": "mobile", get: { description: "Read one own privacy response after recent reauthentication", parameters: [{ "$ref": "#/components/parameters/PrivacyRequestId" }], responses: { "200": { description: "Privacy response" }, "401": { description: "Recent reauthentication or active account required", "x-patternly-error-codes": ["account_deleted", "authorization_generation_required", "authorization_generation_invalid", "authorization_generation_stale"] }, "404": { description: "Request unavailable" }, "409": { description: "Account authorization generation changed before privacy detail was returned", "x-patternly-error-codes": ["authorization_generation_conflict"] } } } },
    "/v1/guest/privacy-requests": { "x-patternly-security-profile": "app_check_only", "x-patternly-consumer-scope": "mobile", post: { description: "Record an idempotent guest privacy request. Email delivery is unconfirmed and sender outcomes are not disclosed.", requestBody: { required: true, content: { "application/json": { schema: { "$ref": "#/components/schemas/CreateGuestPrivacyRequest" } } } }, responses: { "202": { description: "Request pending verification" }, "401": { description: "App Check required" }, "409": { description: "Idempotency key reused with different payload" }, "429": { description: "Rate limited" } } } },
    "/v1/guest/privacy-requests/verify": { "x-patternly-security-profile": "app_check_only", "x-patternly-consumer-scope": "mobile", post: { description: "Exchange a one-use email code for a short request-scoped session", requestBody: { required: true, content: { "application/json": { schema: { "$ref": "#/components/schemas/GuestPrivacyCode" } } } }, responses: { "200": { description: "Short guest privacy session" }, "404": { description: "Uniform unavailable response" }, "429": { description: "Rate limited" } } } },
    "/v1/guest/privacy-requests/{requestId}/resend": { "x-patternly-security-profile": "app_check_only", "x-patternly-consumer-scope": "mobile", post: { description: "Non-enumerating request to send a fresh in-app email code; delivery outcome is not disclosed.", parameters: [{ "$ref": "#/components/parameters/PrivacyRequestId" }], requestBody: { required: true, content: { "application/json": { schema: { "$ref": "#/components/schemas/GuestPrivacyResend" } } } }, responses: { "202": { description: "Verification pending, regardless of whether the request ID or email matches" }, "429": { description: "Rate limited" } } } },
    "/v1/guest/privacy-requests/{requestId}/response": { "x-patternly-security-profile": "app_check_only", "x-patternly-consumer-scope": "mobile", post: { description: "Read a guest privacy response with a short request-scoped session", parameters: [{ "$ref": "#/components/parameters/PrivacyRequestId" }], requestBody: { required: true, content: { "application/json": { schema: { "$ref": "#/components/schemas/PublicPrivacySession" } } } }, responses: { "200": { description: "Privacy response" }, "404": { description: "Uniform unavailable response" } } } },
    "/v1/legal-requests": { "x-patternly-security-profile": "app_check_bearer", "x-patternly-consumer-scope": "mobile", post: { description: "Create an authenticated consumer complaint, withdrawal, non-personal data recovery request, or suspension appeal and email a durable receipt.", responses: { "201": { description: "Consumer case received" }, "401": { description: "Authentication required or account unavailable", "x-patternly-error-codes": ["authentication_required", "account_deleted", "authorization_generation_required", "authorization_generation_invalid", "authorization_generation_stale"] }, "409": { description: "Account authorization changed during case creation", "x-patternly-error-codes": ["authorization_generation_conflict"] }, "503": { description: "Email delivery unavailable" } } }, get: { description: "List the authenticated account's consumer cases.", responses: { "200": { description: "Consumer case list" } } } },
    "/v1/legal-requests/{requestId}": { "x-patternly-security-profile": "app_check_bearer", "x-patternly-consumer-scope": "mobile", get: { description: "Read one consumer case owned by the authenticated account.", responses: { "200": { description: "Consumer case" }, "404": { description: "Case unavailable" } } } },
    "/v1/public/legal-requests": { "x-patternly-security-profile": "app_check_optional_bearer", "x-patternly-consumer-scope": "mobile", post: { security: [{ appCheckAuth: [] }], description: "Create a guest consumer case with App Check, bounded rate limiting, and a durable email receipt.", parameters: [{ "$ref": "#/components/parameters/FirebaseAppCheck" }], responses: { "201": { description: "Consumer case received" }, "401": { description: "Valid App Check required or authenticated account unavailable", "x-patternly-error-codes": ["app_check_required", "app_check_invalid", "authentication_required", "account_deleted", "authorization_generation_required", "authorization_generation_invalid", "authorization_generation_stale"] }, "409": { description: "Account authorization changed during case creation", "x-patternly-error-codes": ["authorization_generation_conflict"] }, "429": { description: "Rate limited" }, "503": { description: "Email delivery unavailable" } } } },
    "/v1/progress/sync": { "x-patternly-security-profile": "app_check_bearer", "x-patternly-consumer-scope": "mobile", post: { parameters: [{ name: "x-patternly-progress-cache", in: "header", required: false, schema: { type: "string", enum: ["1"] } }, { name: "x-patternly-progress-state", in: "header", required: false, schema: { type: "string", enum: ["1"] } }], requestBody: { required: true, content: { "application/json": { schema: { "$ref": "#/components/schemas/SyncRequest" } } } }, responses: { "200": { description: "Applied or duplicate mutations. Header x-patternly-progress-cache:1 requests ephemeral snapshotScope only for fresh successful writes, derived in the same transaction. Stored receipt replay and duplicates provide no promotion proof; durable receipts remain unchanged. Header x-patternly-progress-state:1 additionally requests progressState: the first progress page (pageSize 100) read after the commit, identical to GET /v1/progress?pageSize=100&conditional=1; its accountRevision may be newer than the ACK. progressState is best effort and omitted when that read fails; clients then fall back to GET /v1/progress. Without the header the response is unchanged." }, "400": { description: "Invalid sync request, fingerprint, or track bundle" }, "401": { description: "Account is inactive", "x-patternly-error-codes": ["account_deleted"] }, "409": { description: "Sync rejected without acknowledging mutations. Conflicts use ErrorEnvelope; account_revision_conflict includes currentAccountRevision. Record payloads are omitted: resolution requires fresh GET /v1/progress.", "x-patternly-error-codes": ["version_conflict", "account_revision_conflict", "content_identity_schema_conflict", "mutation_id_reuse", "authorization_generation_conflict", "progress_generation_conflict"] }, "413": { description: "Canonical UTF-8 sync envelope exceeds 512 KiB" } } } },
    "/v1/account-data/adoption/preview": { "x-patternly-security-profile": "app_check_bearer", "x-patternly-consumer-scope": "mobile", post: { description: "Preview local account-data adoption without binding or writing learning records", requestBody: { required: true, content: { "application/json": { schema: { "$ref": "#/components/schemas/GuestMergeSnapshot" } } } }, responses: { "200": { description: "Deterministic adoption preview" }, "400": { description: "Invalid snapshot" } } } },
    "/v1/account-data/adoption/confirm": { "x-patternly-security-profile": "app_check_bearer", "x-patternly-consumer-scope": "mobile", post: { description: "Execute an exact confirmed adoption preview idempotently", requestBody: { required: true, content: { "application/json": { schema: { "$ref": "#/components/schemas/AdoptionConfirmationRequest" } } } }, responses: { "200": { description: "Adoption executed or replayed idempotently" }, "401": { description: "Account is inactive", "x-patternly-error-codes": ["account_deleted"] }, "409": { description: "Preview, resolution, active-session, idempotency, or authorization generation conflict", "x-patternly-error-codes": ["authorization_generation_conflict"] } } } },
    "/v1/account-data/adoption/transfer/start": { "x-patternly-security-profile": "bearer", "x-patternly-consumer-scope": "backend-only", post: { description: "Start an authenticated, resumable account-data transfer session", requestBody: { required: true, content: { "application/json": { schema: { "$ref": "#/components/schemas/AdoptionTransferStart" } } } }, responses: { "200": { description: "Transfer session created or replayed idempotently" }, "400": { description: "Invalid transfer start" }, "401": { description: "Authentication required or account inactive", "x-patternly-error-codes": ["account_deleted", "authorization_generation_required", "authorization_generation_invalid", "authorization_generation_stale"] }, "409": { description: "Authorization-generation, transfer-generation, or idempotency conflict" } } } },
    "/v1/account-data/adoption/transfer/{sessionId}/upload": { "x-patternly-security-profile": "bearer", "x-patternly-consumer-scope": "backend-only", post: { description: "Upload one bounded transfer chunk; records and chunk metadata are stored separately", parameters: [{ "$ref": "#/components/parameters/AdoptionTransferSessionId" }], requestBody: { required: true, content: { "application/json": { schema: { "$ref": "#/components/schemas/AdoptionTransferUpload" } } } }, responses: { "200": { description: "Chunk accepted or replayed" }, "400": { description: "Invalid record, chunk, or fingerprint" }, "401": { description: "Authentication rejected or account inactive", "x-patternly-error-codes": ["account_deleted", "authorization_generation_required", "authorization_generation_invalid", "authorization_generation_stale"] }, "404": { description: "Transfer unavailable" }, "409": { description: "Authorization-generation, duplicate, state, or idempotency conflict" }, "413": { description: "Canonical envelope or record limit exceeded" } } } },
    "/v1/account-data/adoption/transfer/{sessionId}/seal": { "x-patternly-security-profile": "bearer", "x-patternly-consumer-scope": "backend-only", post: { description: "Seal a complete account-data transfer by canonical digest", parameters: [{ "$ref": "#/components/parameters/AdoptionTransferSessionId" }], requestBody: { required: true, content: { "application/json": { schema: { "$ref": "#/components/schemas/AdoptionTransferSeal" } } } }, responses: { "200": { description: "Transfer sealed or replayed" }, "400": { description: "Invalid seal" }, "401": { description: "Authentication rejected or account inactive", "x-patternly-error-codes": ["account_deleted", "authorization_generation_required", "authorization_generation_invalid", "authorization_generation_stale"] }, "404": { description: "Transfer unavailable" }, "409": { description: "Authorization-generation, incomplete, stale, or mismatched seal conflict" } } } },
    "/v1/account-data/adoption/transfer/{sessionId}/preview": { "x-patternly-security-profile": "bearer", "x-patternly-consumer-scope": "backend-only", post: { description: "Build a resumable deterministic account-data preview using the merge semantics", parameters: [{ "$ref": "#/components/parameters/AdoptionTransferSessionId" }], requestBody: { required: true, content: { "application/json": { schema: { "$ref": "#/components/schemas/AdoptionTransferPreview" } } } }, responses: { "200": { description: "Preview ready" }, "400": { description: "Invalid or unsupported merge" }, "401": { description: "Account authorization is no longer active" }, "404": { description: "Transfer unavailable" }, "409": { description: "Preview or generation conflict" } } } },
    "/v1/account-data/adoption/transfer/{sessionId}/confirm": { "x-patternly-security-profile": "bearer", "x-patternly-consumer-scope": "backend-only", post: { description: "Persist an immutable transfer decision fingerprint and exact conflict resolutions in authorization-fenced chunks", parameters: [{ "$ref": "#/components/parameters/AdoptionTransferSessionId" }], requestBody: { required: true, content: { "application/json": { schema: { "$ref": "#/components/schemas/AdoptionTransferConfirm" } } } }, responses: { "200": { description: "Decision recorded or replayed" }, "400": { description: "Invalid confirmation" }, "401": { description: "Authentication rejected or account inactive", "x-patternly-error-codes": ["account_deleted", "authorization_generation_required", "authorization_generation_invalid", "authorization_generation_stale"] }, "404": { description: "Transfer unavailable" }, "409": { description: "Authorization-generation, preview, decision, device, or resolution conflict", "x-patternly-error-codes": ["authorization_generation_conflict"] } } } },
    "/v1/account-data/adoption/transfer/{sessionId}/apply": { "x-patternly-security-profile": "bearer", "x-patternly-consumer-scope": "backend-only", post: { description: "Materialize confirmed adoption in authorization-fenced transactions. Each target chunk and its cursor commit together; the active generation changes only after every chunk completes.", parameters: [{ "$ref": "#/components/parameters/AdoptionTransferSessionId" }], requestBody: { required: true, content: { "application/json": { schema: { "$ref": "#/components/schemas/AdoptionTransferApply" } } } }, responses: { "200": { description: "Applied or resumed atomically" }, "400": { description: "Invalid apply request" }, "401": { description: "Authentication rejected or account inactive", "x-patternly-error-codes": ["account_deleted", "authorization_generation_required", "authorization_generation_invalid", "authorization_generation_stale"] }, "404": { description: "Transfer unavailable" }, "409": { description: "Authorization, source generation, cursor, lease, or decision conflict", "x-patternly-error-codes": ["authorization_generation_conflict"] }, "413": { description: "A transfer record exceeds the safe transaction budget" } } } },
    "/v1/account-data/adoption/transfer/{sessionId}/status": { "x-patternly-security-profile": "bearer", "x-patternly-consumer-scope": "backend-only", get: { description: "Read bounded resumable account-data transfer status", parameters: [{ "$ref": "#/components/parameters/AdoptionTransferSessionId" }, { name: "deviceId", in: "query", required: true, schema: { type: "string", format: "uuid" } }], responses: { "200": { description: "Transfer status", content: { "application/json": { schema: { "$ref": "#/components/schemas/AdoptionTransferStatus" } } } }, "400": { description: "Invalid or mismatched device" }, "401": { description: "Authentication rejected or account inactive", "x-patternly-error-codes": ["account_deleted", "authorization_generation_required", "authorization_generation_invalid", "authorization_generation_stale"] }, "404": { description: "Transfer unavailable" } } } },
    "/v1/account/session/revoke": { "x-patternly-security-profile": "app_check_bearer", "x-patternly-consumer-scope": "mobile", post: { description: "Revoke current and stale Firebase sessions through the active account security-operation slot, then issue a replacement custom token for the same Firebase subject and authorization generation. The operation ID is idempotent and bound to the presented authorization generation.", requestBody: { required: true, content: { "application/json": { schema: { "$ref": "#/components/schemas/OperationRequest" } } } }, responses: { "200": { description: "Sessions revoked and replacement session issued" }, "401": { description: "Account is inactive or authorization generation is missing, invalid, or stale", "x-patternly-error-codes": ["app_check_required", "app_check_invalid", "authentication_required", "account_deleted", "authorization_generation_required", "authorization_generation_invalid", "authorization_generation_stale"] }, "409": { description: "Authorization generation changed or another security operation owns the account slot", "x-patternly-error-codes": ["authorization_generation_conflict", "session_revocation_operation_conflict", "session_revocation_in_progress", "session_revocation_operation_expired", "session_revocation_operation_invalid", "security_operation_conflict"] }, "503": { description: "Revocation or replacement-session issuance pending; account remains bound", "x-patternly-error-codes": ["app_check_not_configured", "firestore_not_ready", "authentication_not_configured", "session_revocation_pending", "session_reissue_failed", "session_revocation_identity_unavailable"] } } } },
    "/v1/account/deletion": { "x-patternly-security-profile": "app_check_bearer", "x-patternly-consumer-scope": "mobile", post: { description: "Delete the authenticated account after recent reauthentication and return a verified proof", requestBody: { required: true, content: { "application/json": { schema: { "$ref": "#/components/schemas/AccountDeletionRequest" } } } }, responses: { "200": { description: "Remote deletion and proof complete" }, "401": { description: "Account is inactive or authorization generation is missing, invalid, or stale", "x-patternly-error-codes": ["app_check_required", "app_check_invalid", "authentication_required", "account_deleted", "authorization_generation_required", "authorization_generation_invalid", "authorization_generation_stale", "recent_reauthentication_required"] }, "409": { description: "Authorization generation changed or another account security operation owns deletion", "x-patternly-error-codes": ["authorization_generation_conflict", "security_operation_conflict", "account_deletion_conflict", "account_deletion_in_progress"] }, "503": { description: "Remote deletion pending; retry through the bound public operation status", "x-patternly-error-codes": ["remote_deletion_pending"] } } } },
    "/v1/public/deletion-proofs/{proofId}": { "x-patternly-security-profile": "app_check_only", "x-patternly-consumer-scope": "mobile", get: { security: [], description: "Read an opaque server deletion proof", parameters: [{ name: "proofId", in: "path", required: true, schema: { type: "string" } }], responses: { "200": { description: "Deletion proof" }, "404": { description: "Proof unavailable" } } } },
    "/v1/web/account/deletion": { "x-patternly-security-profile": "bearer", "x-patternly-consumer-scope": "web", post: { description: "Delete the signed-in account from the public website after a recent Firebase sign-in; no App Check and no authorization-generation claim. Unavailable until PUBLIC_WEB_ORIGIN is configured", requestBody: { required: true, content: { "application/json": { schema: { "$ref": "#/components/schemas/AccountDeletionRequest" } } } }, responses: { "200": { description: "Remote deletion and proof complete" }, "401": { description: "Sign-in is missing, too old, older than the last session revocation, or the account is already deleted", "x-patternly-error-codes": ["authentication_required", "account_deleted", "recent_reauthentication_required"] }, "404": { description: "Website access is not configured or the sign-in has no Patternly account", "x-patternly-error-codes": ["web_unavailable", "account_not_found"] }, "409": { description: "Authorization generation changed or another account security operation owns deletion", "x-patternly-error-codes": ["authorization_generation_conflict", "security_operation_conflict", "account_deletion_conflict", "account_deletion_in_progress"] }, "503": { description: "Remote deletion pending; retry through the website status route", "x-patternly-error-codes": ["remote_deletion_pending"] } } } },
    "/v1/web/account/deletion/status": { "x-patternly-security-profile": "public", "x-patternly-consumer-scope": "web", post: { security: [], description: "Resume a website deletion after its Firebase account has been removed, using the operation-bound secret", requestBody: { required: true, content: { "application/json": { schema: { "$ref": "#/components/schemas/PublicDeletionStatus" } } } }, responses: { "200": { description: "Deletion operation status" }, "404": { description: "Operation unavailable or website access is not configured", "x-patternly-error-codes": ["not_found", "web_unavailable"] } } } },
    "/v1/public/deletion-operations/status": { "x-patternly-security-profile": "app_check_only", "x-patternly-consumer-scope": "mobile", post: { security: [], description: "Resume an in-app deletion after its Firebase account has been removed, using the operation-bound secret", requestBody: { required: true, content: { "application/json": { schema: { "$ref": "#/components/schemas/PublicDeletionStatus" } } } }, responses: { "200": { description: "Deletion operation status" }, "404": { description: "Operation unavailable" } } } },
    "/v1/tracks": { "x-patternly-security-profile": "app_check_bearer", "x-patternly-consumer-scope": "mobile", get: { responses: { "200": { description: "Account track access" } } } },
    "/v1/content/versions": { "x-patternly-security-profile": "app_check_bearer", "x-patternly-consumer-scope": "mobile", get: { responses: { "200": { description: "Current immutable content metadata" } } } },
    "/v1/content/packages/{trackId}/{nodeId}": { "x-patternly-security-profile": "app_check_bearer", "x-patternly-consumer-scope": "mobile", get: { description: "Authorize a short-lived generation-bound GCS GET descriptor after fresh entitlement verification. No byte-stream fallback.", parameters: [{ name: "trackId", in: "path", required: true, schema: { type: "string", pattern: "^[a-z0-9][a-z0-9._-]{0,127}$" } }, { name: "nodeId", in: "path", required: true, schema: { type: "string", pattern: "^[a-z0-9][a-z0-9._-]{0,127}$" } }], responses: { "200": { description: "Download descriptor; signed URL expires within 60 seconds", headers: { "Cache-Control": { required: true, schema: { type: "string", const: "private, no-store" } } } }, "400": { description: "Invalid track or node identifier" }, "401": { description: "Authentication or App Check required" }, "403": { description: "Current entitlement required" }, "404": { description: "Unpublished package" }, "503": { description: "Entitlement reader, package, object or signer unavailable" } } } },
    "/v1/content/reports": { "x-patternly-security-profile": "app_check_optional_bearer", "x-patternly-consumer-scope": "mobile", post: { security: [{ appCheckAuth: [] }], description: "App Check is required. Account and contact linkage are stored only when explicitly requested; account linkage additionally requires an optional Firebase bearer token.", parameters: [{ "$ref": "#/components/parameters/FirebaseAppCheck" }], requestBody: { required: true, content: { "application/json": { schema: { "$ref": "#/components/schemas/CreateContentReport" } } } }, responses: { "201": { description: "Content report accepted" }, "200": { description: "Duplicate client submission" }, "400": { description: "Invalid report" }, "401": { description: "Valid App Check required, account unavailable, or account linkage authentication required", "x-patternly-error-codes": ["app_check_required", "app_check_invalid", "authentication_required", "account_deleted", "authorization_generation_required", "authorization_generation_invalid", "authorization_generation_stale"] }, "409": { description: "Account authorization changed during report creation", "x-patternly-error-codes": ["authorization_generation_conflict"] }, "429": { description: "Anonymous report rate limit exceeded" } } } },
    "/v1/admin/content-reports": { "x-patternly-security-profile": "admin", "x-patternly-consumer-scope": "mobile+web", get: { description: "Open, in-review, and resolved content reports for the configured administrator with a verified Firebase email.", responses: { "200": { description: "Content report triage queue" }, "401": { description: "Valid Firebase bearer token required" }, "403": { description: "Verified configured administrator required" } } } },
    "/v1/admin/privacy-requests": { "x-patternly-security-profile": "admin", "x-patternly-consumer-scope": "web", get: { description: "Minimal deadline-ordered privacy request queue for the verified configured administrator", responses: { "200": { description: "Privacy request queue" }, "403": { description: "Administrator required" } } } },
    "/v1/admin/privacy-requests/{requestId}": { "x-patternly-security-profile": "admin", "x-patternly-consumer-scope": "web", get: { description: "Read audited privacy request details", parameters: [{ "$ref": "#/components/parameters/PrivacyRequestId" }], responses: { "200": { description: "Privacy request details" }, "404": { description: "Request unavailable" } } }, patch: { description: "Apply one revision-guarded privacy request lifecycle action", parameters: [{ "$ref": "#/components/parameters/PrivacyRequestId" }], requestBody: { required: true, content: { "application/json": { schema: { "$ref": "#/components/schemas/PrivacyRequestAdminAction" } } } }, responses: { "200": { description: "Transition applied" }, "409": { description: "Revision or lifecycle conflict" }, "503": { description: "Response email unavailable" } } } },
    "/v1/admin/legal-requests": { "x-patternly-security-profile": "admin", "x-patternly-consumer-scope": "web", get: { description: "List the minimal consumer-case queue for the verified administrator.", responses: { "200": { description: "Consumer-case queue" }, "403": { description: "Administrator required" } } } },
    "/v1/admin/legal-requests/{requestId}": { "x-patternly-security-profile": "admin", "x-patternly-consumer-scope": "web", get: { description: "Read audited consumer-case details.", responses: { "200": { description: "Consumer-case details" }, "404": { description: "Case unavailable" } } }, patch: { description: "Apply a revision-guarded review, answer, closure, or legal-hold action.", responses: { "200": { description: "Action applied" }, "409": { description: "Revision or lifecycle conflict" }, "503": { description: "Answer delivery unavailable" } } } },
    "/v1/admin/security-incidents": { "x-patternly-security-profile": "admin", "x-patternly-consumer-scope": "web", post: { description: "Create a minimal encrypted security-incident register record; verified configured administrator only.", requestBody: { required: true, content: { "application/json": { schema: { "$ref": "#/components/schemas/SecurityIncidentCreate" } } } }, responses: { "201": { description: "Incident created", content: { "application/json": { schema: { "$ref": "#/components/schemas/SecurityIncidentResponse" } } } }, "403": { description: "Administrator required" } } }, get: { description: "List security incidents without sensitive details or recipient data.", responses: { "200": { description: "Incident queue", content: { "application/json": { schema: { "$ref": "#/components/schemas/SecurityIncidentListResponse" } } } }, "403": { description: "Administrator required" } } } },
    "/v1/admin/security-incidents/{incidentId}": { "x-patternly-security-profile": "admin", "x-patternly-consumer-scope": "web", get: { description: "Read audited encrypted incident details.", parameters: [{ "$ref": "#/components/parameters/SecurityIncidentId" }], responses: { "200": { description: "Incident details", content: { "application/json": { schema: { "$ref": "#/components/schemas/SecurityIncidentResponse" } } } }, "404": { description: "Incident unavailable" } } }, patch: { description: "Apply an explicit revision-guarded incident action. UODO submission is recorded manually; this API never sends reports to UODO.", parameters: [{ "$ref": "#/components/parameters/SecurityIncidentId" }], requestBody: { required: true, content: { "application/json": { schema: { "$ref": "#/components/schemas/SecurityIncidentAction" } } } }, responses: { "200": { description: "Incident action applied", content: { "application/json": { schema: { "$ref": "#/components/schemas/SecurityIncidentResponse" } } } }, "409": { description: "Revision or legal-lifecycle conflict" }, "503": { description: "Subject-notification email unavailable" } } } },
    "/v1/admin/security-incidents/{incidentId}/authority-exports/{version}": { "x-patternly-security-profile": "admin", "x-patternly-consumer-scope": "web", get: { description: "Read one exact encrypted, versioned UODO export and audit the read.", parameters: [{ "$ref": "#/components/parameters/SecurityIncidentId" }, { name: "version", in: "path", required: true, schema: { type: "integer", minimum: 1 } }], responses: { "200": { description: "Exact prepared export", content: { "application/json": { schema: { type: "object", additionalProperties: false, required: ["payload", "digest", "version"], properties: { payload: { type: "string", minLength: 1 }, digest: { type: "string", pattern: "^[A-Za-z0-9_-]{43}$" }, version: { type: "integer", minimum: 1 } } } } } }, "404": { description: "Export unavailable" } } } },
    "/v1/admin/overview": { "x-patternly-security-profile": "admin", "x-patternly-consumer-scope": "web", get: { description: "Bounded operational metrics from Firestore and question-bank availability from the configured checksum-verified immutable content release.", responses: { "200": { description: "Published-content, usage, and report statistics" }, "401": { description: "Valid Firebase bearer token required" }, "403": { description: "Verified configured administrator required" } } } },
    "/v1/admin/program-plan": { "x-patternly-security-profile": "admin", "x-patternly-consumer-scope": "web", get: { description: "Read the published work-plan document shown in the admin panel. Stored as one validated JSON document; publishing is an operator script against the emulator only.", responses: { "200": { description: "Published work plan" }, "401": { description: "Valid Firebase bearer token required" }, "403": { description: "Verified configured administrator required" }, "503": { description: "No valid work plan is published" } } } },
    "/v1/admin/questions": { "x-patternly-security-profile": "admin", "x-patternly-consumer-scope": "web", get: { description: "Paginated inspection of checksum-verified, locally configured published artifacts. The endpoint never dereferences package URIs.", parameters: [{ name: "trackId", in: "query", required: false, schema: { type: "string" } }, { name: "q", in: "query", required: false, schema: { type: "string", maxLength: 160 } }, { name: "page", in: "query", required: false, schema: { type: "integer", minimum: 1 } }, { name: "pageSize", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 100 } }], responses: { "200": { description: "Question page from verified published artifacts" }, "400": { description: "Invalid query parameters" }, "503": { description: "Question package inspection is not configured" }, "401": { description: "Valid Firebase bearer token required" }, "403": { description: "Verified configured administrator required" } } } },
    "/v1/admin/content-reports/{clientSubmissionId}": { "x-patternly-security-profile": "admin", "x-patternly-consumer-scope": "mobile+web", patch: { description: "Advance one report through the server-owned triage state machine; a verified Firebase token for the configured administrator is required.", parameters: [{ name: "clientSubmissionId", in: "path", required: true, schema: { type: "string", format: "uuid" } }], requestBody: { required: true, content: { "application/json": { schema: { "$ref": "#/components/schemas/TransitionContentReport" } } } }, responses: { "200": { description: "Status transition applied or repeated idempotently" }, "400": { description: "Invalid status transition request" }, "401": { description: "Valid Firebase bearer token required" }, "403": { description: "Verified configured administrator required" }, "404": { description: "Report not found" }, "409": { description: "Status transition is not allowed" } } } },
    "/v1/web/analytics/page-views": { "x-patternly-security-profile": "public", "x-patternly-consumer-scope": "web", post: { security: [], description: "Count one anonymous page view of the public website in the daily totals. No identifier, address or referrer is accepted or stored. Unavailable until PUBLIC_WEB_ORIGIN is configured", requestBody: { required: true, content: { "application/json": { schema: { "$ref": "#/components/schemas/WebPageView" } } } }, responses: { "202": { description: "Page view counted" }, "400": { description: "Invalid page view", "x-patternly-error-codes": ["invalid_request"] }, "403": { description: "Request does not come from the public website", "x-patternly-error-codes": ["origin_not_allowed"] }, "404": { description: "Website access is not configured", "x-patternly-error-codes": ["web_unavailable"] }, "429": { description: "Too many page views in this minute", "x-patternly-error-codes": ["page_view_rate_limited"] } } } },
    "/v1/web/analytics/demo-answers": { "x-patternly-security-profile": "public", "x-patternly-consumer-scope": "web", post: { security: [], description: "Count one checked answer to the practice question on the public website in the daily totals. No identifier, chosen answer or result is accepted or stored. Unavailable until PUBLIC_WEB_ORIGIN is configured", requestBody: { required: true, content: { "application/json": { schema: { "$ref": "#/components/schemas/EmptyRequest" } } } }, responses: { "202": { description: "Checked answer counted" }, "400": { description: "Invalid request", "x-patternly-error-codes": ["invalid_request"] }, "403": { description: "Request does not come from the public website", "x-patternly-error-codes": ["origin_not_allowed"] }, "404": { description: "Website access is not configured", "x-patternly-error-codes": ["web_unavailable"] }, "429": { description: "Too many counted requests in this minute", "x-patternly-error-codes": ["page_view_rate_limited"] } } } },
    "/v1/operator/web-analytics": { "x-patternly-security-profile": "operator", "x-patternly-consumer-scope": "backend-only", get: { description: "Daily website totals for the last UTC days, ending with the unfinished current day, with the same number of preceding days for comparison. A visit is a page view that did not come from another Patternly page.", parameters: [{ name: "days", in: "query", required: true, schema: { type: "string", enum: ["7", "28", "90"] } }], responses: { "200": { description: "Website totals" }, "400": { description: "Invalid range", "x-patternly-error-codes": ["invalid_request"] }, "401": { description: "Operator token is invalid or lacks this action" }, "503": { description: "Operator access is not configured" } } } },
    "/v1/app/analytics/counts": { "x-patternly-security-profile": "app_check_only", "x-patternly-consumer-scope": "mobile", post: { security: [], description: "Add one to a daily total of mobile app use, sent only after the person agreed in the app. No account, device identifier, answer or result is accepted or stored", requestBody: { required: true, content: { "application/json": { schema: { "$ref": "#/components/schemas/AppCount" } } } }, responses: { "202": { description: "Counted" }, "400": { description: "Invalid count", "x-patternly-error-codes": ["invalid_request"] }, "401": { description: "App Check token is missing or invalid" }, "429": { description: "Too many counts in this minute", "x-patternly-error-codes": ["app_count_rate_limited"] } } } },
    "/v1/operator/app-analytics": { "x-patternly-security-profile": "operator", "x-patternly-consumer-scope": "backend-only", get: { description: "Daily mobile app totals for the last UTC days, ending with the unfinished current day, with the same number of preceding days for comparison. Active devices are counted once per day, so a device used on three days counts three times.", parameters: [{ name: "days", in: "query", required: true, schema: { type: "string", enum: ["7", "28", "90"] } }], responses: { "200": { description: "App totals" }, "400": { description: "Invalid range", "x-patternly-error-codes": ["invalid_request"] }, "401": { description: "Operator token is invalid or lacks this action" }, "503": { description: "Operator access is not configured" } } } },
    "/v1/operator/content-reports": { "x-patternly-security-profile": "operator", "x-patternly-consumer-scope": "backend-only", get: { description: "List a bounded, pseudonymously audited operator projection of content reports. The response is capped at 100 and reports whether more items remain.", responses: { "200": { description: "Bounded content report queue" }, "401": { description: "Operator token is invalid or lacks this action" }, "503": { description: "Operator access is not configured" } } } },
    "/v1/operator/content-reports/{clientSubmissionId}": { "x-patternly-security-profile": "operator", "x-patternly-consumer-scope": "backend-only", get: { description: "Read one pseudonymously audited detail projection with report description and safe client context; account and contact identifiers are omitted.", parameters: [{ name: "clientSubmissionId", in: "path", required: true, schema: { type: "string", format: "uuid" } }], responses: { "200": { description: "Content report detail projection" }, "404": { description: "Report unavailable" }, "401": { description: "Operator token is invalid or lacks this action" }, "503": { description: "Operator access is not configured" } } }, patch: { description: "Apply one status transition with an atomic expected-status check.", parameters: [{ name: "clientSubmissionId", in: "path", required: true, schema: { type: "string", format: "uuid" } }], requestBody: { required: true, content: { "application/json": { schema: { "$ref": "#/components/schemas/OperatorContentReportTransition" } } } }, responses: { "200": { description: "Minimal transition result" }, "400": { description: "Invalid request" }, "404": { description: "Report unavailable" }, "409": { description: "Stale status or unavailable transition" }, "401": { description: "Operator token is invalid or lacks this action" }, "503": { description: "Operator access is not configured" } } } },
    "/v1/operator/privacy-requests": { "x-patternly-security-profile": "operator", "x-patternly-consumer-scope": "backend-only", get: { description: "List a bounded, pseudonymously audited privacy-request projection. The response is capped at 100 and reports whether more items remain.", responses: { "200": { description: "Bounded privacy queue" }, "401": { description: "Operator token is invalid or lacks this action" }, "503": { description: "Operator access is not configured" } } } },
    "/v1/operator/privacy-requests/{requestId}": { "x-patternly-security-profile": "operator", "x-patternly-consumer-scope": "backend-only", get: { description: "Read an audited allowlisted privacy-request detail projection. It includes the request narrative and operational metadata, but no response body, session token, or encryption material.", parameters: [{ "$ref": "#/components/parameters/PrivacyRequestId" }], responses: { "200": { description: "Privacy request detail projection" }, "404": { description: "Request unavailable" }, "401": { description: "Operator token is invalid or lacks this action" }, "503": { description: "Operator access is not configured" } } }, patch: { description: "Apply a strict allowlisted privacy action. Public SMTP delivery and extension-notice actions are unavailable.", parameters: [{ "$ref": "#/components/parameters/PrivacyRequestId" }], requestBody: { required: true, content: { "application/json": { schema: { "$ref": "#/components/schemas/OperatorPrivacyRequestAction" } } } }, responses: { "200": { description: "Minimal action result" }, "400": { description: "Invalid request" }, "404": { description: "Request unavailable" }, "409": { description: "Revision, lifecycle, or action availability conflict" }, "401": { description: "Operator token is invalid or lacks this action" }, "503": { description: "Operator access is not configured" } } } },
    "/v1/operator/legal-requests": { "x-patternly-security-profile": "operator", "x-patternly-consumer-scope": "backend-only", get: { description: "List a bounded, pseudonymously audited legal-request projection. The response is capped at 100 and reports whether more items remain.", responses: { "200": { description: "Bounded legal queue" }, "401": { description: "Operator token is invalid or lacks this action" }, "503": { description: "Operator access is not configured" } } } },
    "/v1/operator/legal-requests/{requestId}": { "x-patternly-security-profile": "operator", "x-patternly-consumer-scope": "backend-only", get: { description: "Read an audited allowlisted legal-request detail projection including narrative and transaction reference, but not email or response content.", parameters: [{ "$ref": "#/components/parameters/LegalRequestId" }], responses: { "200": { description: "Legal request detail projection" }, "404": { description: "Request unavailable" }, "401": { description: "Operator token is invalid or lacks this action" }, "503": { description: "Operator access is not configured" } } }, patch: { description: "Apply a strict allowlisted revision-guarded legal action. Email answers are unavailable.", parameters: [{ "$ref": "#/components/parameters/LegalRequestId" }], requestBody: { required: true, content: { "application/json": { schema: { "$ref": "#/components/schemas/OperatorLegalRequestAction" } } } }, responses: { "200": { description: "Minimal action result" }, "400": { description: "Invalid request" }, "404": { description: "Request unavailable" }, "409": { description: "Revision, lifecycle, or action availability conflict" }, "401": { description: "Operator token is invalid or lacks this action" }, "503": { description: "Operator access is not configured" } } } },
    "/v1/operator/security-incidents": { "x-patternly-security-profile": "operator", "x-patternly-consumer-scope": "backend-only", get: { description: "List a bounded, pseudonymously audited security-incident projection. The response is capped at 100 and reports whether more items remain.", responses: { "200": { description: "Bounded security incident queue" }, "401": { description: "Operator token is invalid or lacks this action" }, "503": { description: "Operator access is not configured" } } } },
    "/v1/operator/security-incidents/{incidentId}": { "x-patternly-security-profile": "operator", "x-patternly-consumer-scope": "backend-only", put: { description: "Create or replay one security incident under a caller-supplied stable incident ID. Both initial creation and replay return 200.", parameters: [{ "$ref": "#/components/parameters/SecurityIncidentId" }], requestBody: { required: true, content: { "application/json": { schema: { "$ref": "#/components/schemas/SecurityIncidentCreate" } } } }, responses: { "200": { description: "Created or replayed minimal incident projection" }, "400": { description: "Invalid request" }, "409": { description: "Incident ID was already used with different content" }, "401": { description: "Operator token is invalid or lacks this action" }, "503": { description: "Operator access is not configured" } } }, get: { description: "Read an audited allowlisted incident detail projection containing the current assessment and pseudonymous decision and delivery history, without recipient email addresses or raw audit snapshots.", parameters: [{ "$ref": "#/components/parameters/SecurityIncidentId" }], responses: { "200": { description: "Security incident detail projection" }, "404": { description: "Incident unavailable" }, "401": { description: "Operator token is invalid or lacks this action" }, "503": { description: "Operator access is not configured" } } }, patch: { description: "Apply a strict allowlisted revision-guarded incident action. Notification delivery uses its durable delivery state and requires explicit reconciliation for unknown outcomes.", parameters: [{ "$ref": "#/components/parameters/SecurityIncidentId" }], requestBody: { required: true, content: { "application/json": { schema: { "$ref": "#/components/schemas/SecurityIncidentAction" } } } }, responses: { "200": { description: "Minimal action result" }, "400": { description: "Invalid request" }, "404": { description: "Incident unavailable" }, "409": { description: "Revision, lifecycle, or action availability conflict" }, "401": { description: "Operator token is invalid or lacks this action" }, "503": { description: "Operator access is not configured" } } } },
    "/v1/operator/security-incidents/{incidentId}/authority-exports/{version}": { "x-patternly-security-profile": "operator", "x-patternly-consumer-scope": "backend-only", get: { description: "Read one exact versioned authority export and audit the read.", parameters: [{ "$ref": "#/components/parameters/SecurityIncidentId" }, { name: "version", in: "path", required: true, schema: { type: "integer", minimum: 1 } }], responses: { "200": { description: "Exact authority export" }, "404": { description: "Export unavailable" }, "401": { description: "Operator token is invalid or lacks this action" }, "503": { description: "Operator access is not configured" } } } },
  },
  components: {
    securitySchemes: { bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "Firebase ID token" }, appCheckAuth: { type: "apiKey", in: "header", name: "X-Firebase-AppCheck" } },
    parameters: { FirebaseAppCheck: { name: "X-Firebase-AppCheck", in: "header", required: true, schema: { type: "string", minLength: 1 } }, PrivacyRequestId: { name: "requestId", in: "path", required: true, schema: { type: "string", pattern: "^pr_[0-9a-f-]{36}$" } }, SecurityIncidentId: { name: "incidentId", in: "path", required: true, schema: { type: "string", pattern: "^si_[0-9a-f-]{36}$" } }, AdoptionTransferSessionId: { name: "sessionId", in: "path", required: true, schema: { type: "string", pattern: "^[A-Za-z0-9._:-]{1,128}$" } } },
    schemas: {
      SecurityIncidentCreate: { type: "object", additionalProperties: false, required: ["title", "details", "detectedAt", "categories", "dataSubjectCount", "recordCount", "specialData", "confidentialityImpact", "integrityImpact", "availabilityImpact", "consequences", "likelihood", "severity", "containment", "remediation", "prevention", "postmortem"], properties: { title: { type: "string", minLength: 1, maxLength: 200 }, details: { type: "string", minLength: 1, maxLength: 50000 }, detectedAt: { type: "string", format: "date-time" }, occurredAt: { type: "string", format: "date-time" }, containedAt: { type: "string", format: "date-time" }, categories: { type: "string" }, dataSubjectCount: { type: "string" }, recordCount: { type: "string" }, specialData: { type: "boolean" }, confidentialityImpact: { type: "string" }, integrityImpact: { type: "string" }, availabilityImpact: { type: "string" }, consequences: { type: "string" }, likelihood: { type: "string" }, severity: { type: "string" }, containment: { type: "string" }, remediation: { type: "string" }, prevention: { type: "string" }, postmortem: { type: "string" } } },
      SecurityIncidentAction: { oneOf: SECURITY_INCIDENT_ACTION_SCHEMAS },
      SecurityIncidentAssessment: { type: "object", additionalProperties: false, required: ["details", "detectedAt", "categories", "dataSubjectCount", "recordCount", "specialData", "confidentialityImpact", "integrityImpact", "availabilityImpact", "consequences", "likelihood", "severity", "containment", "remediation", "prevention", "postmortem"], properties: { details: { type: "string" }, detectedAt: { type: "string", format: "date-time" }, occurredAt: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] }, containedAt: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] }, categories: { type: "string" }, dataSubjectCount: { type: "string" }, recordCount: { type: "string" }, specialData: { type: "boolean" }, confidentialityImpact: { type: "string" }, integrityImpact: { type: "string" }, availabilityImpact: { type: "string" }, consequences: { type: "string" }, likelihood: { type: "string" }, severity: { type: "string" }, containment: { type: "string" }, remediation: { type: "string" }, prevention: { type: "string" }, postmortem: { type: "string" } } },
      SecurityIncidentListItem: { type: "object", additionalProperties: false, required: ["incidentId", "classification", "authorityDecision", "authorityDeliveryStatus", "subjectDecision", "subjectNotificationStatus", "awarenessAt", "authorityDeadlineAt", "closedAt", "revision", "legalHold", "legalHoldReviewBy", "nextAction"], properties: { incidentId: { type: "string" }, classification: { enum: ["triage", "breach_confirmed", "not_a_breach"] }, authorityDecision: { enum: ["undecided", "required", "not_required"] }, authorityDeliveryStatus: { enum: ["not_started", "submitted", "supplemented"] }, subjectDecision: { enum: ["undecided", "required", "not_required"] }, subjectNotificationStatus: { enum: ["not_started", "prepared", "pending", "sent", "failed", "unknown"] }, awarenessAt: { anyOf: [{ type: "string" }, { type: "null" }] }, authorityDeadlineAt: { anyOf: [{ type: "string" }, { type: "null" }] }, closedAt: { anyOf: [{ type: "string" }, { type: "null" }] }, revision: { type: "integer", minimum: 0 }, legalHold: { type: "boolean" }, legalHoldReviewBy: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] }, nextAction: { enum: ["acknowledge_awareness", "classify", "decide_authority", "prepare_authority_export", "record_authority_submission", "decide_subject", "prepare_subject_notification", "resolve_subject_notification_unknown", "send_subject_notification", "close", "none"] } } },
      SecurityIncidentAuditSnapshot: { type: "object", additionalProperties: false, properties: { classification: { enum: ["triage", "breach_confirmed", "not_a_breach"] }, authorityDecision: { enum: ["undecided", "required", "not_required"] }, authorityDeliveryStatus: { enum: ["not_started", "submitted", "supplemented"] }, subjectDecision: { enum: ["undecided", "required", "not_required"] }, subjectNotificationStatus: { enum: ["not_started", "prepared", "pending", "sent", "failed", "unknown"] } } },
      SecurityIncidentAuditEntry: { type: "object", additionalProperties: false, required: ["event", "actorPseudonym", "at", "revision", "assessmentVersion", "snapshot"], properties: { event: { type: "string" }, actorPseudonym: { type: "string" }, at: { type: "string" }, revision: { anyOf: [{ type: "integer" }, { type: "null" }] }, assessmentVersion: { anyOf: [{ type: "integer" }, { type: "null" }] }, snapshot: { anyOf: [{ "$ref": "#/components/schemas/SecurityIncidentAuditSnapshot" }, { type: "null" }] } } },
      SecurityIncidentPreparedRecipient: { type: "object", additionalProperties: false, required: ["recipientPseudonym", "snapshotVersion"], properties: { recipientPseudonym: { type: "string" }, snapshotVersion: { type: "integer", minimum: 1 } } },
      SecurityIncidentDelivery: { type: "object", additionalProperties: false, required: ["recipientPseudonym", "snapshotVersion", "status", "deliveryId"], properties: { recipientPseudonym: { type: "string" }, snapshotVersion: { type: "integer", minimum: 1 }, status: { enum: ["pending", "sent", "failed", "unknown", "superseded"] }, deliveryId: { type: "string", format: "uuid" } } },
      SecurityIncidentDetails: { type: "object", additionalProperties: false, required: ["incidentId", "classification", "authorityDecision", "authorityDeliveryStatus", "subjectDecision", "subjectNotificationStatus", "awarenessAt", "authorityDeadlineAt", "closedAt", "revision", "legalHold", "legalHoldReviewBy", "nextAction", "title", "details", "assessment", "createdAt", "updatedAt", "authorityExportVersion", "assessmentVersion", "authorityReason", "subjectReason", "authoritySubmissionReference", "preparedRecipients", "auditHistory", "subjectNotifications"], properties: { incidentId: { type: "string" }, classification: { enum: ["triage", "breach_confirmed", "not_a_breach"] }, authorityDecision: { enum: ["undecided", "required", "not_required"] }, authorityDeliveryStatus: { enum: ["not_started", "submitted", "supplemented"] }, subjectDecision: { enum: ["undecided", "required", "not_required"] }, subjectNotificationStatus: { enum: ["not_started", "prepared", "pending", "sent", "failed", "unknown"] }, awarenessAt: { anyOf: [{ type: "string" }, { type: "null" }] }, authorityDeadlineAt: { anyOf: [{ type: "string" }, { type: "null" }] }, closedAt: { anyOf: [{ type: "string" }, { type: "null" }] }, revision: { type: "integer", minimum: 0 }, legalHold: { type: "boolean" }, legalHoldReviewBy: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] }, nextAction: { enum: ["acknowledge_awareness", "classify", "decide_authority", "prepare_authority_export", "record_authority_submission", "decide_subject", "prepare_subject_notification", "resolve_subject_notification_unknown", "send_subject_notification", "close", "none"] }, title: { type: "string" }, details: { type: "string" }, assessment: { "$ref": "#/components/schemas/SecurityIncidentAssessment" }, createdAt: { type: "string", format: "date-time" }, updatedAt: { type: "string", format: "date-time" }, authorityExportVersion: { anyOf: [{ type: "integer" }, { type: "null" }] }, assessmentVersion: { type: "integer", minimum: 1 }, authorityReason: { anyOf: [{ type: "string" }, { type: "null" }] }, subjectReason: { anyOf: [{ type: "string" }, { type: "null" }] }, authoritySubmissionReference: { anyOf: [{ type: "string" }, { type: "null" }] }, preparedRecipients: { type: "array", items: { "$ref": "#/components/schemas/SecurityIncidentPreparedRecipient" } }, auditHistory: { type: "array", items: { "$ref": "#/components/schemas/SecurityIncidentAuditEntry" } }, subjectNotifications: { type: "array", items: { "$ref": "#/components/schemas/SecurityIncidentDelivery" } } } },
      SecurityIncidentResponse: { type: "object", additionalProperties: false, required: ["incident"], properties: { incident: { "$ref": "#/components/schemas/SecurityIncidentDetails" } } },
      SecurityIncidentListResponse: { type: "object", additionalProperties: false, required: ["incidents"], properties: { incidents: { type: "array", items: { "$ref": "#/components/schemas/SecurityIncidentListItem" } } } },
      ProgressMutation: {
        oneOf: allProgressMutationVariants.map(([recordType, kind]) => progressMutationVariant(recordType, kind)),
      },
      SyncRequest: {
        type: "object",
        additionalProperties: false,
        required: ["canonicalVersion", "expectedAccountRevision", "deviceId", "sessionId", "batchId", "highWatermark", "mutations"],
        properties: {
          canonicalVersion: { type: "string", const: "canonical-json-v1" },
          expectedAccountRevision: { type: "integer", minimum: 0 },
          deviceId: { type: "string", format: "uuid" },
          sessionId: { type: "string", minLength: 1, maxLength: 128 },
          batchId: { type: "string", minLength: 1, maxLength: 128 },
          highWatermark: { type: "integer", minimum: 0 },
          mutations: { type: "array", minItems: 1, maxItems: 100, items: { "$ref": "#/components/schemas/ProgressMutation" } },
        },
      },
      GuestMergeSnapshot: {
        type: "object",
        additionalProperties: false,
        required: ["guestSnapshotVersion", "guestUserId", "records", "activeSession", "pendingJournal"],
        properties: {
          guestSnapshotVersion: { type: "integer", minimum: 0 },
          guestUserId: { type: "string", format: "uuid" },
          records: { type: "array", maxItems: 1000, items: { "$ref": "#/components/schemas/GuestMergeRecord" } },
          activeSession: { type: "boolean" },
          pendingJournal: { type: "boolean" },
        },
      },
      GuestMergeRecord: {
        type: "object",
        additionalProperties: false,
        required: ["fingerprint", "recordId", "recordType", "state", "trackId", "version"],
        properties: {
          fingerprint: { type: "string", pattern: "^[a-f0-9]{64}$" },
          recordId: { type: "string", minLength: 1 },
          recordType: { type: "string", enum: ["active_track", "training_session_summary", "training_session_result", "training_attempt", "review_queue_entry", "goal", "learning_plan"] },
          state: { type: "object", additionalProperties: true },
          trackId: { type: "string", minLength: 1 },
          version: { type: "integer", minimum: 0 },
        },
      },
      AdoptionConfirmationRequest: {
        type: "object",
        additionalProperties: false,
        required: ["deviceId", "snapshot", "confirmation"],
        properties: {
          deviceId: { type: "string", format: "uuid" },
          snapshot: { "$ref": "#/components/schemas/GuestMergeSnapshot" },
          confirmation: {
            type: "object",
            additionalProperties: false,
            required: ["operationId", "previewFingerprint", "resolutions", "groupChoices"],
            properties: {
              operationId: { type: "string", format: "uuid" },
              previewFingerprint: { type: "string", pattern: "^[a-f0-9]{64}$" },
              resolutions: adoptionTransferResolutionItems,
              groupChoices: adoptionTransferGroupChoiceItems,
            },
          },
        },
      },
      AdoptionTransferStart: adoptionTransferStartOpenApi,
      AdoptionTransferRecord: adoptionTransferRecordOpenApi,
      AdoptionTransferChunk: {
        type: "object",
        additionalProperties: false,
        required: ["chunkId", "index", "recordKeys", "fingerprint", "bytes"],
        properties: {
          chunkId: { type: "string", minLength: 1, maxLength: 128 },
          index: { type: "integer", minimum: 0 },
          recordKeys: { type: "array", maxItems: 450, items: { type: "string", minLength: 1 } },
          fingerprint: { type: "string", pattern: "^[a-f0-9]{64}$" },
          bytes: { type: "integer", minimum: 0, maximum: 524288 },
        },
      },
      AdoptionTransferUpload: adoptionTransferUploadOpenApi,
      AdoptionTransferSeal: adoptionTransferSealOpenApi,
      AdoptionTransferPreview: adoptionTransferPreviewOpenApi,
      AdoptionTransferConfirm: adoptionTransferConfirmOpenApi,
      AdoptionTransferApply: adoptionTransferApplyOpenApi,
      AdoptionTransferStatus: adoptionTransferStatusOpenApi,
      EmptyRequest: { type: "object", additionalProperties: false },
      OperationRequest: { type: "object", additionalProperties: false, required: ["operationId"], properties: { operationId: { type: "string", format: "uuid" } } },
      CreateAccountPrivacyRequest: { type: "object", additionalProperties: false, required: ["right"], properties: { right: { "$ref": "#/components/schemas/PrivacyRight" }, narrative: { type: "string", minLength: 1, maxLength: 2000 } } },
      CreateGuestPrivacyRequest: { type: "object", additionalProperties: false, required: ["clientRequestId", "email", "right"], properties: { clientRequestId: { type: "string", format: "uuid" }, email: { type: "string", format: "email", maxLength: 320 }, right: { "$ref": "#/components/schemas/PrivacyRight" }, narrative: { type: "string", minLength: 1, maxLength: 2000 }, reportSubmissionIds: { type: "array", maxItems: 10, items: { type: "string", format: "uuid" } } } },
      GuestPrivacyResend: { type: "object", additionalProperties: false, required: ["email"], properties: { email: { type: "string", format: "email", maxLength: 320 } } },
      GuestPrivacyCode: { type: "object", additionalProperties: false, required: ["code"], properties: { code: { type: "string", pattern: "^pr_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.[A-Za-z0-9_-]{43}$" } } },
      PrivacyRight: { type: "string", enum: ["access", "rectification", "erasure", "restriction", "objection", "portability", "consent_withdrawal"] },
      PublicPrivacySession: { type: "object", additionalProperties: false, required: ["sessionToken"], properties: { sessionToken: { type: "string", minLength: 32, maxLength: 512 } } },
      WebPageView: { type: "object", additionalProperties: false, required: ["page", "channel"], properties: { page: { type: "string", minLength: 1, maxLength: 200 }, channel: { enum: [...WEB_ANALYTICS_CHANNELS, null], description: "Null when the visitor came from another Patternly page" } } },
      AppCount: { oneOf: [
        { type: "object", additionalProperties: false, required: ["event"], properties: { event: { enum: [...APP_COUNTS] } } },
        { type: "object", additionalProperties: false, required: ["event", "trackId", "modeId"], properties: { event: { enum: [...APP_SESSION_COUNTS] }, trackId: { type: "string", minLength: 1, maxLength: 100 }, modeId: { type: "string", minLength: 1, maxLength: 100 } } },
      ] },
      PublicDeletionStatus: { type: "object", additionalProperties: false, required: ["operationId", "operationSecret"], properties: { operationId: { type: "string", format: "uuid" }, operationSecret: { type: "string", pattern: "^[a-f0-9]{64}$" } } },
      PrivacyRequestAdminAction: { oneOf: [
        { type: "object", additionalProperties: false, required: ["action", "reason", "expectedRevision"], properties: { action: { const: "require_verification" }, reason: { type: "string", minLength: 1, maxLength: 2000 }, expectedRevision: { type: "integer", minimum: 0 } } },
        { type: "object", additionalProperties: false, required: ["action", "reason", "expectedRevision"], properties: { action: { const: "verify_subject" }, reason: { type: "string", minLength: 1, maxLength: 2000 }, expectedRevision: { type: "integer", minimum: 0 } } },
        { type: "object", additionalProperties: false, required: ["action", "expectedRevision"], properties: { action: { const: "start_review" }, expectedRevision: { type: "integer", minimum: 0 } } },
        { type: "object", additionalProperties: false, required: ["action", "expectedRevision"], properties: { action: { const: "execute_export" }, expectedRevision: { type: "integer", minimum: 0 } } },
        { type: "object", additionalProperties: false, required: ["action", "reason", "noticeLocale", "expectedRevision"], properties: { action: { const: "extend" }, reason: { type: "string", minLength: 1, maxLength: 2000 }, noticeLocale: { type: "string", enum: ["pl", "en"] }, expectedRevision: { type: "integer", minimum: 0 } } },
        { type: "object", additionalProperties: false, required: ["action", "expectedRevision"], properties: { action: { const: "retry_extension_notice" }, expectedRevision: { type: "integer", minimum: 0 } } },
        { type: "object", additionalProperties: false, required: ["action", "reason", "nextReviewAt", "expectedRevision"], properties: { action: { const: "record_review" }, reason: { type: "string", minLength: 1, maxLength: 2000 }, nextReviewAt: { type: "string", format: "date-time" }, expectedRevision: { type: "integer", minimum: 0 } } },
        { type: "object", additionalProperties: false, required: ["action", "outcome", "response", "reason", "complaintInformationIncluded", "executionEvidence", "expectedRevision"], properties: { action: { const: "prepare_response" }, outcome: { type: "string", enum: ["fulfilled", "partially_fulfilled", "refused"] }, response: { type: "string", minLength: 1, maxLength: 250000 }, reason: { type: "string", minLength: 1, maxLength: 2000 }, complaintInformationIncluded: { const: true }, executionEvidence: { type: "string", minLength: 1, maxLength: 512 }, expectedRevision: { type: "integer", minimum: 0 } } },
        { type: "object", additionalProperties: false, required: ["action", "expectedRevision"], properties: { action: { const: "deliver" }, expectedRevision: { type: "integer", minimum: 0 } } },
        { type: "object", additionalProperties: false, required: ["action", "expectedRevision"], properties: { action: { const: "close" }, expectedRevision: { type: "integer", minimum: 0 } } },
        { type: "object", additionalProperties: false, required: ["action", "reason", "expectedRevision"], properties: { action: { const: "close_unverified" }, reason: { type: "string", minLength: 1, maxLength: 2000 }, expectedRevision: { type: "integer", minimum: 0 } } },
      ] },
      AccountDataExport: {
        type: "object",
        additionalProperties: false,
        required: ["schemaVersion", "exportId", "exportedAt", "scope", "article15Information", "portable", "accountContext", "manifest"],
        properties: {
          schemaVersion: { type: "string", const: "account-data-export-v1" },
          exportId: { type: "string", pattern: "^export_[A-Za-z0-9_-]{32}$" },
          exportedAt: { type: "string", format: "date-time" },
          scope: { type: "object", additionalProperties: false, required: ["portable", "accountContext"], properties: { portable: { type: "string", const: "user_data_and_activity" }, accountContext: { type: "string", const: "user_visible_account_context" } } },
          article15Information: { type: "object", additionalProperties: false, required: ["purposes", "dataCategories", "recipientCategories", "retentionCriteria", "dataSources", "internationalTransfers", "automatedDecisionMaking", "rightsAndComplaint"], properties: { purposes: { type: "array", items: { type: "string" } }, dataCategories: { type: "array", items: { type: "string" } }, recipientCategories: { type: "array", items: { type: "string" } }, retentionCriteria: { type: "array", items: { type: "string" } }, dataSources: { type: "array", items: { type: "string" } }, internationalTransfers: { type: "string" }, automatedDecisionMaking: { type: "string" }, rightsAndComplaint: { type: "string" } } },
          portable: {
            type: "object",
            additionalProperties: false,
            required: ["profile", "progress", "linkedContentReports"],
            properties: {
              profile: { type: "object", additionalProperties: false, required: ["createdAt", "identity"], properties: { createdAt: { type: "string", format: "date-time" }, identity: { type: "object", additionalProperties: false, required: ["provider", "email", "emailVerified"], properties: { provider: { type: "string" }, email: { anyOf: [{ type: "string", format: "email" }, { type: "null" }] }, emailVerified: { type: "boolean" } } } } },
              progress: { type: "array", items: { "$ref": "#/components/schemas/AccountDataExportProgress" } },
              linkedContentReports: { type: "array", items: { "$ref": "#/components/schemas/AccountDataExportContentReport" } },
            },
          },
          accountContext: {
            type: "object",
            additionalProperties: false,
            required: ["trackAccess", "entitlements", "devices", "syncMetadata", "exportHistory"],
            properties: {
              trackAccess: { type: "array", items: { type: "object", additionalProperties: true } },
              entitlements: { type: "array", items: { type: "object", additionalProperties: true } },
              devices: { type: "array", items: { type: "object", additionalProperties: true } },
              syncMetadata: { type: "object", additionalProperties: true },
              exportHistory: { type: "array", items: { type: "object", additionalProperties: true } },
            },
          },
          manifest: { type: "object", additionalProperties: false, required: ["included", "omitted"], properties: { included: { type: "array", items: { type: "string" } }, omitted: { type: "array", items: { type: "object", additionalProperties: false, required: ["category", "reason"], properties: { category: { type: "string" }, reason: { type: "string" } } } } } },
        },
      },
      AccountDataExportProgress: { type: "object", additionalProperties: false, required: ["kind", "recordType", "trackId", "targetId", "version", "fingerprint", "state", "lastMutationId", "updatedAt"], properties: { kind: { type: "string", enum: ["node", "item"] }, recordType: { type: "string" }, trackId: { type: "string" }, targetId: { type: "string" }, version: { type: "integer", minimum: 0 }, fingerprint: { type: "string" }, state: { type: "object", additionalProperties: true }, lastMutationId: { type: "string" }, updatedAt: { type: "string", format: "date-time" } } },
      AccountDataExportContentReport: { type: "object", additionalProperties: false, required: ["id", "clientSubmissionId", "trackId", "contentVersion", "itemId", "reason", "description", "context", "linkage", "status", "createdAt", "updatedAt"], properties: { id: { type: "string" }, clientSubmissionId: { type: "string" }, trackId: { type: "string" }, contentVersion: { type: "string" }, itemId: { type: "string" }, reason: { type: "string" }, description: { type: "string" }, context: { type: "object", additionalProperties: true }, linkage: { type: "string", enum: ["account", "account_and_contact"] }, status: { type: "string" }, createdAt: { type: "string", format: "date-time" }, updatedAt: { type: "string", format: "date-time" } } },
      CreateContentReport: {
        type: "object",
        additionalProperties: false,
        required: ["clientSubmissionId", "trackId", "contentVersion", "itemId", "reason", "description", "context"],
        properties: {
          clientSubmissionId: { type: "string", format: "uuid" },
          trackId: { type: "string", minLength: 1, maxLength: 256, pattern: "^[A-Za-z0-9._:/-]+$" },
          contentVersion: { type: "string", minLength: 1, maxLength: 128 },
          itemId: { type: "string", minLength: 1, maxLength: 256, pattern: "^[A-Za-z0-9._:/-]+$" },
          reason: { type: "string", enum: ["incorrect_answer", "unclear_explanation", "outdated_content", "technical_issue", "other"] },
          description: { type: "string", maxLength: 280, description: "Optional note. Blank input is stored as a neutral fixed description; obvious contact data, URLs, passwords and codes are rejected." },
          context: { "$ref": "#/components/schemas/ContentReportContext" },
          linkAccount: { type: "boolean", default: false, description: "Explicit opt-in to attach the authenticated Patternly account identifier." },
          contactEmail: { type: "string", format: "email", description: "Explicit opt-in contact address; never inferred from authentication." },
        },
      },
      ContentReportContext: {
        type: "object",
        additionalProperties: false,
        required: ["releasePackageId", "trackNode", "modeRoute", "locale", "appBuild", "platform", "occurredAt"],
        properties: {
          releasePackageId: { type: "string", minLength: 1, maxLength: 256, pattern: "^[A-Za-z0-9._:/-]+$" },
          trackNode: { anyOf: [{ type: "string", minLength: 1, maxLength: 128 }, { type: "null" }] },
          modeRoute: { type: "string", enum: ["practice_feedback_details", "answer_review"] },
          locale: { type: "string", enum: ["en", "pl"] },
          appBuild: { type: "string", minLength: 1, maxLength: 32 },
          platform: { type: "string", enum: ["ios", "android"] },
          occurredAt: { type: "string", format: "date-time" },
        },
      },
      TransitionContentReport: {
        type: "object",
        additionalProperties: false,
        required: ["status"],
        properties: { status: { type: "string", enum: ["open", "in_review", "resolved", "closed"] } },
      },
      OperatorContentReportTransition: {
        type: "object", additionalProperties: false, required: ["expectedStatus", "status"],
        properties: { expectedStatus: { type: "string", enum: ["open", "in_review", "resolved", "closed"] }, status: { type: "string", enum: ["open", "in_review", "resolved", "closed"] } },
      },
      OperatorContentReportItem: {
        type: "object", additionalProperties: false,
        required: ["clientSubmissionId", "trackId", "contentVersion", "itemId", "reason", "status", "createdAt", "updatedAt"],
        properties: { clientSubmissionId: { type: "string", format: "uuid" }, trackId: { type: "string" }, contentVersion: { type: "string" }, itemId: { type: "string" }, reason: { type: "string", enum: ["incorrect_answer", "unclear_explanation", "outdated_content", "technical_issue", "other"] }, status: { type: "string", enum: ["open", "in_review", "resolved", "closed"] }, createdAt: { type: "string", format: "date-time" }, updatedAt: { type: "string", format: "date-time" } },
      },
      OperatorContentReportDetail: {
        type: "object", additionalProperties: false,
        required: ["clientSubmissionId", "trackId", "contentVersion", "itemId", "reason", "description", "context", "linkage", "status", "createdAt", "updatedAt"],
        properties: { clientSubmissionId: { type: "string", format: "uuid" }, trackId: { type: "string" }, contentVersion: { type: "string" }, itemId: { type: "string" }, reason: { type: "string", enum: ["incorrect_answer", "unclear_explanation", "outdated_content", "technical_issue", "other"] }, description: { type: "string" }, context: { "$ref": "#/components/schemas/ContentReportContext" }, linkage: { type: "string", enum: ["unlinked", "account", "contact", "account_and_contact"] }, status: { type: "string", enum: ["open", "in_review", "resolved", "closed"] }, createdAt: { type: "string", format: "date-time" }, updatedAt: { type: "string", format: "date-time" } },
      },
      OperatorLegalRequestItem: {
        type: "object", additionalProperties: false,
        required: ["requestId", "kind", "status", "receivedAt", "responseDueAt", "answeredAt", "retentionUntil", "legalHold", "legalHoldReviewBy", "revision"],
        properties: { requestId: { type: "string", pattern: "^lr_[0-9a-f-]{36}$" }, kind: { type: "string", enum: ["complaint", "withdrawal", "data_recovery", "suspension_appeal"] }, status: { type: "string", enum: ["received", "in_review", "answered", "closed"] }, receivedAt: { type: "string", format: "date-time" }, responseDueAt: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] }, answeredAt: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] }, retentionUntil: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] }, legalHold: { type: "boolean" }, legalHoldReviewBy: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] }, revision: { type: "integer", minimum: 0 } },
      },
      OperatorLegalRequestDetail: {
        type: "object", additionalProperties: false,
        required: ["requestId", "kind", "status", "receivedAt", "responseDueAt", "answeredAt", "retentionUntil", "legalHold", "legalHoldReviewBy", "revision", "narrative", "transactionId"],
        properties: { requestId: { type: "string", pattern: "^lr_[0-9a-f-]{36}$" }, kind: { type: "string", enum: ["complaint", "withdrawal", "data_recovery", "suspension_appeal"] }, status: { type: "string", enum: ["received", "in_review", "answered", "closed"] }, receivedAt: { type: "string", format: "date-time" }, responseDueAt: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] }, answeredAt: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] }, retentionUntil: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] }, legalHold: { type: "boolean" }, legalHoldReviewBy: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] }, revision: { type: "integer", minimum: 0 }, narrative: { anyOf: [{ type: "string" }, { type: "null" }] }, transactionId: { anyOf: [{ type: "string" }, { type: "null" }] } },
      },
      OperatorPrivacyRequestAction: {
        allOf: [{ "$ref": "#/components/schemas/PrivacyRequestAdminAction" }, { not: { type: "object", properties: { action: { const: "retry_extension_notice" } } } }],
      },
      OperatorLegalRequestAction: {
        allOf: [{ "$ref": "#/components/schemas/LegalRequestAdminAction" }, { not: { type: "object", properties: { action: { const: "answer" } } } }],
      },
    },
  },
};

type OpenApiRecord = Record<string, unknown>;

const errorEnvelopeSchema = {
  type: "object",
  additionalProperties: false,
  required: ["error"],
  properties: {
    error: {
      type: "object",
      additionalProperties: false,
      required: ["code"],
      properties: {
        code: { type: "string", minLength: 1 },
        correlationId: { type: "string", format: "uuid" },
        issues: { type: "array", items: { type: "string" } },
        reason: { type: "string", minLength: 1 },
        currentAccountRevision: { type: "integer", minimum: 0 },
      },
    },
  },
} as const;

const jsonResponse = (description: string, schema: OpenApiRecord) => ({
  description,
  content: { "application/json": { schema } },
});

const ref = (name: string) => ({ "$ref": `#/components/schemas/${name}` });

const objectSchema = (properties: OpenApiRecord, required: readonly string[] = [], additionalProperties: boolean | OpenApiRecord = false) => ({
  type: "object",
  additionalProperties,
  ...(required.length === 0 ? {} : { required: [...required] }),
  properties,
});

/** Dynamic values are used only for user-authored progress/question state. */
const opaqueObjectSchema = objectSchema({}, [], true);
const progressRecordProperties = {
  kind: { type: "string", enum: ["node", "item"] },
  recordType: { type: "string", enum: ["active_track", "training_session_summary", "training_session_result", "training_attempt", "review_queue_entry", "goal", "learning_plan"] },
  trackId: { type: "string", minLength: 1 },
  targetId: { type: "string", minLength: 1 },
  version: { type: "integer", minimum: 0 },
  fingerprint: { type: "string", pattern: "^[a-f0-9]{64}$" },
  state: opaqueObjectSchema,
  lastMutationId: { type: "string", minLength: 16, maxLength: 128 },
  updatedAt: { type: "string", format: "date-time" },
};
const progressRecordSchema = objectSchema(progressRecordProperties, ["kind", "recordType", "trackId", "targetId", "version", "fingerprint", "state", "lastMutationId", "updatedAt"]);
const guestMergeRecordProperties = {
  fingerprint: { type: "string", pattern: "^[a-f0-9]{64}$" },
  recordId: { type: "string", minLength: 1 },
  recordType: { type: "string", enum: ["active_track", "training_session_summary", "training_session_result", "training_attempt", "review_queue_entry", "goal", "learning_plan"] },
  state: opaqueObjectSchema,
  trackId: { type: "string", minLength: 1 },
  version: { type: "integer", minimum: 0 },
};
const guestMergeRecordSchema = objectSchema(guestMergeRecordProperties, ["fingerprint", "recordId", "recordType", "state", "trackId", "version"]);
const guestMergeConflictSchema = objectSchema({
  accountVersion: { type: "integer", minimum: 0 },
  conflictId: { type: "string", minLength: 1 },
  guestVersion: { type: "integer", minimum: 0 },
  recordId: { type: "string", minLength: 1 },
  recordType: { type: "string", enum: ["active_track", "training_session_summary", "training_session_result", "training_attempt", "review_queue_entry", "goal", "learning_plan"] },
}, ["accountVersion", "conflictId", "guestVersion", "recordId", "recordType"]);
const adoptionPreviewProperties = {
  accountSnapshotVersion: { type: "integer", minimum: 0 },
  accountUserId: { type: "string", format: "uuid" },
  conflicts: { type: "array", maxItems: 1000, items: guestMergeConflictSchema },
  fingerprint: { type: "string", pattern: "^[a-f0-9]{64}$" },
  guestSnapshotVersion: { type: "integer", minimum: 0 },
  guestUserId: { type: "string", format: "uuid" },
  operationId: { type: "string", format: "uuid" },
  goalPlanConflictGroups: { type: "array", maxItems: 1000, items: objectSchema({
    groupId: { type: "string", pattern: "^track:.+" },
    trackId: { type: "string", minLength: 1 },
    localRecordIds: { type: "array", maxItems: 2, items: { type: "string" } },
    accountRecordIds: { type: "array", maxItems: 2, items: { type: "string" } },
  }, ["groupId", "trackId", "localRecordIds", "accountRecordIds"]) },
};
const adoptionPreviewSchema = objectSchema({ ...adoptionPreviewProperties }, ["accountSnapshotVersion", "accountUserId", "conflicts", "fingerprint", "guestSnapshotVersion", "guestUserId", "operationId", "goalPlanConflictGroups"]);
const adoptionPlanSchema = objectSchema({
  caseId: { type: "string", enum: ["emptyLocalEmptyRemote", "populatedLocalEmptyRemote", "emptyLocalPopulatedRemote", "populatedLocalPopulatedRemote", "divergentRecord", "blocked"] },
  localRecordCount: { type: "integer", minimum: 0 },
  remoteRecordCount: { type: "integer", minimum: 0 },
  uploadRecordIds: { type: "array", items: { type: "string" } },
  restoreRecordIds: { type: "array", items: { type: "string" } },
  deduplicatedRecordIds: { type: "array", items: { type: "string" } },
  conflictRecordIds: { type: "array", items: { type: "string" } },
  blockingReason: { anyOf: [{ type: "string", enum: ["active_session", "journal_recovery"] }, { type: "null" }] },
}, ["caseId", "localRecordCount", "remoteRecordCount", "uploadRecordIds", "restoreRecordIds", "deduplicatedRecordIds", "conflictRecordIds", "blockingReason"]);
const userProfileSchema = objectSchema({
  id: { type: "string", format: "uuid" },
  createdAt: { type: "string", format: "date-time" },
  acceptedTermsVersion: { anyOf: [{ type: "string" }, { type: "null" }] },
  identity: objectSchema({ provider: { type: "string", minLength: 1 }, subject: { type: "string", minLength: 1 }, email: { anyOf: [{ type: "string", format: "email" }, { type: "null" }] }, emailVerified: { type: "boolean" } }, ["provider", "subject", "email", "emailVerified"]),
}, ["id", "createdAt", "acceptedTermsVersion", "identity"]);
const entitlementSchema = objectSchema({
  accountId: { type: "string", minLength: 1 },
  entitlement: { type: "string", minLength: 1 },
  productId: { type: "string", minLength: 1 },
  state: { type: "string", enum: ["active", "grace", "hold", "expired", "refunded", "unavailable"] },
  source: { const: "revenuecat" },
  projectId: { type: "string", minLength: 1 },
  mapVersion: { type: "string", minLength: 1 },
  environment: { type: "string", enum: ["SANDBOX", "PRODUCTION"] },
  reason: { anyOf: [{ type: "string", enum: ["paused", "identity_conflict", "promotional"] }, { type: "null" }] },
  sources: { type: "array", items: objectSchema({
    platform: { type: "string", enum: ["ios", "android"] },
    store: { type: "string", enum: ["APP_STORE", "PLAY_STORE"] },
    appId: { type: "string", minLength: 1 },
    rcProductId: { type: "string", minLength: 1 },
    storeProductId: { type: "string", minLength: 1 },
    basePlanId: { anyOf: [{ type: "string", minLength: 1 }, { type: "null" }] },
    state: { type: "string", enum: ["active", "grace", "hold", "paused", "expired", "refunded"] },
    reason: { anyOf: [{ type: "string", enum: ["paused", "account_hold"] }, { type: "null" }] },
    managementURL: { anyOf: [{ type: "string", format: "uri" }, { type: "null" }] },
    providerExpiresAt: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] },
    providerGraceExpiresAt: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] },
  }, ["platform", "store", "appId", "rcProductId", "storeProductId", "basePlanId", "state", "reason", "managementURL", "providerExpiresAt", "providerGraceExpiresAt"]) },
  providerExpiresAt: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] },
  providerGraceExpiresAt: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] },
  providerObservedAt: { type: "string", format: "date-time" },
}, ["accountId", "entitlement", "productId", "state", "source", "projectId", "mapVersion", "environment", "reason", "sources", "providerExpiresAt", "providerGraceExpiresAt", "providerObservedAt"]);
const trackAccessSchema = objectSchema({ trackId: { type: "string", minLength: 1 }, source: { type: "string", minLength: 1 }, status: { type: "string", minLength: 1 }, updatedAt: { type: "string", format: "date-time" } }, ["trackId", "source", "status", "updatedAt"]);
const contentVersionSchema = objectSchema({ trackId: { type: "string", minLength: 1 }, version: { type: "string", minLength: 1 }, checksumSha256: { type: "string", pattern: "^[a-f0-9]{64}$" }, packageUri: { type: "string", minLength: 1 }, publishedAt: { type: "string", format: "date-time" } }, ["trackId", "version", "checksumSha256", "packageUri", "publishedAt"]);
const contentReportSchema = objectSchema({
  id: { type: "string", format: "uuid" },
  clientSubmissionId: { type: "string", format: "uuid" },
  trackId: { type: "string", minLength: 1, maxLength: 256 },
  contentVersion: { type: "string", minLength: 1, maxLength: 128 },
  itemId: { type: "string", minLength: 1, maxLength: 256 },
  reason: { type: "string", enum: ["incorrect_answer", "unclear_explanation", "outdated_content", "technical_issue", "other"] },
  description: { type: "string", maxLength: 280 },
  context: ref("ContentReportContext"),
  linkage: { type: "string", enum: ["unlinked", "account", "contact", "account_and_contact"] },
  status: { type: "string", enum: ["open", "in_review", "resolved", "closed"] },
  createdAt: { type: "string", format: "date-time" },
  updatedAt: { type: "string", format: "date-time" },
}, ["id", "clientSubmissionId", "trackId", "contentVersion", "itemId", "reason", "description", "context", "linkage", "status", "createdAt", "updatedAt"]);
const privacyRequestDetailsSchema = objectSchema({
  requestId: { type: "string", pattern: "^pr_[0-9a-f-]{36}$" },
  right: ref("PrivacyRight"),
  channel: { type: "string", enum: ["account", "public"] },
  status: { type: "string", enum: ["received", "identity_verification_required", "in_review", "response_ready", "fulfilled", "partially_fulfilled", "refused", "closed"] },
  outcome: { anyOf: [{ type: "string", enum: ["fulfilled", "partially_fulfilled", "refused"] }, { type: "null" }] },
  receivedAt: { type: "string", format: "date-time" },
  deadlineAt: { type: "string", format: "date-time" },
  deliveredAt: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] },
  extendedAt: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] },
  revision: { type: "integer", minimum: 0 },
  narrative: { anyOf: [{ type: "string" }, { type: "null" }] },
  reportSubmissionIds: { type: "array", items: { type: "string", format: "uuid" } },
  reason: { anyOf: [{ type: "string" }, { type: "null" }] },
  executionEvidence: { anyOf: [{ type: "string" }, { type: "null" }] },
  responseAvailableUntil: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] },
  subjectVerified: { type: "boolean" },
  extensionNoticeStatus: { anyOf: [{ type: "string", enum: ["available_in_app", "pending", "delivered", "failed"] }, { type: "null" }] },
}, ["requestId", "right", "channel", "status", "outcome", "receivedAt", "deadlineAt", "deliveredAt", "extendedAt", "revision", "narrative", "reportSubmissionIds", "reason", "executionEvidence", "responseAvailableUntil", "subjectVerified", "extensionNoticeStatus"]);
const adminOverviewSchema = objectSchema({
  observedAt: { type: "string", format: "date-time" },
  content: objectSchema({ publishedTracks: { type: "integer", minimum: 0 }, tracks: { type: "array", items: objectSchema({ trackId: { type: "string" }, version: { type: "string" }, questionCount: { type: "integer", minimum: 0 } }, ["trackId", "version", "questionCount"]) }, questionCount: { anyOf: [{ type: "integer", minimum: 0 }, { type: "null" }] } }, ["publishedTracks", "tracks", "questionCount"]),
  questionBank: { oneOf: [objectSchema({ status: { type: "string", const: "available" }, releaseId: { type: "string" } }, ["status", "releaseId"]), objectSchema({ status: { type: "string", const: "unavailable" }, reason: { type: "string", enum: ["canonical_package_inspection_not_configured", "configured_release_unavailable", "configured_release_invalid"] } }, ["status", "reason"]) ] },
  usage: objectSchema({ accounts: { type: "integer", minimum: 0 }, progressRecords: { type: "integer", minimum: 0 }, trainingAttempts: { type: "integer", minimum: 0 }, reviewQueueEntries: { type: "integer", minimum: 0 } }, ["accounts", "progressRecords", "trainingAttempts", "reviewQueueEntries"]),
  reports: objectSchema({ open: { type: "integer", minimum: 0 }, in_review: { type: "integer", minimum: 0 }, resolved: { type: "integer", minimum: 0 }, closed: { type: "integer", minimum: 0 } }, ["open", "in_review", "resolved", "closed"]),
}, ["observedAt", "content", "questionBank", "usage", "reports"]);
const adminProgramPlanSchema = objectSchema({
  updated: { type: "string" }, source: { type: "string" }, note: { type: "string" },
  stages: { type: "array", items: objectSchema({ id: { type: "string" }, name: { type: "string" }, order: { type: "integer", minimum: 0 }, desc: { type: "string" } }, ["id", "name", "order", "desc"]) },
  families: { type: "array", items: objectSchema({ id: { type: "string" }, name: { type: "string" }, desc: { type: "string" } }, ["id", "name", "desc"]) },
  items: { type: "array", items: objectSchema({
    id: { type: "string" }, title: { type: "string" }, family: { type: "string" }, stage: { type: "string" },
    status: { type: "string", enum: ["zamkniete", "w_toku", "gotowe", "zaplanowane", "zablokowane", "czeka_decyzja", "odroczone"] },
    blocker: { type: "string" }, depends_on: { type: "array", items: { type: "string" } }, note: { type: "string" }, ref: { type: "string" },
    priority: { type: "string" }, size: { type: "string" }, points: { type: "number" }, group: { type: "string" },
    wave: { anyOf: [{ type: "integer" }, { type: "null" }] }, flags: { type: "array", items: { type: "string" } },
  }, ["id", "title", "family", "stage", "status", "blocker", "depends_on", "note", "ref"]) },
  decisions: { type: "array", items: objectSchema({ id: { type: "string" }, question: { type: "string" }, blocks: { type: "string" }, status: { type: "string" }, rec: { type: "string" }, source: { type: "string" } }, ["id", "question", "blocks", "status", "rec", "source"]) },
  blockers: { type: "array", items: objectSchema({ id: { type: "string" }, text: { type: "string" }, blocks: { type: "string" }, who: { type: "string" }, status: { type: "string" }, source: { type: "string" } }, ["id", "text", "blocks", "who", "status", "source"]) },
  portions: { type: "array", items: objectSchema({ id: { type: "string" }, name: { type: "string" }, wave: { type: "integer" }, thread: { type: "integer" }, depends_on: { type: "array", items: { type: "string" } }, goal: { type: "string" } }, ["id", "name", "wave", "thread", "depends_on", "goal"]) },
  log: { type: "array", items: objectSchema({ date: { type: "string" }, text: { type: "string" } }, ["date", "text"]) },
}, ["updated", "source", "note", "stages", "families", "items", "decisions", "blockers", "portions", "log"]);
const adminQuestionsSchema = objectSchema({ questions: { type: "array", items: opaqueObjectSchema }, total: { type: "integer", minimum: 0 }, page: { type: "integer", minimum: 1 }, pageSize: { type: "integer", minimum: 1, maximum: 100 }, trackId: { anyOf: [{ type: "string" }, { type: "null" }] } }, ["questions", "total", "page", "pageSize", "trackId"]);

const purchaseAttemptSchema = objectSchema({ attemptId: { type: "string" }, outcome: { type: "string" }, acceptedAt: { type: "string", format: "date-time" }, startExpiresAt: { type: "string", format: "date-time" }, initiatedAt: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] }, transactionKey: { anyOf: [{ type: "string" }, { type: "null" }] }, resolutionReason: { anyOf: [{ type: "string" }, { type: "null" }] }, dispatchAllowed: { type: "boolean" } }, ["attemptId", "outcome", "acceptedAt", "startExpiresAt", "initiatedAt", "transactionKey", "resolutionReason"]);
const purchaseCaseSchema = objectSchema({ transactionKey: { type: "string" }, revision: { type: "integer", minimum: 0 }, status: { type: "string" }, resolutionReason: { anyOf: [{ type: "string" }, { type: "null" }] }, confirmationId: { anyOf: [{ type: "string" }, { type: "null" }] }, receiptId: { anyOf: [{ type: "string" }, { type: "null" }] } }, ["transactionKey", "revision", "status", "resolutionReason", "confirmationId", "receiptId"]);
const reconciliationReference = { type: "string", minLength: 1, maxLength: 512 };
const reconciliationScopeProperties = { firebaseProjectId: reconciliationReference, databaseId: reconciliationReference, revenueCatProjectId: reconciliationReference,
  appId: reconciliationReference, environment: { type: "string", enum: ["SANDBOX", "PRODUCTION"] }, store: { type: "string", enum: ["APP_STORE", "PLAY_STORE"] },
  rcProductId: reconciliationReference, productIdentifier: reconciliationReference, basePlanId: { anyOf: [reconciliationReference, { type: "null" }] }, mapVersion: reconciliationReference };
const reconciliationAttestationProperties = { kind: { const: "operator_attested_smtp_acceptance" }, deliveryClaimId: { type: "string", format: "uuid" }, exactAttemptVerified: { const: true },
  smtpAcceptedAt: { type: "string", format: "date-time" }, providerAccountReference: reconciliationReference, providerEventReference: reconciliationReference,
  evidenceReference: reconciliationReference, evidenceSha256: { type: "string", pattern: "^[a-f0-9]{64}$" } };
const receiptReconciliationProperties = {
  mode: { type: "string", enum: ["preview", "apply"], default: "preview" }, operationId: { type: "string", format: "uuid" },
  receiptId: { type: "string", pattern: "^(?:play-)?[a-f0-9]{64}$" }, deliveryClaimId: { type: "string", format: "uuid" },
  expectedAuthorizationGeneration: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER }, expectedSnapshotFingerprint: { type: "string", pattern: "^[a-f0-9]{64}$" },
  scope: objectSchema(reconciliationScopeProperties, Object.keys(reconciliationScopeProperties)),
  attestation: objectSchema(reconciliationAttestationProperties, Object.keys(reconciliationAttestationProperties)),
};
const receiptReconciliationRequired = ["operationId", "receiptId", "deliveryClaimId", "expectedAuthorizationGeneration", "scope", "attestation"];
const receiptReconciliationRequestOpenApi = { oneOf: [
  objectSchema({ ...receiptReconciliationProperties, mode: { type: "string", const: "preview", default: "preview" } }, receiptReconciliationRequired),
  objectSchema({ ...receiptReconciliationProperties, mode: { type: "string", const: "apply" } }, [...receiptReconciliationRequired, "mode", "expectedSnapshotFingerprint"]),
] };
const appAnalyticsNames = ["activeDevices", "firstSessions", "returns", "sessionsStarted", "sessionsCompleted", "premiumOpens"];
const appAnalyticsCounts = Object.fromEntries(appAnalyticsNames.map((name) => [name, { type: "integer", minimum: 0 }]));
const appAnalyticsFigures = objectSchema(appAnalyticsCounts, appAnalyticsNames);
const webAnalyticsCounts = { visits: { type: "integer", minimum: 0 }, views: { type: "integer", minimum: 0 }, demoAnswers: { type: "integer", minimum: 0 } };
const webAnalyticsFigures = objectSchema(webAnalyticsCounts, ["visits", "views", "demoAnswers"]);
const webAnalyticsRanked = { type: "array", items: objectSchema({ name: { type: "string" }, value: { type: "integer", minimum: 0 } }, ["name", "value"]) };
const successSchemas: Readonly<Record<string, OpenApiRecord>> = {
  "POST /v1/operator/purchase-cases/{transactionKey}/receipt-reconciliation": { oneOf: [objectSchema({ kind: { const: "preview" }, snapshotFingerprint: { type: "string", pattern: "^[a-f0-9]{64}$" } }, ["kind", "snapshotFingerprint"]), objectSchema({ kind: { type: "string", enum: ["reconciled", "replayed", "already_sent"] } }, ["kind"])] },
  "GET /v1/purchase-attempts/{attemptId}": objectSchema({ attempt: purchaseAttemptSchema }, ["attempt"]),
  "POST /v1/purchase-attempts/{attemptId}": objectSchema({ attempt: purchaseAttemptSchema }, ["attempt"]),
  "GET /v1/purchase-cases": objectSchema({ items: { type: "array", items: purchaseCaseSchema }, truncated: { type: "boolean" } }, ["items", "truncated"]),
  "GET /v1/operator/purchase-cases/{transactionKey}": objectSchema({ item: purchaseCaseSchema }, ["item"]),
  "PATCH /v1/operator/purchase-cases/{transactionKey}": objectSchema({ item: purchaseCaseSchema }, ["item"]),
  "GET /health": objectSchema({ status: { type: "string", const: "ok" }, service: { type: "string", const: "patternly-backend" } }, ["status", "service"]),
  "GET /ready": objectSchema({ status: { type: "string", enum: ["ready", "not_ready"] }, checks: objectSchema({ database: { type: "boolean" }, authentication: { type: "boolean" }, providerReader: { type: "boolean" }, contentPackages: { type: "boolean" } }, ["database", "authentication", "providerReader", "contentPackages"]) }, ["status", "checks"]),
  "GET /openapi.json": objectSchema({ openapi: { type: "string", minLength: 1 }, paths: objectSchema({}, [], true) }, ["openapi", "paths"], true),
  "POST /v1/webhooks/revenuecat": objectSchema({ outcome: { type: "string", minLength: 1 }, duplicate: { type: "boolean" } }, ["outcome", "duplicate"]),
  "POST /v1/account/registration": objectSchema({ registration: objectSchema({ created: { type: "boolean" }, user: userProfileSchema, acceptance: { anyOf: [objectSchema({ termsVersion: { type: "string" }, termsLocale: { type: "string", enum: ["en", "pl"] }, privacyPolicyVersion: { type: "string" }, privacyPolicyLocale: { type: "string", enum: ["en", "pl"] }, privacyPolicyAcknowledged: { type: "boolean", const: true }, acceptedAt: { type: "string", format: "date-time" } }, ["termsVersion", "termsLocale", "privacyPolicyVersion", "privacyPolicyLocale", "privacyPolicyAcknowledged", "acceptedAt"]), { type: "null" }] } }, ["created", "user", "acceptance"]) }, ["registration"]),
  "POST /v1/account/session/exchange": objectSchema({ customToken: { type: "string", minLength: 1 } }, ["customToken"]),
  "GET /v1/me": objectSchema({ user: userProfileSchema }, ["user"]),
  "POST /v1/legal-acceptances": objectSchema({ acceptance: objectSchema({ termsVersion: { type: "string" }, acceptedAt: { type: "string", format: "date-time" } }, ["termsVersion", "acceptedAt"]) }, ["acceptance"]),
  "POST /v1/purchase-confirmations": objectSchema({ confirmation: objectSchema({ confirmationId: { type: "string", format: "uuid" }, acceptedAt: { type: "string", format: "date-time" }, attemptExpiresAt: { type: "string", format: "date-time" } }, ["confirmationId", "acceptedAt", "attemptExpiresAt"]) }, ["confirmation"]),
  "GET /v1/entitlements": objectSchema({ serverObservedAt: { type: "string", format: "date-time" }, entitlements: { type: "array", minItems: 1, maxItems: 1, items: entitlementSchema } }, ["serverObservedAt", "entitlements"]),
  "GET /v1/progress": { oneOf: [objectSchema({ accountRevision: { type: "integer", minimum: 0 }, generation: { type: "integer", minimum: 0 }, records: { type: "array", maxItems: 100, items: progressRecordSchema }, nextPageToken: { anyOf: [{ type: "string" }, { type: "null" }] }, snapshotToken: { type: "string", pattern: "^[a-f0-9]{64}$" }, snapshotScope: { type: "string", pattern: "^[a-f0-9]{64}$" } }, ["accountRevision", "generation", "records", "nextPageToken"]), objectSchema({ accountRevision: { type: "integer", minimum: 0 }, generation: { type: "integer", minimum: 0 }, snapshotToken: { type: "string", pattern: "^[a-f0-9]{64}$" }, snapshotScope: { type: "string", pattern: "^[a-f0-9]{64}$" }, unchanged: { const: true } }, ["accountRevision", "generation", "snapshotToken", "snapshotScope", "unchanged"]) ] },
  "GET /v1/account-data/export": ref("AccountDataExport"),
  "POST /v1/privacy-requests": objectSchema({ request: ref("PrivacyRequestListItem") }, ["request"]),
  "GET /v1/privacy-requests": objectSchema({ requests: { type: "array", items: ref("PrivacyRequestListItem") } }, ["requests"]),
  "GET /v1/privacy-requests/{requestId}": ref("PrivacyRequestResponse"),
  "POST /v1/guest/privacy-requests": objectSchema({ status: { type: "string", const: "pending_verification" }, requestId: { type: "string", pattern: "^pr_[0-9a-f-]{36}$" } }, ["status", "requestId"]),
  "POST /v1/guest/privacy-requests/verify": objectSchema({ requestId: { type: "string", pattern: "^pr_[0-9a-f-]{36}$" }, sessionToken: { type: "string", minLength: 32 } }, ["requestId", "sessionToken"]),
  "POST /v1/guest/privacy-requests/{requestId}/resend": objectSchema({ status: { type: "string", const: "pending_verification" } }, ["status"]),
  "POST /v1/guest/privacy-requests/{requestId}/response": ref("PrivacyRequestResponse"),
  "POST /v1/legal-requests": objectSchema({ request: ref("LegalRequest") }, ["request"]),
  "GET /v1/legal-requests": objectSchema({ requests: { type: "array", items: ref("LegalRequest") } }, ["requests"]),
  "GET /v1/legal-requests/{requestId}": objectSchema({ request: ref("LegalRequest") }, ["request"]),
  "POST /v1/public/legal-requests": objectSchema({ request: ref("LegalRequest") }, ["request"]),
  "POST /v1/progress/sync": ref("SyncResponse"),
  "POST /v1/account-data/adoption/preview": ref("AdoptionPreviewResponse"),
  "POST /v1/account-data/adoption/confirm": ref("AdoptionExecutionResponse"),
  "POST /v1/account-data/adoption/transfer/start": ref("AdoptionTransferStatus"),
  "POST /v1/account-data/adoption/transfer/{sessionId}/upload": ref("AdoptionTransferStatus"),
  "POST /v1/account-data/adoption/transfer/{sessionId}/seal": ref("AdoptionTransferStatus"),
  "POST /v1/account-data/adoption/transfer/{sessionId}/preview": ref("AdoptionTransferPreviewResponse"),
  "POST /v1/account-data/adoption/transfer/{sessionId}/confirm": ref("AdoptionTransferStatus"),
  "POST /v1/account-data/adoption/transfer/{sessionId}/apply": ref("AdoptionTransferStatus"),
  "GET /v1/account-data/adoption/transfer/{sessionId}/status": ref("AdoptionTransferStatus"),
  "POST /v1/account/session/revoke": objectSchema({ status: { type: "string", const: "revoked" }, operationId: { type: "string", format: "uuid" }, customToken: { type: "string", minLength: 1 } }, ["status", "operationId", "customToken"]),
  "POST /v1/account/deletion": objectSchema({ status: { type: "string", const: "deleted" }, operationId: { type: "string", format: "uuid" }, proofId: { type: "string", minLength: 1 } }, ["status", "operationId", "proofId"]),
  "GET /v1/public/deletion-proofs/{proofId}": objectSchema({ status: { type: "string", const: "deleted" }, operationId: { type: "string", format: "uuid" }, proofId: { type: "string", minLength: 1 } }, ["status", "operationId", "proofId"]),
  "POST /v1/web/account/deletion": objectSchema({ status: { type: "string", const: "deleted" }, operationId: { type: "string", format: "uuid" }, proofId: { type: "string", minLength: 1 } }, ["status", "operationId", "proofId"]),
  "POST /v1/web/account/deletion/status": ref("DeletionOperationStatus"),
  "POST /v1/public/deletion-operations/status": ref("DeletionOperationStatus"),
  "GET /v1/tracks": objectSchema({ tracks: { type: "array", items: trackAccessSchema } }, ["tracks"]),
  "GET /v1/content/versions": objectSchema({ versions: { type: "array", items: contentVersionSchema } }, ["versions"]),
  "GET /v1/content/packages/{trackId}/{nodeId}": objectSchema({
    schemaVersion: { const: "patternly-content-download-v1" },
    manifest: objectSchema({ schemaVersion: { const: "patternly-content-node-package-v1" }, trackId: { type: "string" }, nodeId: { type: "string" }, contentVersion: { type: "string" }, artifactSha256: { type: "string", pattern: "^[a-f0-9]{64}$" }, packageSha256: { type: "string", pattern: "^[a-f0-9]{64}$" }, contentReleaseId: { type: "string" }, minimumAppVersion: { type: "string", pattern: "^(0|[1-9][0-9]*)[.](0|[1-9][0-9]*)[.](0|[1-9][0-9]*)$" }, packageFormat: { const: "gzip" }, compressedSizeBytes: { type: "integer", minimum: 1, maximum: 2097152 }, artifactSizeBytes: { type: "integer", minimum: 1, maximum: 8388608 }, packagePath: { type: "string" } }, ["schemaVersion", "trackId", "nodeId", "contentVersion", "artifactSha256", "packageSha256", "contentReleaseId", "minimumAppVersion", "packageFormat", "compressedSizeBytes", "artifactSizeBytes", "packagePath"]),
    object: objectSchema({ bucket: { type: "string" }, path: { type: "string" }, generation: { type: "string", pattern: "^[1-9][0-9]{0,30}$" } }, ["bucket", "path", "generation"]),
    downloadUrl: { type: "string", format: "uri", maxLength: 8192 }, expiresAt: { type: "string", format: "date-time" },
  }, ["schemaVersion", "manifest", "object", "downloadUrl", "expiresAt"]),
  "POST /v1/content/reports": ref("ContentReportResponse"),
  "GET /v1/admin/content-reports": ref("AdminContentReportsResponse"),
  "POST /v1/web/analytics/page-views": objectSchema({ accepted: { const: true } }, ["accepted"]),
  "POST /v1/web/analytics/demo-answers": objectSchema({ accepted: { const: true } }, ["accepted"]),
  "GET /v1/operator/web-analytics": objectSchema({ now: webAnalyticsFigures, before: webAnalyticsFigures, days: { type: "array", items: objectSchema({ date: { type: "string", format: "date" }, ...webAnalyticsCounts }, ["date", "visits", "views", "demoAnswers"]) }, channels: webAnalyticsRanked, pages: webAnalyticsRanked }, ["now", "before", "days", "channels", "pages"]),
  "POST /v1/app/analytics/counts": objectSchema({ accepted: { const: true } }, ["accepted"]),
  "GET /v1/operator/app-analytics": objectSchema({ now: appAnalyticsFigures, before: appAnalyticsFigures, days: { type: "array", items: objectSchema({ date: { type: "string", format: "date" }, ...appAnalyticsCounts }, ["date", ...appAnalyticsNames]) }, sessions: { type: "array", items: objectSchema({ trackId: { type: "string" }, modeId: { type: "string" }, started: { type: "integer", minimum: 0 }, completed: { type: "integer", minimum: 0 } }, ["trackId", "modeId", "started", "completed"]) } }, ["now", "before", "days", "sessions"]),
  "GET /v1/operator/content-reports": objectSchema({ items: { type: "array", items: ref("OperatorContentReportItem") }, truncated: { type: "boolean" } }, ["items", "truncated"]),
  "GET /v1/operator/content-reports/{clientSubmissionId}": objectSchema({ item: ref("OperatorContentReportDetail") }, ["item"]),
  "PATCH /v1/operator/content-reports/{clientSubmissionId}": objectSchema({ item: ref("OperatorContentReportItem"), duplicate: { type: "boolean" } }, ["item", "duplicate"]),
  "GET /v1/operator/privacy-requests": objectSchema({ items: { type: "array", items: { allOf: [ref("PrivacyRequestListItem"), objectSchema({ nextReviewAt: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] }, reviewReason: { anyOf: [{ type: "string" }, { type: "null" }] } }, ["nextReviewAt", "reviewReason"])] } }, truncated: { type: "boolean" } }, ["items", "truncated"]),
  "GET /v1/operator/privacy-requests/{requestId}": objectSchema({ item: ref("OperatorPrivacyRequestDetail") }, ["item"]),
  "PATCH /v1/operator/privacy-requests/{requestId}": objectSchema({ item: objectSchema({ requestId: { type: "string" }, status: { type: "string" }, revision: { type: "integer", minimum: 0 } }, ["requestId", "status", "revision"]), action: { type: "string" } }, ["item", "action"]),
  "GET /v1/operator/legal-requests": objectSchema({ items: { type: "array", items: ref("OperatorLegalRequestItem") }, truncated: { type: "boolean" } }, ["items", "truncated"]),
  "GET /v1/operator/legal-requests/{requestId}": objectSchema({ item: ref("OperatorLegalRequestDetail") }, ["item"]),
  "PATCH /v1/operator/legal-requests/{requestId}": objectSchema({ item: objectSchema({ requestId: { type: "string" }, status: { type: "string" }, revision: { type: "integer", minimum: 0 } }, ["requestId", "status", "revision"]), action: { type: "string" } }, ["item", "action"]),
  "PUT /v1/operator/security-incidents/{incidentId}": objectSchema({ item: ref("SecurityIncidentListItem") }, ["item"]),
  "GET /v1/operator/security-incidents": objectSchema({ items: { type: "array", items: ref("SecurityIncidentListItem") }, truncated: { type: "boolean" } }, ["items", "truncated"]),
  "GET /v1/operator/security-incidents/{incidentId}": objectSchema({ item: ref("OperatorSecurityIncidentDetail") }, ["item"]),
  "PATCH /v1/operator/security-incidents/{incidentId}": objectSchema({ item: objectSchema({ incidentId: { type: "string" }, nextAction: { type: "string" }, revision: { type: "integer", minimum: 0 } }, ["incidentId", "nextAction", "revision"]), action: { type: "string" } }, ["item", "action"]),
  "GET /v1/operator/security-incidents/{incidentId}/authority-exports/{version}": objectSchema({ payload: { type: "string", minLength: 1 }, digest: { type: "string", pattern: "^[A-Za-z0-9_-]{43}$" }, version: { type: "integer", minimum: 1 } }, ["payload", "digest", "version"]),
  "GET /v1/admin/privacy-requests": objectSchema({ requests: { type: "array", items: ref("PrivacyRequestListItem") } }, ["requests"]),
  "GET /v1/admin/privacy-requests/{requestId}": objectSchema({ request: privacyRequestDetailsSchema }, ["request"]),
  "PATCH /v1/admin/privacy-requests/{requestId}": objectSchema({ request: privacyRequestDetailsSchema }, ["request"]),
  "GET /v1/admin/legal-requests": objectSchema({ requests: { type: "array", items: ref("LegalRequest") } }, ["requests"]),
  "GET /v1/admin/legal-requests/{requestId}": ref("AdminLegalRequestDetails"),
  "PATCH /v1/admin/legal-requests/{requestId}": objectSchema({ request: ref("LegalRequest") }, ["request"]),
  "POST /v1/admin/security-incidents": ref("SecurityIncidentResponse"),
  "GET /v1/admin/security-incidents": ref("SecurityIncidentListResponse"),
  "GET /v1/admin/security-incidents/{incidentId}": ref("SecurityIncidentResponse"),
  "GET /v1/admin/security-incidents/{incidentId}/authority-exports/{version}": objectSchema({ payload: { type: "string", minLength: 1 }, digest: { type: "string", pattern: "^[A-Za-z0-9_-]{43}$" }, version: { type: "integer", minimum: 1 } }, ["payload", "digest", "version"]),
  "PATCH /v1/admin/security-incidents/{incidentId}": ref("SecurityIncidentResponse"),
  "GET /v1/admin/overview": adminOverviewSchema,
  "GET /v1/admin/program-plan": adminProgramPlanSchema,
  "GET /v1/admin/questions": adminQuestionsSchema,
  "PATCH /v1/admin/content-reports/{clientSubmissionId}": ref("ContentReportResponse"),
};

/*
 * GET /v1/bootstrap: each component is the standalone route's exact status and
 * body. Success bodies reuse the standalone success schemas; every non-200 body
 * is the common ErrorEnvelope the standalone route would have returned.
 */
const bootstrapComponentSchema = (route: string) => ({ oneOf: [
  objectSchema({ status: { const: 200 }, body: successSchemas[route]! }, ["status", "body"]),
  objectSchema({ status: { type: "integer", minimum: 400, maximum: 599 }, body: ref("ErrorEnvelope") }, ["status", "body"]),
] });
(successSchemas as Record<string, OpenApiRecord>)["GET /v1/bootstrap"] = objectSchema({
  bootstrapVersion: { const: 1 },
  serverObservedAt: { type: "string", format: "date-time" },
  components: objectSchema({
    me: bootstrapComponentSchema("GET /v1/me"),
    entitlements: bootstrapComponentSchema("GET /v1/entitlements"),
    progress: bootstrapComponentSchema("GET /v1/progress"),
    tracks: bootstrapComponentSchema("GET /v1/tracks"),
  }),
}, ["bootstrapVersion", "serverObservedAt", "components"]);

const requestSchemas: Readonly<Record<string, OpenApiRecord>> = {
  "POST /v1/operator/purchase-cases/{transactionKey}/receipt-reconciliation": receiptReconciliationRequestOpenApi,
  "POST /v1/purchase-attempts/{attemptId}": { oneOf: [objectSchema({ action: { const: "claim" } }, ["action"]), objectSchema({ action: { const: "pending" } }, ["action"]), objectSchema({ action: { const: "cancelled" }, source: { const: "original_sdk_operation" } }, ["action", "source"]), objectSchema({ action: { const: "candidate" }, transactionId: { type: "string", minLength: 1, maxLength: 256 } }, ["action", "transactionId"])] },
  "PATCH /v1/operator/purchase-cases/{transactionKey}": objectSchema({ operationId: { type: "string", format: "uuid" }, expectedRevision: { type: "integer", minimum: 0 }, attemptId: { type: "string", format: "uuid" }, action: { type: "string", enum: ["bind", "close_unresolved"] }, evidenceReference: { type: "string", minLength: 1, maxLength: 2000 }, evidence: objectSchema({ transactionId: { type: "string", minLength: 1, maxLength: 256 }, initiatedAt: { type: "string", format: "date-time" }, source: { const: "original_operation_provider_verified" } }, ["transactionId", "initiatedAt", "source"]), releaseLock: { type: "boolean" } }, ["operationId", "expectedRevision", "attemptId", "action", "evidenceReference", "releaseLock"]),
  "POST /v1/webhooks/revenuecat": objectSchema({ event: objectSchema({}, [], true) }, ["event"], false),
  "POST /v1/account/registration": objectSchema({ termsVersion: { type: "string", pattern: "^[A-Za-z0-9._-]{1,80}$" }, termsLocale: { type: "string", enum: ["en", "pl"] }, privacyPolicyVersion: { type: "string", pattern: "^[A-Za-z0-9._-]{1,80}$" }, privacyPolicyLocale: { type: "string", enum: ["en", "pl"] }, privacyPolicyAcknowledged: { type: "boolean", const: true } }, ["termsVersion", "termsLocale", "privacyPolicyVersion", "privacyPolicyLocale", "privacyPolicyAcknowledged"]),
  "POST /v1/account/session/exchange": ref("EmptyRequest"),
  "POST /v1/legal-acceptances": objectSchema({ termsVersion: { type: "string", pattern: "^[A-Za-z0-9._-]{1,80}$" }, minimumAgeConfirmed: { type: "integer", const: 18 } }, ["termsVersion", "minimumAgeConfirmed"]),
  "POST /v1/purchase-confirmations": objectSchema({ confirmationId: { type: "string", format: "uuid" }, termsVersion: { type: "string", pattern: "^[A-Za-z0-9._-]{1,80}$" }, productIdentifier: { type: "string", minLength: 1, maxLength: 200 }, storefrontPrice: { type: "string", minLength: 1, maxLength: 80 }, locale: { type: "string", enum: ["en", "pl"] }, immediateStartRequested: { type: "boolean", const: true }, withdrawalLossAcknowledged: { type: "boolean", const: true }, store: { type: "string", enum: ["APP_STORE", "PLAY_STORE"] } }, ["confirmationId", "termsVersion", "productIdentifier", "storefrontPrice", "locale", "immediateStartRequested"]),
  "POST /v1/privacy-requests": ref("CreateAccountPrivacyRequest"),
  "POST /v1/guest/privacy-requests": ref("CreateGuestPrivacyRequest"),
  "POST /v1/guest/privacy-requests/verify": ref("GuestPrivacyCode"),
  "POST /v1/guest/privacy-requests/{requestId}/resend": ref("GuestPrivacyResend"),
  "POST /v1/guest/privacy-requests/{requestId}/response": ref("PublicPrivacySession"),
  "POST /v1/legal-requests": ref("CreateLegalRequest"),
  "POST /v1/public/legal-requests": ref("CreatePublicLegalRequest"),
  "POST /v1/progress/sync": ref("SyncRequest"),
  "POST /v1/account-data/adoption/preview": ref("GuestMergeSnapshot"),
  "POST /v1/account-data/adoption/confirm": ref("AdoptionConfirmationRequest"),
  "POST /v1/account-data/adoption/transfer/start": ref("AdoptionTransferStart"),
  "POST /v1/account-data/adoption/transfer/{sessionId}/upload": ref("AdoptionTransferUpload"),
  "POST /v1/account-data/adoption/transfer/{sessionId}/seal": ref("AdoptionTransferSeal"),
  "POST /v1/account-data/adoption/transfer/{sessionId}/preview": ref("AdoptionTransferPreview"),
  "POST /v1/account-data/adoption/transfer/{sessionId}/confirm": ref("AdoptionTransferConfirm"),
  "POST /v1/account-data/adoption/transfer/{sessionId}/apply": ref("AdoptionTransferApply"),
  "POST /v1/account/session/revoke": ref("OperationRequest"),
  "POST /v1/account/deletion": ref("AccountDeletionRequest"),
  "POST /v1/web/account/deletion": ref("AccountDeletionRequest"),
  "POST /v1/web/account/deletion/status": ref("PublicDeletionStatus"),
  "POST /v1/web/analytics/page-views": ref("WebPageView"),
  "POST /v1/web/analytics/demo-answers": ref("EmptyRequest"),
  "POST /v1/app/analytics/counts": ref("AppCount"),
  "POST /v1/public/deletion-operations/status": ref("PublicDeletionStatus"),
  "POST /v1/content/reports": ref("CreateContentReport"),
  "PATCH /v1/admin/legal-requests/{requestId}": ref("LegalRequestAdminAction"),
  "PATCH /v1/admin/privacy-requests/{requestId}": ref("PrivacyRequestAdminAction"),
  "POST /v1/admin/security-incidents": ref("SecurityIncidentCreate"),
  "PATCH /v1/admin/security-incidents/{incidentId}": ref("SecurityIncidentAction"),
  "PATCH /v1/admin/content-reports/{clientSubmissionId}": ref("TransitionContentReport"),
  "PATCH /v1/operator/content-reports/{clientSubmissionId}": ref("OperatorContentReportTransition"),
  "PATCH /v1/operator/privacy-requests/{requestId}": ref("OperatorPrivacyRequestAction"),
  "PATCH /v1/operator/legal-requests/{requestId}": ref("OperatorLegalRequestAction"),
  "PUT /v1/operator/security-incidents/{incidentId}": ref("SecurityIncidentCreate"),
  "PATCH /v1/operator/security-incidents/{incidentId}": ref("SecurityIncidentAction"),
};

function parameterSchema(name: string, path: string): OpenApiRecord {
  if (name === "requestId" && path.includes("/legal-requests/")) return { "$ref": "#/components/parameters/LegalRequestId" };
  if (name === "requestId") return { "$ref": "#/components/parameters/PrivacyRequestId" };
  if (name === "incidentId") return { "$ref": "#/components/parameters/SecurityIncidentId" };
  if (name === "sessionId") return { "$ref": "#/components/parameters/AdoptionTransferSessionId" };
  if (name === "version") return { name, in: "path", required: true, schema: { type: "integer", minimum: 1 } };
  if (name === "clientSubmissionId") return { name, in: "path", required: true, schema: { type: "string", format: "uuid" } };
  if (name === "proofId") return { name, in: "path", required: true, schema: { type: "string", pattern: "^proof_[A-Za-z0-9_-]{20,128}$" } };
  return { name, in: "path", required: true, schema: { type: "string", minLength: 1 } };
}

function parameterNames(path: string): readonly string[] {
  const names: string[] = [];
  const matcher = /\{([^}]+)\}/gu;
  let match: RegExpExecArray | null;
  while ((match = matcher.exec(path)) !== null) if (match[1] !== undefined && !names.includes(match[1])) names.push(match[1]);
  return names;
}

function enrichOpenApiDocument(document: OpenApiRecord): void {
  const components = document.components as OpenApiRecord;
  const schemas = components.schemas as OpenApiRecord;
  const parameters = components.parameters as OpenApiRecord;
  parameters.LegalRequestId ??= { name: "requestId", in: "path", required: true, schema: { type: "string", pattern: "^lr_[0-9a-f-]{36}$" } };
  schemas.ErrorEnvelope = errorEnvelopeSchema;
  schemas.PrivacyRequestListItem = objectSchema({ requestId: { type: "string", pattern: "^pr_[0-9a-f-]{36}$" }, right: ref("PrivacyRight"), channel: { type: "string", enum: ["account", "public"] }, status: { type: "string", enum: ["received", "identity_verification_required", "in_review", "response_ready", "fulfilled", "partially_fulfilled", "refused", "closed"] }, outcome: { anyOf: [{ type: "string", enum: ["fulfilled", "partially_fulfilled", "refused"] }, { type: "null" }] }, receivedAt: { type: "string", format: "date-time" }, deadlineAt: { type: "string", format: "date-time" }, deliveredAt: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] }, extendedAt: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] }, revision: { type: "integer", minimum: 0 } }, ["requestId", "right", "channel", "status", "outcome", "receivedAt", "deadlineAt", "deliveredAt", "extendedAt", "revision"]);
  schemas.PrivacyRequestResponse = objectSchema({ request: ref("PrivacyRequestListItem"), response: { anyOf: [{ type: "string" }, { type: "null" }] }, responseAvailableUntil: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] }, extensionReason: { anyOf: [{ type: "string" }, { type: "null" }] }, complaintInformationIncluded: { type: "boolean" } }, ["request", "response", "responseAvailableUntil", "extensionReason", "complaintInformationIncluded"]);
  schemas.PrivacyRequestDetails = privacyRequestDetailsSchema;
  schemas.OperatorPrivacyRequestDetail = objectSchema({
    requestId: { type: "string", pattern: "^pr_[0-9a-f-]{36}$" }, right: ref("PrivacyRight"), channel: { type: "string", enum: ["account", "public"] },
    status: { type: "string", enum: ["received", "identity_verification_required", "in_review", "response_ready", "fulfilled", "partially_fulfilled", "refused", "closed"] },
    outcome: { anyOf: [{ type: "string", enum: ["fulfilled", "partially_fulfilled", "refused"] }, { type: "null" }] }, receivedAt: { type: "string", format: "date-time" }, deadlineAt: { type: "string", format: "date-time" },
    deliveredAt: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] }, extendedAt: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] }, revision: { type: "integer", minimum: 0 },
    narrative: { anyOf: [{ type: "string" }, { type: "null" }] }, reportSubmissionIds: { type: "array", items: { type: "string", format: "uuid" } }, reason: { anyOf: [{ type: "string" }, { type: "null" }] },
    executionEvidence: { anyOf: [{ type: "string" }, { type: "null" }] }, responseAvailableUntil: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] }, subjectVerified: { type: "boolean" },
    extensionNoticeStatus: { anyOf: [{ type: "string", enum: ["available_in_app", "pending", "delivered", "failed"] }, { type: "null" }] },
    nextReviewAt: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] }, reviewReason: { anyOf: [{ type: "string" }, { type: "null" }] },
  }, ["requestId", "right", "channel", "status", "outcome", "receivedAt", "deadlineAt", "deliveredAt", "extendedAt", "revision", "narrative", "reportSubmissionIds", "reason", "executionEvidence", "responseAvailableUntil", "subjectVerified", "extensionNoticeStatus", "nextReviewAt", "reviewReason"]);
  schemas.OperatorSecurityAuditEntry = objectSchema({ event: { type: "string" }, actorPseudonym: { type: "string" }, at: { type: "string", format: "date-time" }, revision: { anyOf: [{ type: "integer", minimum: 0 }, { type: "null" }] }, assessmentVersion: { anyOf: [{ type: "integer", minimum: 0 }, { type: "null" }] } }, ["event", "actorPseudonym", "at", "revision", "assessmentVersion"]);
  schemas.OperatorSecurityDelivery = objectSchema({ recipientPseudonym: { type: "string" }, snapshotVersion: { type: "integer", minimum: 1 }, status: { type: "string", enum: ["pending", "sent", "failed", "unknown", "superseded"] }, deliveryId: { type: "string" } }, ["recipientPseudonym", "snapshotVersion", "status", "deliveryId"]);
  schemas.OperatorSecurityRecipient = objectSchema({ recipientPseudonym: { type: "string" }, snapshotVersion: { type: "integer", minimum: 1 } }, ["recipientPseudonym", "snapshotVersion"]);
  schemas.OperatorSecurityIncidentDetail = objectSchema({
    incidentId: { type: "string" }, classification: { enum: ["triage", "breach_confirmed", "not_a_breach"] }, authorityDecision: { enum: ["undecided", "required", "not_required"] }, authorityDeliveryStatus: { enum: ["not_started", "submitted", "supplemented"] },
    subjectDecision: { enum: ["undecided", "required", "not_required"] }, subjectNotificationStatus: { enum: ["not_started", "prepared", "pending", "sent", "failed", "unknown"] }, awarenessAt: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] },
    authorityDeadlineAt: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] }, closedAt: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] }, revision: { type: "integer", minimum: 0 }, legalHold: { type: "boolean" }, legalHoldReviewBy: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] },
    nextAction: { type: "string" }, title: { type: "string" }, details: { type: "string" }, assessment: objectSchema({ details: { type: "string" }, detectedAt: { type: "string", format: "date-time" }, occurredAt: { type: "string", format: "date-time" }, containedAt: { type: "string", format: "date-time" }, categories: { type: "string" }, dataSubjectCount: { type: "string" }, recordCount: { type: "string" }, specialData: { type: "boolean" }, confidentialityImpact: { type: "string" }, integrityImpact: { type: "string" }, availabilityImpact: { type: "string" }, consequences: { type: "string" }, likelihood: { type: "string" }, severity: { type: "string" }, containment: { type: "string" }, remediation: { type: "string" }, prevention: { type: "string" }, postmortem: { type: "string" } }, []), createdAt: { type: "string", format: "date-time" }, updatedAt: { type: "string", format: "date-time" },
    authorityExportVersion: { anyOf: [{ type: "integer", minimum: 1 }, { type: "null" }] }, assessmentVersion: { type: "integer", minimum: 1 }, authorityReason: { anyOf: [{ type: "string" }, { type: "null" }] }, subjectReason: { anyOf: [{ type: "string" }, { type: "null" }] },
    authoritySubmissionReference: { anyOf: [{ type: "string" }, { type: "null" }] }, subjectNotifications: { type: "array", items: ref("OperatorSecurityDelivery") }, preparedRecipients: { type: "array", items: ref("OperatorSecurityRecipient") }, auditHistory: { type: "array", items: ref("OperatorSecurityAuditEntry") },
  }, ["incidentId", "classification", "authorityDecision", "authorityDeliveryStatus", "subjectDecision", "subjectNotificationStatus", "awarenessAt", "authorityDeadlineAt", "closedAt", "revision", "legalHold", "legalHoldReviewBy", "nextAction", "title", "details", "assessment", "createdAt", "updatedAt", "authorityExportVersion", "assessmentVersion", "authorityReason", "subjectReason", "authoritySubmissionReference", "subjectNotifications", "preparedRecipients", "auditHistory"]);
  schemas.LegalRequest = objectSchema({ requestId: { type: "string", pattern: "^lr_[0-9a-f-]{36}$" }, kind: { type: "string", enum: ["complaint", "withdrawal", "data_recovery", "suspension_appeal"] }, status: { type: "string", enum: ["received", "in_review", "answered", "closed"] }, receivedAt: { type: "string", format: "date-time" }, responseDueAt: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] }, answeredAt: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] }, retentionUntil: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] }, response: { anyOf: [{ type: "string" }, { type: "null" }] }, legalHold: { type: "boolean" }, legalHoldReviewBy: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] }, revision: { type: "integer", minimum: 0 } }, ["requestId", "kind", "status", "receivedAt", "responseDueAt", "answeredAt", "retentionUntil", "response", "legalHold", "legalHoldReviewBy", "revision"]);
  schemas.AdminLegalRequestDetails = objectSchema({ request: objectSchema({ requestId: { type: "string", pattern: "^lr_[0-9a-f-]{36}$" }, kind: { type: "string", enum: ["complaint", "withdrawal", "data_recovery", "suspension_appeal"] }, status: { type: "string", enum: ["received", "in_review", "answered", "closed"] }, receivedAt: { type: "string", format: "date-time" }, responseDueAt: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] }, answeredAt: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] }, retentionUntil: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] }, response: { anyOf: [{ type: "string" }, { type: "null" }] }, legalHold: { type: "boolean" }, legalHoldReviewBy: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] }, revision: { type: "integer", minimum: 0 }, email: { anyOf: [{ type: "string", format: "email" }, { type: "null" }] }, narrative: { anyOf: [{ type: "string" }, { type: "null" }] }, transactionId: { anyOf: [{ type: "string", maxLength: 128 }, { type: "null" }] } }, ["requestId", "kind", "status", "receivedAt", "responseDueAt", "answeredAt", "retentionUntil", "response", "legalHold", "legalHoldReviewBy", "revision", "email", "narrative", "transactionId"]) }, ["request"]);
  const legalNarrative = { type: "string", minLength: 1, maxLength: 4_000 };
  const legalTransactionId = { type: "string", minLength: 1, maxLength: 128 };
  schemas.CreateLegalRequest = { oneOf: [
    objectSchema({ kind: { const: "complaint" }, narrative: legalNarrative, transactionId: legalTransactionId }, ["kind", "narrative"]),
    objectSchema({ kind: { const: "withdrawal" }, narrative: legalNarrative, transactionId: legalTransactionId }, ["kind"]),
    objectSchema({ kind: { const: "data_recovery" }, narrative: legalNarrative, transactionId: legalTransactionId }, ["kind", "narrative"]),
    objectSchema({ kind: { const: "suspension_appeal" }, narrative: legalNarrative, transactionId: legalTransactionId }, ["kind", "narrative"]),
  ] };
  schemas.CreatePublicLegalRequest = { oneOf: [
    objectSchema({ email: { type: "string", format: "email", maxLength: 320 }, kind: { const: "complaint" }, narrative: legalNarrative, transactionId: legalTransactionId }, ["email", "kind", "narrative"]),
    objectSchema({ email: { type: "string", format: "email", maxLength: 320 }, kind: { const: "withdrawal" }, narrative: legalNarrative, transactionId: legalTransactionId }, ["email", "kind"]),
    objectSchema({ email: { type: "string", format: "email", maxLength: 320 }, kind: { const: "data_recovery" }, narrative: legalNarrative, transactionId: legalTransactionId }, ["email", "kind", "narrative"]),
    objectSchema({ email: { type: "string", format: "email", maxLength: 320 }, kind: { const: "suspension_appeal" }, narrative: legalNarrative, transactionId: legalTransactionId }, ["email", "kind", "narrative"]),
  ] };
  schemas.AccountDeletionRequest = objectSchema({ operationId: { type: "string", format: "uuid" }, operationSecret: { type: "string", pattern: "^[a-f0-9]{64}$" } }, ["operationId", "operationSecret"]);
  schemas.LegalRequestAdminAction = { oneOf: [
    objectSchema({ action: { const: "start_review" }, expectedRevision: { type: "integer", minimum: 0 } }, ["action", "expectedRevision"]),
    objectSchema({ action: { const: "answer" }, expectedRevision: { type: "integer", minimum: 0 }, response: { type: "string", minLength: 1, maxLength: 50_000 } }, ["action", "expectedRevision", "response"]),
    objectSchema({ action: { const: "close" }, expectedRevision: { type: "integer", minimum: 0 }, disposition: { oneOf: [
      objectSchema({ kind: { const: "minimal_archive" }, reason: { type: "string", minLength: 1, maxLength: 1_000 } }, ["kind", "reason"]),
      objectSchema({ kind: { const: "claim" }, retentionUntil: { type: "string", format: "date-time" }, basis: { type: "string", minLength: 1, maxLength: 1_000 }, reason: { type: "string", minLength: 1, maxLength: 1_000 } }, ["kind", "retentionUntil", "basis", "reason"]),
    ] } }, ["action", "expectedRevision", "disposition"]),
    objectSchema({ action: { const: "set_legal_hold" }, expectedRevision: { type: "integer", minimum: 0 }, active: { const: true }, reason: { type: "string", minLength: 1, maxLength: 1_000 }, reviewBy: { type: "string", format: "date-time" } }, ["action", "expectedRevision", "active", "reason", "reviewBy"]),
    objectSchema({ action: { const: "set_legal_hold" }, expectedRevision: { type: "integer", minimum: 0 }, active: { const: false }, reason: { type: "string", minLength: 1, maxLength: 1_000 } }, ["action", "expectedRevision", "active", "reason"]),
  ] };
  const reviewProperties = { nextReviewAt: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] }, reviewReason: { anyOf: [{ type: "string" }, { type: "null" }] } };
  for (const name of ["LegalRequest", "LegalRequestItem", "AdminLegalRequestDetails", "OperatorLegalRequestItem", "OperatorLegalRequestDetail", "SecurityIncidentListItem", "SecurityIncidentDetails", "OperatorSecurityIncidentDetail", "PrivacyRequestListItem"]) {
    const schema = schemas[name] as OpenApiRecord | undefined;
    if (schema?.properties) Object.assign(schema.properties as OpenApiRecord, reviewProperties);
  }
  const privacyBase = schemas.PrivacyRequestListItem as OpenApiRecord;
  const privacyQueue = successSchemas["GET /v1/operator/privacy-requests"] as OpenApiRecord;
  (privacyQueue.properties as OpenApiRecord).items = { type: "array", items: objectSchema({ ...(privacyBase.properties as OpenApiRecord), ...reviewProperties }, [...(privacyBase.required as string[]), "nextReviewAt", "reviewReason"]) };
  for (const path of ["GET /v1/operator/security-incidents/{incidentId}", "GET /v1/operator/legal-requests/{requestId}"]) {
    const response = successSchemas[path] as OpenApiRecord;
    const item = (response.properties as OpenApiRecord).item as OpenApiRecord;
    if (item.properties) Object.assign(item.properties as OpenApiRecord, reviewProperties);
  }
  const evidenceFields = { type: "array", maxItems: 4, uniqueItems: true, items: { enum: ["email", "narrative", "transactionId", "response"] } };
  const legalActions = (schemas.LegalRequestAdminAction as OpenApiRecord).oneOf as OpenApiRecord[];
  const closeProperties = legalActions[2]!.properties as OpenApiRecord;
  const dispositions = (closeProperties.disposition as OpenApiRecord).oneOf as OpenApiRecord[];
  Object.assign(dispositions[1]!.properties as OpenApiRecord, { necessaryFields: evidenceFields });
  (dispositions[1]!.required as string[]).push("necessaryFields");
  legalActions.push(objectSchema({ action: { const: "review_retention" }, expectedRevision: { type: "integer", minimum: 0 }, reason: { type: "string", minLength: 1, maxLength: 1000 }, nextReviewAt: { type: "string", format: "date-time" }, necessaryFields: evidenceFields, retentionUntil: { type: "string", format: "date-time" }, basis: { type: "string", minLength: 1, maxLength: 1000 }, dispute: { enum: ["unchanged", "ongoing", "resolved_executed"] }, finalResolutionAt: { type: "string", format: "date-time" }, executedAt: { type: "string", format: "date-time" } }, ["action", "expectedRevision", "reason", "nextReviewAt", "necessaryFields", "retentionUntil", "basis", "dispute"]));
  for (const family of ["content-reports", "privacy-requests", "legal-requests", "security-incidents"]) {
    const path = `/v1/operator/${family}`;
    const operation = ((document.paths as OpenApiRecord)[path] as OpenApiRecord).get as OpenApiRecord;
    operation.description = "Bounded operator page in immutable document-ID order. Continue with nextCursor and the same due filter, including empty pages. At most 100 items and 500 scanned records per page.";
    operation.parameters = [{ name: "cursor", in: "query", schema: { type: "string", maxLength: 2048, pattern: "^[A-Za-z0-9_-]+$" } }, { name: "due", in: "query", schema: { type: "string", enum: ["true", "false"] } }];
    (operation.responses as OpenApiRecord)["400"] = jsonResponse("Invalid cursor or query", ref("ErrorEnvelope"));
    const schema = successSchemas[`GET ${path}`] as OpenApiRecord;
    (schema.properties as OpenApiRecord).nextCursor = { anyOf: [{ type: "string", maxLength: 2048 }, { type: "null" }] };
    (schema.required as string[]).push("nextCursor");
  }
  // A successful batch cannot contain conflicts; store-only rejection records stay internal.
  schemas.SyncResponse = objectSchema({ accountRevision: { type: "integer", minimum: 0 }, applied: { type: "array", maxItems: 100, items: progressRecordSchema }, duplicates: { type: "array", maxItems: 100, items: { type: "string", pattern: "^[A-Za-z0-9_-]{16,128}$" } }, conflicts: { type: "array", maxItems: 0, items: false }, snapshotScope: { type: "string", pattern: "^[a-f0-9]{64}$" }, progressState: objectSchema({ accountRevision: { type: "integer", minimum: 0 }, generation: { type: "integer", minimum: 0 }, records: { type: "array", maxItems: 100, items: progressRecordSchema }, nextPageToken: { anyOf: [{ type: "string" }, { type: "null" }] }, snapshotToken: { type: "string", pattern: "^[a-f0-9]{64}$" }, snapshotScope: { type: "string", pattern: "^[a-f0-9]{64}$" } }, ["accountRevision", "generation", "records", "nextPageToken", "snapshotToken", "snapshotScope"]) }, ["accountRevision", "applied", "duplicates", "conflicts"]);
  schemas.SyncConflictEnvelope = objectSchema({ error: { oneOf: [
    objectSchema({ code: { const: "account_revision_conflict" }, currentAccountRevision: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER } }, ["code", "currentAccountRevision"]),
    objectSchema({ code: { const: "content_identity_schema_conflict" }, issues: { type: "array", items: { type: "string" } } }, ["code"]),
    objectSchema({ code: { type: "string", enum: ["version_conflict", "mutation_id_reuse", "progress_generation_conflict", "authorization_generation_conflict"] } }, ["code"]),
  ] } }, ["error"]);
  schemas.AdoptionPreviewResponse = objectSchema({ preview: adoptionPreviewSchema, plan: adoptionPlanSchema, remoteRecords: { type: "array", items: guestMergeRecordSchema } }, ["preview", "plan", "remoteRecords"]);
  schemas.AdoptionExecutionResponse = objectSchema({ accountRevision: { type: "integer", minimum: 0 }, operationId: { type: "string", format: "uuid" }, mutationIds: { type: "array", items: { type: "string", minLength: 1 } }, records: { type: "array", items: guestMergeRecordSchema } }, ["accountRevision", "operationId", "mutationIds", "records"]);
  const adoptionTransferPreviewResponseProperties = {
    accountId: { type: "string" },
    sessionId: { type: "string" },
    guestUserId: { type: "string" },
    state: { type: "string" },
    expectedGeneration: { type: "integer", minimum: 0 },
    generation: { type: "integer", minimum: 0 },
    targetGeneration: { type: "integer", minimum: 0 },
    recordCount: { type: "integer", minimum: 0 },
    chunkCount: { type: "integer", minimum: 0 },
    snapshotVersion: { type: "integer", minimum: 0 },
    snapshotFingerprint: { anyOf: [{ type: "string", pattern: "^[a-f0-9]{64}$" }, { type: "null" }] },
    previewFingerprint: { anyOf: [{ type: "string", pattern: "^[a-f0-9]{64}$" }, { type: "null" }] },
    operationId: { anyOf: [{ type: "string", format: "uuid" }, { type: "null" }] },
    decisionFingerprint: { anyOf: [{ type: "string", pattern: "^[a-f0-9]{64}$" }, { type: "null" }] },
    applyCursor: { type: "integer", minimum: 0 },
    applyTotal: { anyOf: [{ type: "integer", minimum: 0 }, { type: "null" }] },
    accountRevision: { anyOf: [{ type: "integer", minimum: 0 }, { type: "null" }] },
    failureCode: { anyOf: [{ type: "string" }, { type: "null" }] },
    preview: adoptionPreviewSchema,
    plan: adoptionPlanSchema,
    remoteRecords: { type: "array", items: guestMergeRecordSchema },
  };
  const adoptionTransferPreviewResponseRequired = ["accountId", "sessionId", "guestUserId", "state", "expectedGeneration", "generation", "targetGeneration", "recordCount", "chunkCount", "snapshotVersion", "snapshotFingerprint", "previewFingerprint", "operationId", "decisionFingerprint", "applyCursor", "applyTotal", "accountRevision", "failureCode", "preview", "plan", "remoteRecords"];
  schemas.AdoptionTransferPreviewResponse = objectSchema(adoptionTransferPreviewResponseProperties, adoptionTransferPreviewResponseRequired);
  schemas.DeletionOperationStatus = objectSchema({ status: { type: "string", enum: ["pending", "remote_deleted", "complete"] }, operationId: { type: "string", format: "uuid" }, proofId: { anyOf: [{ type: "string" }, { type: "null" }] } }, ["status", "operationId", "proofId"]);
  schemas.ContentReportResponse = objectSchema({ report: contentReportSchema, duplicate: { type: "boolean" } }, ["report", "duplicate"]);
  schemas.AdminContentReportsResponse = objectSchema({ reports: { type: "array", items: contentReportSchema } }, ["reports"]);

  const paths = document.paths as OpenApiRecord;
  for (const [path, pathItemValue] of Object.entries(paths)) {
    const pathItem = pathItemValue as OpenApiRecord;
    for (const [method, operationValue] of Object.entries(pathItem)) {
      if (!["get", "post", "put", "patch", "delete"].includes(method)) continue;
      const operation = operationValue as OpenApiRecord;
      const identity = `${method.toUpperCase()} ${path}`;
      const successSchema = successSchemas[identity];
      if (successSchema === undefined) throw new Error(`openapi_success_schema_missing:${identity}`);
      const securityProfile = operation["x-patternly-security-profile"] ?? pathItem["x-patternly-security-profile"];
      const consumerScope = operation["x-patternly-consumer-scope"] ?? pathItem["x-patternly-consumer-scope"];
      if (typeof securityProfile !== "string" || !(SECURITY_PROFILES as readonly string[]).includes(securityProfile)) throw new Error(`openapi_security_profile_missing:${identity}`);
      if (typeof consumerScope !== "string" || !(CONSUMER_SCOPES as readonly string[]).includes(consumerScope)) throw new Error(`openapi_consumer_scope_missing:${identity}`);
      operation.operationId ??= identity
        .replace(/\{([^}]+)\}/gu, "by_$1")
        .replace(/[^A-Za-z0-9]+/gu, "_")
        .replace(/^_|_$/gu, "")
        .replace(/^([0-9])/u, "op_$1")
        .toLowerCase();
      const securityNames = securityRequirementNames(securityProfile as SecurityProfile);
      operation.security = securityNames.length === 0 ? [] : [Object.fromEntries(securityNames.map((name) => [name, []]))];
      operation["x-patternly-security-profile"] = securityProfile;
      operation["x-patternly-consumer-scope"] = consumerScope;

      const parameters = Array.isArray(operation.parameters) ? [...operation.parameters] : [];
      for (const name of parameterNames(path)) {
        const alreadyDeclared = parameters.some((parameterValue) => {
          const parameter = parameterValue as OpenApiRecord;
          if (typeof parameter.$ref === "string") return parameter.$ref.endsWith(`/${name === "requestId" ? "PrivacyRequestId" : name === "incidentId" ? "SecurityIncidentId" : name === "sessionId" ? "AdoptionTransferSessionId" : ""}`);
          return parameter.name === name && parameter.in === "path";
        });
        if (!alreadyDeclared) parameters.push(parameterSchema(name, path));
      }
      if (parameters.length > 0) operation.parameters = parameters;

      if (["POST", "PUT", "PATCH", "DELETE"].includes(method.toUpperCase())) {
        const requestSchema = requestSchemas[identity];
        if (requestSchema === undefined) throw new Error(`openapi_request_schema_missing:${identity}`);
        const requestBodyRequired = (operation.requestBody as OpenApiRecord | undefined)?.required !== false;
        operation.requestBody = { required: requestBodyRequired, content: { "application/json": { schema: requestSchema } } };
      }
      const responses = (operation.responses as OpenApiRecord | undefined) ?? {};
      operation.responses = responses;
      if (operation.requestBody !== undefined) {
        // The body parser runs before every guard, so these bodies are rejected first.
        for (const [status, code, clause] of [
          ["400", "invalid_request", "invalid_request before every guard and handler when a JSON content-type carries an empty or malformed body or a body that does not match Content-Length"],
          ["413", "request_too_large", "request_too_large before every guard and handler when the raw body exceeds 1 MiB"],
          ["415", "unsupported_media_type", "unsupported_media_type before every guard and handler when a body carries a content-type other than application/json or text/plain"],
        ] as const) {
          const existing = (responses[status] as OpenApiRecord | undefined) ?? {};
          const description = typeof existing.description === "string" && existing.description.length > 0 ? `${existing.description}; ${clause}` : clause;
          const documentedCodes = Array.isArray(existing["x-patternly-error-codes"])
            ? existing["x-patternly-error-codes"].filter((value): value is string => typeof value === "string")
            : undefined;
          responses[status] = { ...existing, description, ...(documentedCodes === undefined ? {} : { "x-patternly-error-codes": [...new Set([...documentedCodes, code])] }) };
        }
      }
      if (securityProfile === "bearer" || securityProfile === "app_check_bearer" || securityProfile === "app_check_optional_bearer") {
        const accountNotFound = (responses["404"] as OpenApiRecord | undefined) ?? {};
        const description = typeof accountNotFound.description === "string" && accountNotFound.description.length > 0
          ? `${accountNotFound.description}; account_not_found when the verified bearer identity has no Patternly account`
          : "account_not_found when the verified bearer identity has no Patternly account";
        const documentedCodes = Array.isArray(accountNotFound["x-patternly-error-codes"])
          ? accountNotFound["x-patternly-error-codes"].filter((value): value is string => typeof value === "string")
          : [];
        responses["404"] = {
          ...accountNotFound,
          description,
          "x-patternly-error-codes": [...new Set([...documentedCodes, "account_not_found"])],
        };
      }
      for (const [status, responseValue] of Object.entries(responses)) {
        const response = responseValue as OpenApiRecord;
        const numericStatus = Number(status);
        if (numericStatus >= 200 && numericStatus < 300 && numericStatus !== 204 && response.content === undefined) {
          response.content = { "application/json": { schema: successSchema } };
        }
        if (numericStatus >= 400) {
          response.content = { "application/json": { schema: identity === "GET /ready" && numericStatus === 503
            ? successSchema
            : identity === "POST /v1/progress/sync" && numericStatus === 409 ? { allOf: [ref("ErrorEnvelope"), ref("SyncConflictEnvelope")] }
            : { "$ref": "#/components/schemas/ErrorEnvelope" } } };
        }
      }
      const successStatus = Object.keys(responses).find((status) => Number(status) >= 200 && Number(status) < 300 && Number(status) !== 204);
      if (successStatus === undefined) {
        responses["200"] = jsonResponse("Successful response", successSchema);
      }
    }
  }
}

enrichOpenApiDocument(OPENAPI_DOCUMENT_RAW as unknown as OpenApiRecord);

export const OPENAPI_DOCUMENT = Object.freeze(OPENAPI_DOCUMENT_RAW);

export type OpenApiDocument = typeof OPENAPI_DOCUMENT;
