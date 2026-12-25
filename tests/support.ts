import { absentRevenueCatCustomerFixture } from "./revenueCatDeletionFixture.js";
import { randomUUID } from "node:crypto";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";
import { buildApplication } from "../src/api/app.js";
import { loadEnvironment, type Environment } from "../src/config/environment.js";
import { createFirestoreRuntime } from "../src/infrastructure/firestore/client.js";
import { createFirestoreStores, type BackendStores } from "../src/infrastructure/firestore/stores.js";
import { createFirebaseTokenVerifier } from "../src/infrastructure/firebase/verifier.js";

export function sessionRevocationId(issuedAt = Date.now()): string {
  const time = issuedAt.toString(16).padStart(12, "0");
  return `${time.slice(0, 8)}-${time.slice(8)}-7${randomUUID().slice(15)}`;
}

const projectId = process.env.FIREBASE_PROJECT_ID ?? "patternly-app-sandbox";
if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(projectId)) throw new Error("firebase_test_project_invalid");
export const TEST_APP_CHECK_TOKEN = "explicit-emulator-app-check-token";
const firestoreHost = process.env.FIRESTORE_EMULATOR_HOST;
const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST;
if (!firestoreHost || !authHost) throw new Error("firebase_emulator_suite_required");

export const testEnvironment: Environment = loadEnvironment({
  NODE_ENV: "test",
  HOST: "127.0.0.1",
  PORT: "8080",
  LOG_LEVEL: "silent",
  FIREBASE_PROJECT_ID: projectId,
  FIREBASE_AUTH_ISSUER: `https://securetoken.google.com/${projectId}`,
  FIREBASE_AUTH_EMULATOR_HOST: authHost,
  FIRESTORE_EMULATOR_HOST: firestoreHost,
  ADMINISTRATOR_EMAIL: "lukasz.kurczab@gmail.com",
  ADMIN_WEB_ORIGIN: "http://127.0.0.1:4173",
  PUBLIC_WEB_ORIGIN: "http://127.0.0.1:4174",
  REPORT_RATE_LIMIT_HASH_SECRET: "test-only-report-rate-limit-secret-0123456789",
  DELETION_PSEUDONYM_KEYS_JSON: JSON.stringify([{ version: "test-v1", status: "active", keyBase64: Buffer.alloc(32, 7).toString("base64") }]),
  REPORT_RATE_LIMIT_MAX: "2",
  REPORT_RATE_LIMIT_WINDOW_SECONDS: "3600",
  PRIVACY_RESPONSE_KEY_BASE64: Buffer.alloc(32, 11).toString("base64"),
  PRIVACY_AUDIT_HMAC_SECRET: "test-only-privacy-audit-hmac-secret-0123456789",
  REVENUECAT_WEBHOOK_SECRET: "Bearer test-revenuecat-secret",
  REVENUECAT_PROJECT_ID: "projtest",
  REVENUECAT_APP_ID: "app-1",
  REVENUECAT_ENTITLEMENT_ID: "premium",
  REVENUECAT_PRODUCT_ID: "monthly",
  REVENUECAT_WEBHOOK_ENVIRONMENT: "SANDBOX",
});

export type EmulatorContext = Readonly<{
  app: ReturnType<typeof buildApplication>;
  db: import("firebase-admin/firestore").Firestore;
  stores: BackendStores;
  close: () => Promise<void>;
  privacyLinks: readonly Readonly<{ recipient: string; purpose: "verify" | "response" | "extension"; requestId: string; token: string; code: string; extensionReason?: string }>[];
  purchaseReceipts: readonly import("../src/modules/billing/revenuecatWebhookStore.js").PurchaseReceiptDelivery[];
  customTokenSubjects: readonly string[];
  customTokenClaims: readonly Readonly<Record<string, unknown>>[];
  revokedSubjects: readonly string[];
  deletedSubjects: readonly string[];
}>;

export function createEmulatorContext(options: Readonly<{ projectId?: string; environment?: Environment; purchaseReceiptEmailSender?: import("../src/infrastructure/email/smtpPrivacyEmailSender.js").PurchaseReceiptEmailSender | null; revenueCatEntitlementReader?: import("../src/infrastructure/revenuecat/client.js").RevenueCatEntitlementReader | null; contentPackages?: import("../src/modules/content/packages.js").ContentPackageService | null; createContentPackages?: (db: import("firebase-admin/firestore").Firestore) => import("../src/modules/content/packages.js").ContentPackageService }> = {}): EmulatorContext {
  const environment = options.environment ?? (options.projectId ? Object.freeze({ ...testEnvironment, firebaseProjectId: options.projectId, firebaseAuthIssuer: `https://securetoken.google.com/${options.projectId}` }) : testEnvironment);
  const runtime = createFirestoreRuntime(environment);
  const privacyLinks: Array<Readonly<{ recipient: string; purpose: "verify" | "response" | "extension"; requestId: string; token: string; code: string; extensionReason?: string }>> = [];
  const purchaseReceipts: import("../src/modules/billing/revenuecatWebhookStore.js").PurchaseReceiptDelivery[] = [];
  const customTokenSubjects: string[] = [];
  const customTokenClaims: Array<Readonly<Record<string, unknown>>> = [];
  const revokedSubjects: string[] = [];
  const deletedSubjects: string[] = [];
  const stores = createFirestoreStores(runtime, environment, {
    createCustomToken: async (subject, claims = {}) => { customTokenSubjects.push(subject); customTokenClaims.push(claims); return "fixture-custom-token"; },
    revokeRefreshTokens: async (subject) => { revokedSubjects.push(subject); },
    deleteUser: async (subject) => {
      deletedSubjects.push(subject);
      try {
        await getAuth().deleteUser(subject);
      } catch (error: unknown) {
        const code = typeof error === "object" && error !== null && "code" in error ? (error as { code?: unknown }).code : undefined;
        if (code !== "auth/user-not-found" && code !== "user-not-found") throw error;
      }
    },
  }, absentRevenueCatCustomerFixture);
  const app = buildApplication({
    environment,
    firestore: runtime,
    verifier: createFirebaseTokenVerifier(environment),
    appCheckVerifier: { verify: async (token) => { if (token !== TEST_APP_CHECK_TOKEN) throw new Error("app_check_invalid"); } },
    stores,
    revenueCatEntitlementReader: options.revenueCatEntitlementReader ?? null,
    contentPackages: options.contentPackages ?? options.createContentPackages?.(runtime.db) ?? null,
    privacyRequestEmailSender: { send: async (input) => {
      const token = input.code.split(".")[1];
      if (!token) throw new Error("privacy_test_code_invalid");
      privacyLinks.push({ ...input, token });
    } },
    purchaseReceiptEmailSender: options.purchaseReceiptEmailSender === undefined ? { send: async (input) => { purchaseReceipts.push(input); } } : options.purchaseReceiptEmailSender,
  });
  return Object.freeze({ app, db: runtime.db, stores, privacyLinks, purchaseReceipts, customTokenSubjects, customTokenClaims, revokedSubjects, deletedSubjects, close: async () => { await app.close(); await runtime.close(); } });
}

export async function clearFirestore(): Promise<void> {
  return clearFirestoreForProject(projectId);
}

export async function clearFirestoreForProject(targetProjectId: string): Promise<void> {
  const response = await fetch(`http://${firestoreHost}/emulator/v1/projects/${targetProjectId}/databases/(default)/documents`, { method: "DELETE" });
  if (!response.ok && response.status !== 404) throw new Error(`firestore_clear_failed:${response.status}`);
}

const emulatorPassword = "Patternly-test-123!";

export async function createAuthUser(email = `emulator-${randomUUID()}@example.com`, targetProjectId = projectId): Promise<Readonly<{ email: string; idToken: string; localId: string }>> {
  const response = await fetch(`http://${authHost}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=patternly-emulator`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer owner" },
    // Explicit project routing is required when a disposable emulator hosts a second fixture project.
    body: JSON.stringify({ email, password: emulatorPassword, returnSecureToken: true, targetProjectId }),
  });
  if (!response.ok) {
    const failure = await response.text();
    if (response.status === 400 && failure.includes("EMAIL_EXISTS")) {
      const existing = await getAuth().getUserByEmail(email);
      await getAuth().updateUser(existing.uid, { emailVerified: false });
      return signInAuthUser(email, targetProjectId);
    }
    throw new Error(`auth_emulator_signup_failed:${response.status}:${failure}`);
  }
  const payload = await response.json() as { email: string; idToken: string; localId: string };
  if (!payload.email || !payload.localId) throw new Error("auth_emulator_signup_invalid");
  // Admin-routed sign-up creates the fixture account without minting an end-user token.
  return payload.idToken ? Object.freeze(payload) : signInAuthUser(payload.email, targetProjectId);
}

async function signInAuthUser(email: string, targetProjectId = projectId): Promise<Readonly<{ email: string; idToken: string; localId: string }>> {
  const response = await fetch(`http://${authHost}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=patternly-emulator`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer owner" },
    // Explicit project routing is required when a disposable emulator hosts a second fixture project.
    body: JSON.stringify({ email, password: emulatorPassword, returnSecureToken: true, targetProjectId }),
  });
  if (!response.ok) throw new Error(`auth_emulator_signin_failed:${response.status}:${await response.text()}`);
  const payload = await response.json() as { email: string; idToken: string; localId: string };
  if (!payload.email || !payload.idToken || !payload.localId) throw new Error("auth_emulator_signin_invalid");
  return Object.freeze(payload);
}

export async function createVerifiedAuthUser(email = `emulator-${randomUUID()}@example.com`, targetProjectId = projectId): Promise<Readonly<{ email: string; idToken: string; localId: string }>> {
  const user = await createAuthUser(email, targetProjectId);
  return verifyAuthUser(user, targetProjectId);
}

export const accountRegistrationPayload = Object.freeze({
  termsVersion: "test-baseline-v1",
  termsLocale: "en" as const,
  privacyPolicyVersion: "test-baseline-v1",
  privacyPolicyLocale: "en" as const,
  privacyPolicyAcknowledged: true as const,
});

export async function registerAuthUser(
  context: Pick<EmulatorContext, "app">,
  user: Readonly<{ email: string; idToken: string; localId: string }>,
  targetProjectId = projectId,
): Promise<Readonly<{ email: string; idToken: string; localId: string; userId: string }>> {
  const response = await context.app.inject({
    method: "POST",
    url: "/v1/account/registration",
    headers: { authorization: `Bearer ${user.idToken}`, "x-firebase-appcheck": TEST_APP_CHECK_TOKEN },
    payload: accountRegistrationPayload,
  });
  if (response.statusCode !== 201 && response.statusCode !== 200) throw new Error(`account_registration_failed:${response.statusCode}:${response.body}`);
  const userId = response.json().registration?.user?.id;
  if (typeof userId !== "string") throw new Error("account_registration_response_invalid");
  const session = await setAuthCustomClaimsAndSignIn(user, { authorizationGeneration: 1 }, targetProjectId);
  return Object.freeze({ ...session, userId });
}

export async function createRegisteredAuthUser(
  context: Pick<EmulatorContext, "app">,
  email?: string,
  targetProjectId = projectId,
): Promise<Readonly<{ email: string; idToken: string; localId: string; userId: string }>> {
  return registerAuthUser(context, await createAuthUser(email, targetProjectId), targetProjectId);
}

export async function createVerifiedRegisteredAuthUser(
  context: Pick<EmulatorContext, "app">,
  email?: string,
  targetProjectId = projectId,
): Promise<Readonly<{ email: string; idToken: string; localId: string; userId: string }>> {
  return registerAuthUser(context, await createVerifiedAuthUser(email, targetProjectId), targetProjectId);
}

export async function verifyAuthUser(user: Readonly<{ email: string; idToken: string; localId: string }>, targetProjectId = projectId): Promise<Readonly<{ email: string; idToken: string; localId: string }>> {
  await getAuth().updateUser(user.localId, { emailVerified: true });
  return signInAuthUser(user.email, targetProjectId);
}

export async function setAuthCustomClaimsAndSignIn(user: Readonly<{ email: string; localId: string }>, claims: Readonly<Record<string, unknown>>, targetProjectId = projectId): Promise<Readonly<{ email: string; idToken: string; localId: string }>> {
  await getAuth().setCustomUserClaims(user.localId, claims);
  return signInAuthUser(user.email, targetProjectId);
}

export function firestore() {
  return getFirestore();
}
