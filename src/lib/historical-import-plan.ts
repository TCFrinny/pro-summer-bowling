/**
 * v2.0.17 — Bulk historical-season importer: PURE write plan.
 *
 * `planHistoricalImport` takes the season's existing weeks / slots / results
 * and one normalized import payload, validates the WHOLE payload and returns
 * what would be written. The admin preview and the server action both run
 * it, the server against freshly loaded data, so a stale preview can never
 * overwrite anything: a match the server sees as a CONFLICT is skipped
 * unless the payload explicitly says "replace".
 *
 * Result rows are built with the same helpers the manual historical save
 * uses (`validatePartialMatch`, `computeHistoricalMatch`,
 * `buildGameFromInput`); no scoring math lives here. The server additionally
 * runs every full-linescore row through `canonicalizeSideLinescore`.
 */

import type { GameLinescore } from "./duckpin";
import { buildGameFromInput } from "./frame-input";
import {
  isPartialMask, resolveGamesBowled, validatePartialMatch,
  type GamesBowledMask, type NullableGameTriple, type NullableLinescoreTriple,
} from "./historical-partial";
import { computeHistoricalMatch, type HistoricalPointSystem, type HistoricalSideInput } from "./historical-scoring";
import { compareLanePairLabel } from "./lane-pair-order";

// ------------------------------------------------------------------ types

export interface ImportParticipant {
  ref: string;
  role: "rostered" | "substitute";
  name: string;
  bowlerNumber: string | null;
  handicap: number;
  entryAverage: number;
  /** Other names that safely identify this seasonal participant (linked
   *  person's display name and saved aliases). */
  aliases: string[];
}

export interface ImportLanePair { label: string; matchupCapacity: number; active: boolean }

export interface ImportExistingState {
  pointSystem: HistoricalPointSystem;
  participants: ImportParticipant[];
  lanePairs: ImportLanePair[];
  weeks: Array<{ id: string; weekNumber: number; published: boolean }>;
  slots: Array<{ id: string; weekId: string; lanePair: string; slot: number; bowlerARef: string; bowlerBRef: string }>;
  results: Array<{ slotId: string; signature: string }>;
}

export interface ImportLinescoreGame { marks: string[]; cumulatives: number[] }
export interface ImportOverride { pointsA: number; pointsB: number; reason?: string | undefined }

export interface ImportPayloadSide {
  status: "rostered" | "substitute" | "absent";
  actualRef: string;
  /** Partial sides only; null = all three games bowled. */
  gamesBowled: GamesBowledMask | null;
}

export interface ImportPayloadResult {
  detailMode: "full_linescore" | "game_scores";
  sideA: ImportPayloadSide;
  sideB: ImportPayloadSide;
  gameScoresA: NullableGameTriple | null;
  gameScoresB: NullableGameTriple | null;
  linescoreA: Array<ImportLinescoreGame | null> | null;
  linescoreB: Array<ImportLinescoreGame | null> | null;
  pointOverride: ImportOverride | null;
}

export interface ImportPayloadMatch {
  key: string;
  weekNumber: number;
  lanePair: string;
  bowlerARef: string;
  bowlerBRef: string;
  /** "replace" is the admin's explicit choice for a CONFLICT. */
  action: "import" | "replace";
  result: ImportPayloadResult | null;
}

export interface ImportPayloadOptions {
  createMissingWeeks: boolean;
  writeSchedule: boolean;
  importResults: boolean;
  rebuildSnapshot: boolean;
  publishImportedWeeks: boolean;
  /** Existing published-week acknowledgement. */
  allowPublished: boolean;
  /** Second, explicit high-risk confirmation for published weeks. */
  confirmPublishedRisk: boolean;
}

export const DEFAULT_IMPORT_OPTIONS: ImportPayloadOptions = {
  createMissingWeeks: true, writeSchedule: true, importResults: true, rebuildSnapshot: true,
  publishImportedWeeks: false, allowPublished: false, confirmPublishedRisk: false,
};

/** Columns of a `historical_match_results` row, minus the ids. */
export interface ImportResultRow {
  detail_mode: "full_linescore" | "game_scores";
  side_a: Record<string, unknown>;
  side_b: Record<string, unknown>;
  linescore_a: NullableLinescoreTriple | null;
  linescore_b: NullableLinescoreTriple | null;
  game_scores_a: NullableGameTriple | null;
  game_scores_b: NullableGameTriple | null;
  points_a: number;
  points_b: number;
  point_override: ImportOverride | null;
  derived: Record<string, unknown>;
}

export type ImportMatchStatus = "NEW" | "SAME" | "CONFLICT";

export interface PlannedMatch {
  key: string;
  weekNumber: number;
  lanePair: string;
  /** After orienting to an existing slot's A/B order. */
  bowlerARef: string;
  bowlerBRef: string;
  swapped: boolean;
  scheduleStatus: "new" | "same" | "conflict";
  resultStatus: "new" | "same" | "conflict" | "none";
  status: ImportMatchStatus;
  /** write = will be written; skip = conflict left alone; unchanged = SAME. */
  action: "write" | "skip" | "unchanged";
  existingSlotId: string | null;
  /** Lane slot number for a slot this import creates. */
  slot: number | null;
  /** Existing slots (and their results) a Replace removes. */
  removes: Array<{ slotId: string; lanePair: string; bowlerARef: string; bowlerBRef: string; hasResult: boolean }>;
  /** True when this match writes into an already-published week. */
  publishedWeek: boolean;
  pointsA: number | null;
  pointsB: number | null;
  row: ImportResultRow | null;
  errors: string[];
}

export interface ImportPlan {
  matches: PlannedMatch[];
  errors: string[];
  weeksToCreate: number[];
  weeksToPublish: number[];
  publishedWeeksTouched: number[];
  publishedAckMissing: boolean;
  counts: { new: number; same: number; conflict: number; write: number; skip: number };
}

// ------------------------------------------------------------- signatures

interface SignatureInput {
  detailMode: string | null;
  sideA: unknown; sideB: unknown;
  gameScoresA: unknown; gameScoresB: unknown;
  linescoreA: unknown; linescoreB: unknown;
  pointOverride: unknown;
}

function sigSide(side: unknown, scores: unknown, line: unknown, full: boolean) {
  const s = (side && typeof side === "object" ? side : {}) as Record<string, unknown>;
  const status = String(s["status"] ?? "");
  const absent = status === "absent";
  const mask = absent ? null : (isPartialMask(resolveGamesBowled(s["gamesBowled"])) ? resolveGamesBowled(s["gamesBowled"]) : null);
  const bowled = resolveGamesBowled(absent ? null : s["gamesBowled"]);
  const arr = Array.isArray(scores) ? scores : null;
  const games = absent ? null : [0, 1, 2].map((i) => {
    const v: unknown = arr?.[i];
    return bowled[i] && typeof v === "number" ? v : null;
  });
  const lineArr = Array.isArray(line) ? line : null;
  const frames = !full || absent ? null : [0, 1, 2].map((i) => {
    const g = lineArr?.[i] as { frames?: Array<{ mark?: unknown; cumulativeScore?: unknown }> } | null | undefined;
    if (!bowled[i] || !g || !Array.isArray(g.frames)) return null;
    return g.frames.map((f) => [String(f.mark ?? ""), Number(f.cumulativeScore)]);
  });
  const abs = absent && Array.isArray(s["absentScores"]) ? s["absentScores"] : null;
  return { status, ref: String(s["actualRef"] ?? ""), mask, games, frames, abs };
}

/** Canonical text of a stored result's SOURCE data — what the admin
 *  entered, not derived points or frozen names — used to tell SAME from
 *  CONFLICT. */
export function resultSignature(r: SignatureInput): string {
  const full = r.detailMode === "full_linescore";
  const o = (r.pointOverride && typeof r.pointOverride === "object" ? r.pointOverride : null) as
    { pointsA?: unknown; pointsB?: unknown } | null;
  return JSON.stringify({
    mode: r.detailMode,
    a: sigSide(r.sideA, r.gameScoresA, r.linescoreA, full),
    b: sigSide(r.sideB, r.gameScoresB, r.linescoreB, full),
    override: o ? [Number(o.pointsA), Number(o.pointsB)] : null,
  });
}

function rowSignature(row: ImportResultRow): string {
  return resultSignature({
    detailMode: row.detail_mode, sideA: row.side_a, sideB: row.side_b,
    gameScoresA: row.game_scores_a, gameScoresB: row.game_scores_b,
    linescoreA: row.linescore_a, linescoreB: row.linescore_b, pointOverride: row.point_override,
  });
}

// ------------------------------------------------------------ row builder

export function swapImportMatch(m: ImportPayloadMatch): ImportPayloadMatch {
  const r = m.result;
  return {
    ...m, bowlerARef: m.bowlerBRef, bowlerBRef: m.bowlerARef,
    result: r ? {
      detailMode: r.detailMode, sideA: r.sideB, sideB: r.sideA,
      gameScoresA: r.gameScoresB, gameScoresB: r.gameScoresA,
      linescoreA: r.linescoreB, linescoreB: r.linescoreA,
      pointOverride: r.pointOverride
        ? { ...r.pointOverride, pointsA: r.pointOverride.pointsB, pointsB: r.pointOverride.pointsA }
        : null,
    } : null,
  };
}

export function validateImportOverride(o: ImportOverride | null, pointSystem: HistoricalPointSystem): string | null {
  if (!o) return null;
  for (const [label, v] of [["A", o.pointsA], ["B", o.pointsB]] as const) {
    if (!Number.isFinite(v) || v < 0 || v > pointSystem) {
      return `Override points ${label} must be between 0 and ${pointSystem}.`;
    }
    if (Math.abs(v * 2 - Math.round(v * 2)) > 1e-9) return `Override points ${label} must be in 0.5 increments.`;
  }
  return null;
}

type BuildRow = { ok: true; row: ImportResultRow } | { ok: false; error: string };

/**
 * One import match → the stored result row. Identity, entry average and
 * handicap are always taken from the season's participant records, never
 * from the payload.
 */
export function buildImportResultRow(input: {
  pointSystem: HistoricalPointSystem;
  result: ImportPayloadResult;
  scheduledA: ImportParticipant;
  scheduledB: ImportParticipant;
  substitutes: ReadonlyMap<string, ImportParticipant>;
}): BuildRow {
  const { result, pointSystem } = input;
  const overrideError = validateImportOverride(result.pointOverride, pointSystem);
  if (overrideError) return { ok: false, error: overrideError };

  const freeze = (label: "A" | "B", side: ImportPayloadSide, scheduled: ImportParticipant) => {
    if (side.status === "substitute") {
      const sub = input.substitutes.get(side.actualRef);
      return sub ?? `Side ${label}: substitute is not registered for this season.`;
    }
    return side.actualRef === scheduled.ref
      ? scheduled
      : `Side ${label}: ${side.status} actualRef must equal the scheduled bowler.`;
  };
  const frozenA = freeze("A", result.sideA, input.scheduledA);
  if (typeof frozenA === "string") return { ok: false, error: frozenA };
  const frozenB = freeze("B", result.sideB, input.scheduledB);
  if (typeof frozenB === "string") return { ok: false, error: frozenB };

  const full = result.detailMode === "full_linescore";
  const prepare = (
    side: ImportPayloadSide, who: ImportParticipant,
    scores: NullableGameTriple | null, line: Array<ImportLinescoreGame | null> | null,
  ): { scores: NullableGameTriple | null; line: NullableLinescoreTriple | null; mask: GamesBowledMask | null } | string => {
    if (side.status === "absent") {
      if (isPartialMask(side.gamesBowled)) {
        return `${who.name}: whole-match Absent cannot be combined with per-game Bowled / Not Bowled.`;
      }
      return { scores: null, line: null, mask: null };
    }
    if (!scores) return `${who.name}: three game scores required.`;
    const mask = isPartialMask(side.gamesBowled) ? resolveGamesBowled(side.gamesBowled) : null;
    if (!full) return { scores, line: null, mask };
    if (!line || line.length !== 3) return `Full-linescore save: ${who.name} linescore missing.`;
    const bowled = resolveGamesBowled(side.gamesBowled);
    const games: (GameLinescore | null)[] = [];
    for (let i = 0; i < 3; i++) {
      const g = line[i];
      if (!bowled[i]) {
        if (g != null) return `${who.name}: Game ${i + 1} is marked Not Bowled and must not have a frame linescore.`;
        games.push(null);
        continue;
      }
      if (!g) return `${who.name}: Game ${i + 1} is marked Bowled and needs a frame linescore.`;
      const built = buildGameFromInput({ marks: g.marks, cumulatives: g.cumulatives });
      if (!built.game) return `${who.name} Game ${i + 1}: ${built.errors[0] ?? "invalid linescore."}`;
      if (built.game.scratchTotal !== scores[i]) {
        return `${who.name} Game ${i + 1}: game score ${String(scores[i])} disagrees with frame total ${built.game.scratchTotal}.`;
      }
      games.push(built.game);
    }
    return { scores, line: [games[0] ?? null, games[1] ?? null, games[2] ?? null], mask };
  };
  const a = prepare(result.sideA, frozenA, result.gameScoresA, result.linescoreA);
  if (typeof a === "string") return { ok: false, error: a };
  const b = prepare(result.sideB, frozenB, result.gameScoresB, result.linescoreB);
  if (typeof b === "string") return { ok: false, error: b };

  const partialError = validatePartialMatch({
    detailMode: result.detailMode,
    sideA: { name: frozenA.name || "Side A", status: result.sideA.status, gamesBowled: a.mask, gameScores: a.scores, linescore: a.line },
    sideB: { name: frozenB.name || "Side B", status: result.sideB.status, gamesBowled: b.mask, gameScores: b.scores, linescore: b.line },
    hasOverride: !!result.pointOverride,
  });
  if (partialError) return { ok: false, error: partialError };

  // The importer never carries absent scores: a whole-match absent side has
  // no game data and needs the explicit override, exactly as manual entry.
  const aHas = result.sideA.status !== "absent";
  const bHas = result.sideB.status !== "absent";
  if ((!aHas || !bHas) && !result.pointOverride) {
    return { ok: false, error: "Absent side without three absent scores requires an explicit points override." };
  }

  const stored = (side: ImportPayloadSide, who: ImportParticipant, mask: GamesBowledMask | null) => ({
    status: side.status, actualRef: who.ref, actualName: who.name,
    entryAverage: who.entryAverage, handicap: who.handicap, absentScores: null,
    ...(mask ? { gamesBowled: mask } : {}),
  });
  const scoringSide = (side: ImportPayloadSide, who: ImportParticipant, scores: NullableGameTriple | null): HistoricalSideInput =>
    side.status === "absent"
      ? { gameScores: [null, null, null], handicap: who.handicap, participation: { status: "absent" } }
      : { gameScores: scores ?? [null, null, null], handicap: who.handicap, participation: { status: side.status } };
  const override = result.pointOverride
    ? { pointsA: result.pointOverride.pointsA, pointsB: result.pointOverride.pointsB,
        ...(result.pointOverride.reason ? { reason: result.pointOverride.reason } : {}) }
    : null;
  const outcome = computeHistoricalMatch({
    pointSystem,
    sideA: scoringSide(result.sideA, frozenA, a.scores),
    sideB: scoringSide(result.sideB, frozenB, b.scores),
    override,
  });
  return {
    ok: true,
    row: {
      detail_mode: result.detailMode,
      side_a: stored(result.sideA, frozenA, a.mask),
      side_b: stored(result.sideB, frozenB, b.mask),
      linescore_a: a.line, linescore_b: b.line,
      game_scores_a: a.scores, game_scores_b: b.scores,
      points_a: outcome.finalPointsA, points_b: outcome.finalPointsB,
      point_override: override,
      derived: {
        pointSystem, detailMode: result.detailMode, hasGameDataA: aHas, hasGameDataB: bHas,
        a: outcome.a, b: outcome.b,
        finalPointsA: outcome.finalPointsA, finalPointsB: outcome.finalPointsB,
        winner: outcome.winner, override: outcome.override,
      },
    },
  };
}

// ------------------------------------------------------------------- plan

export function planHistoricalImport(
  existing: ImportExistingState, input: readonly ImportPayloadMatch[], options: ImportPayloadOptions,
): ImportPlan {
  const errors: string[] = [];
  const rostered = new Map<string, ImportParticipant>();
  const substitutes = new Map<string, ImportParticipant>();
  for (const p of existing.participants) (p.role === "rostered" ? rostered : substitutes).set(p.ref, p);
  const weekByNumber = new Map(existing.weeks.map((w) => [w.weekNumber, w] as const));
  const slotsByWeek = new Map<string, ImportExistingState["slots"]>();
  for (const s of existing.slots) slotsByWeek.set(s.weekId, [...(slotsByWeek.get(s.weekId) ?? []), s]);
  const signatureBySlot = new Map(existing.results.map((r) => [r.slotId, r.signature] as const));
  const lanes = new Map(existing.lanePairs.filter((l) => l.active).map((l) => [l.label, l] as const));

  if (!options.writeSchedule && !options.importResults) {
    errors.push("Nothing to import: both 'Create/update schedule slots' and 'Import results' are off.");
  }
  if (existing.lanePairs.length === 0 && input.length > 0) {
    errors.push("This season has no lane pairs configured. Configure lane pairs before importing a schedule.");
  }

  // Deterministic order: week, lane pair, then payload order.
  const ordered = input.map((m, i) => ({ m, i })).sort((x, y) =>
    x.m.weekNumber - y.m.weekNumber || compareLanePairLabel(x.m.lanePair, y.m.lanePair) || x.i - y.i);

  const seenInWeek = new Map<string, string>();
  const matches: PlannedMatch[] = [];
  for (const { m: original } of ordered) {
    const ctx = `Week ${original.weekNumber} · Lanes ${original.lanePair}`;
    const perr: string[] = [];
    const week = weekByNumber.get(original.weekNumber);
    const weekSlots = week ? (slotsByWeek.get(week.id) ?? []) : [];
    const pair = new Set([original.bowlerARef, original.bowlerBRef]);
    const involved = weekSlots.filter((s) => pair.has(s.bowlerARef) || pair.has(s.bowlerBRef));
    const samePair = involved.find((s) => pair.has(s.bowlerARef) && pair.has(s.bowlerBRef) && s.bowlerARef !== s.bowlerBRef);
    const swapped = !!samePair && samePair.bowlerARef === original.bowlerBRef && original.bowlerARef !== original.bowlerBRef;
    const m = swapped ? swapImportMatch(original) : original;

    const a = rostered.get(m.bowlerARef);
    const b = rostered.get(m.bowlerBRef);
    if (!a || !b) perr.push(`${ctx}: a scheduled bowler is not a rostered bowler for this season.`);
    if (m.bowlerARef === m.bowlerBRef) perr.push(`${ctx}: a bowler cannot face themselves.`);
    for (const ref of pair) {
      const k = `${m.weekNumber}|${ref}`;
      const prior = seenInWeek.get(k);
      if (prior && prior !== m.key) {
        perr.push(`${ctx}: ${rostered.get(ref)?.name ?? ref} is scheduled in more than one matchup in Week ${m.weekNumber}.`);
      }
      seenInWeek.set(k, m.key);
    }
    if (existing.lanePairs.length > 0 && !lanes.has(m.lanePair)) {
      perr.push(`${ctx}: lane pair "${m.lanePair}" is not configured / active for this season.`);
    }

    const scheduleStatus: PlannedMatch["scheduleStatus"] =
      involved.length === 0 ? "new"
        : (involved.length === 1 && samePair && samePair.lanePair === m.lanePair) ? "same" : "conflict";
    const result = options.importResults ? m.result : null;
    let row: ImportResultRow | null = null;
    if (result && a && b) {
      const built = buildImportResultRow({ pointSystem: existing.pointSystem, result, scheduledA: a, scheduledB: b, substitutes });
      if (built.ok) row = built.row;
      else perr.push(`${ctx} (${a.name} vs ${b.name}): ${built.error}`);
    }
    let resultStatus: PlannedMatch["resultStatus"] = "none";
    if (result) {
      const sig = scheduleStatus === "same" && samePair ? signatureBySlot.get(samePair.id) : undefined;
      resultStatus = sig === undefined ? "new" : (row && sig === rowSignature(row) ? "same" : "conflict");
    }
    const status: ImportMatchStatus =
      scheduleStatus === "conflict" || resultStatus === "conflict" ? "CONFLICT"
        : (scheduleStatus === "same" && (resultStatus === "same" || resultStatus === "none")) ? "SAME" : "NEW";
    const action: PlannedMatch["action"] =
      status === "SAME" ? "unchanged" : status === "NEW" ? "write" : (m.action === "replace" ? "write" : "skip");

    if (action === "write") {
      if (scheduleStatus !== "same" && !options.writeSchedule) {
        perr.push(`${ctx}: this matchup needs a schedule slot but 'Create/update schedule slots' is off.`);
      }
      if (!week && !options.createMissingWeeks) {
        perr.push(`${ctx}: Week ${m.weekNumber} does not exist and 'Create missing historical weeks' is off.`);
      }
    }
    const removes = action === "write" && scheduleStatus === "conflict"
      ? involved.map((s) => ({
          slotId: s.id, lanePair: s.lanePair, bowlerARef: s.bowlerARef, bowlerBRef: s.bowlerBRef,
          hasResult: signatureBySlot.has(s.id),
        }))
      : [];
    matches.push({
      key: m.key, weekNumber: m.weekNumber, lanePair: m.lanePair,
      bowlerARef: m.bowlerARef, bowlerBRef: m.bowlerBRef, swapped,
      scheduleStatus, resultStatus, status, action,
      existingSlotId: scheduleStatus === "same" && samePair ? samePair.id : null,
      slot: null, removes,
      publishedWeek: action === "write" && week?.published === true,
      pointsA: row ? row.points_a : null, pointsB: row ? row.points_b : null,
      row, errors: perr,
    });
  }

  // Lane slot numbers for new slots: lowest free number within capacity,
  // counting slots a Replace removes as free.
  const removed = new Set<string>();
  for (const p of matches) for (const r of p.removes) removed.add(r.slotId);
  const taken = new Map<string, Set<number>>();
  const takenFor = (weekNumber: number, lanePair: string): Set<number> => {
    const k = `${weekNumber}|${lanePair}`;
    let set = taken.get(k);
    if (!set) {
      set = new Set<number>();
      const week = weekByNumber.get(weekNumber);
      for (const s of week ? (slotsByWeek.get(week.id) ?? []) : []) {
        if (s.lanePair === lanePair && !removed.has(s.id)) set.add(s.slot);
      }
      taken.set(k, set);
    }
    return set;
  };
  for (const p of matches) {
    if (p.action !== "write" || p.scheduleStatus === "same") continue;
    const cfg = lanes.get(p.lanePair);
    if (!cfg) continue;
    const used = takenFor(p.weekNumber, p.lanePair);
    let n = 1;
    while (n <= cfg.matchupCapacity && used.has(n)) n++;
    if (n > cfg.matchupCapacity) {
      p.errors.push(
        `Week ${p.weekNumber} · Lanes ${p.lanePair}: no free matchup slot (capacity ${cfg.matchupCapacity}). ` +
        "Replace the conflicting matchup(s) in this week or fix the schedule first.",
      );
      continue;
    }
    used.add(n);
    p.slot = n;
  }

  for (const p of matches) errors.push(...p.errors);
  const uniq = (xs: number[]) => [...new Set(xs)].sort((x, y) => x - y);
  const written = matches.filter((p) => p.action === "write");
  const publishedWeeksTouched = uniq(written.filter((p) => p.publishedWeek).map((p) => p.weekNumber));
  const weeksToCreate = uniq(written.filter((p) => !weekByNumber.has(p.weekNumber)).map((p) => p.weekNumber));
  const weeksToPublish = options.publishImportedWeeks
    ? uniq(matches.filter((p) => p.action !== "skip").map((p) => p.weekNumber))
        .filter((n) => weekByNumber.get(n)?.published !== true
          && (weekByNumber.has(n) || weeksToCreate.includes(n)))
    : [];
  return {
    matches, errors, weeksToCreate, weeksToPublish, publishedWeeksTouched,
    publishedAckMissing: publishedWeeksTouched.length > 0 && !(options.allowPublished && options.confirmPublishedRisk),
    counts: {
      new: matches.filter((p) => p.status === "NEW").length,
      same: matches.filter((p) => p.status === "SAME").length,
      conflict: matches.filter((p) => p.status === "CONFLICT").length,
      write: written.length,
      skip: matches.filter((p) => p.action === "skip").length,
    },
  };
}
