/**
 * v2.0.14 — archived-season Statistics qualification (pure, no I/O).
 *
 * Four archived boards — Scratch Average, Offensive Rating, Matchup
 * Defense, Two-Way Rating — require a bowler to have PHYSICALLY rolled at
 * least two-thirds of the season-to-date:
 *
 *   minimum games = ceil(throughWeek × GAMES_PER_WEEK × 2/3)
 *
 * where `throughWeek` is the latest PUBLISHED week number holding at least
 * one saved result in the public snapshot (gaps do not lower it; the
 * season's eventual `totalWeeks` is never used).
 *
 * This is an ADDITIONAL gate. The rating model's own sample rules
 * (`leaderboardOffense` / `leaderboardDefense` / `leaderboardTwoWay`) are
 * applied unchanged on top. High Game / High Set are not gated.
 * Current-season, career and All-Time boards do not use this module.
 */
import type { HistoricalSnapshot, HistoricalStandingRow } from "./historical-snapshot";
import {
  computeSeasonRatings, leaderboardDefense, leaderboardOffense, leaderboardTwoWay,
  type BowlerRatings,
} from "./ratings";
import { ratingGamesFromHistoricalSnapshot } from "./ratings-extract";
import { HIGH_GAME_MILESTONE, HIGH_SET_MILESTONE, mergeMilestoneRows } from "./leaderboard-milestone";

/** League format: games each bowler rolls per week. */
export const QUALIFICATION_GAMES_PER_WEEK = 3;
/** Share of season-to-date games required, kept as an exact fraction. */
export const QUALIFICATION_FRACTION = { numerator: 2, denominator: 3 } as const;
const BOARD_SIZE = 10;

/** Latest PUBLISHED week number with at least one saved result, or null. */
export function latestPublicResultWeek(snap: Pick<HistoricalSnapshot, "weeks">): number | null {
  let latest: number | null = null;
  for (const wk of snap.weeks) {
    if (!wk.published || wk.matches.length === 0) continue;
    if (!Number.isFinite(wk.weekNumber) || wk.weekNumber <= 0) continue;
    if (latest == null || wk.weekNumber > latest) latest = wk.weekNumber;
  }
  return latest;
}

/** ceil(weeks × 3 × 2/3), in integer arithmetic. 0 when no weeks. */
export function twoThirdsMinimumGames(throughWeek: number | null): number {
  if (throughWeek == null || !Number.isFinite(throughWeek) || throughWeek <= 0) return 0;
  const possibleGames = Math.floor(throughWeek) * QUALIFICATION_GAMES_PER_WEEK;
  return Math.ceil((possibleGames * QUALIFICATION_FRACTION.numerator) / QUALIFICATION_FRACTION.denominator);
}

export interface ArchivedQualification {
  /** Latest public result-bearing week; null when there is none. */
  throughWeek: number | null;
  /** Minimum ACTUAL personal games; 0 when `throughWeek` is null. */
  minGames: number;
}

export function archivedQualification(snap: Pick<HistoricalSnapshot, "weeks">): ArchivedQualification {
  const throughWeek = latestPublicResultWeek(snap);
  return { throughWeek, minGames: twoThirdsMinimumGames(throughWeek) };
}

/** The single eligibility test shared by all four boards. `actualGames`
 *  must be games the person physically rolled. */
export function meetsGamesQualification(actualGames: number | null | undefined, q: ArchivedQualification): boolean {
  return (actualGames ?? 0) >= q.minGames;
}

/** Visitor-facing note; null when there is nothing to qualify against. */
export function qualificationNote(q: ArchivedQualification): string | null {
  if (q.throughWeek == null || q.minGames <= 0) return null;
  const { numerator, denominator } = QUALIFICATION_FRACTION;
  return `Average & ratings qualification: minimum ${q.minGames} games (${numerator}/${denominator} through Week ${q.throughWeek}).`;
}

export type NamedRatings = BowlerRatings & { displayName: string };

/** Drop entries below the personal-games threshold, then apply the rating
 *  model's own (unchanged) leaderboard rules. */
export function qualifiedRatingBoards(entries: ReadonlyArray<NamedRatings>, q: ArchivedQualification) {
  const eligible = entries.filter((e) => meetsGamesQualification(e.details.actualGames, q));
  return {
    offense: leaderboardOffense(eligible).slice(0, BOARD_SIZE),
    defense: leaderboardDefense(eligible).slice(0, BOARD_SIZE),
    twoWay: leaderboardTwoWay(eligible).slice(0, BOARD_SIZE),
  };
}

export interface ArchivedStatisticsBoards {
  qualification: ArchivedQualification;
  note: string | null;
  average: HistoricalStandingRow[];
  highGame: HistoricalStandingRow[];
  highSet: HistoricalStandingRow[];
  ratings: ReturnType<typeof qualifiedRatingBoards>;
}

/** Everything `/seasons/$seasonId/statistics` renders, from a PUBLIC
 *  snapshot. Standings `games` and rating `actualGames` both count only
 *  games the participant physically rolled (v2.0.13 attribution). */
export function buildArchivedStatisticsBoards(snap: HistoricalSnapshot): ArchivedStatisticsBoards {
  const qualification = archivedQualification(snap);
  const rows = snap.standings.filter((r) => r.games != null && r.games > 0);

  const average = rows
    .filter((r) => meetsGamesQualification(r.games, qualification))
    .sort((a, b) => (b.scratchAverage ?? 0) - (a.scratchAverage ?? 0))
    .slice(0, BOARD_SIZE);

  // High Game / High Set: unchanged, never gated by qualification.
  const sortedHigh = rows.filter((r) => r.highGame != null).sort((a, b) => (b.highGame ?? 0) - (a.highGame ?? 0));
  const highGame = mergeMilestoneRows(sortedHigh.slice(0, BOARD_SIZE), sortedHigh, (r) => r.highGame ?? 0, HIGH_GAME_MILESTONE);
  const sortedSet = rows.filter((r) => r.highSet != null).sort((a, b) => (b.highSet ?? 0) - (a.highSet ?? 0));
  const highSet = mergeMilestoneRows(sortedSet.slice(0, BOARD_SIZE), sortedSet, (r) => r.highSet ?? 0, HIGH_SET_MILESTONE);

  const nameOf = (ref: string) => snap.participants.find((p) => p.ref === ref)?.displayName ?? ref;
  const base: NamedRatings[] = computeSeasonRatings(ratingGamesFromHistoricalSnapshot(snap))
    .map((r) => ({ ...r, displayName: nameOf(r.personRef) }));

  return {
    qualification,
    note: qualificationNote(qualification),
    average, highGame, highSet,
    ratings: qualifiedRatingBoards(base, qualification),
  };
}
