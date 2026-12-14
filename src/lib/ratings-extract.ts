/**
 * Adapters that project existing snapshots into `RatingGame[]` for the
 * experimental ratings module. Pure — takes explicit data in, no globals.
 */

import type { Match, MatchResult, BowlerMatchLinescore } from "./mock-data";
import type { HistoricalSnapshot, HistoricalMatch } from "./historical-snapshot";
import type { GameLinescore } from "./duckpin";
import type { RatingGame, RatingFrameStats } from "./ratings";

/** Convert a saved GameLinescore into the frame stats the rating module
 *  expects. Uses the canonical `g.segments.clutchMarks` value derived at
 *  save time — never re-infers clutch from mark-string characters. */
export function frameStatsFromLinescore(g: GameLinescore): RatingFrameStats {
  const frames = g.frames.length;
  let clutchOpportunities = 0;
  for (const f of g.frames) {
    if (f.frameNumber === 9 || f.frameNumber === 10) clutchOpportunities += 1;
  }
  return {
    framesRolled: frames,
    strikes: g.strikes,
    spares: g.spares,
    opens: g.opens,
    clutchMarks: g.segments.clutchMarks,
    clutchOpportunities,
  };
}


interface SideProjection {
  personRef: string;
  entryAverage: number | null;
  scores: number[];
  frames: (RatingFrameStats | null)[];
  present: boolean;
}

function projectSide(
  scheduledId: string,
  scheduledName: string,
  ls: BowlerMatchLinescore | null,
  scoreOnly: boolean | undefined,
  pairCompleted: readonly boolean[] | undefined,
  scratchGames: [number, number, number],
  entryAverage: number,
  absent: boolean,
  actualPersonId: string | null | undefined,
): SideProjection {
  if (absent) return { personRef: scheduledId, entryAverage, scores: [], frames: [], present: false };
  // ACTUAL bowler attribution. Score-only rows have no linescore; read the
  // frozen actual person from participation. Substitute personal stats
  // belong to the sub in BOTH full-linescore and score-only paths.
  const person = ls?.actualId ?? actualPersonId ?? scheduledId;
  const entry = ls?.entryAverage ?? entryAverage;
  const scores: number[] = [];
  const frames: (RatingFrameStats | null)[] = [];
  if (ls && !scoreOnly) {
    for (let i = 0; i < 3; i++) {
      const g = ls.games[i];
      scores.push(g.scratchTotal);
      frames.push(frameStatsFromLinescore(g));
    }
  } else {
    const mask = pairCompleted ?? [true, true, true];
    for (let i = 0; i < 3; i++) {
      if (mask[i]) { scores.push(scratchGames[i]); frames.push(null); }
    }
  }
  void scheduledName;
  return { personRef: person, entryAverage: entry ?? null, scores, frames, present: true };
}

/** Build RatingGame rows from the CURRENT-season matches by week. Only
 *  completed weeks that are public should be passed in. Absent-side
 *  synthetic scores are excluded because we gate on `participation.status`.
 *  When `publishedWeeks` is provided, weeks not in the set are skipped so
 *  public callers cannot leak unpublished data. */
export function ratingGamesFromCurrentSeason(
  seasonId: string,
  matchesByWeek: Record<number, Match[]>,
  publishedWeeks?: ReadonlySet<number>,
): RatingGame[] {
  const rows: RatingGame[] = [];
  for (const [wkStr, matches] of Object.entries(matchesByWeek)) {
    const week = Number(wkStr);
    if (publishedWeeks && !publishedWeeks.has(week)) continue;
    for (const m of matches) {
      if (m.status !== "completed" || !m.result) continue;
      const r: MatchResult = m.result;
      const absentA = r.participationA.status === "absent";
      const absentB = r.participationB.status === "absent";
      const A = projectSide(
        r.participationA.scheduledId, r.actualNameA, r.linescoreA,
        r.scoreOnly, r.pairCompleted, r.gamesA, r.entryAverageA, absentA,
        r.participationA.actualId,
      );
      const B = projectSide(
        r.participationB.scheduledId, r.actualNameB, r.linescoreB,
        r.scoreOnly, r.pairCompleted, r.gamesB, r.entryAverageB, absentB,
        r.participationB.actualId,
      );
      const lanePair = String(m.lanePair);
      // emit rows only for scores actually recorded on both sides so games
      // pair up. But we still emit even if opponent absent (opponentRef null)
      // so personal offense counts.
      const gamesCount = Math.max(A.scores.length, B.scores.length);
      for (let i = 0; i < gamesCount; i++) {
        if (A.present && i < A.scores.length) {
          rows.push({
            seasonId, weekNumber: week, lanePair,
            personRef: A.personRef,
            opponentRef: B.present && i < B.scores.length ? B.personRef : null,
            scratchScore: A.scores[i],
            entryAverage: A.entryAverage,
            frame: A.frames[i] ?? null,
          });
        }
        if (B.present && i < B.scores.length) {
          rows.push({
            seasonId, weekNumber: week, lanePair,
            personRef: B.personRef,
            opponentRef: A.present && i < A.scores.length ? A.personRef : null,
            scratchScore: B.scores[i],
            entryAverage: B.entryAverage,
            frame: B.frames[i] ?? null,
          });
        }
      }
    }
  }
  return rows;
}

/** Build RatingGame rows from a PUBLIC filtered historical snapshot.
 *  Snapshot is already filtered to published weeks by the loader; we
 *  additionally gate on `hasGameData` and `!absent`. FULL_LINESCORE rows
 *  contribute frame stats; GAME_SCORES rows contribute score-only rows;
 *  SUMMARY_ONLY seasons have no matches to iterate.
 *
 *  IDENTITY: historical rows are keyed by the SEASON participant ref
 *  (`m.actualA` / `m.actualB`) — not permanent person ids — so that
 *  archived per-participant lookups (`/seasons/$seasonId/bowlers/$participantRef`)
 *  resolve. Career aggregation upstream collects every participantRef
 *  linked to the same permanent person.
 */
export function ratingGamesFromHistoricalSnapshot(snap: HistoricalSnapshot): RatingGame[] {
  const rows: RatingGame[] = [];
  for (const wk of snap.weeks) {
    if (!wk.published) continue;
    for (const m of wk.matches) {
      pushHistoricalSide(rows, snap, m, "A");
      pushHistoricalSide(rows, snap, m, "B");
    }
  }
  return rows;
}

function pushHistoricalSide(
  rows: RatingGame[],
  _snap: HistoricalSnapshot,
  m: HistoricalMatch,
  side: "A" | "B",
): void {
  const absent = side === "A" ? m.absentA : m.absentB;
  const has = side === "A" ? m.hasGameDataA : m.hasGameDataB;
  const oppAbsent = side === "A" ? m.absentB : m.absentA;
  const oppHas = side === "A" ? m.hasGameDataB : m.hasGameDataA;
  if (absent || !has) return;
  const games = side === "A" ? m.scratchGamesA : m.scratchGamesB;
  if (!games) return;
  const ls = side === "A" ? m.linescoreA : m.linescoreB;
  const personRef = side === "A" ? m.actualA : m.actualB;
  // v2.0.13: a substitute side with no known identity credits nobody.
  if (!personRef) return;
  const opponentRef = (oppAbsent || !oppHas)
    ? null
    : ((side === "A" ? m.actualB : m.actualA) || null);
  const oppGames = side === "A" ? m.scratchGamesB : m.scratchGamesA;
  const entryAverage = side === "A" ? m.entryAverageA : m.entryAverageB;
  for (let i = 0; i < 3; i++) {
    // v2.0.15: only games physically bowled produce a rating row, and an
    // opponent who did not bowl this game is not an opponent for it.
    const score = games[i];
    if (score == null) continue;
    const line = ls ? ls[i] : null;
    const oppBowled = opponentRef !== null && (!oppGames || oppGames[i] != null);
    rows.push({
      seasonId: _snap.seasonId,
      weekNumber: m.weekNumber,
      lanePair: m.lanePair,
      personRef,
      opponentRef: oppBowled ? opponentRef : null,
      scratchScore: score,
      entryAverage: entryAverage || null,
      frame: line ? frameStatsFromLinescore(line) : null,
    });
  }
}

