import { FieldPath, FieldValue, type Firestore } from "firebase-admin/firestore";
import { COLLECTIONS } from "../../infrastructure/firestore/paths.js";
import { isRecord } from "../../infrastructure/firestore/values.js";
import type { WebAnalyticsFigures, WebAnalyticsRanked, WebAnalyticsReport, WebPageView } from "./contracts.js";

export const DAY_MS = 86_400_000;
export const dayId = (millis: number): string => new Date(millis).toISOString().slice(0, 10);
export const count = (value: unknown): number => typeof value === "number" ? value : 0;

export interface WebAnalyticsStore {
  record(view: WebPageView, at?: Date): Promise<void>;
  recordDemoAnswer(at?: Date): Promise<void>;
  report(days: number, at?: Date): Promise<WebAnalyticsReport>;
}

/** One document of counters per UTC day; single page views are never stored. */
export class FirestoreWebAnalyticsStore implements WebAnalyticsStore {
  public constructor(private readonly db: Firestore) {}

  public async record(view: WebPageView, at = new Date()): Promise<void> {
    const one = FieldValue.increment(1);
    // shortcut: one document takes about one write per second, shard it when the website outgrows that.
    await this.db.collection(COLLECTIONS.webAnalyticsDays).doc(dayId(at.getTime())).set({
      views: one,
      pages: { [view.page]: one },
      ...(view.channel === null ? {} : { visits: one, channels: { [view.channel]: one } }),
    }, { merge: true });
  }

  public async recordDemoAnswer(at = new Date()): Promise<void> {
    await this.db.collection(COLLECTIONS.webAnalyticsDays).doc(dayId(at.getTime())).set({ demoAnswers: FieldValue.increment(1) }, { merge: true });
  }

  /** The last `days` UTC days, ending with the unfinished today, and the same number of days before them. */
  public async report(days: number, at = new Date()): Promise<WebAnalyticsReport> {
    const ids = Array.from({ length: days * 2 }, (_, index) => dayId(at.getTime() - (days * 2 - 1 - index) * DAY_MS));
    const rows = await this.db.collection(COLLECTIONS.webAnalyticsDays)
      .where(FieldPath.documentId(), ">=", ids[0]!).where(FieldPath.documentId(), "<=", ids.at(-1)!).get();
    const stored = new Map(rows.docs.map((row) => [row.id, row.data()]));
    const all = ids.map((date) => ({
      date, visits: count(stored.get(date)?.visits), views: count(stored.get(date)?.views), demoAnswers: count(stored.get(date)?.demoAnswers),
    }));
    const current = ids.slice(days).map((date) => stored.get(date));
    return {
      now: total(all.slice(days)),
      before: total(all.slice(0, days)),
      days: all.slice(days),
      channels: ranked(current.map((row) => row?.channels)),
      pages: ranked(current.map((row) => row?.pages)),
    };
  }
}

function total(rows: readonly WebAnalyticsFigures[]): WebAnalyticsFigures {
  const sum = (name: keyof WebAnalyticsFigures) => rows.reduce((result, row) => result + row[name], 0);
  return { visits: sum("visits"), views: sum("views"), demoAnswers: sum("demoAnswers") };
}

function ranked(maps: readonly unknown[]): readonly WebAnalyticsRanked[] {
  const totals = new Map<string, number>();
  for (const map of maps) if (isRecord(map)) for (const [name, value] of Object.entries(map)) totals.set(name, (totals.get(name) ?? 0) + count(value));
  return [...totals].map(([name, value]) => ({ name, value })).sort((left, right) => right.value - left.value || left.name.localeCompare(right.name));
}
