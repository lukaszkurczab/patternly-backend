import { z } from "zod";

export const WEB_ANALYTICS_CHANNELS = ["Direct", "Organic Search", "Organic Social", "Email", "Referral"] as const;

const LEGAL_LOCALES = ["", "/pl", "/de", "/fr", "/es", "/it", "/et"];
const PAGES: ReadonlySet<string> = new Set([
  "/",
  "/tracks/coding-interview",
  "/tracks/backend-system-design-interview",
  "/tracks/aws-solutions-architect-associate",
  "/tracks/claude-architecture-practice",
  "/account-deletion",
  ...LEGAL_LOCALES.flatMap((locale) => [`${locale}/privacy`, `${locale}/terms`]),
]);

/** A page view that identifies nobody. `channel` is null when the visitor came from another Patternly page. */
export const webPageViewSchema = z.object({
  // A page missing from the list is counted as "other", so the daily document stays bounded.
  page: z.string().min(1).max(200).transform((page) => PAGES.has(page) ? page : "other"),
  channel: z.enum(WEB_ANALYTICS_CHANNELS).nullable(),
}).strict();
export type WebPageView = z.infer<typeof webPageViewSchema>;

/** The practice question on the home page was checked. Nothing about the answer is accepted. */
export const webDemoAnswerSchema = z.object({}).strict();

export const webAnalyticsQuerySchema = z.object({ days: z.enum(["7", "28", "90"]).transform(Number) }).strict();

export type WebAnalyticsFigures = Readonly<{ visits: number; views: number; demoAnswers: number }>;
export type WebAnalyticsRanked = Readonly<{ name: string; value: number }>;
export type WebAnalyticsReport = Readonly<{
  now: WebAnalyticsFigures;
  before: WebAnalyticsFigures;
  days: readonly (WebAnalyticsFigures & Readonly<{ date: string }>)[];
  channels: readonly WebAnalyticsRanked[];
  pages: readonly WebAnalyticsRanked[];
}>;
