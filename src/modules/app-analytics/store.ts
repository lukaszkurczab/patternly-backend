import { FieldPath, FieldValue, type Firestore } from "firebase-admin/firestore";
import { COLLECTIONS } from "../../infrastructure/firestore/paths.js";
import { isRecord } from "../../infrastructure/firestore/values.js";
import { count, dayId, DAY_MS } from "../web-analytics/store.js";
import type { AppAnalyticsFigures, AppAnalyticsReport, AppAnalyticsSessions, AppCount } from "./contracts.js";

const FIELDS = {
  activeDevices: "device_active",
  firstSessions: "first_session_completed",
  returns: "returned_after_seven_days",
  sessionsStarted: "session_started",
  sessionsCompleted: "session_completed",
  premiumOpens: "premium_opened",
} as const satisfies Record<keyof AppAnalyticsFigures, AppCount["event"]>;

export interface AppAnalyticsStore {
  record(value: AppCount, at?: Date): Promise<void>;
  report(days: number, at?: Date): Promise<AppAnalyticsReport>;
}

/** One document of counters per UTC day; single counts are never stored. */
export class FirestoreAppAnalyticsStore implements AppAnalyticsStore {
  public constructor(private readonly db: Firestore) {}

  public async record(value: AppCount, at = new Date()): Promise<void> {
    const one = FieldValue.increment(1);
    // shortcut: one document takes about one write per second, shard it when the app outgrows that.
    await this.db.collection(COLLECTIONS.appAnalyticsDays).doc(dayId(at.getTime())).set({
      [value.event]: one,
      ...("trackId" in value ? { sessions: { [value.trackId]: { [value.modeId]: { [value.event]: one } } } } : {}),
    }, { merge: true });
  }

  /** The last `days` UTC days, ending with the unfinished today, and the same number of days before them. */
  public async report(days: number, at = new Date()): Promise<AppAnalyticsReport> {
    const ids = Array.from({ length: days * 2 }, (_, index) => dayId(at.getTime() - (days * 2 - 1 - index) * DAY_MS));
    const rows = await this.db.collection(COLLECTIONS.appAnalyticsDays)
      .where(FieldPath.documentId(), ">=", ids[0]!).where(FieldPath.documentId(), "<=", ids.at(-1)!).get();
    const stored = new Map(rows.docs.map((row) => [row.id, row.data()]));
    const all = ids.map((date) => ({ date, ...figures((field) => count(stored.get(date)?.[FIELDS[field]])) }));
    const total = (part: typeof all) => figures((field) => part.reduce((sum, row) => sum + row[field], 0));
    return {
      now: total(all.slice(days)),
      before: total(all.slice(0, days)),
      days: all.slice(days),
      sessions: sessions(ids.slice(days).map((date) => stored.get(date)?.sessions)),
    };
  }
}

function figures(read: (field: keyof AppAnalyticsFigures) => number): AppAnalyticsFigures {
  return Object.fromEntries((Object.keys(FIELDS) as (keyof AppAnalyticsFigures)[]).map((field) => [field, read(field)])) as AppAnalyticsFigures;
}

function sessions(days: readonly unknown[]): readonly AppAnalyticsSessions[] {
  const totals = new Map<string, { trackId: string; modeId: string; started: number; completed: number }>();
  for (const tracks of days) if (isRecord(tracks)) for (const [trackId, modes] of Object.entries(tracks)) if (isRecord(modes)) for (const [modeId, counts] of Object.entries(modes)) if (isRecord(counts)) {
    const row = totals.get(`${trackId}/${modeId}`) ?? { trackId, modeId, started: 0, completed: 0 };
    row.started += count(counts.session_started);
    row.completed += count(counts.session_completed);
    totals.set(`${trackId}/${modeId}`, row);
  }
  return [...totals.values()].sort((left, right) => right.started - left.started || left.trackId.localeCompare(right.trackId) || left.modeId.localeCompare(right.modeId));
}
