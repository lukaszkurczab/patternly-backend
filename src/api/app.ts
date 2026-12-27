import { isSandboxPromotionalAccessAllowed, restrictsPackagesToPromotionalAccount } from "../config/sandboxPromotionalAccess.js";
import { validateOperatorCursor } from "../modules/retention/operatorPage.js";
import { dispatchPurchaseReceipt } from "../modules/billing/purchaseReceiptDispatcher.js";
import { receiptReconciliationRequestSchema } from "../modules/billing/revenuecatWebhookStore.js";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import type { DestinationStream } from "pino";
import { createHash, createHmac, randomUUID } from "node:crypto";
import type { Environment } from "../config/environment.js";
import type { FirestoreRuntime } from "../infrastructure/firestore/client.js";
import type { IdentityTokenVerifier } from "../infrastructure/firebase/verifier.js";
import type { AppCheckTokenVerifier } from "../infrastructure/firebase/appCheckVerifier.js";
import type { OperatorTokenVerifier, VerifiedOperatorIdentity } from "../infrastructure/operator/oidcVerifier.js";
import type { OperatorAction } from "../modules/operator-access/contracts.js";
import type { RevenueCatEntitlementReader } from "../infrastructure/revenuecat/client.js";
import { OPENAPI_DOCUMENT } from "./openapi.js";
import { authenticateIdentity, authenticateRequest } from "../modules/auth/request.js";
import type { AuthenticatedIdentity } from "../modules/auth/contracts.js";
import type { BackendStores } from "../infrastructure/firestore/stores.js";
import { appAnalyticsQuerySchema, appCountSchema } from "../modules/app-analytics/contracts.js";
import { webAnalyticsQuerySchema, webDemoAnswerSchema, webPageViewSchema } from "../modules/web-analytics/contracts.js";
import type { PrivacyRequestDetails } from "../modules/privacy-requests/store.js";
import { isSyncRequestWithinBudget, parseProgressPageToken, syncRequestSchema, type ProgressPageToken, type ProgressReadCondition, type ProgressSyncState } from "../modules/progress/contracts.js";
import { BOOTSTRAP_PROGRESS_PAGE_SIZE, BootstrapQueryError, bootstrapServerTiming, composeBootstrap, parseBootstrapQuery, type BootstrapComponentResult, type BootstrapQuery } from "../modules/bootstrap/contracts.js";
import { guestMergeConfirmationSchema, guestMergeSnapshotSchema } from "../modules/users/merge.js";
import { contentReportStatusSchema, createContentReportSchema, transitionContentReportSchema, type ContentReportStatus, type ContentReportView, type OperatorContentReportDetail } from "../modules/content-reports/contracts.js";
import { accountSessionRevokeSchema, accountDeletionRequestSchema, publicDeletionStatusSchema } from "../modules/account-lifecycle/contracts.js";
import { createLogger } from "../infrastructure/logging/logger.js";
import { DataExportRateLimitError, DataExportTooLargeError } from "../modules/data-export/contracts.js";
import { createAccountPrivacyRequestSchema, createGuestPrivacyRequestSchema, exchangeGuestPrivacyCodeSchema, privacyRequestAdminActionSchema, publicPrivacySessionSchema, resendGuestPrivacyCodeSchema, PRIVACY_RIGHT_POLICIES } from "../modules/privacy-requests/contracts.js";
import { createSecurityIncidentSchema, securityIncidentActionSchema } from "../modules/security-incidents/contracts.js";
import { revenueCatEventSchema, verifyRevenueCatAuthorization } from "../modules/billing/revenuecatWebhook.js";
import { createLegalRequestSchema, createPublicLegalRequestSchema, legalRequestAdminActionSchema } from "../modules/legal-requests/contracts.js";
import { adoptionTransferApplySchema, adoptionTransferConfirmSchema, adoptionTransferPreviewSchema, adoptionTransferSealSchema, adoptionTransferStartSchema, adoptionTransferStatusSchema, adoptionTransferUploadSchema } from "../modules/users/adoptionTransfer.js";
import { z } from "zod";
import { runtimeRoute, type RuntimeRouteDescriptor } from "./openapi-validator.js";
import { normalizeRoutePath, type RouteGuard } from "./route-contract.js";
import type { ContentPackageService } from "../modules/content/packages.js";
import { ProgramPlanInvalidError } from "../modules/admin/programPlan.js";
import { isPackageId } from "../modules/content/packages.js";
import type { LegalRequestDetails } from "../modules/legal-requests/store.js";
import type { SecurityIncidentDetails } from "../modules/security-incidents/store.js";

declare module "fastify" {
  interface FastifyRequest {
    correlationId: string;
    userId: string | undefined;
    authenticatedEmail: string | undefined;
    authenticatedEmailVerified: boolean | undefined;
    authenticatedIdentity: AuthenticatedIdentity | undefined;
    authTime: number | undefined;
    expectedAuthorizationGeneration: number | undefined;
    operatorIdentity: VerifiedOperatorIdentity | undefined;
  }
  interface FastifyInstance {
    patternlyRouteInventory: RuntimeRouteDescriptor[];
  }
}

export type ApplicationDependencies = Readonly<{
  environment: Environment;
  firestore: FirestoreRuntime | null;
  verifier: IdentityTokenVerifier | null;
  appCheckVerifier: AppCheckTokenVerifier | null;
  operatorTokenVerifier?: OperatorTokenVerifier | null;
  stores: BackendStores | null;
  revenueCatEntitlementReader?: RevenueCatEntitlementReader | null;
  contentPackages?: ContentPackageService | null;
  privacyRequestEmailSender?: import("../modules/privacy-requests/store.js").PrivacyRequestEmailSender | null;
  securityIncidentEmailSender?: import("../modules/security-incidents/store.js").SecurityIncidentEmailSender | null;
  legalRequestEmailSender?: import("../modules/legal-requests/store.js").LegalRequestEmailSender | null;
  purchaseReceiptEmailSender?: import("../infrastructure/email/smtpPrivacyEmailSender.js").PurchaseReceiptEmailSender | null;
  logStream?: DestinationStream;
}>;

const operatorPrivacyActions = new Set(["require_verification", "verify_subject", "start_review", "extend", "prepare_response", "deliver", "execute_export", "close", "record_review", "close_unverified"]);
const operatorLegalActions = new Set(["start_review", "close", "set_legal_hold", "review_retention"]);
const operatorIncidentActions = new Set([
  "acknowledge_awareness", "classify", "correct_assessment", "decide_authority",
  "prepare_authority_export", "record_authority_submission", "decide_subject",
  "prepare_subject_notification", "send_subject_notification",
  "resolve_subject_notification_unknown", "reconcile_subject_notifications",
  "set_legal_hold", "release_legal_hold", "close",
]);

const operatorContentTransitionSchema = z.object({
  expectedStatus: contentReportStatusSchema,
  status: contentReportStatusSchema,
}).strict();

const RECENT_AUTH_SECONDS = 300;
const PRIVACY_REQUEST_ID_PATTERN = /^pr_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const privacyRequestId = (value: unknown): string | null => typeof value === "string" && PRIVACY_REQUEST_ID_PATTERN.test(value) ? value : null;
const SECURITY_INCIDENT_ID_PATTERN = /^si_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const securityIncidentId = (value: unknown): string | null => typeof value === "string" && SECURITY_INCIDENT_ID_PATTERN.test(value) ? value : null;
const LEGAL_REQUEST_ID_PATTERN = /^lr_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const legalRequestId = (value: unknown): string | null => typeof value === "string" && LEGAL_REQUEST_ID_PATTERN.test(value) ? value : null;
const ADOPTION_TRANSFER_SESSION_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;
const adoptionTransferSessionId = (value: unknown): string | null => typeof value === "string" && ADOPTION_TRANSFER_SESSION_ID_PATTERN.test(value) ? value : null;

const authErrorStatus = (error: unknown): number => {
  const message = error instanceof Error ? error.message : "";
  if (message === "authentication_not_configured") return 503;
  if (message === "firestore_not_ready") return 503;
  if (message === "account_not_found") return 404;
  if (message === "authentication_required" || message === "account_deleted" || message === "authorization_generation_required" || message === "authorization_generation_invalid" || message === "authorization_generation_stale" || message === "firebase_authorization_generation_invalid" || message.startsWith("firebase_")) return 401;
  if (message === "authorization_generation_conflict") return 409;
  return 500;
};

/** Body-parser client errors, raised before every route guard, mapped to bounded public codes. */
const BODY_PARSER_CLIENT_ERRORS: ReadonlyMap<string, Readonly<{ status: 400 | 413 | 415; code: string }>> = new Map([
  ["FST_ERR_CTP_EMPTY_JSON_BODY", { status: 400, code: "invalid_request" }],
  ["FST_ERR_CTP_INVALID_JSON_BODY", { status: 400, code: "invalid_request" }],
  ["FST_ERR_CTP_INVALID_CONTENT_LENGTH", { status: 400, code: "invalid_request" }],
  ["FST_ERR_CTP_BODY_TOO_LARGE", { status: 413, code: "request_too_large" }],
  ["FST_ERR_CTP_INVALID_MEDIA_TYPE", { status: 415, code: "unsupported_media_type" }],
]);

function bodyParserClientError(error: unknown): Readonly<{ status: 400 | 413 | 415; code: string }> | undefined {
  return typeof error === "object" && error !== null ? BODY_PARSER_CLIENT_ERRORS.get(String((error as { code?: unknown }).code)) : undefined;
}

const errorCode = (error: unknown): string => {
  const message = error instanceof Error ? error.message : "internal_error";
  if (message === "version_conflict") return "version_conflict";
  if (message === "account_revision_conflict") return "account_revision_conflict";
  if (message === "merge_preview_mismatch") return "merge_preview_mismatch";
  if (message === "merge_resolution_incomplete") return "merge_resolution_incomplete";
  if (message === "merge_resolution_mismatch") return "merge_resolution_mismatch";
  if (message === "merge_conflict_requires_manual_resolution") return "merge_conflict_requires_manual_resolution";
  if (message === "active_session_adoption_blocked") return "active_session_adoption_blocked";
  if (message === "journal_recovery_required") return "journal_recovery_required";
  if (message === "mutation_id_reuse") return "mutation_id_reuse";
  if (message === "progress_fingerprint_mismatch") return "progress_fingerprint_mismatch";
  if (message === "goal_plan_bundle_invalid") return "goal_plan_bundle_invalid";
  if (message === "progress_state_too_large") return "progress_state_too_large";
  if (message === "sync_request_too_large") return "sync_request_too_large";
  if (message === "progress_pagination_token_invalid") return "progress_pagination_token_invalid";
  if (message === "progress_generation_conflict") return "progress_generation_conflict";
  if (message === "content_identity_schema_conflict") return "content_identity_schema_conflict";
  if (message.startsWith("adoption_transfer_")) return message;
  if (message === "firestore_not_ready") return "firestore_not_ready";
  if (message === "authentication_required") return "authentication_required";
  if (message === "authentication_not_configured") return "authentication_not_configured";
  if (message === "recent_reauthentication_required") return "recent_reauthentication_required";
  if (message === "authorization_generation_required") return "authorization_generation_required";
  if (message === "authorization_generation_invalid" || message === "firebase_authorization_generation_invalid") return "authorization_generation_invalid";
  if (message === "authorization_generation_stale") return "authorization_generation_stale";
  if (message === "authorization_generation_conflict") return "authorization_generation_conflict";
  if (message === "account_deleted") return "account_deleted";
  if (message === "account_not_found") return "account_not_found";
  if (message === "legal_acceptance_required") return "legal_acceptance_required";
  if (message === "remote_deletion_pending") return "remote_deletion_pending";
  if (message === "session_revocation_failed") return "session_revocation_failed";
  if (message === "session_revocation_operation_conflict") return "session_revocation_operation_conflict";
  if (message === "app_check_required") return "app_check_required";
  if (message === "app_check_invalid") return "app_check_invalid";
  if (message === "content_report_not_found") return "content_report_not_found";
  if (message === "content_report_transition_invalid") return "content_report_transition_invalid";
  if (message === "data_export_rate_limited") return "data_export_rate_limited";
  if (message === "data_export_too_large") return "data_export_too_large";
  if (message === "privacy_request_not_found") return "privacy_request_not_found";
  if (message === "privacy_request_revision_conflict") return "privacy_request_revision_conflict";
  if (message === "privacy_request_transition_invalid") return "privacy_request_transition_invalid";
  if (message === "privacy_request_extension_invalid") return "privacy_request_extension_invalid";
  if (message === "privacy_request_subject_unverified") return "privacy_request_subject_unverified";
  if (message === "privacy_request_executor_required") return "privacy_request_executor_required";
  if (message === "privacy_request_executor_unavailable") return "privacy_request_executor_unavailable";
  if (message === "privacy_request_rate_limited") return "privacy_request_rate_limited";
  if (message === "privacy_email_unavailable") return "privacy_email_unavailable";
  if (message.startsWith("legal_request_")) return message;
  if (message.startsWith("security_incident_")) return message;
  return "internal_error";
};

const ACCOUNT_SYNC_REJECTED_EVENT = "account_sync_rejected" as const;
const ACCOUNT_SYNC_REJECTION_CODES = new Set([
  "invalid_request",
  "version_conflict",
  "account_revision_conflict",
  "progress_fingerprint_mismatch",
  "goal_plan_bundle_invalid",
  "progress_state_too_large",
  "sync_request_too_large",
  "progress_pagination_token_invalid",
  "progress_generation_conflict",
  "authorization_generation_conflict",
  "mutation_id_reuse",
  "content_identity_schema_conflict",
  "merge_preview_mismatch",
  "merge_resolution_incomplete",
  "merge_resolution_mismatch",
  "merge_conflict_requires_manual_resolution",
  "active_session_adoption_blocked",
  "journal_recovery_required",
]);

type AccountSyncRejectionStage = "sync" | "preview" | "confirm";

function accountSyncRejectionCode(value: unknown): string {
  const candidate = value instanceof Error ? value.message : typeof value === "string" ? value : "";
  return ACCOUNT_SYNC_REJECTION_CODES.has(candidate) ? candidate : "unknown";
}

function logAccountSyncRejection(request: FastifyRequest, stage: AccountSyncRejectionStage, code: unknown): void {
  request.log.warn(
    {
      event: ACCOUNT_SYNC_REJECTED_EVENT,
      stage,
      code: accountSyncRejectionCode(code),
      correlationId: request.correlationId,
    },
    ACCOUNT_SYNC_REJECTED_EVENT,
  );
}

const WEB_COUNTS_PER_MINUTE = 120;
const APP_COUNTS_PER_MINUTE = 600;

/** A per-process ceiling that bounds Firestore cost under abuse without having to remember who called. */
function minuteCeiling(limit: number): () => boolean {
  let minute = 0;
  let used = 0;
  return () => {
    const current = Math.floor(Date.now() / 60_000);
    if (current !== minute) { minute = current; used = 0; }
    return ++used <= limit;
  };
}

function requireStores(dependencies: ApplicationDependencies): BackendStores {
  if (!dependencies.stores) throw new Error("firestore_not_ready");
  return dependencies.stores;
}

/*
 * Shared readers for the start-up routes. Each returns the exact status and
 * JSON body of its standalone route, so GET /v1/bootstrap cannot drift from
 * GET /v1/me, /v1/entitlements, /v1/progress and /v1/tracks. A thrown error is
 * what the standalone route would have surfaced as HTTP 500 internal_error.
 */
async function readMeResult(dependencies: ApplicationDependencies, userId: string): Promise<BootstrapComponentResult> {
  const profile = await requireStores(dependencies).users.readProfile(userId);
  if (!profile) return { status: 404, body: { error: { code: "user_not_found" } } };
  return { status: 200, body: { user: profile } };
}

async function readEntitlementsResult(dependencies: ApplicationDependencies, userId: string): Promise<BootstrapComponentResult> {
  const unavailable = (code: string): BootstrapComponentResult => ({ status: 503, body: { error: { code } } });
  if (!dependencies.revenueCatEntitlementReader) return unavailable("revenuecat_read_unavailable");
  try {
    if (!await requireStores(dependencies).revenueCatWebhook.identityAvailable(userId)) return unavailable("identity_reconciliation_required");
    const result = await dependencies.revenueCatEntitlementReader.read(userId);
    if (result.reason === "identity_conflict") {
      await requireStores(dependencies).revenueCatWebhook.markIdentityConflict(userId);
      return unavailable("identity_reconciliation_required");
    }
    if (!await requireStores(dependencies).revenueCatWebhook.identityAvailable(userId)) return unavailable("identity_reconciliation_required");
    if (result.state === "unavailable") return unavailable("revenuecat_read_unavailable");
    return { status: 200, body: { serverObservedAt: new Date().toISOString(), entitlements: [{ accountId: userId, ...result, source: "revenuecat" }] } };
  } catch {
    return unavailable("revenuecat_read_unavailable");
  }
}

async function readProgressResult(
  dependencies: ApplicationDependencies,
  userId: string,
  expectedAuthorizationGeneration: number,
  pageSize: number,
  token: ProgressPageToken | null,
  condition: ProgressReadCondition | undefined,
): Promise<BootstrapComponentResult> {
  try {
    const progress = requireStores(dependencies).progress;
    const body = condition !== undefined
      ? await progress.readPage(userId, expectedAuthorizationGeneration, pageSize, token, condition)
      : await progress.readPage(userId, expectedAuthorizationGeneration, pageSize, token);
    return { status: 200, body };
  } catch (error) {
    const code = errorCode(error);
    if (code === "progress_generation_conflict" || code === "content_identity_schema_conflict") return { status: 409, body: { error: { code } } };
    const status = authErrorStatus(error);
    if (status !== 500) return { status, body: { error: { code } } };
    throw error;
  }
}

async function readTracksResult(dependencies: ApplicationDependencies, userId: string): Promise<BootstrapComponentResult> {
  return { status: 200, body: { tracks: await requireStores(dependencies).tracks.readAccess(userId) } };
}

function sendComponentResult(reply: FastifyReply, result: BootstrapComponentResult): unknown {
  if (result.status === 200) return result.body;
  return reply.code(result.status).send(result.body);
}

async function readBootstrap(request: FastifyRequest, dependencies: ApplicationDependencies, query: BootstrapQuery) {
  const userId = request.userId!;
  const generation = request.expectedAuthorizationGeneration!;
  return composeBootstrap(query.include, {
    me: () => readMeResult(dependencies, userId),
    entitlements: () => readEntitlementsResult(dependencies, userId),
    // Always the conditional first page: snapshotToken/snapshotScope are needed to continue or revalidate.
    progress: () => readProgressResult(dependencies, userId, generation, BOOTSTRAP_PROGRESS_PAGE_SIZE, null, query.progressCondition),
    tracks: () => readTracksResult(dependencies, userId),
  }, (component, error) => {
    request.log.error({ event: "request_failed", component, code: errorCode(error), correlationId: request.correlationId }, "bootstrap_component_failed");
    return { status: 500, body: { error: { code: "internal_error", correlationId: request.correlationId } } };
  });
}

function adoptionTransferErrorResponse(error: unknown, reply: FastifyReply): boolean {
  const message = error instanceof Error ? error.message : "internal_error";
  if (!message.startsWith("adoption_transfer_") && !["active_session_adoption_blocked", "journal_recovery_required", "progress_fingerprint_mismatch", "goal_plan_bundle_invalid", "content_identity_schema_conflict", "authorization_generation_conflict", "account_deleted"].includes(message)) return false;
  if (message === "authorization_generation_conflict") {
    reply.code(409).send({ error: { code: message } });
    return true;
  }
  if (message === "account_deleted") {
    reply.code(401).send({ error: { code: message } });
    return true;
  }
  const notFound = message === "adoption_transfer_not_found";
  const tooLarge = message === "adoption_transfer_record_limit" || message.includes("too_large");
  const conflict = message.includes("conflict") || message.includes("mismatch") || message.includes("stale") || message.includes("precondition") || message.includes("duplicate") || message.includes("generation") || message.includes("cursor") || message.includes("incomplete") || message.includes("sequence");
  const status = notFound ? 404 : tooLarge ? 413 : conflict || message === "active_session_adoption_blocked" || message === "journal_recovery_required" || message === "content_identity_schema_conflict" ? 409 : 400;
  reply.code(status).send({ error: { code: errorCode(error) } });
  return true;
}

async function protectOptional(request: FastifyRequest, reply: FastifyReply, dependencies: ApplicationDependencies): Promise<void> {
  if (request.headers.authorization === undefined) return;
  await protect(request, reply, dependencies);
}

async function verifyMobileAppCheck(request: FastifyRequest, reply: FastifyReply, dependencies: ApplicationDependencies): Promise<boolean> {
  try {
    if (!dependencies.appCheckVerifier) throw new Error("app_check_not_configured");
    const header = request.headers["x-firebase-appcheck"];
    if (typeof header !== "string" || header.length === 0) throw new Error("app_check_required");
    await dependencies.appCheckVerifier.verify(header);
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : "app_check_invalid";
    const status = message === "app_check_not_configured" ? 503 : 401;
    const code = status === 503 ? "app_check_not_configured" : message === "app_check_required" ? "app_check_required" : "app_check_invalid";
    request.log.warn({ event: "app_check_rejected", code, correlationId: request.correlationId }, "app_check_rejected");
    reply.code(status).send({ error: { code } });
    return false;
  }
}

async function protectWithAppCheckAndOptionalAuth(request: FastifyRequest, reply: FastifyReply, dependencies: ApplicationDependencies): Promise<void> {
  if (await verifyMobileAppCheck(request, reply, dependencies)) await protectOptional(request, reply, dependencies);
}

async function protect(request: FastifyRequest, reply: FastifyReply, dependencies: ApplicationDependencies): Promise<void> {
  try {
    const stores = requireStores(dependencies);
    const authenticated = await authenticateRequest(request, dependencies.verifier, stores.users);
    request.userId = authenticated.userId;
    request.authenticatedIdentity = authenticated.identity;
    request.authenticatedEmail = authenticated.identity.email;
    request.authenticatedEmailVerified = authenticated.identity.emailVerified;
    request.authTime = authenticated.authTime;
    request.expectedAuthorizationGeneration = authenticated.expectedAuthorizationGeneration;
  } catch (error) {
    const status = authErrorStatus(error);
    const message = error instanceof Error ? error.message : "";
    const code = message === "account_deleted" || message === "account_not_found" || message.startsWith("authorization_generation_") || message === "firebase_authorization_generation_invalid"
      ? errorCode(error)
      : status === 401 ? "authentication_required" : errorCode(error);
    reply.code(status).send({ error: { code } });
  }
}

async function protectIdentity(request: FastifyRequest, reply: FastifyReply, dependencies: ApplicationDependencies): Promise<void> {
  try {
    const authenticated = await authenticateIdentity(request, dependencies.verifier);
    request.authenticatedIdentity = authenticated.identity;
    request.authenticatedEmail = authenticated.identity.email;
    request.authenticatedEmailVerified = authenticated.identity.emailVerified;
    request.authTime = authenticated.authTime;
  } catch (error) {
    const status = authErrorStatus(error);
    reply.code(status).send({ error: { code: status === 401 ? "authentication_required" : errorCode(error) } });
  }
}

function requireRecentReauthentication(request: FastifyRequest, reply: FastifyReply): boolean {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const authTime = request.authTime;
  if (typeof authTime === "number" && nowSeconds - authTime <= RECENT_AUTH_SECONDS && authTime <= nowSeconds + 30) return true;
  reply.code(401).send({ error: { code: "recent_reauthentication_required" } });
  return false;
}

function requireAdministrator(request: FastifyRequest, reply: FastifyReply, dependencies: ApplicationDependencies): boolean {
  const administratorEmail = dependencies.environment.administratorEmail;
  if (!administratorEmail || request.authenticatedEmailVerified !== true || request.authenticatedEmail?.toLowerCase() !== administratorEmail) {
    reply.code(403).send({ error: { code: "administrator_required" } });
    return false;
  }
  return true;
}

function operatorError(error: unknown, reply: FastifyReply, family: "content_report" | "privacy_request" | "legal_request" | "security_incident"): boolean {
  const message = error instanceof Error ? error.message : "";
  if (message === `${family}_not_found`) {
    reply.code(404).send({ error: { code: message } });
    return true;
  }
  const domainPrefix = `${family}_`;
  if (message.startsWith(domainPrefix) || message === "operator_action_unavailable" || message === "retention_review_date_invalid") {
    const code = message.includes("email_unavailable") || message.includes("executor_required") || message.includes("operator_action_unavailable")
      ? "operator_action_unavailable"
      : message;
    reply.code(409).send({ error: { code } });
    return true;
  }
  return false;
}

async function executePrivacyRequestExport(
  dependencies: ApplicationDependencies,
  requestId: string,
  actorId: string,
  expectedRevision: number,
): Promise<PrivacyRequestDetails> {
  const stores = requireStores(dependencies);
  const privacy = stores.privacyRequests;
  const context = await privacy.readExecutionContext(requestId);
  if (!context) throw new Error("privacy_request_not_found");
  if (context.revision !== expectedRevision) throw new Error("privacy_request_revision_conflict");
  if (context.channel !== "account" || !context.userId || (context.right !== "access" && context.right !== "portability")) {
    throw new Error("privacy_request_executor_unavailable");
  }
  const stableExportId = `export_${createHash("sha256").update(`privacy:${requestId}`, "utf8").digest("base64url").slice(0, 32)}`;
  let result: PrivacyRequestDetails | null = null;
  await stores.dataExport.create(context.userId, {
    kind: "admin_privacy_request",
    administratorUserId: actorId,
    privacyRequestId: requestId,
    expectedRevision,
  }, stableExportId, async (exported) => {
    result = await privacy.prepareExecutedResponse(
      requestId,
      actorId,
      expectedRevision,
      exported.serialized,
      `${context.right === "access" ? "article_15_export" : "portability_export"}:${exported.exportId}`,
    );
  });
  if (!result) throw new Error("privacy_request_executor_incomplete");
  return result;
}

function projectSecurityIncidentListItem(incident: import("../modules/security-incidents/store.js").SecurityIncidentListItem) {
  return Object.freeze({
    incidentId: incident.incidentId,
    classification: incident.classification,
    authorityDecision: incident.authorityDecision,
    authorityDeliveryStatus: incident.authorityDeliveryStatus,
    subjectDecision: incident.subjectDecision,
    subjectNotificationStatus: incident.subjectNotificationStatus,
    awarenessAt: incident.awarenessAt,
    authorityDeadlineAt: incident.authorityDeadlineAt,
    closedAt: incident.closedAt,
    revision: incident.revision,
    legalHold: incident.legalHold,
    legalHoldReviewBy: incident.legalHoldReviewBy,
    nextReviewAt: incident.nextReviewAt ?? null,
    reviewReason: incident.reviewReason ?? null,
    nextAction: incident.nextAction,
  });
}

function projectOperatorSecurityIncidentDetails(incident: SecurityIncidentDetails) {
  return Object.freeze({
    ...projectSecurityIncidentListItem(incident),
    title: incident.title,
    details: incident.details,
    assessment: projectOperatorSecurityAssessment(incident.assessment),
    createdAt: incident.createdAt,
    updatedAt: incident.updatedAt,
    authorityExportVersion: incident.authorityExportVersion,
    assessmentVersion: incident.assessmentVersion,
    authorityReason: incident.authorityReason,
    subjectReason: incident.subjectReason,
    authoritySubmissionReference: incident.authoritySubmissionReference,
    subjectNotifications: Object.freeze(incident.subjectNotifications.map(({ recipientPseudonym, snapshotVersion, status, deliveryId }) => Object.freeze({ recipientPseudonym, snapshotVersion, status, deliveryId }))),
    preparedRecipients: Object.freeze(incident.preparedRecipients.map(({ recipientPseudonym, snapshotVersion }) => Object.freeze({ recipientPseudonym, snapshotVersion }))),
    auditHistory: Object.freeze(incident.auditHistory.map(({ event, actorPseudonym, at, revision, assessmentVersion }) => Object.freeze({ event, actorPseudonym, at, revision, assessmentVersion }))),
  });
}

function projectOperatorSecurityAssessment(assessment: Readonly<Record<string, unknown>>) {
  const keys = ["details", "detectedAt", "occurredAt", "containedAt", "categories", "dataSubjectCount", "recordCount", "specialData", "confidentialityImpact", "integrityImpact", "availabilityImpact", "consequences", "likelihood", "severity", "containment", "remediation", "prevention", "postmortem"] as const;
  return Object.freeze(Object.fromEntries(keys.filter((key) => Object.hasOwn(assessment, key)).map((key) => [key, assessment[key]])));
}

function projectOperatorPrivacyRequestDetails(request: PrivacyRequestDetails) {
  return Object.freeze({
    requestId: request.requestId,
    right: request.right,
    channel: request.channel,
    status: request.status,
    outcome: request.outcome,
    receivedAt: request.receivedAt,
    deadlineAt: request.deadlineAt,
    deliveredAt: request.deliveredAt,
    extendedAt: request.extendedAt,
    revision: request.revision,
    narrative: request.narrative,
    reportSubmissionIds: request.reportSubmissionIds,
    reason: request.reason,
    executionEvidence: request.executionEvidence,
    responseAvailableUntil: request.responseAvailableUntil,
    subjectVerified: request.subjectVerified,
    extensionNoticeStatus: request.extensionNoticeStatus,
    nextReviewAt: request.nextReviewAt,
    reviewReason: request.reviewReason,
  });
}

function projectOperatorLegalRequestDetails(request: LegalRequestDetails) {
  return Object.freeze({
    requestId: request.requestId,
    kind: request.kind,
    status: request.status,
    receivedAt: request.receivedAt,
    responseDueAt: request.responseDueAt,
    answeredAt: request.answeredAt,
    retentionUntil: request.retentionUntil,
    legalHold: request.legalHold,
    legalHoldReviewBy: request.legalHoldReviewBy,
    nextReviewAt: request.nextReviewAt ?? null,
    reviewReason: request.reviewReason ?? null,
    revision: request.revision,
    narrative: request.narrative,
    transactionId: request.transactionId,
  });
}

function projectOperatorContentReport(report: ContentReportView) {
  return Object.freeze({
    clientSubmissionId: report.clientSubmissionId,
    trackId: report.trackId,
    contentVersion: report.contentVersion,
    itemId: report.itemId,
    reason: report.reason,
    status: report.status,
    createdAt: report.createdAt,
    updatedAt: report.updatedAt,
  });
}

function projectOperatorContentReportDetail(report: OperatorContentReportDetail) {
  return Object.freeze({
    clientSubmissionId: report.clientSubmissionId,
    trackId: report.trackId,
    contentVersion: report.contentVersion,
    itemId: report.itemId,
    reason: report.reason,
    description: report.description,
    context: Object.freeze({
      releasePackageId: report.context.releasePackageId,
      trackNode: report.context.trackNode,
      modeRoute: report.context.modeRoute,
      locale: report.context.locale,
      appBuild: report.context.appBuild,
      platform: report.context.platform,
      occurredAt: report.context.occurredAt,
    }),
    linkage: report.linkage,
    status: report.status,
    createdAt: report.createdAt,
    updatedAt: report.updatedAt,
  });
}

type RoutePreHandler = (request: FastifyRequest, reply: FastifyReply) => Promise<void> | void;

type RouteFunction = (...args: never[]) => unknown;
const routeProtections = new WeakMap<RouteFunction, RouteGuard>();

function observedGuard(handler: unknown): RouteGuard | null {
  if (typeof handler !== "function") return null;
  return routeProtections.get(handler as RouteFunction) ?? null;
}

function createBearerGuard(dependencies: ApplicationDependencies): RoutePreHandler {
  const guard: RoutePreHandler = async (request, reply) => { await protect(request, reply, dependencies); };
  routeProtections.set(guard as RouteFunction, "bearer");
  return guard;
}

/** Bearer token only, no generation claim: a browser sign-in on the public website never carries one. */
function createVerifyOnlyBearerGuard(dependencies: ApplicationDependencies): RoutePreHandler {
  const guard: RoutePreHandler = async (request, reply) => { await protectIdentity(request, reply, dependencies); };
  routeProtections.set(guard as RouteFunction, "bearer");
  return guard;
}

function createAccountExportGuard(dependencies: ApplicationDependencies): RoutePreHandler {
  const guard: RoutePreHandler = async (request, reply) => {
    reply.header("cache-control", "private, no-store");
    if (await verifyMobileAppCheck(request, reply, dependencies)) await protect(request, reply, dependencies);
  };
  routeProtections.set(guard as RouteFunction, "app_check_bearer");
  return guard;
}

function createAppCheckGuard(dependencies: ApplicationDependencies): RoutePreHandler {
  const guard: RoutePreHandler = async (request, reply) => { await protectWithAppCheckAndOptionalAuth(request, reply, dependencies); };
  routeProtections.set(guard as RouteFunction, "app_check_optional_bearer");
  return guard;
}

function createAppCheckBearerGuard(dependencies: ApplicationDependencies): RoutePreHandler {
  const guard: RoutePreHandler = async (request, reply) => {
    if (await verifyMobileAppCheck(request, reply, dependencies)) await protect(request, reply, dependencies);
  };
  routeProtections.set(guard as RouteFunction, "app_check_bearer");
  return guard;
}

function createAppCheckVerifyOnlyBearerGuard(dependencies: ApplicationDependencies): RoutePreHandler {
  const guard: RoutePreHandler = async (request, reply) => {
    if (await verifyMobileAppCheck(request, reply, dependencies)) await protectIdentity(request, reply, dependencies);
  };
  routeProtections.set(guard as RouteFunction, "app_check_verify_only_bearer");
  return guard;
}

function createAppCheckOnlyGuard(dependencies: ApplicationDependencies): RoutePreHandler {
  const guard: RoutePreHandler = async (request, reply) => { await verifyMobileAppCheck(request, reply, dependencies); };
  routeProtections.set(guard as RouteFunction, "app_check_only");
  return guard;
}

function createAdminGuard(dependencies: ApplicationDependencies): RoutePreHandler {
  const guard: RoutePreHandler = async (request, reply) => {
    if (!dependencies.environment.adminWebOrigin || dependencies.environment.nodeEnv === "production") {
      reply.code(404).send({ error: { code: "admin_unavailable" } });
      return;
    }
    await protectIdentity(request, reply, dependencies);
    if (!reply.sent) {
      const identity = request.authenticatedIdentity!;
      request.userId = `admin_${createHash("sha256").update(`${identity.provider}:${identity.subject}`, "utf8").digest("hex")}`;
      requireAdministrator(request, reply, dependencies);
    }
  };
  routeProtections.set(guard as RouteFunction, "admin");
  return guard;
}

function createOperatorGuard(dependencies: ApplicationDependencies, action: OperatorAction): RoutePreHandler {
  const guard: RoutePreHandler = async (request, reply) => {
    const verifier = dependencies.operatorTokenVerifier;
    if (!verifier) {
      reply.code(503).send({ error: { code: "operator_unavailable" } });
      return;
    }
    const authorization = request.headers.authorization;
    const match = typeof authorization === "string" ? /^Bearer ([^\s]+)$/iu.exec(authorization) : null;
    if (!match?.[1]) {
      reply.code(401).send({ error: { code: "operator_token_invalid" } });
      return;
    }
    try {
      request.operatorIdentity = await verifier.verifyAndAuthorize(match[1], action);
    } catch {
      reply.code(401).send({ error: { code: "operator_token_invalid" } });
    }
  };
  routeProtections.set(guard as RouteFunction, "operator");
  return guard;
}

function routeGuard(profile: RouteGuard, dependencies: ApplicationDependencies, operatorAction?: OperatorAction): RoutePreHandler {
  if (profile === "bearer") return createBearerGuard(dependencies);
  if (profile === "app_check_bearer") return createAppCheckBearerGuard(dependencies);
  if (profile === "app_check_verify_only_bearer") return createAppCheckVerifyOnlyBearerGuard(dependencies);
  if (profile === "app_check_only") return createAppCheckOnlyGuard(dependencies);
  if (profile === "app_check_optional_bearer") return createAppCheckGuard(dependencies);
  if (profile === "operator") {
    if (operatorAction === undefined) throw new Error("operator_route_action_required");
    return createOperatorGuard(dependencies, operatorAction);
  }
  if (profile === "admin") return createAdminGuard(dependencies);
  throw new Error(`route_guard_not_supported:${profile}`);
}

type RouteHandler = (request: FastifyRequest, reply: FastifyReply) => Promise<unknown> | unknown;

/** A store sheet may only follow a fresh, account-wide negative provider read. */
async function assertPurchaseAvailable(dependencies: ApplicationDependencies, accountId: string): Promise<void> {
  const store = requireStores(dependencies).revenueCatWebhook;
  if (!await store.identityAvailable(accountId)) throw new Error("identity_reconciliation_required");
  const reader = dependencies.revenueCatEntitlementReader;
  if (!reader) throw new Error("revenuecat_read_unavailable");
  let result: Awaited<ReturnType<typeof reader.read>>;
  try { result = await reader.read(accountId); }
  catch { throw new Error("revenuecat_read_unavailable"); }
  if (result.reason === "identity_conflict") {
    await store.markIdentityConflict(accountId);
    throw new Error("identity_reconciliation_required");
  }
  if (!await store.identityAvailable(accountId)) throw new Error("identity_reconciliation_required");
  if (result.state === "unavailable") throw new Error("revenuecat_read_unavailable");
  if (["active", "grace", "hold"].includes(result.state)
    || result.sources.some((source) => ["active", "grace", "hold", "paused"].includes(source.state))) {
    throw new Error("purchase_subscription_exists");
  }
}

function createWebhookHandler(dependencies: ApplicationDependencies): RouteHandler {
  const handler: RouteHandler = async (request, reply) => {
    const configuration = dependencies.environment;
    if (!configuration.revenueCatWebhookSecret || (!configuration.premiumMap && (configuration.nodeEnv !== "test" || !configuration.revenueCatProjectId || !configuration.revenueCatAppId || !configuration.revenueCatEntitlementId || !configuration.revenueCatProductId || !configuration.revenueCatWebhookEnvironment))) return reply.code(503).send({ error: { code: "revenuecat_not_configured" } });
    if (!verifyRevenueCatAuthorization(request.headers.authorization, configuration.revenueCatWebhookSecret)) return reply.code(401).send({ error: { code: "revenuecat_webhook_unauthorized" } });
    const envelope = request.body as { event?: unknown } | null;
    const parsed = revenueCatEventSchema.safeParse(envelope?.event);
    if (!parsed.success) return reply.code(400).send({ error: { code: "invalid_request" } });
    try {
      const store = requireStores(dependencies).revenueCatWebhook;
      const result = await store.process(parsed.data, configuration.revenueCatAppId ?? "", configuration.premiumMap?.environment ?? configuration.revenueCatWebhookEnvironment!, configuration.premiumMap?.entitlementId ?? configuration.revenueCatEntitlementId!, configuration.revenueCatProductId ?? "", dependencies.revenueCatEntitlementReader ?? undefined);
      const deliveryError = await dispatchPurchaseReceipt(store, result, dependencies.purchaseReceiptEmailSender);
      if (deliveryError) return reply.code(503).send({ error: { code: deliveryError } });
      if (result.refreshPending) return reply.code(503).send({ error: { code: "revenuecat_read_unavailable" } });
      return reply.code(200).send({ outcome: result.outcome, duplicate: result.duplicate });
    } catch (error) {
      if (error instanceof Error && error.message === "event_timestamp_future") return reply.code(400).send({ error: { code: "invalid_request" } });
      throw error;
    }
  };
  routeProtections.set(handler as RouteFunction, "webhook");
  return handler;
}

function observedRouteProtection(route: Readonly<{ preHandler?: unknown; handler?: unknown }>): string {
  const preHandlers = route.preHandler === undefined ? [] : Array.isArray(route.preHandler) ? route.preHandler : [route.preHandler];
  if (preHandlers.length > 0) {
    const protections = preHandlers.map((handler) => observedGuard(handler));
    const first = protections[0];
    if (first !== undefined && first !== null && protections.every((protection) => protection === first)) return first;
    return "unknown";
  }
  return observedGuard(route.handler) ?? "none";
}

function openApiOperationForRoute(method: string, path: string): Readonly<Record<string, unknown>> | undefined {
  const paths = OPENAPI_DOCUMENT.paths as unknown as Record<string, unknown>;
  const pathItem = paths[normalizeRoutePath(path)];
  if (typeof pathItem !== "object" || pathItem === null || Array.isArray(pathItem)) return undefined;
  const operation = (pathItem as Record<string, unknown>)[method.toLowerCase()];
  return typeof operation === "object" && operation !== null && !Array.isArray(operation)
    ? operation as Readonly<Record<string, unknown>>
    : undefined;
}

export function buildApplication(dependencies: ApplicationDependencies) {
  const app = Fastify({
    loggerInstance: createLogger(dependencies.environment, dependencies.logStream),
    genReqId: () => randomUUID(),
    // SEC-BE-01: on Cloud Run (`*.run.app`, no load balancer) the socket peer is the Google front end
    // at a link-local address and it appends the real client as the last X-Forwarded-For element,
    // after the client-supplied ones (sandbox probe 25.11.2026). Trust only that peer, so
    // `request.ip` is the appended client. `true` would let clients spoof it, and Fastify treats a
    // numeric hop count as trusting nobody. Every other peer keeps its socket address (fail closed);
    // an external load balancer in front of Cloud Run would need its own range added here.
    trustProxy: "169.254.0.0/16",
  });
  const runtimeRoutes: RuntimeRouteDescriptor[] = [];
  app.decorate("patternlyRouteInventory", runtimeRoutes);
  app.addHook("onRoute", (route) => {
    const methods = typeof route.method === "string" ? [route.method] : route.method;
    for (const method of methods) {
      if (method.toUpperCase() === "HEAD") continue;
      runtimeRoutes.push(runtimeRoute(
        method,
        route.url,
        openApiOperationForRoute(method, route.url),
        observedRouteProtection(route),
        !["GET", "HEAD"].includes(method.toUpperCase()),
      ));
    }
  });
  app.decorateRequest("correlationId", "");
  app.decorateRequest("userId", undefined);
  app.decorateRequest("authenticatedEmail", undefined);
  app.decorateRequest("authenticatedEmailVerified", undefined);
  app.decorateRequest("authenticatedIdentity", undefined);
  app.decorateRequest("authTime", undefined);
  app.decorateRequest("operatorIdentity", undefined);
  app.addHook("onRequest", async (request, reply) => {
    request.correlationId = request.id;
    reply.header("x-correlation-id", request.id);
    if (request.url.startsWith("/v1/operator/")) reply.header("cache-control", "private, no-store");
    const origin = request.headers.origin;
    const isAdminRoute = request.url.startsWith("/v1/admin/");
    if (isAdminRoute && dependencies.environment.nodeEnv === "production") {
      return reply.code(404).send({ error: { code: "admin_unavailable" } });
    }
    if (isAdminRoute && typeof origin === "string" && origin === dependencies.environment.adminWebOrigin) {
      reply.header("access-control-allow-origin", origin);
      reply.header("access-control-allow-headers", "authorization, content-type");
      reply.header("access-control-allow-methods", "GET, POST, PATCH, OPTIONS");
      reply.header("vary", "Origin");
    }
    if (isAdminRoute && request.method === "OPTIONS") {
      if (typeof origin !== "string" || origin !== dependencies.environment.adminWebOrigin) return reply.code(403).send({ error: { code: "origin_not_allowed" } });
      return reply.code(204).send();
    }
    // CORS lets the public website's browser call these routes; it authenticates nobody.
    const publicWebOrigin = dependencies.environment.publicWebOrigin;
    const isWebRoute = request.url.startsWith("/v1/web/");
    const isPublicWebOrigin = publicWebOrigin !== undefined && origin === publicWebOrigin;
    if (isWebRoute && isPublicWebOrigin) {
      reply.header("access-control-allow-origin", publicWebOrigin);
      reply.header("access-control-allow-headers", "authorization, content-type");
      reply.header("access-control-allow-methods", "POST, OPTIONS");
      reply.header("vary", "Origin");
    }
    if (isWebRoute && request.method === "OPTIONS") {
      if (!isPublicWebOrigin) return reply.code(403).send({ error: { code: "origin_not_allowed" } });
      return reply.code(204).send();
    }
  });
  app.setErrorHandler((error, request, reply) => {
    // The body parser runs before every route guard, so an empty, malformed,
    // oversized, length-mismatched or unsupported body never reaches App Check,
    // authentication or a handler. Answer it as a bounded client error without
    // echoing parser details.
    const clientError = bodyParserClientError(error);
    if (clientError !== undefined) {
      request.log.warn({ event: "request_rejected", code: clientError.code, correlationId: request.correlationId }, "request_rejected");
      if (reply.sent) return;
      reply.code(clientError.status).send({ error: { code: clientError.code } });
      return;
    }
    request.log.error({ event: "request_failed", code: errorCode(error), correlationId: request.correlationId }, "request_failed");
    if (reply.sent) return;
    reply.code(500).send({ error: { code: "internal_error", correlationId: request.correlationId } });
  });

  app.get("/health", async () => ({ status: "ok", service: "patternly-backend" }));
  app.get("/ready", async (_request, reply) => {
    let firestore = false;
    if (dependencies.firestore) {
      try { firestore = await dependencies.firestore.ping(); } catch { firestore = false; }
    }
    const authentication = dependencies.verifier !== null && dependencies.appCheckVerifier !== null;
    const providerReader = dependencies.environment.nodeEnv !== "production" || dependencies.revenueCatEntitlementReader != null;
    const target = dependencies.environment.contentPackageReadiness;
    let contentPackages = false;
    if (dependencies.contentPackages && target) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        contentPackages = await Promise.race([
          dependencies.contentPackages.describeCurrent(target.trackId, target.nodeId).then((value) => value !== null),
          new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), 3000); }),
        ]);
      } catch { contentPackages = false; }
      finally { if (timer) clearTimeout(timer); }
    }
    const ready = firestore && authentication && providerReader && contentPackages;
    return reply.code(ready ? 200 : 503).send({ status: ready ? "ready" : "not_ready", checks: { database: firestore, authentication, providerReader, contentPackages } });
  });
  app.get("/openapi.json", async () => OPENAPI_DOCUMENT);

  app.post("/v1/webhooks/revenuecat", createWebhookHandler(dependencies));

  app.post("/v1/account/registration", { preHandler: routeGuard("app_check_verify_only_bearer", dependencies) }, async (request, reply) => {
    const parsed = z.object({
      termsVersion: z.string().regex(/^[A-Za-z0-9._-]{1,80}$/u),
      termsLocale: z.enum(["en", "pl"]),
      privacyPolicyVersion: z.string().regex(/^[A-Za-z0-9._-]{1,80}$/u),
      privacyPolicyLocale: z.enum(["en", "pl"]),
      privacyPolicyAcknowledged: z.literal(true),
    }).strict().safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "invalid_request" } });
    try {
      const registration = await requireStores(dependencies).users.registerUser(request.authenticatedIdentity!, parsed.data);
      return reply.code(registration.created ? 201 : 200).send({ registration });
    } catch (error) {
      if (error instanceof Error && error.message === "account_deleted") return reply.code(401).send({ error: { code: "account_deleted" } });
      throw error;
    }
  });

  app.post("/v1/account/session/exchange", { preHandler: routeGuard("app_check_verify_only_bearer", dependencies) }, async (request, reply) => {
    reply.header("cache-control", "private, no-store");
    const parsed = z.object({}).strict().safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: { code: "invalid_request" } });
    try {
      const stores = requireStores(dependencies);
      const pinned = await stores.users.pinSessionAuthorization(request.authenticatedIdentity!);
      const customToken = await stores.firebaseAuth.createCustomToken(pinned.firebaseSubject, { authorizationGeneration: pinned.authorizationGeneration });
      return reply.code(200).send({ customToken });
    } catch (error) {
      const message = error instanceof Error ? error.message : "authentication_required";
      if (message === "account_deleted") return reply.code(401).send({ error: { code: "account_deleted" } });
      if (message === "account_not_found") return reply.code(404).send({ error: { code: "account_not_found" } });
      if (message === "recent_reauthentication_required") return reply.code(401).send({ error: { code: "recent_reauthentication_required" } });
      throw error;
    }
  });

  app.get("/v1/me", { preHandler: routeGuard("app_check_bearer", dependencies) }, async (request, reply) => sendComponentResult(reply, await readMeResult(dependencies, request.userId!)));

  app.get("/v1/bootstrap", { preHandler: routeGuard("app_check_bearer", dependencies) }, async (request, reply) => {
    let query: BootstrapQuery;
    try { query = parseBootstrapQuery(request.query); }
    catch (error) {
      if (error instanceof BootstrapQueryError) return reply.code(400).send({ error: { code: "invalid_request" } });
      throw error;
    }
    const startedAt = performance.now();
    reply.header("cache-control", "private, no-store");
    const { response, timings } = await readBootstrap(request, dependencies, query);
    reply.header("server-timing", bootstrapServerTiming(timings, performance.now() - startedAt));
    return response;
  });

  app.post("/v1/legal-acceptances", { preHandler: routeGuard("app_check_bearer", dependencies) }, async (request, reply) => {
    const parsed = z.object({ termsVersion: z.string().regex(/^[A-Za-z0-9._-]{1,80}$/u), minimumAgeConfirmed: z.literal(18) }).strict().safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "invalid_request" } });
    try {
      const acceptance = await requireStores(dependencies).users.recordLegalAcceptance(request.userId!, request.expectedAuthorizationGeneration!, parsed.data.termsVersion);
      return reply.code(201).send({ acceptance });
    } catch (error) {
      if (error instanceof Error && error.message === "authorization_generation_conflict") return reply.code(409).send({ error: { code: error.message } });
      if (error instanceof Error && (error.message === "account_deleted" || error.message === "authorization_generation_required" || error.message === "authorization_generation_invalid")) return reply.code(401).send({ error: { code: error.message } });
      throw error;
    }
  });

  app.post("/v1/purchase-confirmations", { preHandler: routeGuard("app_check_bearer", dependencies) }, async (request, reply) => {
    const parsed = z.object({ confirmationId: z.string().uuid(), termsVersion: z.string().regex(/^[A-Za-z0-9._-]{1,80}$/u), productIdentifier: z.string().trim().min(1).max(200), store: z.enum(["APP_STORE", "PLAY_STORE"]).optional(), storefrontPrice: z.string().trim().min(1).max(80), locale: z.enum(["en", "pl"]), immediateStartRequested: z.literal(true), withdrawalLossAcknowledged: z.literal(true).optional() }).strict().safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "invalid_request" } });
    try {
      // Replaying the same consent must remain possible after the purchase becomes
      // active. The store still verifies every persisted input before returning it.
      let existingAttempt = false;
      try {
        await requireStores(dependencies).purchases.status(request.userId!, request.expectedAuthorizationGeneration!, parsed.data.confirmationId);
        existingAttempt = true;
      } catch (error) {
        if (!(error instanceof Error) || error.message !== "purchase_attempt_not_found") throw error;
      }
      if (!existingAttempt) await assertPurchaseAvailable(dependencies, request.userId!);
      const { store, withdrawalLossAcknowledged, ...input } = parsed.data;
      const confirmation = await requireStores(dependencies).users.recordPurchaseConfirmation(request.userId!, request.expectedAuthorizationGeneration!, { ...input, ...(store === undefined ? {} : { store }), ...(withdrawalLossAcknowledged === undefined ? {} : { withdrawalLossAcknowledged }) });
      return reply.code(201).send({ confirmation });
    } catch (error) {
      if (error instanceof Error && error.message === "authorization_generation_conflict") return reply.code(409).send({ error: { code: error.message } });
      if (error instanceof Error && (error.message === "account_deleted" || error.message === "authorization_generation_required" || error.message === "authorization_generation_invalid")) return reply.code(401).send({ error: { code: error.message } });
      if (error instanceof Error && error.message === "revenuecat_not_configured") return reply.code(503).send({ error: { code: error.message } });
      if (error instanceof Error && error.message === "legal_acceptance_required") return reply.code(409).send({ error: { code: "legal_acceptance_required" } });
      if (error instanceof Error && error.message === "revenuecat_read_unavailable") return reply.code(503).send({ error: { code: error.message } });
      if (error instanceof Error && ["purchase_attempt_active", "purchase_confirmation_conflict", "identity_reconciliation_required", "purchase_product_invalid", "purchase_subscription_exists"].includes(error.message)) return reply.code(409).send({ error: { code: error.message } });
      throw error;
    }
  });

  const purchaseError = (error: unknown, reply: FastifyReply) => {
    if (error instanceof Error && error.message.startsWith("purchase_")) return reply.code(error.message.endsWith("not_found") ? 404 : 409).send({ error: { code: error.message } });
    if (error instanceof Error && error.message === "identity_reconciliation_required") return reply.code(409).send({ error: { code: error.message } });
    if (error instanceof Error && error.message === "revenuecat_not_configured") return reply.code(503).send({ error: { code: error.message } });
    if (error instanceof Error && error.message === "revenuecat_read_unavailable") return reply.code(503).send({ error: { code: error.message } });
    if (error instanceof Error && error.message.startsWith("authorization_generation_")) return reply.code(409).send({ error: { code: error.message } });
    if (error instanceof Error && error.message === "account_deleted") return reply.code(401).send({ error: { code: error.message } });
    throw error;
  };
  app.get("/v1/purchase-attempts/:attemptId", { preHandler: routeGuard("app_check_bearer", dependencies) }, async (request, reply) => {
    const id = z.string().uuid().safeParse((request.params as { attemptId: string }).attemptId);
    if (!id.success) return reply.code(400).send({ error: { code: "invalid_request" } });
    try { return { attempt: await requireStores(dependencies).purchases.status(request.userId!, request.expectedAuthorizationGeneration!, id.data) }; }
    catch (error) { return purchaseError(error, reply); }
  });
  app.get("/v1/purchase-cases", { preHandler: routeGuard("app_check_bearer", dependencies) }, async (request, reply) => {
    try { return await requireStores(dependencies).purchases.cases(request.userId!, request.expectedAuthorizationGeneration!); }
    catch (error) { return purchaseError(error, reply); }
  });
  app.post("/v1/purchase-attempts/:attemptId", { preHandler: routeGuard("app_check_bearer", dependencies) }, async (request, reply) => {
    const id = z.string().uuid().safeParse((request.params as { attemptId: string }).attemptId);
    const input = z.discriminatedUnion("action", [z.object({ action: z.literal("claim") }).strict(), z.object({ action: z.literal("pending") }).strict(), z.object({ action: z.literal("cancelled"), source: z.literal("original_sdk_operation") }).strict(), z.object({ action: z.literal("candidate"), transactionId: z.string().min(1).max(256) }).strict()]).safeParse(request.body);
    if (!id.success || !input.success) return reply.code(400).send({ error: { code: "invalid_request" } });
    try {
      const stores = requireStores(dependencies);
      if (input.data.action === "claim") {
        const prior = await stores.purchases.status(request.userId!, request.expectedAuthorizationGeneration!, id.data);
        if (prior.initiatedAt === null) await assertPurchaseAvailable(dependencies, request.userId!);
      }
      const attempt = await stores.purchases.command(request.userId!, request.expectedAuthorizationGeneration!, id.data, input.data.action, input.data.action === "candidate" ? input.data.transactionId : undefined);
      const delivery = attempt.transactionKey ? await stores.revenueCatWebhook.claimBoundReceipt(request.userId!, attempt.transactionKey) : {};
      const error = await dispatchPurchaseReceipt(stores.revenueCatWebhook, delivery, dependencies.purchaseReceiptEmailSender);
      if (error) return reply.code(503).send({ error: { code: error } });
      return { attempt };
    } catch (error) { return purchaseError(error, reply); }
  });
  app.get("/v1/operator/purchase-cases/:transactionKey", { preHandler: routeGuard("operator", dependencies, "purchase_cases:read") }, async (request, reply) => {
    const key = z.string().regex(/^(event-|attempt-)?[a-f0-9]{64}$/u).safeParse((request.params as { transactionKey: string }).transactionKey);
    if (!key.success) return reply.code(400).send({ error: { code: "invalid_request" } });
    const fact = await dependencies.firestore!.db.collection("revenueCatTransactions").doc(key.data).get();
    if (!fact.exists) return reply.code(404).send({ error: { code: "not_found" } });
    return { item: requireStores(dependencies).purchases.caseView(key.data, fact.data()!) };
  });
  app.patch("/v1/operator/purchase-cases/:transactionKey", { preHandler: routeGuard("operator", dependencies, "purchase_cases:resolve") }, async (request, reply) => {
    const key = z.string().regex(/^(event-|attempt-)?[a-f0-9]{64}$/u).safeParse((request.params as { transactionKey: string }).transactionKey);
    const input = z.object({ operationId: z.string().uuid(), expectedRevision: z.number().int().nonnegative(), attemptId: z.string().uuid(), action: z.enum(["bind", "close_unresolved"]), evidenceReference: z.string().min(1).max(2000), evidence: z.object({ transactionId: z.string().min(1).max(256), initiatedAt: z.string().datetime(), source: z.literal("original_operation_provider_verified") }).strict().optional(), releaseLock: z.boolean() }).strict().safeParse(request.body);
    if (!key.success || !input.success) return reply.code(400).send({ error: { code: "invalid_request" } });
    try {
      const stores = requireStores(dependencies);
      const item = await stores.purchases.resolveCase(key.data, input.data, request.operatorIdentity!.actorPseudonym);
      const fact = await dependencies.firestore!.db.collection("revenueCatTransactions").doc(key.data).get();
      const owner = fact.get("ownerAccountId");
      const delivery = typeof owner === "string" ? await stores.revenueCatWebhook.claimBoundReceipt(owner, key.data) : {};
      const error = await dispatchPurchaseReceipt(stores.revenueCatWebhook, delivery, dependencies.purchaseReceiptEmailSender);
      if (error) return reply.code(503).send({ error: { code: error } });
      return { item };
    } catch (error) { return purchaseError(error, reply); }
  });

  app.post("/v1/operator/purchase-cases/:transactionKey/receipt-reconciliation", { preHandler: routeGuard("operator", dependencies, "purchase_receipts:reconcile") }, async (request, reply) => {
    const key = z.string().regex(/^[a-f0-9]{64}$/u).safeParse((request.params as { transactionKey: string }).transactionKey);
    const input = receiptReconciliationRequestSchema.safeParse(request.body);
    if (!key.success || !input.success) return reply.code(400).send({ error: { code: "invalid_request" } });
    const environment = dependencies.environment;
    if (!environment.premiumMap) return reply.code(503).send({ error: { code: "receipt_reconciliation_unavailable" } });
    if (input.data.scope.firebaseProjectId !== environment.firebaseProjectId || input.data.scope.revenueCatProjectId !== environment.premiumMap.projectId
      || input.data.scope.mapVersion !== environment.premiumMap.version) return reply.code(409).send({ error: { code: "receipt_reconciliation_scope_conflict" } });
    try { return await requireStores(dependencies).revenueCatWebhook.reconcileReceipt(key.data, input.data, request.operatorIdentity!.actorPseudonym, environment.firebaseProjectId!); }
    catch (error) {
      const code = error instanceof Error ? error.message : "";
      const safe = ["receipt_reconciliation_invalid_request", "receipt_reconciliation_scope_conflict", "receipt_reconciliation_identity_conflict", "receipt_reconciliation_authority_conflict", "receipt_reconciliation_attestation_invalid", "receipt_reconciliation_operation_conflict", "receipt_reconciliation_state_invalid", "receipt_reconciliation_snapshot_conflict"];
      if (safe.includes(code)) return reply.code(409).send({ error: { code } });
      throw error;
    }
  });

  app.get("/v1/entitlements", { preHandler: routeGuard("app_check_bearer", dependencies) }, async (request, reply) => sendComponentResult(reply, await readEntitlementsResult(dependencies, request.userId!)));

  app.get("/v1/progress", { preHandler: routeGuard("app_check_bearer", dependencies) }, async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    if (Object.keys(query).some((key) => !["pageSize", "pageToken", "conditional", "knownSnapshot", "knownScope", "knownRevision"].includes(key))) {
      return reply.code(400).send({ error: { code: "invalid_request" } });
    }
    const pageSize = query.pageSize === undefined ? 100 : Number(query.pageSize);
    if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100) return reply.code(400).send({ error: { code: "invalid_request" } });
    if ((query.conditional !== undefined && query.conditional !== "1")
      || (query.knownSnapshot !== undefined && (query.conditional !== "1" || query.pageToken !== undefined
        || typeof query.knownSnapshot !== "string" || !/^[a-f0-9]{64}$/u.test(query.knownSnapshot)))) return reply.code(400).send({ error: { code: "invalid_request" } });
    const hasScopeCondition = query.knownScope !== undefined || query.knownRevision !== undefined;
    if (hasScopeCondition && (query.conditional !== "1" || query.pageToken !== undefined || query.knownSnapshot !== undefined
      || typeof query.knownScope !== "string" || !/^[a-f0-9]{64}$/u.test(query.knownScope)
      || typeof query.knownRevision !== "string" || !/^(0|[1-9][0-9]*)$/u.test(query.knownRevision)
      || !Number.isSafeInteger(Number(query.knownRevision)))) return reply.code(400).send({ error: { code: "invalid_request" } });
    let token = null;
    if (query.pageToken !== undefined) {
      if (typeof query.pageToken !== "string") return reply.code(400).send({ error: { code: "progress_pagination_token_invalid" } });
      try { token = parseProgressPageToken(query.pageToken); }
      catch { return reply.code(400).send({ error: { code: "progress_pagination_token_invalid" } }); }
    }
    reply.header("cache-control", "private, no-store");
    const condition = query.conditional === "1"
      ? { ...(typeof query.knownSnapshot === "string" ? { knownSnapshot: query.knownSnapshot } : {}),
        ...(hasScopeCondition ? { knownScope: query.knownScope as string, knownRevision: Number(query.knownRevision) } : {}) }
      : undefined;
    return sendComponentResult(reply, await readProgressResult(dependencies, request.userId!, request.expectedAuthorizationGeneration!, pageSize, token, condition));
  });

  app.get("/v1/account-data/export", { preHandler: createAccountExportGuard(dependencies) }, async (request, reply) => {
    reply.header("cache-control", "private, no-store");
    if (!requireRecentReauthentication(request, reply)) return;
    try {
      const result = await requireStores(dependencies).dataExport.create(request.userId!, { kind: "account", expectedAuthorizationGeneration: request.expectedAuthorizationGeneration! });
      return reply
        .header("content-disposition", 'attachment; filename="patternly-account-data.json"')
        .type("application/json; charset=utf-8")
        .send(result.serialized);
    } catch (error) {
      if (error instanceof DataExportRateLimitError) return reply.header("retry-after", String(error.retryAfterSeconds)).code(429).send({ error: { code: "data_export_rate_limited" } });
      if (error instanceof DataExportTooLargeError) return reply.code(413).send({ error: { code: "data_export_too_large" } });
      if (error instanceof Error && error.message === "authorization_generation_conflict") return reply.code(409).send({ error: { code: error.message } });
      if (error instanceof Error && ["account_deleted", "authorization_generation_required", "authorization_generation_invalid"].includes(error.message)) return reply.code(401).send({ error: { code: error.message } });
      throw error;
    }
  });

  app.post("/v1/privacy-requests", { preHandler: routeGuard("app_check_bearer", dependencies) }, async (request, reply) => {
    const parsed = createAccountPrivacyRequestSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "invalid_request" } });
    if (PRIVACY_RIGHT_POLICIES[parsed.data.right].accountVerification === "recent_reauthentication" && !requireRecentReauthentication(request, reply)) return;
    try {
      const created = await requireStores(dependencies).privacyRequests.createAccount(request.userId!, request.expectedAuthorizationGeneration!, parsed.data.right, parsed.data.narrative);
      return reply.code(201).send({ request: created });
    } catch (error) {
      if (error instanceof Error && error.message === "authorization_generation_conflict") return reply.code(409).send({ error: { code: error.message } });
      if (error instanceof Error && ["account_deleted", "authorization_generation_required", "authorization_generation_invalid"].includes(error.message)) return reply.code(401).send({ error: { code: error.message } });
      throw error;
    }
  });

  app.get("/v1/privacy-requests", { preHandler: routeGuard("app_check_bearer", dependencies) }, async (request) => ({ requests: await requireStores(dependencies).privacyRequests.listAccount(request.userId!) }));

  app.get("/v1/privacy-requests/:requestId", { preHandler: routeGuard("app_check_bearer", dependencies) }, async (request, reply) => {
    if (!requireRecentReauthentication(request, reply)) return;
    const requestId = privacyRequestId((request.params as { requestId?: unknown }).requestId);
    if (!requestId) return reply.code(404).send({ error: { code: "not_found" } });
    try {
      const result = await requireStores(dependencies).privacyRequests.readAccount(request.userId!, request.expectedAuthorizationGeneration!, requestId);
      return result ? reply.code(200).send(result) : reply.code(404).send({ error: { code: "not_found" } });
    } catch (error) {
      if (error instanceof Error && error.message === "authorization_generation_conflict") return reply.code(409).send({ error: { code: error.message } });
      if (error instanceof Error && ["account_deleted", "authorization_generation_required", "authorization_generation_invalid"].includes(error.message)) return reply.code(401).send({ error: { code: error.message } });
      throw error;
    }
  });

  app.post("/v1/guest/privacy-requests", { preHandler: routeGuard("app_check_only", dependencies) }, async (request, reply) => {
    reply.header("cache-control", "no-store");
    const parsed = createGuestPrivacyRequestSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "invalid_request" } });
    if (!dependencies.privacyRequestEmailSender) return reply.code(503).send({ error: { code: "privacy_email_unavailable" } });
    try {
      const requestId = await requireStores(dependencies).privacyRequests.createGuest({ clientRequestId: parsed.data.clientRequestId, email: parsed.data.email, right: parsed.data.right, reportSubmissionIds: parsed.data.reportSubmissionIds, rateLimitKey: request.ip, ...(parsed.data.narrative === undefined ? {} : { narrative: parsed.data.narrative }) }, dependencies.privacyRequestEmailSender);
      return reply.code(202).send({ status: "pending_verification", requestId });
    } catch (error) {
      if (error instanceof Error && error.message === "privacy_request_rate_limited") return reply.code(429).send({ error: { code: "privacy_request_rate_limited" } });
      if (error instanceof Error && error.message === "privacy_request_idempotency_conflict") return reply.code(409).send({ error: { code: "privacy_request_idempotency_conflict" } });
      throw error;
    }
  });

  app.post("/v1/guest/privacy-requests/:requestId/resend", { preHandler: routeGuard("app_check_only", dependencies) }, async (request, reply) => {
    reply.header("cache-control", "no-store");
    const parsed = resendGuestPrivacyCodeSchema.safeParse(request.body);
    const requestId = privacyRequestId((request.params as { requestId?: unknown }).requestId);
    if (!parsed.success || !requestId) return reply.code(400).send({ error: { code: "invalid_request" } });
    if (!dependencies.privacyRequestEmailSender) return reply.code(503).send({ error: { code: "privacy_email_unavailable" } });
    try {
      await requireStores(dependencies).privacyRequests.resendGuestCode(requestId, parsed.data.email, request.ip, dependencies.privacyRequestEmailSender);
    } catch (error) {
      if (error instanceof Error && error.message === "privacy_request_rate_limited") return reply.code(429).send({ error: { code: "privacy_request_rate_limited" } });
      throw error;
    }
    return reply.code(202).send({ status: "pending_verification" });
  });

  app.post("/v1/guest/privacy-requests/verify", { preHandler: routeGuard("app_check_only", dependencies) }, async (request, reply) => {
    reply.header("cache-control", "no-store");
    const parsed = exchangeGuestPrivacyCodeSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(404).send({ error: { code: "not_found" } });
    try {
      return reply.code(200).send(await requireStores(dependencies).privacyRequests.exchangeGuestCode(parsed.data.code, request.ip));
    } catch (error) {
      if (error instanceof Error && error.message === "privacy_request_rate_limited") return reply.code(429).send({ error: { code: "privacy_request_rate_limited" } });
      return reply.code(404).send({ error: { code: "not_found" } });
    }
  });

  app.post("/v1/guest/privacy-requests/:requestId/response", { preHandler: routeGuard("app_check_only", dependencies) }, async (request, reply) => {
    reply.header("cache-control", "no-store");
    const requestId = privacyRequestId((request.params as { requestId?: unknown }).requestId);
    const parsed = publicPrivacySessionSchema.safeParse(request.body);
    if (!requestId || !parsed.success) return reply.code(404).send({ error: { code: "not_found" } });
    const result = await requireStores(dependencies).privacyRequests.readGuest(requestId, parsed.data.sessionToken);
    return result ? reply.code(200).send(result) : reply.code(404).send({ error: { code: "not_found" } });
  });

  app.post("/v1/legal-requests", { preHandler: routeGuard("app_check_bearer", dependencies) }, async (request, reply) => {
    const parsed = createLegalRequestSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "invalid_request" } });
    if (!dependencies.legalRequestEmailSender || !request.authenticatedEmail || request.authenticatedEmailVerified !== true) return reply.code(503).send({ error: { code: "legal_request_email_unavailable" } });
    try {
      const created = await requireStores(dependencies).legalRequests.create({ userId: request.userId!, expectedAuthorizationGeneration: request.expectedAuthorizationGeneration!, email: request.authenticatedEmail, kind: parsed.data.kind, ...(parsed.data.narrative === undefined ? {} : { narrative: parsed.data.narrative }), ...(parsed.data.transactionId === undefined ? {} : { transactionId: parsed.data.transactionId }) }, dependencies.legalRequestEmailSender);
      return reply.code(201).send({ request: created });
    } catch (error) {
      if (error instanceof Error && error.message === "authorization_generation_conflict") return reply.code(409).send({ error: { code: error.message } });
      if (error instanceof Error && (error.message === "account_deleted" || error.message === "authorization_generation_required" || error.message === "authorization_generation_invalid")) return reply.code(401).send({ error: { code: error.message } });
      if (error instanceof Error && error.message === "legal_request_email_unavailable") return reply.code(503).send({ error: { code: "legal_request_email_unavailable" } });
      if (error instanceof Error && error.message === "legal_request_rate_limited") return reply.code(429).send({ error: { code: "legal_request_rate_limited" } });
      throw error;
    }
  });

  app.get("/v1/legal-requests", { preHandler: routeGuard("app_check_bearer", dependencies) }, async (request) => ({ requests: await requireStores(dependencies).legalRequests.listAccount(request.userId!) }));

  app.get("/v1/legal-requests/:requestId", { preHandler: routeGuard("app_check_bearer", dependencies) }, async (request, reply) => {
    const requestId = legalRequestId((request.params as { requestId?: unknown }).requestId);
    if (!requestId) return reply.code(404).send({ error: { code: "not_found" } });
    const result = await requireStores(dependencies).legalRequests.readAccount(request.userId!, requestId);
    return result ? reply.code(200).send({ request: result }) : reply.code(404).send({ error: { code: "not_found" } });
  });

  app.post("/v1/public/legal-requests", { preHandler: routeGuard("app_check_optional_bearer", dependencies) }, async (request, reply) => {
    const parsed = createPublicLegalRequestSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "invalid_request" } });
    if (!dependencies.legalRequestEmailSender) return reply.code(503).send({ error: { code: "legal_request_email_unavailable" } });
    try {
      const userId = request.userId ?? null;
      const requestDetails = { email: parsed.data.email, kind: parsed.data.kind, ...(parsed.data.narrative === undefined ? {} : { narrative: parsed.data.narrative }), ...(parsed.data.transactionId === undefined ? {} : { transactionId: parsed.data.transactionId }) };
      const createInput = userId === null
        ? { ...requestDetails, userId: null }
        : { ...requestDetails, userId, expectedAuthorizationGeneration: request.expectedAuthorizationGeneration! };
      const created = await requireStores(dependencies).legalRequests.create(createInput, dependencies.legalRequestEmailSender);
      return reply.code(201).send({ request: created });
    } catch (error) {
      if (error instanceof Error && error.message === "authorization_generation_conflict") return reply.code(409).send({ error: { code: error.message } });
      if (error instanceof Error && (error.message === "account_deleted" || error.message === "authorization_generation_required" || error.message === "authorization_generation_invalid")) return reply.code(401).send({ error: { code: error.message } });
      if (error instanceof Error && error.message === "legal_request_email_unavailable") return reply.code(503).send({ error: { code: "legal_request_email_unavailable" } });
      if (error instanceof Error && error.message === "legal_request_rate_limited") return reply.code(429).send({ error: { code: "legal_request_rate_limited" } });
      throw error;
    }
  });

  app.post("/v1/progress/sync", { preHandler: routeGuard("app_check_bearer", dependencies) }, async (request, reply) => {
    const cacheProof = request.headers["x-patternly-progress-cache"];
    if (cacheProof !== undefined && cacheProof !== "1") return reply.code(400).send({ error: { code: "invalid_request" } });
    const stateRequest = request.headers["x-patternly-progress-state"];
    if (stateRequest !== undefined && stateRequest !== "1") return reply.code(400).send({ error: { code: "invalid_request" } });
    const parsed = syncRequestSchema.safeParse(request.body);
    const withinBudget = isSyncRequestWithinBudget(request.body);
    if (!parsed.success || !withinBudget) {
      const recordTooLarge = parsed.success === false && parsed.error.issues.some((issue) => issue.message === "progress_state_too_large");
      const identitySchemaConflict = parsed.success === false && parsed.error.issues.some((issue) => issue.message === "content_identity_schema_conflict");
      const envelopeTooLarge = parsed.success && !withinBudget;
      const code = identitySchemaConflict ? "content_identity_schema_conflict" : recordTooLarge ? "progress_state_too_large" : envelopeTooLarge ? "sync_request_too_large" : "invalid_request";
      logAccountSyncRejection(request, "sync", code);
      return reply.code(identitySchemaConflict ? 409 : recordTooLarge || envelopeTooLarge ? 413 : 400).send({ error: { code, ...(parsed.success ? {} : { issues: parsed.error.issues.map((issue) => issue.path.join(".")) }) } });
    }
    try {
      const metadata = { sessionId: parsed.data.sessionId, batchId: parsed.data.batchId, highWatermark: parsed.data.highWatermark } as const;
      const result = await requireStores(dependencies).progress.applyBatch(request.userId!, request.expectedAuthorizationGeneration!, parsed.data.deviceId, parsed.data.expectedAccountRevision, parsed.data.mutations, metadata, cacheProof === "1");
      if (result.conflicts.length > 0 || result.accountRevisionConflict) {
        logAccountSyncRejection(request, "sync", result.accountRevisionConflict?.code ?? result.conflicts[0]?.code);
        return reply.code(409).send({ error: result.accountRevisionConflict ?? { code: result.conflicts[0]!.code } });
      }
      if (stateRequest !== "1") return reply.code(200).send(result);
      // Opt-in post-commit read, identical to GET /v1/progress?pageSize=100&conditional=1.
      // The write is already durable, so a failed read omits progressState and
      // the client falls back to GET instead of retrying the sync.
      try {
        const progressState = await requireStores(dependencies).progress.readPage(request.userId!, request.expectedAuthorizationGeneration!, 100, null, {}) as ProgressSyncState;
        return reply.code(200).send({ ...result, progressState });
      } catch (stateError) {
        request.log.warn({ code: errorCode(stateError) }, "progress sync state read skipped");
        return reply.code(200).send(result);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "internal_error";
      if (message === "content_identity_schema_conflict") {
        logAccountSyncRejection(request, "sync", message);
        return reply.code(409).send({ error: { code: errorCode(error) } });
      }
      if (message === "progress_fingerprint_mismatch" || message === "goal_plan_bundle_invalid") {
        logAccountSyncRejection(request, "sync", message);
        return reply.code(400).send({ error: { code: errorCode(error) } });
      }
      if (message === "mutation_id_reuse") {
        logAccountSyncRejection(request, "sync", message);
        return reply.code(409).send({ error: { code: errorCode(error) } });
      }
      if (message === "progress_generation_conflict") {
        logAccountSyncRejection(request, "sync", message);
        return reply.code(409).send({ error: { code: errorCode(error) } });
      }
      if (message === "authorization_generation_conflict") {
        logAccountSyncRejection(request, "sync", message);
        return reply.code(409).send({ error: { code: errorCode(error) } });
      }
      if (message === "account_deleted") return reply.code(401).send({ error: { code: "account_deleted" } });
      throw error;
    }
  });

  app.post("/v1/account-data/adoption/preview", { preHandler: routeGuard("app_check_bearer", dependencies) }, async (request, reply) => {
    const parsed = guestMergeSnapshotSchema.safeParse(request.body);
    if (!parsed.success) {
      logAccountSyncRejection(request, "preview", "invalid_request");
      return reply.code(400).send({ error: { code: "invalid_request", issues: parsed.error.issues.map((issue) => issue.path.join(".")) } });
    }
    try {
      return reply.code(200).send(await requireStores(dependencies).progress.previewAdoption(request.userId!, parsed.data));
    } catch (error) {
      const message = error instanceof Error ? error.message : "internal_error";
      if (message === "content_identity_schema_conflict") {
        logAccountSyncRejection(request, "preview", message);
        return reply.code(409).send({ error: { code: errorCode(error) } });
      }
      if (message === "progress_fingerprint_mismatch" || message === "goal_plan_bundle_invalid") {
        logAccountSyncRejection(request, "preview", message);
        return reply.code(400).send({ error: { code: errorCode(error) } });
      }
      throw error;
    }
  });

  app.post("/v1/account-data/adoption/confirm", { preHandler: routeGuard("app_check_bearer", dependencies) }, async (request, reply) => {
    const body = request.body as Record<string, unknown>;
    const snapshot = guestMergeSnapshotSchema.safeParse(body?.snapshot);
    const confirmation = guestMergeConfirmationSchema.safeParse(body?.confirmation);
    const deviceId = typeof body?.deviceId === "string" ? body.deviceId : "";
    if (!snapshot.success || !confirmation.success || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(deviceId)) {
      logAccountSyncRejection(request, "confirm", "invalid_request");
      return reply.code(400).send({ error: { code: "invalid_request" } });
    }
    try {
      return reply.code(200).send(await requireStores(dependencies).progress.confirmAdoption(request.userId!, request.expectedAuthorizationGeneration!, deviceId, snapshot.data, confirmation.data));
    } catch (error) {
      const message = error instanceof Error ? error.message : "internal_error";
      if (["merge_preview_mismatch", "merge_resolution_incomplete", "merge_resolution_mismatch", "merge_conflict_requires_manual_resolution", "merge_group_choice_incomplete", "merge_group_choice_mismatch", "active_session_adoption_blocked", "journal_recovery_required", "mutation_id_reuse", "content_identity_schema_conflict"].includes(message)) {
        logAccountSyncRejection(request, "confirm", message);
        return reply.code(409).send({ error: { code: errorCode(error) } });
      }
      if (message === "authorization_generation_conflict") {
        logAccountSyncRejection(request, "confirm", message);
        return reply.code(409).send({ error: { code: errorCode(error) } });
      }
      if (message === "account_deleted") return reply.code(401).send({ error: { code: "account_deleted" } });
      if (message === "progress_fingerprint_mismatch" || message === "goal_plan_bundle_invalid") {
        logAccountSyncRejection(request, "confirm", message);
        return reply.code(400).send({ error: { code: errorCode(error) } });
      }
      throw error;
    }
  });

  app.post("/v1/account-data/adoption/transfer/start", { preHandler: routeGuard("bearer", dependencies) }, async (request, reply) => {
    const parsed = adoptionTransferStartSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "invalid_request", issues: parsed.error.issues.map((issue) => issue.path.join(".")) } });
    try {
      return reply.code(200).send(await requireStores(dependencies).progress.startAdoptionTransfer(request.userId!, request.expectedAuthorizationGeneration!, parsed.data));
    } catch (error) {
      if (adoptionTransferErrorResponse(error, reply)) return;
      throw error;
    }
  });

  app.post("/v1/account-data/adoption/transfer/:sessionId/upload", { preHandler: routeGuard("bearer", dependencies) }, async (request, reply) => {
    const sessionId = adoptionTransferSessionId((request.params as { sessionId?: unknown }).sessionId);
    const parsed = adoptionTransferUploadSchema.safeParse(request.body);
    if (!sessionId || !parsed.success) return reply.code(400).send({ error: { code: "invalid_request", ...(parsed.success ? {} : { issues: parsed.error.issues.map((issue) => issue.path.join(".")) }) } });
    try {
      return reply.code(200).send(await requireStores(dependencies).progress.uploadAdoptionTransfer(request.userId!, request.expectedAuthorizationGeneration!, sessionId, parsed.data));
    } catch (error) {
      if (adoptionTransferErrorResponse(error, reply)) return;
      throw error;
    }
  });

  app.post("/v1/account-data/adoption/transfer/:sessionId/seal", { preHandler: routeGuard("bearer", dependencies) }, async (request, reply) => {
    const sessionId = adoptionTransferSessionId((request.params as { sessionId?: unknown }).sessionId);
    const parsed = adoptionTransferSealSchema.safeParse(request.body);
    if (!sessionId || !parsed.success) return reply.code(400).send({ error: { code: "invalid_request", ...(parsed.success ? {} : { issues: parsed.error.issues.map((issue) => issue.path.join(".")) }) } });
    try {
      return reply.code(200).send(await requireStores(dependencies).progress.sealAdoptionTransfer(request.userId!, request.expectedAuthorizationGeneration!, sessionId, parsed.data));
    } catch (error) {
      if (adoptionTransferErrorResponse(error, reply)) return;
      throw error;
    }
  });

  app.post("/v1/account-data/adoption/transfer/:sessionId/preview", { preHandler: routeGuard("bearer", dependencies) }, async (request, reply) => {
    const sessionId = adoptionTransferSessionId((request.params as { sessionId?: unknown }).sessionId);
    const parsed = adoptionTransferPreviewSchema.safeParse(request.body ?? {});
    if (!sessionId || !parsed.success) return reply.code(400).send({ error: { code: "invalid_request", ...(parsed.success ? {} : { issues: parsed.error.issues.map((issue) => issue.path.join(".")) }) } });
    try {
      return reply.code(200).send(await requireStores(dependencies).progress.previewAdoptionTransfer(request.userId!, request.expectedAuthorizationGeneration!, sessionId, parsed.data));
    } catch (error) {
      if (adoptionTransferErrorResponse(error, reply)) return;
      throw error;
    }
  });

  app.post("/v1/account-data/adoption/transfer/:sessionId/confirm", { preHandler: routeGuard("bearer", dependencies) }, async (request, reply) => {
    const sessionId = adoptionTransferSessionId((request.params as { sessionId?: unknown }).sessionId);
    const body = request.body as Record<string, unknown> | null;
    const nested = body && typeof body.confirmation === "object" && body.confirmation !== null && !Array.isArray(body.confirmation)
      ? { ...(body.confirmation as Record<string, unknown>), ...(typeof body.deviceId === "string" ? { deviceId: body.deviceId } : {}) }
      : body;
    const parsed = adoptionTransferConfirmSchema.safeParse(nested);
    if (!sessionId || !parsed.success) return reply.code(400).send({ error: { code: "invalid_request", ...(parsed.success ? {} : { issues: parsed.error.issues.map((issue) => issue.path.join(".")) }) } });
    try {
      return reply.code(200).send(await requireStores(dependencies).progress.confirmAdoptionTransfer(request.userId!, request.expectedAuthorizationGeneration!, sessionId, parsed.data));
    } catch (error) {
      if (adoptionTransferErrorResponse(error, reply)) return;
      throw error;
    }
  });

  app.post("/v1/account-data/adoption/transfer/:sessionId/apply", { preHandler: routeGuard("bearer", dependencies) }, async (request, reply) => {
    const sessionId = adoptionTransferSessionId((request.params as { sessionId?: unknown }).sessionId);
    const parsed = adoptionTransferApplySchema.safeParse(request.body);
    if (!sessionId || !parsed.success) return reply.code(400).send({ error: { code: "invalid_request", ...(parsed.success ? {} : { issues: parsed.error.issues.map((issue) => issue.path.join(".")) }) } });
    try {
      return reply.code(200).send(await requireStores(dependencies).progress.applyAdoptionTransfer(request.userId!, request.expectedAuthorizationGeneration!, sessionId, parsed.data));
    } catch (error) {
      if (adoptionTransferErrorResponse(error, reply)) return;
      throw error;
    }
  });

  app.get("/v1/account-data/adoption/transfer/:sessionId/status", { preHandler: routeGuard("bearer", dependencies) }, async (request, reply) => {
    const sessionId = adoptionTransferSessionId((request.params as { sessionId?: unknown }).sessionId);
    const query = request.query as { deviceId?: unknown };
    const parsed = adoptionTransferStatusSchema.safeParse({ deviceId: query.deviceId });
    if (!sessionId || !parsed.success) return reply.code(400).send({ error: { code: "invalid_request" } });
    try {
      const status = await requireStores(dependencies).progress.statusAdoptionTransfer(request.userId!, sessionId, parsed.data.deviceId);
      return status ? reply.code(200).send(status) : reply.code(404).send({ error: { code: "adoption_transfer_not_found" } });
    } catch (error) {
      if (adoptionTransferErrorResponse(error, reply)) return;
      throw error;
    }
  });

  app.post("/v1/account/session/revoke", { preHandler: routeGuard("app_check_bearer", dependencies) }, async (request, reply) => {
    const parsed = accountSessionRevokeSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "invalid_request" } });
    try {
      return reply.code(200).send(await requireStores(dependencies).accountLifecycle.revokeSessions(request.userId!, request.expectedAuthorizationGeneration!, parsed.data.operationId));
    } catch (error) {
      const message = error instanceof Error ? error.message : "session_revocation_failed";
      if (message === "session_revocation_failed") return reply.code(503).send({ error: { code: "session_revocation_pending" } });
      if (["session_reissue_failed", "session_revocation_identity_unavailable"].includes(message)) return reply.code(503).send({ error: { code: message } });
      if (["session_revocation_operation_conflict", "session_revocation_in_progress", "session_revocation_operation_expired", "session_revocation_operation_invalid", "security_operation_conflict"].includes(message)) return reply.code(409).send({ error: { code: message } });
      if (message === "authorization_generation_conflict") return reply.code(409).send({ error: { code: message } });
      if (["account_deleted", "authorization_generation_required", "authorization_generation_invalid"].includes(message)) return reply.code(401).send({ error: { code: errorCode(error) } });
      throw error;
    }
  });

  const deleteAccountAndReply = async (reply: FastifyReply, body: unknown, userId: string, authorizationGeneration: number) => {
    const parsed = accountDeletionRequestSchema.safeParse(body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "invalid_request" } });
    try {
      const lifecycle = requireStores(dependencies).accountLifecycle;
      const result = await lifecycle.deleteAccount(userId, authorizationGeneration, parsed.data.operationId, parsed.data.operationSecret);
      return reply.code(200).send(await lifecycle.completeDeletion(result.operationId, result.proofId));
    } catch (error) {
      if (error instanceof Error && ["remote_deletion_pending", "session_revocation_failed"].includes(error.message)) return reply.code(503).send({ error: { code: "remote_deletion_pending" } });
      if (error instanceof Error && ["authorization_generation_conflict", "security_operation_conflict", "account_deletion_conflict", "account_deletion_in_progress"].includes(error.message)) return reply.code(409).send({ error: { code: error.message } });
      if (error instanceof Error && ["account_deleted", "authorization_generation_required", "authorization_generation_invalid"].includes(error.message)) return reply.code(401).send({ error: { code: errorCode(error) } });
      throw error;
    }
  };

  app.post("/v1/account/deletion", { preHandler: routeGuard("app_check_bearer", dependencies) }, async (request, reply) => {
    if (!requireRecentReauthentication(request, reply)) return;
    return deleteAccountAndReply(reply, request.body, request.userId!, request.expectedAuthorizationGeneration!);
  });

  // Account deletion from the public website. No App Check (a browser has none): the proof of
  // intent is a Firebase sign-in at most RECENT_AUTH_SECONDS old and newer than the last session
  // revocation, which is what the app route requires as well. Off until PUBLIC_WEB_ORIGIN is set.
  app.post("/v1/web/account/deletion", { preHandler: createVerifyOnlyBearerGuard(dependencies) }, async (request, reply) => {
    reply.header("cache-control", "private, no-store");
    if (dependencies.environment.publicWebOrigin === undefined) return reply.code(404).send({ error: { code: "web_unavailable" } });
    if (!requireRecentReauthentication(request, reply)) return;
    let account: Awaited<ReturnType<BackendStores["users"]["pinSessionAuthorization"]>>;
    try {
      account = await requireStores(dependencies).users.pinSessionAuthorization(request.authenticatedIdentity!);
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (message === "account_not_found") return reply.code(404).send({ error: { code: message } });
      if (message === "account_deleted" || message === "recent_reauthentication_required") return reply.code(401).send({ error: { code: message } });
      throw error;
    }
    return deleteAccountAndReply(reply, request.body, account.userId, account.authorizationGeneration);
  });

  app.get("/v1/public/deletion-proofs/:proofId", { preHandler: routeGuard("app_check_only", dependencies) }, async (request, reply) => {
    const params = request.params as { proofId?: unknown };
    if (typeof params.proofId !== "string" || !/^proof_[A-Za-z0-9_-]{20,128}$/u.test(params.proofId)) return reply.code(404).send({ error: { code: "not_found" } });
    const proof = await requireStores(dependencies).accountLifecycle.readDeletionProof(params.proofId);
    if (!proof) return reply.code(404).send({ error: { code: "not_found" } });
    return reply.code(200).send(proof);
  });

  const resumeDeletionAndReply = async (request: FastifyRequest, reply: FastifyReply) => {
    const parsed = publicDeletionStatusSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(404).send({ error: { code: "not_found" } });
    const status = await requireStores(dependencies).accountLifecycle.resumeDeletion(parsed.data.operationId, parsed.data.operationSecret);
    if (!status) return reply.code(404).send({ error: { code: "not_found" } });
    return reply.code(200).send(status);
  };
  app.post("/v1/public/deletion-operations/status", { preHandler: routeGuard("app_check_only", dependencies) }, resumeDeletionAndReply);
  // The deleted account can no longer sign in, so the operation's own 256-bit secret is the credential.
  app.post("/v1/web/account/deletion/status", async (request, reply) => {
    reply.header("cache-control", "private, no-store");
    if (dependencies.environment.publicWebOrigin === undefined) return reply.code(404).send({ error: { code: "web_unavailable" } });
    return resumeDeletionAndReply(request, reply);
  });
  // Anonymous by design: no request carries an identifier and only daily counters are stored.
  const webCountAllowed = minuteCeiling(WEB_COUNTS_PER_MINUTE);
  const appCountAllowed = minuteCeiling(APP_COUNTS_PER_MINUTE);
  const countAnonymously = async <T>(request: FastifyRequest, reply: FastifyReply, schema: z.ZodType<T, z.ZodTypeDef, unknown>, record: (value: T) => Promise<void>) => {
    reply.header("cache-control", "private, no-store");
    const { publicWebOrigin } = dependencies.environment;
    if (publicWebOrigin === undefined) return reply.code(404).send({ error: { code: "web_unavailable" } });
    if (request.headers.origin !== publicWebOrigin) return reply.code(403).send({ error: { code: "origin_not_allowed" } });
    const parsed = schema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "invalid_request" } });
    if (!webCountAllowed()) return reply.code(429).send({ error: { code: "page_view_rate_limited" } });
    await record(parsed.data);
    return reply.code(202).send({ accepted: true });
  };
  app.post("/v1/web/analytics/page-views", async (request, reply) => countAnonymously(request, reply, webPageViewSchema, (view) => requireStores(dependencies).webAnalytics.record(view)));
  app.post("/v1/web/analytics/demo-answers", async (request, reply) => countAnonymously(request, reply, webDemoAnswerSchema, () => requireStores(dependencies).webAnalytics.recordDemoAnswer()));
  app.post("/v1/app/analytics/counts", { preHandler: routeGuard("app_check_only", dependencies) }, async (request, reply) => {
    reply.header("cache-control", "private, no-store");
    const parsed = appCountSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "invalid_request" } });
    if (!appCountAllowed()) return reply.code(429).send({ error: { code: "app_count_rate_limited" } });
    await requireStores(dependencies).appAnalytics.record(parsed.data);
    return reply.code(202).send({ accepted: true });
  });

  app.get("/v1/tracks", { preHandler: routeGuard("app_check_bearer", dependencies) }, async (request, reply) => sendComponentResult(reply, await readTracksResult(dependencies, request.userId!)));
  app.get("/v1/content/versions", { preHandler: routeGuard("app_check_bearer", dependencies) }, async () => ({ versions: await requireStores(dependencies).content.readCurrent() }));
  app.get("/v1/content/packages/:trackId/:nodeId", { preHandler: routeGuard("app_check_bearer", dependencies) }, async (request, reply) => {
    const sandboxPolicy = dependencies.environment.sandboxPromotionalAccess;
    const sandboxAllowed = () => isSandboxPromotionalAccessAllowed(sandboxPolicy, {
      firebaseProjectId: dependencies.environment.firebaseProjectId,
      revenueCatProjectId: dependencies.environment.revenueCatProjectId,
      revenueCatAppId: dependencies.environment.revenueCatAppId,
      revenueCatEnvironment: dependencies.environment.revenueCatWebhookEnvironment,
      revenueCatApiBaseUrl: dependencies.environment.revenueCatApiBaseUrl,
      accountId: request.userId!,
    });
    if (restrictsPackagesToPromotionalAccount(sandboxPolicy) && !sandboxAllowed()) return reply.code(403).send({ error: { code: "entitlement_required" } });
    const params = request.params as { trackId?: unknown; nodeId?: unknown };
    if (!isPackageId(params.trackId) || !isPackageId(params.nodeId)) return reply.code(400).send({ error: { code: "invalid_request" } });
    if (!dependencies.revenueCatEntitlementReader) return reply.code(503).send({ error: { code: "entitlement_unavailable" } });
    let entitlement;
    try {
      if (!await requireStores(dependencies).revenueCatWebhook.identityAvailable(request.userId!)) return reply.code(503).send({ error: { code: "identity_reconciliation_required" } });
      entitlement = await dependencies.revenueCatEntitlementReader.read(request.userId!);
      if (entitlement.reason === "identity_conflict") {
        await requireStores(dependencies).revenueCatWebhook.markIdentityConflict(request.userId!);
        return reply.code(503).send({ error: { code: "identity_reconciliation_required" } });
      }
      if (!await requireStores(dependencies).revenueCatWebhook.identityAvailable(request.userId!)) return reply.code(503).send({ error: { code: "identity_reconciliation_required" } });
    }
    catch { return reply.code(503).send({ error: { code: "entitlement_unavailable" } }); }
    if (entitlement.state === "unavailable") return reply.code(503).send({ error: { code: "entitlement_unavailable" } });
    const now = Date.now();
    const expiry = entitlement.state === "grace" ? entitlement.providerGraceExpiresAt : entitlement.providerExpiresAt;
    const parsedExpiry = expiry === null ? Number.NaN : Date.parse(expiry);
    if ((entitlement.state !== "active" && entitlement.state !== "grace") || !Number.isFinite(parsedExpiry) || parsedExpiry <= now) {
      return reply.code(403).send({ error: { code: "entitlement_required" } });
    }
    if (!dependencies.contentPackages) return reply.code(503).send({ error: { code: "package_unavailable" } });
    let packageData;
    try { packageData = await dependencies.contentPackages.describeCurrent(params.trackId, params.nodeId); }
    catch { return reply.code(503).send({ error: { code: "package_unavailable" } }); }
    if (!await requireStores(dependencies).revenueCatWebhook.identityAvailable(request.userId!)) return reply.code(503).send({ error: { code: "identity_reconciliation_required" } });
    await protect(request, reply, dependencies);
    if (reply.sent) return;
    if (!await requireStores(dependencies).revenueCatWebhook.identityAvailable(request.userId!)) return reply.code(503).send({ error: { code: "identity_reconciliation_required" } });
    if (restrictsPackagesToPromotionalAccount(sandboxPolicy) && !sandboxAllowed()) return reply.code(403).send({ error: { code: "entitlement_required" } });
    if (!packageData) return reply.code(404).send({ error: { code: "not_found" } });
    reply.header("cache-control", "private, no-store");
    return reply.code(200).send(packageData);
  });
  app.post("/v1/content/reports", { preHandler: routeGuard("app_check_optional_bearer", dependencies) }, async (request, reply) => {
    const parsed = createContentReportSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "invalid_request", issues: parsed.error.issues.map((issue) => issue.path.join(".")) } });
    try {
      const result = await requireStores(dependencies).contentReports.create(request.userId, request.expectedAuthorizationGeneration, parsed.data, { rateLimitKey: request.ip });
      return reply.code(result.duplicate ? 200 : 201).send(result);
    } catch (error) {
      const message = error instanceof Error ? error.message : "internal_error";
      if (message === "authorization_generation_conflict") return reply.code(409).send({ error: { code: message } });
      if (message === "account_deleted" || message === "authorization_generation_required" || message === "authorization_generation_invalid") return reply.code(401).send({ error: { code: message } });
      if (message === "report_rate_limited") return reply.code(429).send({ error: { code: "report_rate_limited" } });
      if (message === "account_link_requires_authentication") return reply.code(401).send({ error: { code: "authentication_required" } });
      throw error;
    }
  });
  app.get("/v1/operator/web-analytics", { preHandler: routeGuard("operator", dependencies, "analytics:read") }, async (request, reply) => {
    const parsed = webAnalyticsQuerySchema.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: { code: "invalid_request" } });
    return requireStores(dependencies).webAnalytics.report(parsed.data.days);
  });
  app.get("/v1/operator/app-analytics", { preHandler: routeGuard("operator", dependencies, "analytics:read") }, async (request, reply) => {
    const parsed = appAnalyticsQuerySchema.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: { code: "invalid_request" } });
    return requireStores(dependencies).appAnalytics.report(parsed.data.days);
  });
  app.get("/v1/operator/content-reports", { preHandler: routeGuard("operator", dependencies, "content_reports:read") }, async (request, reply) => {
    const parsed = z.object({ cursor: z.string().max(2048).optional(), due: z.enum(["true", "false"]).optional() }).strict().safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: { code: "invalid_request" } });
    try { validateOperatorCursor(parsed.data.cursor, "contentReports", parsed.data.due === "true"); }
    catch { return reply.code(400).send({ error: { code: "operator_cursor_invalid" } }); }
    const queue = await requireStores(dependencies).contentReports.listOperatorQueue(request.operatorIdentity!.actorPseudonym, { cursor: parsed.data.cursor, dueOnly: parsed.data.due === "true" });
    return { items: queue.items, truncated: queue.truncated, nextCursor: queue.nextCursor };
  });
  app.get("/v1/operator/content-reports/:clientSubmissionId", { preHandler: routeGuard("operator", dependencies, "content_reports:read") }, async (request, reply) => {
    const id = (request.params as { clientSubmissionId?: unknown }).clientSubmissionId;
    if (typeof id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(id)) return reply.code(404).send({ error: { code: "content_report_not_found" } });
    const report = await requireStores(dependencies).contentReports.readOperator(id, request.operatorIdentity!.actorPseudonym);
    return report ? reply.code(200).send({ item: projectOperatorContentReportDetail(report) }) : reply.code(404).send({ error: { code: "content_report_not_found" } });
  });
  app.patch("/v1/operator/content-reports/:clientSubmissionId", { preHandler: routeGuard("operator", dependencies, "content_reports:transition") }, async (request, reply) => {
    const id = (request.params as { clientSubmissionId?: unknown }).clientSubmissionId;
    const parsed = operatorContentTransitionSchema.safeParse(request.body);
    if (typeof id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(id) || !parsed.success) return reply.code(400).send({ error: { code: "invalid_request" } });
    try {
      const result = await requireStores(dependencies).contentReports.transitionStatus(id, request.operatorIdentity!.actorPseudonym, parsed.data.status, parsed.data.expectedStatus);
      return reply.code(200).send({ item: projectOperatorContentReport(result.report), duplicate: result.duplicate });
    } catch (error) {
      if (operatorError(error, reply, "content_report")) return;
      throw error;
    }
  });
  app.get("/v1/operator/privacy-requests", { preHandler: routeGuard("operator", dependencies, "privacy_requests:read") }, async (request, reply) => {
    const parsed = z.object({ cursor: z.string().max(2048).optional(), due: z.enum(["true", "false"]).optional() }).strict().safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: { code: "invalid_request" } });
    try { validateOperatorCursor(parsed.data.cursor, "privacyRequests", parsed.data.due === "true"); }
    catch { return reply.code(400).send({ error: { code: "operator_cursor_invalid" } }); }
    const queue = await requireStores(dependencies).privacyRequests.listOperatorQueue(request.operatorIdentity!.actorPseudonym, { cursor: parsed.data.cursor, dueOnly: parsed.data.due === "true" });
    return { items: queue.items, truncated: queue.truncated, nextCursor: queue.nextCursor };
  });
  app.get("/v1/operator/privacy-requests/:requestId", { preHandler: routeGuard("operator", dependencies, "privacy_requests:read") }, async (request, reply) => {
    const id = privacyRequestId((request.params as { requestId?: unknown }).requestId);
    if (!id) return reply.code(404).send({ error: { code: "privacy_request_not_found" } });
    const result = await requireStores(dependencies).privacyRequests.readAdmin(id, request.operatorIdentity!.actorPseudonym);
    if (!result) return reply.code(404).send({ error: { code: "privacy_request_not_found" } });
    return reply.code(200).send({ item: projectOperatorPrivacyRequestDetails(result) });
  });
  app.patch("/v1/operator/privacy-requests/:requestId", { preHandler: routeGuard("operator", dependencies, "privacy_requests:action") }, async (request, reply) => {
    const id = privacyRequestId((request.params as { requestId?: unknown }).requestId);
    const parsed = privacyRequestAdminActionSchema.safeParse(request.body);
    if (!id || !parsed.success) return reply.code(400).send({ error: { code: "invalid_request" } });
    if (!operatorPrivacyActions.has(parsed.data.action)) return reply.code(409).send({ error: { code: "operator_action_unavailable" } });
    try {
      if (parsed.data.action === "execute_export") {
        const result = await executePrivacyRequestExport(dependencies, id, request.operatorIdentity!.actorPseudonym, parsed.data.expectedRevision);
        return reply.code(200).send({ item: { requestId: result.requestId, status: result.status, revision: result.revision }, action: parsed.data.action });
      }
      const result = await requireStores(dependencies).privacyRequests.transitionAdmin(id, request.operatorIdentity!.actorPseudonym, parsed.data, dependencies.privacyRequestEmailSender ?? null, true);
      return reply.code(200).send({ item: { requestId: result.requestId, status: result.status, revision: result.revision }, action: parsed.data.action });
    } catch (error) {
      if (operatorError(error, reply, "privacy_request")) return;
      throw error;
    }
  });
  app.get("/v1/operator/legal-requests", { preHandler: routeGuard("operator", dependencies, "legal_requests:read") }, async (request, reply) => {
    const parsed = z.object({ cursor: z.string().max(2048).optional(), due: z.enum(["true", "false"]).optional() }).strict().safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: { code: "invalid_request" } });
    try { validateOperatorCursor(parsed.data.cursor, "legalRequests", parsed.data.due === "true"); }
    catch { return reply.code(400).send({ error: { code: "operator_cursor_invalid" } }); }
    const queue = await requireStores(dependencies).legalRequests.listOperatorQueue(request.operatorIdentity!.actorPseudonym, { cursor: parsed.data.cursor, dueOnly: parsed.data.due === "true" });
    return { items: queue.items, truncated: queue.truncated, nextCursor: queue.nextCursor };
  });
  app.get("/v1/operator/legal-requests/:requestId", { preHandler: routeGuard("operator", dependencies, "legal_requests:read") }, async (request, reply) => {
    const id = legalRequestId((request.params as { requestId?: unknown }).requestId);
    if (!id) return reply.code(404).send({ error: { code: "legal_request_not_found" } });
    const result = await requireStores(dependencies).legalRequests.readAdmin(id, request.operatorIdentity!.actorPseudonym);
    if (!result) return reply.code(404).send({ error: { code: "legal_request_not_found" } });
    const item = projectOperatorLegalRequestDetails(result);
    return reply.code(200).send({ item });
  });
  app.patch("/v1/operator/legal-requests/:requestId", { preHandler: routeGuard("operator", dependencies, "legal_requests:action") }, async (request, reply) => {
    const id = legalRequestId((request.params as { requestId?: unknown }).requestId);
    const parsed = legalRequestAdminActionSchema.safeParse(request.body);
    if (!id || !parsed.success) return reply.code(400).send({ error: { code: "invalid_request" } });
    if (!operatorLegalActions.has(parsed.data.action)) return reply.code(409).send({ error: { code: "operator_action_unavailable" } });
    try {
      const result = await requireStores(dependencies).legalRequests.transitionAdmin(id, request.operatorIdentity!.actorPseudonym, parsed.data, dependencies.legalRequestEmailSender ?? null);
      return reply.code(200).send({ item: { requestId: result.requestId, status: result.status, revision: result.revision }, action: parsed.data.action });
    } catch (error) {
      if (operatorError(error, reply, "legal_request")) return;
      throw error;
    }
  });
  app.put("/v1/operator/security-incidents/:incidentId", { preHandler: routeGuard("operator", dependencies, "security_incidents:create") }, async (request, reply) => {
    const id = securityIncidentId((request.params as { incidentId?: unknown }).incidentId);
    const parsed = createSecurityIncidentSchema.safeParse(request.body);
    if (!id || !parsed.success) return reply.code(400).send({ error: { code: "invalid_request" } });
    try {
      const incident = await requireStores(dependencies).securityIncidents.create(request.operatorIdentity!.actorPseudonym, parsed.data, id.slice(3));
      return reply.code(200).send({ item: projectSecurityIncidentListItem(incident) });
    } catch (error) {
      if (operatorError(error, reply, "security_incident")) return;
      throw error;
    }
  });
  app.get("/v1/operator/security-incidents", { preHandler: routeGuard("operator", dependencies, "security_incidents:read") }, async (request, reply) => {
    const parsed = z.object({ cursor: z.string().max(2048).optional(), due: z.enum(["true", "false"]).optional() }).strict().safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: { code: "invalid_request" } });
    try { validateOperatorCursor(parsed.data.cursor, "securityIncidents", parsed.data.due === "true"); }
    catch { return reply.code(400).send({ error: { code: "operator_cursor_invalid" } }); }
    const queue = await requireStores(dependencies).securityIncidents.listOperatorQueue(request.operatorIdentity!.actorPseudonym, { cursor: parsed.data.cursor, dueOnly: parsed.data.due === "true" });
    return { items: queue.items.map(projectSecurityIncidentListItem), truncated: queue.truncated, nextCursor: queue.nextCursor };
  });
  app.get("/v1/operator/security-incidents/:incidentId", { preHandler: routeGuard("operator", dependencies, "security_incidents:read") }, async (request, reply) => {
    const id = securityIncidentId((request.params as { incidentId?: unknown }).incidentId);
    if (!id) return reply.code(404).send({ error: { code: "security_incident_not_found" } });
    const result = await requireStores(dependencies).securityIncidents.readAdmin(id, request.operatorIdentity!.actorPseudonym);
    return result ? reply.code(200).send({ item: projectOperatorSecurityIncidentDetails(result) }) : reply.code(404).send({ error: { code: "security_incident_not_found" } });
  });
  app.get("/v1/operator/security-incidents/:incidentId/authority-exports/:version", { preHandler: routeGuard("operator", dependencies, "security_incidents:read") }, async (request, reply) => {
    const params = request.params as { incidentId?: unknown; version?: unknown };
    const id = securityIncidentId(params.incidentId);
    const version = typeof params.version === "string" && /^[1-9][0-9]*$/u.test(params.version) ? Number(params.version) : Number.NaN;
    if (!id || !Number.isSafeInteger(version)) return reply.code(404).send({ error: { code: "security_incident_export_not_found" } });
    const exported = await requireStores(dependencies).securityIncidents.readAuthorityExport(id, version, request.operatorIdentity!.actorPseudonym);
    return exported ? reply.code(200).send(exported) : reply.code(404).send({ error: { code: "security_incident_export_not_found" } });
  });
  app.patch("/v1/operator/security-incidents/:incidentId", { preHandler: routeGuard("operator", dependencies, "security_incidents:action") }, async (request, reply) => {
    const id = securityIncidentId((request.params as { incidentId?: unknown }).incidentId);
    const parsed = securityIncidentActionSchema.safeParse(request.body);
    if (!id || !parsed.success) return reply.code(400).send({ error: { code: "invalid_request" } });
    if (!operatorIncidentActions.has(parsed.data.action)) return reply.code(409).send({ error: { code: "operator_action_unavailable" } });
    if (parsed.data.action === "send_subject_notification" && !dependencies.securityIncidentEmailSender) return reply.code(409).send({ error: { code: "operator_action_unavailable" } });
    try {
      const result = await requireStores(dependencies).securityIncidents.act(id, request.operatorIdentity!.actorPseudonym, parsed.data, dependencies.securityIncidentEmailSender ?? null);
      return reply.code(200).send({ item: { incidentId: result.incidentId, nextAction: result.nextAction, revision: result.revision }, action: parsed.data.action });
    } catch (error) {
      if (operatorError(error, reply, "security_incident")) return;
      throw error;
    }
  });

  app.get("/v1/admin/content-reports", { preHandler: routeGuard("admin", dependencies) }, async (request, reply) => {
    if (!requireAdministrator(request, reply, dependencies)) return;
    return { reports: await requireStores(dependencies).contentReports.listQueue() };
  });
  app.get("/v1/admin/privacy-requests", { preHandler: routeGuard("admin", dependencies) }, async (request, reply) => {
    if (!requireAdministrator(request, reply, dependencies)) return;
    return { requests: await requireStores(dependencies).privacyRequests.listAdmin() };
  });
  app.get("/v1/admin/legal-requests", { preHandler: routeGuard("admin", dependencies) }, async (request, reply) => {
    if (!requireAdministrator(request, reply, dependencies)) return;
    return { requests: await requireStores(dependencies).legalRequests.listAdmin() };
  });
  app.get("/v1/admin/legal-requests/:requestId", { preHandler: routeGuard("admin", dependencies) }, async (request, reply) => {
    if (!requireAdministrator(request, reply, dependencies)) return;
    const requestId = legalRequestId((request.params as { requestId?: unknown }).requestId);
    if (!requestId) return reply.code(404).send({ error: { code: "legal_request_not_found" } });
    const result = await requireStores(dependencies).legalRequests.readAdmin(requestId, request.userId!);
    return result ? reply.code(200).send({ request: result }) : reply.code(404).send({ error: { code: "legal_request_not_found" } });
  });
  app.patch("/v1/admin/legal-requests/:requestId", { preHandler: routeGuard("admin", dependencies) }, async (request, reply) => {
    if (!requireAdministrator(request, reply, dependencies)) return;
    const requestId = legalRequestId((request.params as { requestId?: unknown }).requestId);
    const parsed = legalRequestAdminActionSchema.safeParse(request.body);
    if (!requestId || !parsed.success) return reply.code(400).send({ error: { code: "invalid_request" } });
    if (!dependencies.legalRequestEmailSender) return reply.code(503).send({ error: { code: "legal_request_email_unavailable" } });
    try {
      const result = await requireStores(dependencies).legalRequests.transitionAdmin(requestId, request.userId!, parsed.data, dependencies.legalRequestEmailSender);
      return reply.code(200).send({ request: result });
    } catch (error) {
      const code = errorCode(error);
      if (code === "legal_request_not_found") return reply.code(404).send({ error: { code } });
      if (code === "legal_request_email_unavailable") return reply.code(503).send({ error: { code } });
      if (code.startsWith("legal_request_")) return reply.code(409).send({ error: { code } });
      throw error;
    }
  });
  app.post("/v1/admin/security-incidents", { preHandler: routeGuard("admin", dependencies) }, async (request, reply) => {
    if (!requireAdministrator(request, reply, dependencies)) return;
    const parsed = createSecurityIncidentSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "invalid_request" } });
    const incident = await requireStores(dependencies).securityIncidents.create(request.userId!, parsed.data);
    return reply.code(201).send({ incident });
  });
  app.get("/v1/admin/security-incidents", { preHandler: routeGuard("admin", dependencies) }, async (request, reply) => {
    if (!requireAdministrator(request, reply, dependencies)) return;
    return { incidents: await requireStores(dependencies).securityIncidents.listAdmin() };
  });
  app.get("/v1/admin/security-incidents/:incidentId", { preHandler: routeGuard("admin", dependencies) }, async (request, reply) => {
    if (!requireAdministrator(request, reply, dependencies)) return;
    const incidentId = securityIncidentId((request.params as { incidentId?: unknown }).incidentId);
    if (!incidentId) return reply.code(404).send({ error: { code: "security_incident_not_found" } });
    const incident = await requireStores(dependencies).securityIncidents.readAdmin(incidentId, request.userId!);
    return incident ? reply.code(200).send({ incident }) : reply.code(404).send({ error: { code: "security_incident_not_found" } });
  });
  app.get("/v1/admin/security-incidents/:incidentId/authority-exports/:version", { preHandler: routeGuard("admin", dependencies) }, async (request, reply) => {
    if (!requireAdministrator(request, reply, dependencies)) return;
    const incidentId = securityIncidentId((request.params as { incidentId?: unknown }).incidentId);
    const rawVersion = (request.params as { version?: unknown }).version;
    const version = typeof rawVersion === "string" && /^[1-9][0-9]*$/u.test(rawVersion) ? Number(rawVersion) : NaN;
    if (!incidentId || !Number.isSafeInteger(version)) return reply.code(404).send({ error: { code: "security_incident_export_not_found" } });
    const exported = await requireStores(dependencies).securityIncidents.readAuthorityExport(incidentId, version, request.userId!);
    return exported ? reply.code(200).send(exported) : reply.code(404).send({ error: { code: "security_incident_export_not_found" } });
  });
  app.patch("/v1/admin/security-incidents/:incidentId", { preHandler: routeGuard("admin", dependencies) }, async (request, reply) => {
    if (!requireAdministrator(request, reply, dependencies)) return;
    const incidentId = securityIncidentId((request.params as { incidentId?: unknown }).incidentId);
    const parsed = securityIncidentActionSchema.safeParse(request.body);
    if (!incidentId || !parsed.success) return reply.code(400).send({ error: { code: "invalid_request" } });
    try {
      const incident = await requireStores(dependencies).securityIncidents.act(incidentId, request.userId!, parsed.data, dependencies.securityIncidentEmailSender ?? null);
      return reply.code(200).send({ incident });
    } catch (error) {
      const code = errorCode(error);
      if (code === "security_incident_not_found") return reply.code(404).send({ error: { code } });
      if (code === "security_incident_email_unavailable") return reply.code(503).send({ error: { code } });
      if (code.startsWith("security_incident_")) return reply.code(409).send({ error: { code } });
      throw error;
    }
  });
  app.get("/v1/admin/privacy-requests/:requestId", { preHandler: routeGuard("admin", dependencies) }, async (request, reply) => {
    if (!requireAdministrator(request, reply, dependencies)) return;
    const requestId = privacyRequestId((request.params as { requestId?: unknown }).requestId);
    if (!requestId) return reply.code(404).send({ error: { code: "privacy_request_not_found" } });
    const result = await requireStores(dependencies).privacyRequests.readAdmin(requestId, request.userId!);
    return result ? reply.code(200).send({ request: result }) : reply.code(404).send({ error: { code: "privacy_request_not_found" } });
  });
  app.patch("/v1/admin/privacy-requests/:requestId", { preHandler: routeGuard("admin", dependencies) }, async (request, reply) => {
    if (!requireAdministrator(request, reply, dependencies)) return;
    const requestId = privacyRequestId((request.params as { requestId?: unknown }).requestId);
    const parsed = privacyRequestAdminActionSchema.safeParse(request.body);
    if (!requestId || !parsed.success) return reply.code(400).send({ error: { code: "invalid_request" } });
    try {
      if (parsed.data.action === "execute_export") {
        const result = await executePrivacyRequestExport(dependencies, requestId, request.userId!, parsed.data.expectedRevision);
        return reply.code(200).send({ request: result });
      }
      const result = await requireStores(dependencies).privacyRequests.transitionAdmin(requestId, request.userId!, parsed.data, dependencies.privacyRequestEmailSender ?? null);
      return reply.code(200).send({ request: result });
    } catch (error) {
      const code = errorCode(error);
      if (code === "privacy_request_not_found") return reply.code(404).send({ error: { code } });
      if (["privacy_request_revision_conflict", "privacy_request_transition_invalid", "privacy_request_extension_invalid", "privacy_request_subject_unverified", "privacy_request_executor_required", "privacy_request_executor_unavailable"].includes(code)) return reply.code(409).send({ error: { code } });
      if (code === "privacy_email_unavailable") return reply.code(503).send({ error: { code } });
      throw error;
    }
  });
  app.get("/v1/admin/overview", { preHandler: routeGuard("admin", dependencies) }, async (request, reply) => {
    if (!requireAdministrator(request, reply, dependencies)) return;
    return requireStores(dependencies).admin.readOverview();
  });
  app.get("/v1/admin/program-plan", { preHandler: routeGuard("admin", dependencies) }, async (request, reply) => {
    if (!requireAdministrator(request, reply, dependencies)) return;
    try {
      const plan = await requireStores(dependencies).programPlan.read();
      if (plan === null) return reply.code(503).send({ error: { code: "program_plan_unavailable" } });
      return plan;
    } catch (error) {
      if (error instanceof ProgramPlanInvalidError) return reply.code(503).send({ error: { code: "program_plan_unavailable" } });
      throw error;
    }
  });
  app.get("/v1/admin/questions", { preHandler: routeGuard("admin", dependencies) }, async (request, reply) => {
    if (!requireAdministrator(request, reply, dependencies)) return;
    const query = request.query as { trackId?: unknown; q?: unknown; page?: unknown; pageSize?: unknown };
    const trackId = typeof query.trackId === "string" && /^[A-Za-z0-9._:/-]{1,128}$/u.test(query.trackId) ? query.trackId : undefined;
    const search = typeof query.q === "string" && query.q.trim().length <= 160 ? query.q : undefined;
    const page = query.page === undefined ? 1 : typeof query.page === "string" && /^[1-9][0-9]{0,5}$/u.test(query.page) ? Number(query.page) : NaN;
    const pageSize = query.pageSize === undefined ? 25 : typeof query.pageSize === "string" && /^[1-9][0-9]{0,2}$/u.test(query.pageSize) ? Number(query.pageSize) : NaN;
    if (!Number.isSafeInteger(page) || !Number.isSafeInteger(pageSize) || pageSize > 100 || (query.trackId !== undefined && trackId === undefined) || (query.q !== undefined && search === undefined)) return reply.code(400).send({ error: { code: "invalid_request" } });
    const questions = await requireStores(dependencies).admin.listQuestions({ ...(trackId === undefined ? {} : { trackId }), ...(search === undefined ? {} : { query: search }), page, pageSize });
    if ("unavailable" in questions) return reply.code(503).send({ error: { code: "question_inspection_unavailable", reason: questions.reason } });
    return questions;
  });
  app.patch("/v1/admin/content-reports/:clientSubmissionId", { preHandler: routeGuard("admin", dependencies) }, async (request, reply) => {
    if (!requireAdministrator(request, reply, dependencies)) return;
    const params = request.params as { clientSubmissionId?: unknown };
    const clientSubmissionId = typeof params.clientSubmissionId === "string" ? params.clientSubmissionId : "";
    const parsed = transitionContentReportSchema.safeParse(request.body);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(clientSubmissionId) || !parsed.success) return reply.code(400).send({ error: { code: "invalid_request" } });
    try {
      return reply.code(200).send(await requireStores(dependencies).contentReports.transitionStatus(clientSubmissionId, request.userId!, parsed.data.status));
    } catch (error) {
      const message = error instanceof Error ? error.message : "internal_error";
      if (message === "content_report_not_found") return reply.code(404).send({ error: { code: "content_report_not_found" } });
      if (message === "content_report_transition_invalid") return reply.code(409).send({ error: { code: "content_report_transition_invalid" } });
      throw error;
    }
  });
  app.setNotFoundHandler((_request, reply) => reply.code(404).send({ error: { code: "not_found" } }));
  return app;
}
