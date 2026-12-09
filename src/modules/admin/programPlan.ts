import type { Firestore } from "firebase-admin/firestore";
import { FieldValue } from "firebase-admin/firestore";
import { z } from "zod";

export const PROGRAM_PLAN_COLLECTION = "adminProgramPlan";
export const PROGRAM_PLAN_DOCUMENT = "current";
export const PROGRAM_PLAN_MAX_PAYLOAD_BYTES = 200 * 1024;
export const PROGRAM_PLAN_ITEM_STATUSES = ["zamkniete", "w_toku", "gotowe", "zaplanowane", "zablokowane", "czeka_decyzja", "odroczone"] as const;

// Short plain-text fields only: the admin panel renders them as text, never as HTML.
const text = (max: number) => z.string().max(max);
const shortId = z.string().min(1).max(64);
const idList = z.array(shortId).max(64);

const stage = z.object({ id: shortId, name: text(200), order: z.number().int().min(0).max(1000), desc: text(600) }).strict();
const family = z.object({ id: shortId, name: text(200), desc: text(600) }).strict();
const item = z.object({
  id: shortId,
  title: text(400),
  family: shortId,
  stage: shortId,
  status: z.enum(PROGRAM_PLAN_ITEM_STATUSES),
  blocker: text(600),
  depends_on: idList,
  note: text(1200),
  ref: text(400),
  priority: text(16).optional(),
  size: text(16).optional(),
  points: z.number().min(0).max(10_000).optional(),
  group: text(200).optional(),
  wave: z.number().int().min(0).max(100).nullable().optional(),
  flags: z.array(text(64)).max(16).optional(),
}).strict();
const decision = z.object({ id: shortId, question: text(800), blocks: text(400), status: text(32), rec: text(800), source: text(64) }).strict();
const blocker = z.object({ id: shortId, text: text(800), blocks: text(400), who: text(200), status: text(32), source: text(64) }).strict();
const portion = z.object({ id: shortId, name: text(200), wave: z.number().int().min(0).max(100), thread: z.number().int().min(0).max(100), depends_on: idList, goal: text(600) }).strict();
const logEntry = z.object({ date: text(32), text: text(1200) }).strict();

export const programPlanSchema = z.object({
  updated: text(32),
  source: text(400),
  note: text(800),
  stages: z.array(stage).max(64),
  families: z.array(family).max(64),
  items: z.array(item).max(1000),
  decisions: z.array(decision).max(500),
  blockers: z.array(blocker).max(500),
  portions: z.array(portion).max(200),
  log: z.array(logEntry).max(200),
}).strict();

export type ProgramPlanDocument = z.infer<typeof programPlanSchema>;

export class ProgramPlanInvalidError extends Error {
  public constructor() { super("program_plan_invalid"); }
}

/** Parses an untrusted JSON string; throws the generic invalid error, never echoing the content. */
export function parseProgramPlanPayload(payload: unknown): ProgramPlanDocument {
  if (typeof payload !== "string" || Buffer.byteLength(payload, "utf8") > PROGRAM_PLAN_MAX_PAYLOAD_BYTES) throw new ProgramPlanInvalidError();
  let value: unknown;
  try { value = JSON.parse(payload); } catch { throw new ProgramPlanInvalidError(); }
  const result = programPlanSchema.safeParse(value);
  if (!result.success) throw new ProgramPlanInvalidError();
  return result.data;
}

export function serializeProgramPlan(plan: unknown): string {
  const result = programPlanSchema.safeParse(plan);
  if (!result.success) throw new ProgramPlanInvalidError();
  const payload = JSON.stringify(result.data);
  if (Buffer.byteLength(payload, "utf8") > PROGRAM_PLAN_MAX_PAYLOAD_BYTES) throw new ProgramPlanInvalidError();
  return payload;
}

export interface ProgramPlanStore {
  /** Returns null when nothing is published; throws ProgramPlanInvalidError for a malformed stored document. */
  read(): Promise<ProgramPlanDocument | null>;
  write(plan: unknown): Promise<void>;
}

export class FirestoreProgramPlanStore implements ProgramPlanStore {
  public constructor(private readonly db: Firestore) {}

  public async read(): Promise<ProgramPlanDocument | null> {
    const snapshot = await this.db.collection(PROGRAM_PLAN_COLLECTION).doc(PROGRAM_PLAN_DOCUMENT).get();
    if (!snapshot.exists) return null;
    return parseProgramPlanPayload((snapshot.data() as { payload?: unknown } | undefined)?.payload);
  }

  public async write(plan: unknown): Promise<void> {
    const payload = serializeProgramPlan(plan);
    await this.db.collection(PROGRAM_PLAN_COLLECTION).doc(PROGRAM_PLAN_DOCUMENT).set({ payload, updatedAt: FieldValue.serverTimestamp() });
  }
}

/** In-memory test double storing the raw payload string, like the Firestore document. */
export class InMemoryProgramPlanStore implements ProgramPlanStore {
  public constructor(public payload: unknown = undefined) {}
  public async read(): Promise<ProgramPlanDocument | null> {
    if (this.payload === undefined) return null;
    return parseProgramPlanPayload(this.payload);
  }
  public async write(plan: unknown): Promise<void> { this.payload = serializeProgramPlan(plan); }
}
