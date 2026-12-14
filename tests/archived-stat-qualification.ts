/**
 * v2.0.14 — archived Statistics 2/3 season-to-date qualification.
 * Deterministic; no I/O besides reading one source file for a scope check.
 */
import { readFileSync } from "node:fs";
import {
  archivedQualification, buildArchivedStatisticsBoards, latestPublicResultWeek,
  meetsGamesQualification, qualificationNote, qualifiedRatingBoards, twoThirdsMinimumGames,
  type NamedRatings,
} from "../src/lib/archived-stat-qualification";
import {
  buildHistoricalParticipantStats, buildHistoricalStandings, filterPublicHistoricalSnapshot,
  type HistoricalMatch, type HistoricalParticipantMeta, type HistoricalSnapshot,
} from "../src/lib/historical-snapshot";
import { computeHistoricalMatch } from "../src/lib/historical-scoring";
import {
  leaderboardDefense, leaderboardOffense, leaderboardTwoWay, type RatingDetails,
} from "../src/lib/ratings";
import { HIGH_GAME_MILESTONE, HIGH_SET_MILESTONE, mergeMilestoneRows } from "../src/lib/leaderboard-milestone";

function eq<T>(a: T, b: T, msg: string) {
  if (JSON.stringify(a) !== JSON.stringify(b)) {
    throw new Error(`archived-qualification: ${msg}\n  expected ${JSON.stringify(b)}\n  got      ${JSON.stringify(a)}`);
  }
}
function truthy(v: unknown, msg: string) { if (!v) throw new Error(`archived-qualification: ${msg}`); }

// --- 1–4. Threshold formula ------------------------------------------------
eq([1, 2, 3, 4, 6, 11].map(twoThirdsMinimumGames), [2, 4, 6, 8, 12, 22], "minimum games by week");
eq([twoThirdsMinimumGames(null), twoThirdsMinimumGames(0)], [0, 0], "no weeks → 0");
eq(qualificationNote({ throughWeek: 3, minGames: 6 }),
  "Average & ratings qualification: minimum 6 games (2/3 through Week 3).", "note text");
eq(qualificationNote({ throughWeek: null, minGames: 0 }), null, "no note without result weeks");
const Q3 = { throughWeek: 3, minGames: 6 }, Q4 = { throughWeek: 4, minGames: 8 };
eq([meetsGamesQualification(6, Q3), meetsGamesQualification(5, Q3), meetsGamesQualification(null, Q3),
    meetsGamesQualification(6, Q4)], [true, false, false, false], "shared eligibility test");

// --- Fixture ---------------------------------------------------------------
type Trio = [number, number, number];
const BASE: Record<string, number> = { a: 150, b: 140, c: 130, d: 120, e: 110, f: 100, s: 160 };
const participants: HistoricalParticipantMeta[] = Object.keys(BASE).map((ref) => ({
  ref, personId: `p-${ref}`, displayName: ref.toUpperCase(), startingAverage: BASE[ref]!,
  handicap: 0, role: ref === "s" ? "substitute" : "rostered",
}));
const scores = (ref: string, week: number): Trio => {
  const b = BASE[ref]!;
  return [b + week, b + 5 - week, b + 2 * week];
};
type Status = "rostered" | "substitute" | "absent";
interface Side { scheduled: string; actual?: string; status?: Status }
function mk(week: number, slot: number, a: Side, b: Side): HistoricalMatch {
  const norm = (s: Side) => ({
    scheduled: s.scheduled, actual: s.actual ?? s.scheduled, status: s.status ?? "rostered" as Status,
  });
  const A = norm(a), B = norm(b);
  const sA = scores(A.actual, week), sB = scores(B.actual, week);
  const side = (st: Status, sc: Trio) => st === "absent"
    ? { gameScores: [null, null, null] as [null, null, null], handicap: 0,
        participation: { status: "absent" as const, absentScores: sc } }
    : { gameScores: sc, handicap: 0, participation: { status: st } };
  const o = computeHistoricalMatch({ pointSystem: 7, sideA: side(A.status, sA), sideB: side(B.status, sB) });
  return {
    slotId: `w${week}-s${slot}`, weekNumber: week, lanePair: `${slot * 2 - 1}-${slot * 2}`, slot,
    detailMode: "game_scores",
    scheduledA: A.scheduled, scheduledB: B.scheduled,
    scheduledNameA: A.scheduled.toUpperCase(), scheduledNameB: B.scheduled.toUpperCase(),
    actualA: A.actual, actualB: B.actual,
    actualNameA: A.actual.toUpperCase(), actualNameB: B.actual.toUpperCase(),
    isSubA: A.status === "substitute", isSubB: B.status === "substitute",
    absentA: A.status === "absent", absentB: B.status === "absent",
    entryAverageA: BASE[A.actual]!, entryAverageB: BASE[B.actual]!,
    handicapA: 0, handicapB: 0, hasGameDataA: true, hasGameDataB: true,
    scratchGamesA: A.status !== "absent" ? o.a.gameScoresScratch : null,
    scratchGamesB: B.status !== "absent" ? o.b.gameScoresScratch : null,
    handicapGamesA: o.a.gameScoresHandicap, handicapGamesB: o.b.gameScoresHandicap,
    scratchTotalA: o.a.scratchTotal, scratchTotalB: o.b.scratchTotal,
    handicapTotalA: o.a.handicapTotal, handicapTotalB: o.b.handicapTotal,
    gameAwardsA: o.a.gameAwards, gameAwardsB: o.b.gameAwards,
    gamePointsA: o.a.gamePoints, gamePointsB: o.b.gamePoints,
    setPointA: o.a.setPoint, setPointB: o.b.setPoint,
    totalPointsA: o.a.totalPoints, totalPointsB: o.b.totalPoints,
    finalPointsA: o.finalPointsA, finalPointsB: o.finalPointsB,
    overrideEnabled: false, winner: o.winner, linescoreA: null, linescoreB: null,
  };
}
interface WeekSpec { weekNumber: number; published?: boolean; matches: HistoricalMatch[] }
function snapshot(specs: WeekSpec[]): HistoricalSnapshot {
  const weeks = specs.map((w) => ({
    weekNumber: w.weekNumber, date: null, published: w.published ?? true, completed: true,
    schedule: [], matches: w.matches,
  }));
  return {
    version: 1, builtAt: 0, seasonId: "season-q", seasonLabel: "2031 Summer",
    pointSystem: 7, totalWeeks: 11, participants, weeks,
    standings: buildHistoricalStandings({ participants, weeks, summaryRecords: [], pointSystem: 7 }),
    participantStats: buildHistoricalParticipantStats({ participants, weeks }),
    summaryOnly: false, summaryRecords: [],
  };
}
/** Round-robin pairings; `aSide` controls who rolls for bowler `a`. */
const PAIRS: Array<Array<[string, string]>> = [
  [["a", "b"], ["c", "d"], ["e", "f"]],
  [["a", "c"], ["b", "e"], ["d", "f"]],
  [["a", "d"], ["b", "f"], ["c", "e"]],
  [["a", "e"], ["b", "d"], ["c", "f"]],
];
function week(n: number, aSide: Side = { scheduled: "a" }, published = true): WeekSpec {
  const pairs = PAIRS[n - 1]!;
  return {
    weekNumber: n, published,
    matches: pairs.map(([x, y], i) => mk(n, i + 1, x === "a" ? aSide : { scheduled: x }, { scheduled: y })),
  };
}
const SUB: Side = { scheduled: "a", actual: "s", status: "substitute" };
const ABSENT: Side = { scheduled: "a", status: "absent" };
const pub = (specs: WeekSpec[]) => filterPublicHistoricalSnapshot(snapshot(specs));
const refs = (rows: Array<{ participantRef: string }>) => rows.map((r) => r.participantRef);
const ratingRefs = (rows: ReadonlyArray<{ personRef: string }>) => rows.map((r) => r.personRef);

// --- Through Week 3; sub S rolled Week 2 for A → A has exactly 6 games -----
{
  const snap = pub([week(1), week(2, SUB), week(3)]);
  const b = buildArchivedStatisticsBoards(snap);
  eq(b.qualification, { throughWeek: 3, minGames: 6 }, "through week 3 → 6");
  eq(b.note, "Average & ratings qualification: minimum 6 games (2/3 through Week 3).", "dynamic note");
  const a = snap.standings.find((r) => r.participantRef === "a")!;
  // 12. A is credited 3 matches but only 6 PERSONAL games count.
  eq([a.matchesPlayed, a.games], [3, 6], "scheduled bowler games exclude the substitute's");
  // 5. Exactly 6 qualifies for Average; order unchanged (highest average first).
  eq(refs(b.average), ["a", "b", "c", "d", "e", "f"], "average board at exactly the threshold");
  // 7. Exactly 6 actual rating games qualifies for Offense.
  const off = b.ratings.offense.find((r) => r.personRef === "a");
  truthy(off && off.details.actualGames === 6 && off.offensiveRating != null, "6-game bowler on Offense");
  truthy(b.ratings.defense.some((r) => r.personRef === "a") && b.ratings.twoWay.some((r) => r.personRef === "a"),
    "6-game bowler on Defense and Two-Way");
  // 13. S's own 3 games are S's sample; below 6, so S is on no rating board.
  truthy(![...b.ratings.offense, ...b.ratings.defense, ...b.ratings.twoWay].some((r) => r.personRef === "s"),
    "3-game substitute on no rating board");

  // 6. Five games does not qualify for Average.
  const five = buildArchivedStatisticsBoards({
    ...snap, standings: snap.standings.map((r) => r.participantRef === "a" ? { ...r, games: 5 } : r),
  });
  eq(refs(five.average), ["b", "c", "d", "e", "f"], "5 games misses Average");

  // 15. High Game / High Set are exactly the pre-2.0.14 computation.
  const rows = snap.standings.filter((r) => r.games != null && r.games > 0);
  const hg = [...rows].filter((r) => r.highGame != null).sort((x, y) => (y.highGame ?? 0) - (x.highGame ?? 0));
  const hs = [...rows].filter((r) => r.highSet != null).sort((x, y) => (y.highSet ?? 0) - (x.highSet ?? 0));
  eq(b.highGame, mergeMilestoneRows(hg.slice(0, 10), hg, (r) => r.highGame ?? 0, HIGH_GAME_MILESTONE), "High Game unchanged");
  eq(b.highSet, mergeMilestoneRows(hs.slice(0, 10), hs, (r) => r.highSet ?? 0, HIGH_SET_MILESTONE), "High Set unchanged");
}

// --- 12/13. Sub S rolls Weeks 2 AND 3 for A: A=3 games, S=6 games ----------
{
  const b = buildArchivedStatisticsBoards(pub([week(1), week(2, SUB), week(3, SUB)]));
  truthy(!refs(b.average).includes("a"), "A cannot use the substitute's games for Average");
  truthy(!ratingRefs(b.ratings.offense).includes("a") && !ratingRefs(b.ratings.defense).includes("a")
    && !ratingRefs(b.ratings.twoWay).includes("a"), "A cannot use the substitute's games for ratings");
  const s = b.ratings.offense.find((r) => r.personRef === "s");
  truthy(s && s.details.actualGames === 6, "substitute's own 6 games qualify the substitute for Offense");
  // High Game / High Set still list A (not gated).
  truthy(refs(b.highGame).includes("a") && refs(b.highSet).includes("a"), "High Game/Set ignore qualification");
}

// --- 14. Week 4 raises 6 → 8; A (absent Week 4, still 6 games) drops -------
{
  const specs = [week(1), week(2, SUB), week(3), week(4, ABSENT)];
  const b = buildArchivedStatisticsBoards(pub(specs));
  eq(b.qualification, { throughWeek: 4, minGames: 8 }, "through week 4 → 8");
  eq(refs(b.average), ["b", "c", "d", "e", "f"], "6-game bowler drops from Average at week 4");
  truthy(!ratingRefs(b.ratings.offense).includes("a") && !ratingRefs(b.ratings.defense).includes("a")
    && !ratingRefs(b.ratings.twoWay).includes("a"), "6-game bowler drops from ratings at week 4");
  truthy(ratingRefs(b.ratings.offense).includes("b"), "12-game bowler stays on Offense");

  // 17. An UNPUBLISHED later week must not raise the threshold.
  const draft = [week(1), week(2, SUB), week(3), week(4, ABSENT, false)];
  eq(latestPublicResultWeek(snapshot(draft)), 3, "unpublished week ignored on the raw snapshot");
  const d = buildArchivedStatisticsBoards(pub(draft));
  eq(d.qualification, { throughWeek: 3, minGames: 6 }, "unpublished week ignored on the public snapshot");
  truthy(refs(d.average).includes("a"), "A still qualifies while week 4 is unpublished");
  // A published week with no saved result does not count either.
  eq(archivedQualification(pub([week(1), { weekNumber: 2, matches: [] }])), { throughWeek: 1, minGames: 2 },
    "published week without results ignored");
}

// --- 18. Gap: results in Weeks 1 and 3 only → still through Week 3 ---------
{
  const b = buildArchivedStatisticsBoards(pub([week(1), week(3)]));
  eq(b.qualification, { throughWeek: 3, minGames: 6 }, "gap uses the latest represented week");
  eq(refs(b.average), ["a", "b", "c", "d", "e", "f"], "6 games across a gap qualify");
}

// --- No public results: no threshold, no note, no rows ---------------------
{
  const b = buildArchivedStatisticsBoards(pub([week(1, undefined, false)]));
  eq([b.qualification, b.note, b.average.length, b.ratings.offense.length],
    [{ throughWeek: null, minGames: 0 }, null, 0, 0], "empty public season");
}

// --- 8–11, 16. Rating gates on synthetic entries ---------------------------
const details = (actualGames: number, opponentGames: number): RatingDetails => ({
  actualGames, fullLinescoreGames: 0, opponentGames,
  adjustedAverage: null, adjustedPinsPerGameVsLeague: null,
  strikePct: null, spareConversionPct: null, openPct: null, clutchPct: null,
  opponentScoreSuppressionPerGame: null, opponentStrikeSuppressionPct: null,
  opponentSpareConversionSuppressionPct: null, opponentOpenIncreasePct: null,
  opponentClutchSuppressionPct: null,
});
const entry = (ref: string, actual: number, opp: number): NamedRatings => ({
  personRef: ref, displayName: ref, offensiveRating: 120, matchupDefense: 120, twoWayRating: 120,
  quality: "Score-based", details: details(actual, opp),
});
{
  const entries = [
    entry("five", 5, 9),      // numeric ratings exist, but only 5 personal games
    entry("six", 6, 6),       // exactly at threshold on both samples
    entry("thinDef", 9, 5),   // enough personal games, too few opponent games
    entry("eight", 8, 8),
  ];
  const b3 = qualifiedRatingBoards(entries, Q3);
  eq(ratingRefs(b3.offense).sort(), ["eight", "six", "thinDef"], "8: 5 games off Offense");
  eq(ratingRefs(b3.defense).sort(), ["eight", "six"], "9/11: Defense needs 6 personal AND 6 opponent games");
  eq(ratingRefs(b3.twoWay).sort(), ["eight", "six"], "10/11: Two-Way needs both gates");
  const b4 = qualifiedRatingBoards(entries, Q4);
  eq([ratingRefs(b4.offense).sort(), ratingRefs(b4.defense), ratingRefs(b4.twoWay)],
    [["eight", "thinDef"], ["eight"], ["eight"]], "14: week 4 drops the 6-game bowler");
  // 11. The model's own gate still applies even when the dynamic one is lower.
  const b1 = qualifiedRatingBoards(entries, { throughWeek: 1, minGames: 2 });
  eq(ratingRefs(b1.offense).sort(), ["eight", "six", "thinDef"], "model's 6-game offense gate kept at week 1");
  eq(ratingRefs(b1.defense).sort(), ["eight", "five", "six"], "model's 6-opponent-game gate kept at week 1 (thinDef out)");

  // 16. Current-season leaderboard helpers are untouched: 6 games still
  //     qualifies there regardless of how far the season has gone.
  eq(ratingRefs(leaderboardOffense(entries)).sort(), ["eight", "six", "thinDef"], "current Offense rule unchanged");
  eq(ratingRefs(leaderboardDefense(entries)).sort(), ["eight", "five", "six"], "current Defense rule unchanged");
  eq(ratingRefs(leaderboardTwoWay(entries)).sort(), ["eight", "six"], "current Two-Way rule unchanged");
  for (const f of ["src/routes/statistics.tsx", "src/routes/leaderboards.index.tsx", "src/components/AllTimeLeaderboards.tsx"]) {
    truthy(!readFileSync(f, "utf8").includes("archived-stat-qualification"), `${f} must not use the archived rule`);
  }
}

// eslint-disable-next-line no-console
console.log("archived statistics qualification OK");
