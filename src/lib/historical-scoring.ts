/**
 * Pure historical-mode scoring helpers.
 *
 * The current-season snapshot builder and computeMatchResult() are 7-point
 * (2 per game, 1 set, ties 1-1 and 0.5-0.5). Historical seasons may use
 * either 7-point OR 4-point (1 per game, 1 set, ties 0.5-0.5 and 0.5-0.5).
 *
 * We do NOT reuse computeMatchResult() for game-score-only rows because it
 * expects full linescores. Instead we compute directly from three per-side
 * scratch scores here, then feed the derived shape into the snapshot cache.
 *
 * No DB, no snapshot, no globals. Deterministic.
 */

export type HistoricalPointSystem = 4 | 7;

export type HistoricalParticipation =
  | { status: "rostered" }
  | { status: "substitute" }
  | { status: "absent"; absentScores?: [number, number, number] };

export interface HistoricalSideInput {
  /** Scratch scores per game. Absent w/o scores → all null. */
  gameScores: [number | null, number | null, number | null];
  handicap: number;
  participation: HistoricalParticipation;
}

export interface HistoricalPointsResult {
  /** A `null` entry is a game that was NOT BOWLED (v2.0.15 partial match).
   *  It is never a fabricated 0. Fully bowled sides hold three numbers. */
  gameScoresScratch: [number | null, number | null, number | null];
  gameScoresHandicap: [number | null, number | null, number | null];
  /** Sum of the games actually bowled. */
  scratchTotal: number;
  handicapTotal: number;
  /** gameAwards[i] is the fraction of the "per-game" award this side won:
   *   7-point: 2 win / 1 tie / 0 loss
   *   4-point: 1 win / 0.5 tie / 0 loss (halved) */
  gameAwards: [number, number, number];
  gamePoints: number;
  setPoint: number;
  totalPoints: number;
}

export interface HistoricalMatchOutcome {
  pointSystem: HistoricalPointSystem;
  a: HistoricalPointsResult;
  b: HistoricalPointsResult;
  winner: "A" | "B" | "T";
  override: { pointsA: number; pointsB: number; reason?: string } | null;
  finalPointsA: number;
  finalPointsB: number;
}

/** Per-game and set awards for the given point system. */
function awardsFor(sys: HistoricalPointSystem) {
  return sys === 7
    ? { win: 2, tie: 1, setWin: 1, setTie: 0.5 }
    : { win: 1, tie: 0.5, setWin: 1, setTie: 0.5 };
}

type Triple = [number | null, number | null, number | null];

/** Real scores per game; `null` = no score for that game. Absent-with-
 *  scores supplies all three; absent-without supplies none. */
function sideScores(side: HistoricalSideInput): Triple {
  if (side.participation.status === "absent") {
    const abs = side.participation.absentScores;
    return abs ? [abs[0], abs[1], abs[2]] : [null, null, null];
  }
  const n = (v: number | null): number | null => (typeof v === "number" ? v : null);
  return [n(side.gameScores[0]), n(side.gameScores[1]), n(side.gameScores[2])];
}

function sideResult(scores: Triple, handicap: number) {
  const has = scores.some((s) => s !== null);
  const complete = scores.every((s) => s !== null);
  // A side with no scores at all keeps the legacy all-zero shape.
  const scratch: Triple = has ? scores : [0, 0, 0];
  const hcp: Triple = has
    ? [
        scores[0] === null ? null : scores[0] + handicap,
        scores[1] === null ? null : scores[1] + handicap,
        scores[2] === null ? null : scores[2] + handicap,
      ]
    : [0, 0, 0];
  const sum = (t: Triple) => t.reduce<number>((acc, v) => acc + (v ?? 0), 0);
  return { has, complete, scratch, hcp, scratchTotal: has ? sum(scores) : 0, handicapTotal: has ? sum(hcp) : 0 };
}

export function computeHistoricalMatch(input: {
  pointSystem: HistoricalPointSystem;
  sideA: HistoricalSideInput;
  sideB: HistoricalSideInput;
  override?: { pointsA: number; pointsB: number; reason?: string } | null;
}): HistoricalMatchOutcome {
  const aw = awardsFor(input.pointSystem);
  const A = sideResult(sideScores(input.sideA), input.sideA.handicap);
  const B = sideResult(sideScores(input.sideB), input.sideB.handicap);

  const gaA: [number, number, number] = [0, 0, 0];
  const gaB: [number, number, number] = [0, 0, 0];
  let gpA = 0, gpB = 0;
  let setA = 0, setB = 0;

  if (A.has && B.has) {
    // A game is awarded only when BOTH sides have a real score for it —
    // never against a fabricated zero for a game that was not bowled.
    for (let i = 0; i < 3; i++) {
      const ha = A.hcp[i], hb = B.hcp[i];
      if (ha === null || hb === null) continue;
      if (ha > hb) { gaA[i] = aw.win; gpA += aw.win; }
      else if (hb > ha) { gaB[i] = aw.win; gpB += aw.win; }
      else { gaA[i] = aw.tie; gaB[i] = aw.tie; gpA += aw.tie; gpB += aw.tie; }
    }
    // The set point needs a complete 3-game set on both sides.
    if (A.complete && B.complete) {
      if (A.handicapTotal > B.handicapTotal) { setA = aw.setWin; setB = 0; }
      else if (B.handicapTotal > A.handicapTotal) { setA = 0; setB = aw.setWin; }
      else { setA = aw.setTie; setB = aw.setTie; }
    }
  }

  const totalA = gpA + setA;
  const totalB = gpB + setB;

  const override = input.override && input.override.pointsA >= 0 && input.override.pointsB >= 0
    ? input.override
    : null;
  const finalA = override ? override.pointsA : totalA;
  const finalB = override ? override.pointsB : totalB;
  const winner: "A" | "B" | "T" =
    finalA > finalB ? "A" : finalB > finalA ? "B" : "T";

  const a: HistoricalPointsResult = {
    gameScoresScratch: A.scratch,
    gameScoresHandicap: A.hcp,
    scratchTotal: A.scratchTotal,
    handicapTotal: A.handicapTotal,
    gameAwards: gaA,
    gamePoints: gpA,
    setPoint: setA,
    totalPoints: totalA,
  };
  const b: HistoricalPointsResult = {
    gameScoresScratch: B.scratch,
    gameScoresHandicap: B.hcp,
    scratchTotal: B.scratchTotal,
    handicapTotal: B.handicapTotal,
    gameAwards: gaB,
    gamePoints: gpB,
    setPoint: setB,
    totalPoints: totalB,
  };
  return {
    pointSystem: input.pointSystem,
    a, b, winner, override,
    finalPointsA: finalA, finalPointsB: finalB,
  };
}

// ---------------- Detail-mode helpers ----------------

export type HistoricalDetailMode = "full_linescore" | "game_scores" | "summary_only";

/** True when the row supplies enough data to compute per-game / per-frame
 *  advanced statistics (mark %, strike %, pins lost, etc.). */
export function supportsAdvancedStats(mode: HistoricalDetailMode): boolean {
  return mode === "full_linescore";
}

/** True when the row supplies per-game scratch scores (feeds averages and
 *  high game/set), which both full and game-score modes do. */
export function supportsPerGameScores(mode: HistoricalDetailMode): boolean {
  return mode === "full_linescore" || mode === "game_scores";
}

// ---------------- Detail-mode aggregation ----------------

export interface DetailModeAggregate {
  games: number | null;         // null = unavailable (never zero)
  scratchPinfall: number | null;
  average: number | null;
  highGame: number | null;
  highSet: number | null;
  advancedAvailable: boolean;
}

/** Combine one bowler's cross-mode contributions across many matches +
 *  one optional summary-only row. Every field stays null when nothing
 *  contributed it — we NEVER fabricate zero for a missing statistic. */
export function aggregateAcrossModes(input: {
  perMatch: Array<{
    mode: HistoricalDetailMode;
    scratchGames?: [number | null, number | null, number | null]; // only when supportsPerGameScores; null = not bowled
  }>;
  summary?: {
    games?: number | null;
    scratchPinfall?: number | null;
    highGame?: number | null;
    highSet?: number | null;
  } | null;
}): DetailModeAggregate {
  let games: number | null = null;
  let pinfall: number | null = null;
  let highGame: number | null = null;
  let highSet: number | null = null;
  let advanced = false;

  for (const m of input.perMatch) {
    if (m.mode === "full_linescore") advanced = true;
    if (supportsPerGameScores(m.mode) && m.scratchGames) {
      // Only games actually bowled count; a 2-game subtotal is not a set.
      const bowled = m.scratchGames.filter((g): g is number => typeof g === "number");
      if (bowled.length === 0) continue;
      const set = bowled.reduce((acc, g) => acc + g, 0);
      games = (games ?? 0) + bowled.length;
      pinfall = (pinfall ?? 0) + set;
      const maxGame = Math.max(...bowled);
      highGame = highGame === null ? maxGame : Math.max(highGame, maxGame);
      if (bowled.length === 3) highSet = highSet === null ? set : Math.max(highSet, set);
    }
  }

  // Summary-only fields serve as a fallback for missing weekly data. Never
  // add them to a running per-match total; a null in summary stays null.
  if (input.summary) {
    if (games === null && typeof input.summary.games === "number") games = input.summary.games;
    if (pinfall === null && typeof input.summary.scratchPinfall === "number") pinfall = input.summary.scratchPinfall;
    if (highGame === null && typeof input.summary.highGame === "number") highGame = input.summary.highGame;
    if (highSet === null && typeof input.summary.highSet === "number") highSet = input.summary.highSet;
  }

  const average = games !== null && pinfall !== null && games > 0 ? pinfall / games : null;
  return { games, scratchPinfall: pinfall, average, highGame, highSet, advancedAvailable: advanced };
}
