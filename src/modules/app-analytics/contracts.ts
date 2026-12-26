import { z } from "zod";

export { webAnalyticsQuerySchema as appAnalyticsQuerySchema } from "../web-analytics/contracts.js";

const TRACKS: ReadonlySet<string> = new Set([
  "coding-interview-dsa-problem-solving",
  "backend-system-design-interview",
  "object-oriented-design-interview",
  "frontend-system-design-interview",
  "google-cloud-associate-cloud-engineer",
  "aws-certified-solutions-architect-associate",
  "microsoft-azure-administrator-associate-az-104",
  "microsoft-azure-ai-fundamentals-ai-901",
  "claude-certified-architect-professional-certification",
]);
const MODES: ReadonlySet<string> = new Set([
  "certification-diagnostic-baseline", "certification-focus-practice", "certification-scenario-practice", "certification-weak-area-review",
  "certification-mixed-practice", "certification-quick-review", "certification-exam-simulation",
  "coding-interview-learn-approach", "coding-interview-guided-practice", "coding-interview-independent-practice", "coding-interview-recognize-patterns",
  "coding-interview-contrast-practice", "coding-interview-weak-area-review", "coding-interview-simulation", "coding-interview-custom-practice",
  "coding-interview-approach-challenge",
  "design-interview-learn-framework", "design-interview-tradeoff-practice", "design-interview-weak-area-review", "design-interview-simulation",
]);

// An id missing from its list is counted as "other", so the daily document stays bounded and free text is never stored.
const known = (ids: ReadonlySet<string>) => z.string().min(1).max(100).transform((id) => ids.has(id) ? id : "other");

export const APP_COUNTS = ["device_active", "first_session_completed", "returned_after_seven_days", "premium_opened"] as const;
export const APP_SESSION_COUNTS = ["session_started", "session_completed"] as const;

/** One anonymous count. The phone decides whether it is due, so the server never needs to recognise a device. */
export const appCountSchema = z.union([
  z.object({ event: z.enum(APP_COUNTS) }).strict(),
  z.object({ event: z.enum(APP_SESSION_COUNTS), trackId: known(TRACKS), modeId: known(MODES) }).strict(),
]);
export type AppCount = z.infer<typeof appCountSchema>;

/** `activeDevices` adds up daily counts: a device used on three days counts three times. */
export type AppAnalyticsFigures = Readonly<{
  activeDevices: number;
  firstSessions: number;
  returns: number;
  sessionsStarted: number;
  sessionsCompleted: number;
  premiumOpens: number;
}>;
export type AppAnalyticsSessions = Readonly<{ trackId: string; modeId: string; started: number; completed: number }>;
export type AppAnalyticsReport = Readonly<{
  now: AppAnalyticsFigures;
  before: AppAnalyticsFigures;
  days: readonly (Readonly<{ date: string }> & AppAnalyticsFigures)[];
  sessions: readonly AppAnalyticsSessions[];
}>;
