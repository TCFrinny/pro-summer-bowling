/**
 * v2.0.15 — archived PARTIAL-MATCH participation (pure, no I/O).
 *
 * A non-absent side of an ARCHIVED result may have physically bowled only
 * some of the three games. Representation (backward compatible, no schema
 * change):
 *
 *   - source row  : `side_a.gamesBowled` / `side_b.gamesBowled`
 *                   = [boolean, boolean, boolean], written ONLY for a
 *                   partial side. `game_scores_*[i]` and `linescore_*[i]`
 *                   are `null` for a game that was not bowled.
 *   - snapshot    : `gamesBowledA` / `gamesBowledB` (optional, partial only);
 *                   `scratchGames*[i]`, `handicapGames*[i]`, `linescore*[i]`
 *                   are `null` for a game that was not bowled.
 *
 * A missing mask ALWAYS means "all three games bowled" (legacy rows). A
 * not-bowled game is `null` everywhere — never a fabricated 0. Whole-match
 * Absent is a separate status and never carries a mask.
 *
 * Current-season result entry and scoring do not use this module.
 */

import type { GameLinescore } from "./duckpin";
import { buildGameFromInput } from "./frame-input";
import { applyLinescorePaste, type PastedGameState } from "./linescore-paste";

export type GamesBowledMask = [boolean, boolean, boolean];
export type NullableGameTriple = [number | null, number | null, number | null];
export type NullableLinescoreTriple = [GameLinescore | null, GameLinescore | null, GameLinescore | null];

export const NOT_BOWLED_LABEL = "Absent";

export const PARTIAL_OVERRIDE_REQUIRED_MESSAGE =
  "This match has an unbowled game. Enter a points override before saving.";
export const NOT_BOWLED_PASTE_MESSAGE =
  "This game is marked Not Bowled. Mark it Bowled before pasting a linescore.";

export function allNotBowledMessage(name: string): string {
  return `${name}: all three games are marked Not Bowled. Set this bowler's whole-match status to Absent instead.`;
}

/** Legacy / missing / malformed mask → all three games bowled. */
export function resolveGamesBowled(raw: unknown): GamesBowledMask {
  if (!Array.isArray(raw) || raw.length !== 3) return [true, true, true];
  return [raw[0] !== false, raw[1] !== false, raw[2] !== false];
}

export function isPartialMask(mask: readonly boolean[] | null | undefined): boolean {
  return !!mask && mask.length === 3 && mask.some((b) => b === false);
}

/** Real scores only, in game order. `null`/missing entries are skipped. */
export function bowledGameScores(
  games: readonly (number | null | undefined)[] | null | undefined,
): number[] {
  if (!games) return [];
  const out: number[] = [];
  for (const g of games) if (typeof g === "number") out.push(g);
  return out;
}

/** True only when all three games carry a real score — the ONLY case that
 *  constitutes a 3-game set (High Set, set POA, set performances). */
export function isCompleteSet(
  games: readonly (number | null | undefined)[] | null | undefined,
): boolean {
  return !!games && games.length === 3 && games.every((g) => typeof g === "number");
}

/** Apply a mask to stored scores. A game that is not bowled is ALWAYS null,
 *  whatever stale value the source array still holds. */
export function maskGameScores(
  scores: readonly (number | null | undefined)[] | null | undefined,
  mask: GamesBowledMask,
): NullableGameTriple {
  const at = (i: number): number | null => {
    const v = scores?.[i];
    return mask[i] && typeof v === "number" ? v : null;
  };
  return [at(0), at(1), at(2)];
}

export function maskLinescore(
  line: readonly (GameLinescore | null | undefined)[] | null | undefined,
  mask: GamesBowledMask,
): NullableLinescoreTriple | null {
  if (!line || line.length !== 3) return null;
  const at = (i: number): GameLinescore | null => (mask[i] ? (line[i] ?? null) : null);
  return [at(0), at(1), at(2)];
}

/** Public display of one game cell: a real score, or the not-bowled label.
 *  Never renders 0 for a game that was not bowled. */
export function formatHistoricalGame(score: number | null | undefined): string {
  return typeof score === "number" ? String(score) : NOT_BOWLED_LABEL;
}

// ---------------------------------------------------------------- validation

export interface PartialSideInput {
  name: string;
  status: "rostered" | "substitute" | "absent";
  gamesBowled?: readonly boolean[] | null | undefined;
  gameScores: readonly (number | null | undefined)[] | null | undefined;
  /** FULL_LINESCORE only: one entry per game (null for not bowled). */
  linescore?: readonly unknown[] | null | undefined;
}

/** Per-side rule check. Returns an error message, or null when valid. */
export function validateSideGames(
  side: PartialSideInput,
  detailMode: "full_linescore" | "game_scores",
): string | null {
  if (side.status === "absent") {
    return isPartialMask(side.gamesBowled)
      ? `${side.name}: whole-match Absent cannot be combined with per-game Bowled / Not Bowled.`
      : null;
  }
  const mask = resolveGamesBowled(side.gamesBowled);
  if (!mask.some(Boolean)) return allNotBowledMessage(side.name);
  for (let i = 0; i < 3; i++) {
    const score = side.gameScores?.[i];
    if (mask[i] && typeof score !== "number") {
      return `${side.name}: Game ${i + 1} is marked Bowled and needs a score.`;
    }
    if (!mask[i] && score != null) {
      return `${side.name}: Game ${i + 1} is marked Not Bowled and must not have a score.`;
    }
    if (detailMode === "full_linescore") {
      const g = side.linescore?.[i];
      if (mask[i] && g == null) {
        return `${side.name}: Game ${i + 1} is marked Bowled and needs a frame linescore.`;
      }
      if (!mask[i] && g != null) {
        return `${side.name}: Game ${i + 1} is marked Not Bowled and must not have a frame linescore.`;
      }
    }
  }
  return null;
}

export function sideIsPartial(side: Pick<PartialSideInput, "status" | "gamesBowled">): boolean {
  return side.status !== "absent" && isPartialMask(side.gamesBowled);
}

/** Whole-match check: both sides valid, and a partial match needs an
 *  explicit points override. */
export function validatePartialMatch(input: {
  detailMode: "full_linescore" | "game_scores";
  sideA: PartialSideInput;
  sideB: PartialSideInput;
  hasOverride: boolean;
}): string | null {
  const errA = validateSideGames(input.sideA, input.detailMode);
  if (errA) return errA;
  const errB = validateSideGames(input.sideB, input.detailMode);
  if (errB) return errB;
  if ((sideIsPartial(input.sideA) || sideIsPartial(input.sideB)) && !input.hasOverride) {
    return PARTIAL_OVERRIDE_REQUIRED_MESSAGE;
  }
  return null;
}

// ------------------------------------------------- editor → save payload

export type SideSubmission =
  | { ok: true; gameScores: NullableGameTriple; linescore: NullableLinescoreTriple | null;
      gamesBowled: GamesBowledMask | null }
  | { ok: false; error: string };

/** GAME_SCORES editor state → payload. Text typed into a game that is now
 *  marked Not Bowled is ignored — it can never reach the saved result. */
export function buildGameScoresSubmission(
  name: string, texts: readonly string[], mask: GamesBowledMask,
): SideSubmission {
  if (!mask.some(Boolean)) return { ok: false, error: allNotBowledMessage(name) };
  const scores: NullableGameTriple = [null, null, null];
  for (let i = 0; i < 3; i++) {
    if (!mask[i]) continue;
    const t = (texts[i] ?? "").trim();
    const n = t === "" ? NaN : Number(t);
    if (!Number.isInteger(n) || n < 0 || n > 300) {
      return { ok: false, error: `${name}: Game ${i + 1} is marked Bowled and needs a scratch score.` };
    }
    scores[i] = n;
  }
  return { ok: true, gameScores: scores, linescore: null,
    gamesBowled: isPartialMask(mask) ? [mask[0], mask[1], mask[2]] : null };
}

/** FULL_LINESCORE editor state → payload. Frames left in a game that is now
 *  marked Not Bowled are ignored — they can never reach the saved result. */
export function buildLinescoreSubmission(
  name: string, games: readonly PastedGameState[], mask: GamesBowledMask,
): SideSubmission {
  if (!mask.some(Boolean)) return { ok: false, error: allNotBowledMessage(name) };
  const scores: NullableGameTriple = [null, null, null];
  const line: NullableLinescoreTriple = [null, null, null];
  for (let i = 0; i < 3; i++) {
    if (!mask[i]) continue;
    const g = games[i];
    const complete = !!g && g.marks.every((m) => m.trim() !== "")
      && g.cumulatives.every((c) => c.trim() !== "");
    const built = complete && g
      ? buildGameFromInput({ marks: g.marks, cumulatives: g.cumulatives.map((c) => Number(c)) })
      : null;
    if (!built?.game) {
      return { ok: false, error: `${name}: complete Game ${i + 1}'s marks and running totals, or mark it Not Bowled.` };
    }
    line[i] = built.game;
    scores[i] = built.game.scratchTotal;
  }
  return { ok: true, gameScores: scores, linescore: line,
    gamesBowled: isPartialMask(mask) ? [mask[0], mask[1], mask[2]] : null };
}

/** Paste Linescore guard: a Not Bowled game is never populated. */
export function applyLinescorePasteToGame<T extends PastedGameState>(
  bowled: boolean, current: T, text: string,
): { ok: true; state: T } | { ok: false; state: T; error: string } {
  if (!bowled) return { ok: false, state: current, error: NOT_BOWLED_PASTE_MESSAGE };
  return applyLinescorePaste(current, text);
}
