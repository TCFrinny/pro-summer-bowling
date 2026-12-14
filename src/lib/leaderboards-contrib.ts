/**
 * All-Time Leaderboards — pure per-season contribution builders.
 *
 * NO Supabase, NO globals. Called from `leaderboards-repo.functions.ts` on
 * the server and directly from tests. Every current-season aggregate is
 * derived from PUBLISHED `matchesByWeek` only — never from
 * `bowlersById.actualGamesRolled`, `substituteProfiles.gamesRolled`, or
 * `snapshot.history`, all of which include unpublished weeks.
 */

import { bowledGameScores, isCompleteSet } from "./historical-partial";
import {
  getAwardedPoints,
  type BowlerId,
  type Match,
  type MatchResult,
  type PublicSnapshot,
} from "./mock-data";
import type { GameLinescore } from "./duckpin";
import {
  extractCurrentRosterRecordContribution,
  extractCurrentSubstituteRecordContribution,
  extractHistoricalRecordContribution,
} from "./career-records";
import {
  ratingGamesFromCurrentSeason,
  ratingGamesFromHistoricalSnapshot,
} from "./ratings-extract";
import {
  combineAliasRatings,
  computeSeasonRatings,
  type BowlerRatings,
} from "./ratings";
import {
  deriveHistoricalChampion,
  type HistoricalSnapshot,
} from "./historical-snapshot";
import {
  LeaderboardIdentityKind,
  addScoresToMoments,
  emptyScoreMoments,
  mergeScoreMoments,
  pickMoreRecentProvenance,
  type HighScoreProvenance,
  type LeaderboardIdentity,
  type ScoreMoments,
  type SeasonContribution,
  type PerformanceRow,
} from "./leaderboards";

// ---------------------------------------------------------------------------
// Identity constructors — carry the correct href kind for public routing
// ---------------------------------------------------------------------------

export function idPerson(personId: string, displayName: string): LeaderboardIdentity {
  return {
    key: `person:${personId}`,
    displayName,
    personId,
    unlinkedSeasonId: null,
    unlinkedParticipantRef: null,
    hrefKind: LeaderboardIdentityKind.Person,
  };
}
export function idCurrentRoster(rosterId: string, displayName: string): LeaderboardIdentity {
  return {
    key: `current-roster:${rosterId}`,
    displayName,
    personId: null,
    unlinkedSeasonId: null,
    unlinkedParticipantRef: rosterId,
    hrefKind: LeaderboardIdentityKind.CurrentRoster,
  };
}
export function idCurrentSub(subId: string, displayName: string): LeaderboardIdentity {
  return {
    key: `current-sub:${subId}`,
    displayName,
    personId: null,
    unlinkedSeasonId: null,
    unlinkedParticipantRef: subId,
    hrefKind: LeaderboardIdentityKind.CurrentSub,
  };
}
export function idHistorical(
  seasonId: string,
  participantRef: string,
  displayName: string,
): LeaderboardIdentity {
  return {
    key: `historical:${seasonId}:${participantRef}`,
    displayName,
    personId: null,
    unlinkedSeasonId: seasonId,
    unlinkedParticipantRef: participantRef,
    hrefKind: LeaderboardIdentityKind.Historical,
  };
}
/** Extract the first four-digit year from a season label. Returns null
 *  when no year is present (undated legacy labels). */
export function extractYearFromLabel(label: string | null | undefined): number | null {
  if (!label) return null;
  const m = /(\d{4})/.exec(label);
  if (!m) return null;
  const y = Number(m[1]);
  return Number.isFinite(y) ? y : null;
}


function emptyContribution(identity: LeaderboardIdentity): SeasonContribution {
  return {
    identityKey: identity.key,
    identity,
    championship: false,
    gameWins: 0, setWins: 0, overallWins: 0,
    games: 0, scratchPinfall: 0,
    highGame: null, highSet: null,
    poaSum: null, poaGames: null,
    strikes: null, spares: null, opens: null,
    framesRolled: null, openPinsLeft: null,
    clutchMarks: null, clutchOpportunities: null,
    offense: null, defense: null,
    actualRatingGames: 0, opponentRatingGames: 0, fullLinescoreGames: 0,
  };
}

// ---------------------------------------------------------------------------
// Personal / roster-credit aggregate walked from PUBLISHED matches only
// ---------------------------------------------------------------------------

interface PersonalAgg {
  games: number;
  scratchPinfall: number;
  highGame: number | null;
  highSet: number | null;
  /** Week number of the MOST RECENT occurrence of the current `highGame`. */
  highGameWeek: number | null;
  /** Week number of the MOST RECENT occurrence of the current `highSet`. */
  highSetWeek: number | null;
  poaSum: number;
  poaGames: number;
  /** Moments of every individual scratch game counted in `games`. */
  moments: ScoreMoments;
  framesRolled: number;
  strikes: number;
  spares: number;
  opens: number;
  openPinsLeft: number;
  clutchMarks: number;
  clutchOpportunities: number;
  hasFrames: boolean;
  overallWins: number;
  overallHasCredit: boolean;
}
function emptyPersonal(): PersonalAgg {
  return {
    games: 0, scratchPinfall: 0, highGame: null, highSet: null,
    highGameWeek: null, highSetWeek: null,
    poaSum: 0, poaGames: 0,
    moments: emptyScoreMoments(),
    framesRolled: 0, strikes: 0, spares: 0, opens: 0, openPinsLeft: 0,
    clutchMarks: 0, clutchOpportunities: 0, hasFrames: false,
    overallWins: 0, overallHasCredit: false,
  };
}

/** Track a candidate game score against the current highGame; the LATER
 *  (higher week number) occurrence wins when an equal best repeats. */
function updateHighGame(agg: PersonalAgg, score: number, week: number): void {
  if (agg.highGame == null || score > agg.highGame) {
    agg.highGame = score;
    agg.highGameWeek = week;
  } else if (score === agg.highGame) {
    if (agg.highGameWeek == null || week > agg.highGameWeek) agg.highGameWeek = week;
  }
}
function updateHighSet(agg: PersonalAgg, total: number, week: number): void {
  if (agg.highSet == null || total > agg.highSet) {
    agg.highSet = total;
    agg.highSetWeek = week;
  } else if (total === agg.highSet) {
    if (agg.highSetWeek == null || week > agg.highSetWeek) agg.highSetWeek = week;
  }
}


export interface CurrentPublishedAggregates {
  roster: Map<BowlerId, PersonalAgg>;
  sub: Map<BowlerId, PersonalAgg>;
}

/** Walk every published & completed match. Personal counters attribute to
 *  the ACTUAL bowler (rostered self OR substitute); overall roster-credit
 *  points attribute to the SCHEDULED rostered bowler regardless of who
 *  rolled. Absent sides never contribute personal counters. */
export function buildCurrentPublishedAggregates(
  snapshot: PublicSnapshot,
  publishedWeeks: ReadonlySet<number>,
): CurrentPublishedAggregates {
  const roster = new Map<BowlerId, PersonalAgg>();
  const sub = new Map<BowlerId, PersonalAgg>();
  const ensure = (m: Map<string, PersonalAgg>, k: string): PersonalAgg => {
    let a = m.get(k);
    if (!a) { a = emptyPersonal(); m.set(k, a); }
    return a;
  };
  for (const [wkStr, matches] of Object.entries(snapshot.matchesByWeek ?? {}) as Array<[string, Match[]]>) {
    const wk = Number(wkStr);
    if (!publishedWeeks.has(wk)) continue;
    for (const m of matches) {
      if (m.status !== "completed" || !m.result) continue;
      const r: MatchResult = m.result;
      const award = getAwardedPoints(r);
      for (const side of ["A", "B"] as const) {
        const part = side === "A" ? r.participationA : r.participationB;
        const scheduledId = side === "A" ? r.scheduledA : r.scheduledB;

        // Overall roster credit — always credited to the SCHEDULED rostered
        // bowler, from published-match awarded points (respects override).
        const pts = side === "A" ? award.pointsA : award.pointsB;
        if (typeof pts === "number" && Number.isFinite(pts)) {
          const rosterAgg = ensure(roster, scheduledId);
          rosterAgg.overallWins += pts;
          rosterAgg.overallHasCredit = true;
        }

        // Personal only when the side actually rolled.
        if (part.status === "absent") continue;
        const isSub = part.status === "substitute";
        const actualId = isSub ? (part.actualId ?? "") : scheduledId;
        if (!actualId) continue;
        const agg = ensure(isSub ? sub : roster, actualId);

        const linescore = side === "A" ? r.linescoreA : r.linescoreB;
        const scratchGames = side === "A" ? r.gamesA : r.gamesB;
        const mask: [boolean, boolean, boolean] =
          r.scoreOnly && r.pairCompleted ? r.pairCompleted : [true, true, true];
        const entryAvg = linescore?.entryAverage ??
          (side === "A" ? r.entryAverageA : r.entryAverageB);

        if (linescore && !r.scoreOnly) {
          const games = linescore.games;
          let setSum = 0;
          for (const g of games as readonly GameLinescore[]) {
            agg.games += 1;
            agg.scratchPinfall += g.scratchTotal;
            addScoresToMoments(agg.moments, [g.scratchTotal]);
            updateHighGame(agg, g.scratchTotal, wk);
            if (typeof entryAvg === "number") {
              agg.poaSum += g.scratchTotal - entryAvg;
              agg.poaGames += 1;
            }
            agg.framesRolled += 10;
            agg.strikes += g.strikes;
            agg.spares += g.spares;
            agg.opens += g.opens;
            agg.openPinsLeft += g.openPinsLeft;
            agg.clutchMarks += g.segments.clutchMarks;
            agg.clutchOpportunities += 2;
            agg.hasFrames = true;
            setSum += g.scratchTotal;
          }
          if (games.length === 3) updateHighSet(agg, setSum, wk);
        } else {
          let played = 0, setSum = 0;
          for (let i = 0; i < 3; i++) {
            if (!mask[i]) continue;
            const s = scratchGames[i];
            if (typeof s !== "number") continue;
            agg.games += 1;
            agg.scratchPinfall += s;
            addScoresToMoments(agg.moments, [s]);
            updateHighGame(agg, s, wk);
            if (typeof entryAvg === "number") {
              agg.poaSum += s - entryAvg;
              agg.poaGames += 1;
            }
            played += 1;
            setSum += s;
          }
          if (played === 3) updateHighSet(agg, setSum, wk);
        }
      }
    }
  }
  return { roster, sub };
}

// ---------------------------------------------------------------------------
// Current-season contribution builder
// ---------------------------------------------------------------------------

export interface CurrentSeasonInput {
  seasonId: string;
  seasonLabel: string;
  seasonSortYear: number | null;
  championPersonId: string | null;
  snapshot: PublicSnapshot;
}

export function buildCurrentSeasonContribs(input: CurrentSeasonInput): SeasonContribution[] {
  const { seasonId, seasonLabel, seasonSortYear, championPersonId, snapshot } = input;
  const publishedWeeks = new Set<number>(
    (snapshot.weeks ?? []).filter((w) => w.published).map((w) => w.week),
  );
  const { roster: rosterAgg, sub: subAgg } = buildCurrentPublishedAggregates(snapshot, publishedWeeks);
  const prov = (value: number, week: number | null): HighScoreProvenance => ({
    seasonId, seasonLabel, seasonSortYear, week, value,
  });

  // Ratings — restrict to published weeks.
  const ratingRows = ratingGamesFromCurrentSeason(seasonId, snapshot.matchesByWeek, publishedWeeks);
  const seasonRatings = computeSeasonRatings(ratingRows);
  const ratingByRef = new Map(seasonRatings.map((r) => [r.personRef, r]));

  const contribByKey = new Map<string, SeasonContribution>();
  const aliasesByKey = new Map<string, BowlerRatings[]>();
  const ensure = (identity: LeaderboardIdentity): SeasonContribution => {
    let c = contribByKey.get(identity.key);
    if (!c) { c = emptyContribution(identity); contribByKey.set(identity.key, c); }
    return c;
  };
  const addAlias = (key: string, r: BowlerRatings | undefined) => {
    if (!r) return;
    const arr = aliasesByKey.get(key) ?? [];
    arr.push(r);
    aliasesByKey.set(key, arr);
  };

  const foldPersonal = (c: SeasonContribution, agg: PersonalAgg | undefined): void => {
    if (!agg) return;
    c.games += agg.games;
    c.scratchPinfall += agg.scratchPinfall;
    if (agg.moments.n > 0) {
      c.scoreMoments = mergeScoreMoments(c.scoreMoments ?? emptyScoreMoments(), agg.moments);
    }
    if (agg.highGame != null) {
      const p = prov(agg.highGame, agg.highGameWeek);
      if (c.highGame == null || agg.highGame > c.highGame) {
        c.highGame = agg.highGame;
        c.highGameProvenance = p;
      } else if (agg.highGame === c.highGame) {
        c.highGameProvenance = pickMoreRecentProvenance(c.highGameProvenance, p);
      }
    }
    if (agg.highSet != null) {
      const p = prov(agg.highSet, agg.highSetWeek);
      if (c.highSet == null || agg.highSet > c.highSet) {
        c.highSet = agg.highSet;
        c.highSetProvenance = p;
      } else if (agg.highSet === c.highSet) {
        c.highSetProvenance = pickMoreRecentProvenance(c.highSetProvenance, p);
      }
    }
    if (agg.poaGames > 0) {
      c.poaSum = (c.poaSum ?? 0) + agg.poaSum;
      c.poaGames = (c.poaGames ?? 0) + agg.poaGames;
    }
    if (agg.hasFrames) {
      c.framesRolled = (c.framesRolled ?? 0) + agg.framesRolled;
      c.strikes = (c.strikes ?? 0) + agg.strikes;
      c.spares = (c.spares ?? 0) + agg.spares;
      c.opens = (c.opens ?? 0) + agg.opens;
      c.openPinsLeft = (c.openPinsLeft ?? 0) + agg.openPinsLeft;
      c.clutchMarks = (c.clutchMarks ?? 0) + agg.clutchMarks;
      c.clutchOpportunities = (c.clutchOpportunities ?? 0) + agg.clutchOpportunities;
    }
  };

  for (const b of snapshot.bowlers ?? []) {
    const identity = b.personId
      ? idPerson(b.personId, b.name)
      : idCurrentRoster(b.id, b.name);
    const c = ensure(identity);
    foldPersonal(c, rosterAgg.get(b.id));
    // Record (personal + overall-from-roster-credit).
    const rec = extractCurrentRosterRecordContribution(snapshot, b.id, publishedWeeks, seasonId);
    c.gameWins += rec.gameW ?? 0;
    c.setWins += rec.setW ?? 0;
    // Overall wins from PUBLISHED matches (not bowlersById.points, which
    // may include unpublished-week aggregation).
    const rc = rosterAgg.get(b.id);
    if (rc?.overallHasCredit) c.overallWins += rc.overallWins;
    addAlias(identity.key, ratingByRef.get(b.id));
  }
  for (const s of snapshot.substitutes ?? []) {
    const identity = s.personId
      ? idPerson(s.personId, s.name)
      : idCurrentSub(s.id, s.name);
    const c = ensure(identity);
    foldPersonal(c, subAgg.get(s.id));
    const rec = extractCurrentSubstituteRecordContribution(snapshot, s.id, publishedWeeks, seasonId);
    c.gameWins += rec.gameW ?? 0;
    c.setWins += rec.setW ?? 0;
    addAlias(identity.key, ratingByRef.get(s.id));
  }

  if (championPersonId) {
    const key = `person:${championPersonId}`;
    const c = contribByKey.get(key);
    if (c) c.championship = true;
  }

  for (const [key, aliases] of aliasesByKey.entries()) {
    const c = contribByKey.get(key);
    if (!c) continue;
    const combined = combineAliasRatings(aliases);
    if (combined) {
      c.offense = combined.offense;
      c.defense = combined.defense;
      c.actualRatingGames = combined.actualGames;
      c.opponentRatingGames = combined.opponentGames;
      c.fullLinescoreGames = combined.fullLinescoreGames;
    }
  }
  return Array.from(contribByKey.values());
}

// ---------------------------------------------------------------------------
// Historical-season contribution builder
// ---------------------------------------------------------------------------

export function buildHistoricalSeasonContribs(
  seasonId: string,
  snap: HistoricalSnapshot,
): SeasonContribution[] {
  const seasonLabel = snap.seasonLabel;
  const seasonSortYear = extractYearFromLabel(seasonLabel);
  const prov = (value: number, week: number | null): HighScoreProvenance => ({
    seasonId, seasonLabel, seasonSortYear, week, value,
  });
  // Walk weekly matches ONCE to derive per-participant MOST-RECENT-occurrence
  // week for High Game / High Set. Summary-only participants (no weekly
  // data) receive null-week provenance downstream.
  interface WkBest {
    hg: number | null; hgWeek: number | null;
    hs: number | null; hsWeek: number | null;
  }
  const weeklyByRef = new Map<string, WkBest>();
  const ensureWk = (ref: string): WkBest => {
    let w = weeklyByRef.get(ref);
    if (!w) { w = { hg: null, hgWeek: null, hs: null, hsWeek: null }; weeklyByRef.set(ref, w); }
    return w;
  };
  const trackHG = (w: WkBest, score: number, wk: number) => {
    if (w.hg == null || score > w.hg) { w.hg = score; w.hgWeek = wk; }
    else if (score === w.hg && (w.hgWeek == null || wk > w.hgWeek)) w.hgWeek = wk;
  };
  const trackHS = (w: WkBest, total: number, wk: number) => {
    if (w.hs == null || total > w.hs) { w.hs = total; w.hsWeek = wk; }
    else if (total === w.hs && (w.hsWeek == null || wk > w.hsWeek)) w.hsWeek = wk;
  };

  // Career Consistency: moments of each ACTUAL bowler's individual scratch
  // games. Same source as the High Game walk below — the actual ref (so a
  // substitute's games are the substitute's), never an absent side, and
  // only games with a real score (a Not Bowled game is null, never 0).
  // A summary-only season has no weekly matches and so yields no moments:
  // its totals cannot tell us how the individual games were spread.
  const momentsByRef = new Map<string, ScoreMoments>();
  const trackMoments = (ref: string, scores: readonly number[]) => {
    if (!ref || scores.length === 0) return;
    let mo = momentsByRef.get(ref);
    if (!mo) { mo = emptyScoreMoments(); momentsByRef.set(ref, mo); }
    addScoresToMoments(mo, scores);
  };

  for (const week of snap.weeks ?? []) {
    for (const m of week.matches ?? []) {
      const wk = m.weekNumber ?? week.weekNumber;
      if (!m.absentA && m.scratchGamesA) trackMoments(m.actualA, bowledGameScores(m.scratchGamesA));
      if (!m.absentB && m.scratchGamesB) trackMoments(m.actualB, bowledGameScores(m.scratchGamesB));
      if (!m.absentA && m.scratchGamesA) {
        const w = ensureWk(m.actualA);
        for (const s of bowledGameScores(m.scratchGamesA)) trackHG(w, s, wk);
        // A partial match is not a 3-game set.
        if (isCompleteSet(m.scratchGamesA)) trackHS(w, m.scratchTotalA, wk);
      }
      if (!m.absentB && m.scratchGamesB) {
        const w = ensureWk(m.actualB);
        for (const s of bowledGameScores(m.scratchGamesB)) trackHG(w, s, wk);
        if (isCompleteSet(m.scratchGamesB)) trackHS(w, m.scratchTotalB, wk);
      }
    }
  }

  const champion = deriveHistoricalChampion(snap);
  const ratingRows = ratingGamesFromHistoricalSnapshot(snap);
  const seasonRatings = computeSeasonRatings(ratingRows);
  const ratingByRef = new Map(seasonRatings.map((r) => [r.personRef, r]));

  const contribByKey = new Map<string, SeasonContribution>();
  const aliasesByKey = new Map<string, BowlerRatings[]>();
  const ensure = (identity: LeaderboardIdentity): SeasonContribution => {
    let c = contribByKey.get(identity.key);
    if (!c) { c = emptyContribution(identity); contribByKey.set(identity.key, c); }
    return c;
  };
  const addAlias = (key: string, r: BowlerRatings | undefined) => {
    if (!r) return;
    const arr = aliasesByKey.get(key) ?? [];
    arr.push(r);
    aliasesByKey.set(key, arr);
  };

  const applyHighGame = (c: SeasonContribution, ref: string, value: number) => {
    const wk = weeklyByRef.get(ref);
    // Prefer the tracked week when the tracked best matches this value.
    const week = wk && wk.hg === value ? wk.hgWeek : null;
    const p = prov(value, week);
    if (c.highGame == null || value > c.highGame) {
      c.highGame = value; c.highGameProvenance = p;
    } else if (value === c.highGame) {
      c.highGameProvenance = pickMoreRecentProvenance(c.highGameProvenance, p);
    }
  };
  const applyHighSet = (c: SeasonContribution, ref: string, value: number) => {
    const wk = weeklyByRef.get(ref);
    const week = wk && wk.hs === value ? wk.hsWeek : null;
    const p = prov(value, week);
    if (c.highSet == null || value > c.highSet) {
      c.highSet = value; c.highSetProvenance = p;
    } else if (value === c.highSet) {
      c.highSetProvenance = pickMoreRecentProvenance(c.highSetProvenance, p);
    }
  };

  // Summary rows are indexed by ref so participant metadata rows whose
  // weekly personal data is missing can fill from summary WITHOUT the
  // later loop double-counting them.
  const summaryByRef = new Map(
    (snap.summaryRecords ?? []).map((r) => [r.participantRef, r] as const),
  );
  const filledFromSummary = new Set<string>();

  for (const p of snap.participants ?? []) {
    const identity = p.personId
      ? idPerson(p.personId, p.displayName)
      : idHistorical(seasonId, p.ref, p.displayName);
    const c = ensure(identity);
    const stat = (snap.participantStats ?? []).find((s) => s.participantRef === p.ref);
    const standing = (snap.standings ?? []).find((s) => s.participantRef === p.ref);
    const summary = summaryByRef.get(p.ref);
    const games = stat?.games ?? standing?.games ?? summary?.games ?? null;
    const pinfall = stat?.scratchPinfall ?? standing?.scratchPinfall ?? summary?.scratchPinfall ?? null;
    const hg = stat?.highGame ?? standing?.highGame ?? summary?.highGame ?? null;
    const hs = stat?.highSet ?? standing?.highSet ?? summary?.highSet ?? null;
    const usedSummary =
      summary != null && stat?.games == null && standing?.games == null && summary.games != null;
    if (usedSummary) filledFromSummary.add(p.ref);
    if (games != null) c.games += games;
    if (pinfall != null) c.scratchPinfall += pinfall;
    const refMoments = momentsByRef.get(p.ref);
    if (refMoments) {
      c.scoreMoments = mergeScoreMoments(c.scoreMoments ?? emptyScoreMoments(), refMoments);
    }
    if (hg != null) applyHighGame(c, p.ref, hg);
    if (hs != null) applyHighSet(c, p.ref, hs);
    const rec = extractHistoricalRecordContribution({
      seasonId, role: p.role, participantRef: p.ref,
      weeks: snap.weeks, standings: snap.standings,
    });
    c.gameWins += rec.gameW ?? 0;
    c.setWins += rec.setW ?? 0;
    c.overallWins += rec.pointsWon ?? 0;
    // Advanced totals (frame-derived). Loader-provided snapshot has been
    // filtered to published weeks, so participantStats already reflects
    // only published data.
    const adv = stat?.advanced;
    if (adv) {
      c.framesRolled = (c.framesRolled ?? 0) + adv.framesRolled;
      c.strikes = (c.strikes ?? 0) + adv.strikes;
      c.spares = (c.spares ?? 0) + adv.spares;
      c.opens = (c.opens ?? 0) + adv.opens;
      c.openPinsLeft = (c.openPinsLeft ?? 0) + adv.openPinsLeft;
      c.clutchMarks = (c.clutchMarks ?? 0) + adv.clutchMarks;
      c.clutchOpportunities = (c.clutchOpportunities ?? 0) + adv.clutchOpportunities;
    }
    if (stat && stat.seasonPOA != null && stat.games != null && stat.games > 0) {
      c.poaSum = (c.poaSum ?? 0) + stat.seasonPOA * stat.games;
      c.poaGames = (c.poaGames ?? 0) + stat.games;
    }
    if (champion && champion.participantRef === p.ref) c.championship = true;
    addAlias(identity.key, ratingByRef.get(p.ref));
  }

  for (const s of snap.summaryRecords ?? []) {
    // Skip if the participant loop already consumed this ref's summary
    // (either via metadata alone or as the source that filled empty
    // buckets). Otherwise no-metadata summary rows still contribute.
    const inParticipants = (snap.participants ?? []).some((p) => p.ref === s.participantRef);
    if (inParticipants) continue;
    const identity = s.personId
      ? idPerson(s.personId, s.displayName)
      : idHistorical(seasonId, s.participantRef, s.displayName);
    const c = ensure(identity);
    if (s.games != null) c.games += s.games;
    if (s.scratchPinfall != null) c.scratchPinfall += s.scratchPinfall;
    if (s.highGame != null) applyHighGame(c, s.participantRef, s.highGame);
    if (s.highSet != null) applyHighSet(c, s.participantRef, s.highSet);
    // Only rostered summary rows contribute Overall Wins. Substitute
    // summary rows never receive league-point credit.
    if (s.role === "rostered" && s.points != null) c.overallWins += s.points;
    if (s.isChampion) c.championship = true;
  }
  // Reference filledFromSummary once so the diagnostic set is preserved
  // for future assertions (kept intentionally to prevent regressions).
  void filledFromSummary;

  for (const [key, aliases] of aliasesByKey.entries()) {
    const c = contribByKey.get(key);
    if (!c) continue;
    const combined = combineAliasRatings(aliases);
    if (combined) {
      c.offense = combined.offense;
      c.defense = combined.defense;
      c.actualRatingGames = combined.actualGames;
      c.opponentRatingGames = combined.opponentGames;
      c.fullLinescoreGames = combined.fullLinescoreGames;
    }
  }
  return Array.from(contribByKey.values());
}

// ---------------------------------------------------------------------------
// Season-visibility helper
// ---------------------------------------------------------------------------

export interface SeasonMetaLite {
  id: string;
  status: string;
  isCurrent: boolean;
  publicVisible: boolean;
}

/** Ids of historical seasons that are safe to read publicly:
 *  status === 'archived' AND public_visible === true. Current seasons and
 *  archived-but-private seasons are excluded. */
export function selectPublicHistoricalSeasonIds(
  seasons: readonly SeasonMetaLite[],
): string[] {
  return seasons
    .filter((s) => !s.isCurrent && s.status === "archived" && s.publicVisible)
    .map((s) => s.id);
}

// ---------------------------------------------------------------------------
// Performance-level builders (v2.0.6) — one row per game / per three-game
// set actually rolled. Feeds Scratch/HDCP High Game/High Set leaderboards.
// Never emit rows for absent sides or unpublished weeks.
// ---------------------------------------------------------------------------

export function buildCurrentSeasonPerformances(
  input: CurrentSeasonInput,
): PerformanceRow[] {
  const { seasonId, seasonLabel, seasonSortYear, snapshot } = input;
  const publishedWeeks = new Set<number>(
    (snapshot.weeks ?? []).filter((w) => w.published).map((w) => w.week),
  );
  const bowlerIdentity = new Map<string, LeaderboardIdentity>();
  for (const b of snapshot.bowlers ?? []) {
    bowlerIdentity.set(b.id, b.personId
      ? idPerson(b.personId, b.name)
      : idCurrentRoster(b.id, b.name));
  }
  const subIdentity = new Map<string, LeaderboardIdentity>();
  for (const s of snapshot.substitutes ?? []) {
    subIdentity.set(s.id, s.personId
      ? idPerson(s.personId, s.name)
      : idCurrentSub(s.id, s.name));
  }
  const out: PerformanceRow[] = [];
  const prov = (week: number, value: number): HighScoreProvenance => ({
    seasonId, seasonLabel, seasonSortYear, week, value,
  });
  for (const [wkStr, matches] of Object.entries(snapshot.matchesByWeek ?? {}) as Array<[string, Match[]]>) {
    const wk = Number(wkStr);
    if (!publishedWeeks.has(wk)) continue;
    for (const m of matches) {
      if (m.status !== "completed" || !m.result) continue;
      const r: MatchResult = m.result;
      for (const side of ["A", "B"] as const) {
        const part = side === "A" ? r.participationA : r.participationB;
        if (part.status === "absent") continue;
        const isSub = part.status === "substitute";
        const actualId = isSub
          ? (part.actualId ?? "")
          : (side === "A" ? r.scheduledA : r.scheduledB);
        if (!actualId) continue;
        const identity = isSub
          ? subIdentity.get(actualId)
          : bowlerIdentity.get(actualId);
        if (!identity) continue;
        const scratchGames = side === "A" ? r.gamesA : r.gamesB;
        const hdcpGames = side === "A" ? r.handicapGamesA : r.handicapGamesB;
        const mask: [boolean, boolean, boolean] =
          r.scoreOnly && r.pairCompleted ? r.pairCompleted : [true, true, true];
        let allThree = true;
        let scratchSum = 0;
        let hdcpSum = 0;
        for (let i = 0; i < 3; i++) {
          if (!mask[i]) { allThree = false; continue; }
          const s = scratchGames[i];
          const h = hdcpGames[i];
          if (typeof s !== "number" || typeof h !== "number") {
            allThree = false; continue;
          }
          out.push({
            kind: "scratch-game", identity, score: s, provenance: prov(wk, s),
            occurrenceKey: `${m.id}:${side}:g${i}:s`,
          });
          out.push({
            kind: "hdcp-game", identity, score: h, provenance: prov(wk, h),
            occurrenceKey: `${m.id}:${side}:g${i}:h`,
          });
          scratchSum += s;
          hdcpSum += h;
        }
        if (allThree) {
          out.push({
            kind: "scratch-set", identity, score: scratchSum, provenance: prov(wk, scratchSum),
            occurrenceKey: `${m.id}:${side}:set:s`,
          });
          out.push({
            kind: "hdcp-set", identity, score: hdcpSum, provenance: prov(wk, hdcpSum),
            occurrenceKey: `${m.id}:${side}:set:h`,
          });
        }
      }
    }
  }
  return out;
}

export function buildHistoricalSeasonPerformances(
  seasonId: string,
  snap: HistoricalSnapshot,
): PerformanceRow[] {
  const seasonLabel = snap.seasonLabel;
  const seasonSortYear = extractYearFromLabel(seasonLabel);
  const prov = (week: number | null, value: number): HighScoreProvenance => ({
    seasonId, seasonLabel, seasonSortYear, week, value,
  });
  // Resolve identity for a participant ref.
  const identityByRef = new Map<string, LeaderboardIdentity>();
  for (const p of snap.participants ?? []) {
    identityByRef.set(p.ref, p.personId
      ? idPerson(p.personId, p.displayName)
      : idHistorical(seasonId, p.ref, p.displayName));
  }
  // Fallback: summary records name people whose participant metadata may
  // be missing (older seasons). Use those for identity too.
  for (const s of snap.summaryRecords ?? []) {
    if (identityByRef.has(s.participantRef)) continue;
    identityByRef.set(s.participantRef, s.personId
      ? idPerson(s.personId, s.displayName)
      : idHistorical(seasonId, s.participantRef, s.displayName));
  }
  const out: PerformanceRow[] = [];
  // Track which (ref, kind) combinations received real weekly data. If
  // present, summary fallback is skipped to prevent double counting.
  const hasWeeklyScratchGame = new Set<string>();
  const hasWeeklyScratchSet = new Set<string>();

  for (const week of snap.weeks ?? []) {
    for (const m of week.matches ?? []) {
      const wk = m.weekNumber ?? week.weekNumber;
      for (const side of ["A", "B"] as const) {
        const absent = side === "A" ? m.absentA : m.absentB;
        const hasGameData = side === "A" ? m.hasGameDataA : m.hasGameDataB;
        if (absent || !hasGameData) continue;
        const ref = side === "A" ? m.actualA : m.actualB;
        if (!ref) continue;
        let identity = identityByRef.get(ref);
        if (!identity) {
          identity = idHistorical(seasonId, ref,
            (side === "A" ? m.actualNameA : m.actualNameB) || ref);
          identityByRef.set(ref, identity);
        }
        const scratchGames = side === "A" ? m.scratchGamesA : m.scratchGamesB;
        const hdcpGames = side === "A" ? m.handicapGamesA : m.handicapGamesB;
        const scratchTotal = side === "A" ? m.scratchTotalA : m.scratchTotalB;
        const hdcpTotal = side === "A" ? m.handicapTotalA : m.handicapTotalB;
        const occBase = `${m.slotId}:${side}`;
        if (scratchGames) {
          for (let i = 0; i < 3; i++) {
            const s = scratchGames[i];
            const h = hdcpGames?.[i];
            if (typeof s === "number") {
              out.push({
                kind: "scratch-game", identity, score: s, provenance: prov(wk, s),
                occurrenceKey: `${occBase}:g${i}:s`,
              });
              hasWeeklyScratchGame.add(ref);
            }
            if (typeof h === "number") {
              out.push({
                kind: "hdcp-game", identity, score: h, provenance: prov(wk, h),
                occurrenceKey: `${occBase}:g${i}:h`,
              });
            }
          }
          if (typeof scratchTotal === "number" && scratchGames.every((v) => typeof v === "number")) {
            out.push({
              kind: "scratch-set", identity, score: scratchTotal, provenance: prov(wk, scratchTotal),
              occurrenceKey: `${occBase}:set:s`,
            });
            hasWeeklyScratchSet.add(ref);
          }
          if (typeof hdcpTotal === "number" && isCompleteSet(scratchGames)) {
            out.push({
              kind: "hdcp-set", identity, score: hdcpTotal, provenance: prov(wk, hdcpTotal),
              occurrenceKey: `${occBase}:set:h`,
            });
          }
        }
      }
    }
  }

  // Summary-only fallback: preserve a legacy season's known personal
  // scratch high game / high set as a single row with `Week unavailable`
  // when the weekly data lacks any performance for that participant.
  // Handicap-side fallback is not possible: summary records do not carry
  // handicap high game / high set.
  for (const s of snap.summaryRecords ?? []) {
    const identity = identityByRef.get(s.participantRef);
    if (!identity) continue;
    if (typeof s.highGame === "number" && !hasWeeklyScratchGame.has(s.participantRef)) {
      out.push({
        kind: "scratch-game", identity, score: s.highGame,
        provenance: prov(null, s.highGame),
        occurrenceKey: `summary:${s.participantRef}:g`,
      });
    }
    if (typeof s.highSet === "number" && !hasWeeklyScratchSet.has(s.participantRef)) {
      out.push({
        kind: "scratch-set", identity, score: s.highSet,
        provenance: prov(null, s.highSet),
        occurrenceKey: `summary:${s.participantRef}:s`,
      });
    }
  }
  return out;
}
