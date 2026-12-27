export const SANDBOX_PROMOTIONAL_FIREBASE_PROJECT_ID = "patternly-app-sandbox" as const;
export const PRODUCTION_PROMOTIONAL_FIREBASE_PROJECT_ID = "patternly-app-production" as const;
export const SANDBOX_PROMOTIONAL_REVENUECAT_PROJECT_ID = "proj8ae78267" as const;
export const SANDBOX_PROMOTIONAL_REVENUECAT_APP_ID = "app7b06e9a4c1" as const;
export const REVENUECAT_OFFICIAL_API_BASE_URL = "https://api.revenuecat.com" as const;

/** RevenueCat environment each Firebase project must run with; no other project may hold a grant. */
const PROMOTIONAL_ENVIRONMENTS = Object.freeze({
  [SANDBOX_PROMOTIONAL_FIREBASE_PROJECT_ID]: "SANDBOX",
  [PRODUCTION_PROMOTIONAL_FIREBASE_PROJECT_ID]: "PRODUCTION",
} as const);

type PromotionalFirebaseProjectId = keyof typeof PROMOTIONAL_ENVIRONMENTS;

function isPromotionalProject(value: unknown): value is PromotionalFirebaseProjectId {
  return value === SANDBOX_PROMOTIONAL_FIREBASE_PROJECT_ID || value === PRODUCTION_PROMOTIONAL_FIREBASE_PROJECT_ID;
}

export type SandboxPromotionalAccessPolicy = Readonly<{
  firebaseProjectId: PromotionalFirebaseProjectId;
  revenueCatProjectId: typeof SANDBOX_PROMOTIONAL_REVENUECAT_PROJECT_ID;
  revenueCatAppId: typeof SANDBOX_PROMOTIONAL_REVENUECAT_APP_ID;
  customerId: string;
  expiresAt: string;
}>;

export type SandboxPromotionalAccessRuntime = Readonly<{
  firebaseProjectId?: string | undefined;
  revenueCatProjectId?: string | undefined;
  revenueCatAppId?: string | undefined;
  revenueCatEnvironment?: "PRODUCTION" | "SANDBOX" | undefined;
  revenueCatApiBaseUrl: string;
  accountId: string;
  nowMs?: number;
}>;

const POLICY_ERROR = "invalid_sandbox_promotional_access_config";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseIsoDate(value: unknown): string | undefined {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/u.test(value)) return undefined;
  const datePart = value.slice(0, 10);
  const calendarDate = new Date(`${datePart}T00:00:00.000Z`);
  if (!Number.isFinite(calendarDate.getTime()) || calendarDate.toISOString().slice(0, 10) !== datePart) return undefined;
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return undefined;
  try { return new Date(timestamp).toISOString(); } catch { return undefined; }
}

/** Parse and pin the temporary one-account grant to the sandbox tester or the production store reviewer. */
export function parseSandboxPromotionalAccessPolicy(value: string | undefined): SandboxPromotionalAccessPolicy | null {
  if (value === undefined) return null;
  if (value.length === 0) throw new Error(POLICY_ERROR);

  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { throw new Error(POLICY_ERROR); }
  if (!isRecord(parsed)
    || Object.keys(parsed).sort().join(",") !== "customerId,expiresAt,firebaseProjectId,revenueCatAppId,revenueCatProjectId"
    || !isPromotionalProject(parsed.firebaseProjectId)
    || parsed.revenueCatProjectId !== SANDBOX_PROMOTIONAL_REVENUECAT_PROJECT_ID
    || parsed.revenueCatAppId !== SANDBOX_PROMOTIONAL_REVENUECAT_APP_ID
    || typeof parsed.customerId !== "string"
    || parsed.customerId.length === 0
    || parsed.customerId.trim() !== parsed.customerId
    || parsed.customerId.length > 256) throw new Error(POLICY_ERROR);

  const expiresAt = parseIsoDate(parsed.expiresAt);
  if (expiresAt === undefined) throw new Error(POLICY_ERROR);

  return Object.freeze({
    firebaseProjectId: parsed.firebaseProjectId,
    revenueCatProjectId: SANDBOX_PROMOTIONAL_REVENUECAT_PROJECT_ID,
    revenueCatAppId: SANDBOX_PROMOTIONAL_REVENUECAT_APP_ID,
    customerId: parsed.customerId,
    expiresAt,
  });
}

/** Shared route/client guard for project, account, environment, URL and cutoff. */
export function isSandboxPromotionalAccessAllowed(
  policy: SandboxPromotionalAccessPolicy | null | undefined,
  runtime: SandboxPromotionalAccessRuntime,
): policy is SandboxPromotionalAccessPolicy {
  const nowMs = runtime.nowMs ?? Date.now();
  return policy !== null
    && policy !== undefined
    && isPromotionalProject(runtime.firebaseProjectId)
    && policy.firebaseProjectId === runtime.firebaseProjectId
    && runtime.revenueCatProjectId === SANDBOX_PROMOTIONAL_REVENUECAT_PROJECT_ID
    && policy.revenueCatProjectId === runtime.revenueCatProjectId
    && policy.revenueCatAppId === runtime.revenueCatAppId
    && runtime.revenueCatEnvironment === PROMOTIONAL_ENVIRONMENTS[runtime.firebaseProjectId]
    && runtime.revenueCatApiBaseUrl.replace(/\/+$/u, "") === REVENUECAT_OFFICIAL_API_BASE_URL
    && runtime.accountId === policy.customerId
    && Number.isFinite(nowMs)
    && nowMs < Date.parse(policy.expiresAt);
}

/** Only the sandbox closes premium packages to every other account; in production the grant must never affect payers. */
export function restrictsPackagesToPromotionalAccount(policy: SandboxPromotionalAccessPolicy | null | undefined): boolean {
  return policy?.firebaseProjectId === SANDBOX_PROMOTIONAL_FIREBASE_PROJECT_ID;
}
