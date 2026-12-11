/**
 * v2.0.13 — archived-season substitute attribution regression.
 *
 * Rule under test, across the whole shared historical pipeline:
 *   - points + handicap pinfall follow the SCHEDULED rostered bowler;
 *   - every personal bowling number (games, scratch pinfall, average,
 *     high game/set, POA, frame stats, ratings, performance rows) follows
 *     the bowler who PHYSICALLY rolled.
 *
 * Fixture (7-point season):
 *   Wk 1  Alice (rostered) scheduled vs Bob — substitute Sam rolls for
 *         Alice: 180/190/200 (570), full linescore. Bob rolls 150/160/170.
 *   Wk 1  Dana (rostered) ABSENT with scores vs Eve (normal, no sub).
 *   Wk 2  Alice rolls herself: 120/130/140 (390) vs Carl 100/110/120.
 */
import {
  buildHistoricalParticipantStats,
  buildHistoricalStandings,
  filterPublicHistoricalSnapshot,
  normalizeHistoricalMatchIdentity,
  type HistoricalMatch,
  type HistoricalParticipantMeta,
  type HistoricalSnapshot,
} from "../src/lib/historical-snapshot";
import { computeHistoricalMatch } from "../src/lib/historical-scoring";
import { summarizeGame, type FrameLinescore, type GameLinescore } from "../src/lib/duckpin";
import { ratingGamesFromHistoricalSnapshot } from "../src/lib/ratings-extract";
import { computeSeasonRatings } from "../src/lib/ratings";
import {
  buildHistoricalSeasonContribs,
  buildHistoricalSeasonPerformances,
  idPerson,
} from "../src/lib/leaderboards-contrib";
import { extractHistoricalAdvancedContribution } from "../src/lib/career-advanced";
import { extractHistoricalRecordContribution } from "../src/lib/career-records";

function eq<T>(a: T, b: T, msg: string) {
  if (JSON.stringify(a) !== JSON.stringify(b)) {
    throw new Error(`sub-attribution: ${msg}\n  expected ${JSON.stringify(b)}\n  got      ${JSON.stringify(a)}`);
  }
}
function truthy(v: unknown, msg: string) { if (!v) throw new Error(`sub-attribution: ${msg}`); }

type Trio = [number, number, number];
type Line = [GameLinescore, GameLinescore, GameLinescore];

/** Linescore with `strikes` strikes then opens, ending on `total`. */
function line(total: number, strikes: number): GameLinescore {
  const frames: FrameLinescore[] = [];
  for (let i = 0; i < 10; i++) {
    frames.push({
      frameNumber: i + 1,
      mark: i < strikes ? "X" : "-",
      cumulativeScore: Math.round((total * (i + 1)) / 10),
    });
  }
  return summarizeGame(frames);
}
function lines(scores: Trio, strikes: number): Line {
  return [line(scores[0], strikes), line(scores[1], strikes), line(scores[2], strikes)];
}

const P = { alice: "p-alice", bob: "p-bob", carl: "p-carl", dana: "p-dana", eve: "p-eve", sam: "p-sam" };
const participants: HistoricalParticipantMeta[] = [
  { ref: "alice", personId: P.alice, displayName: "Alice", startingAverage: 130, handicap: 30, role: "rostered" },
  { ref: "bob", personId: P.bob, displayName: "Bob", startingAverage: 150, handicap: 20, role: "rostered" },
  { ref: "carl", personId: P.carl, displayName: "Carl", startingAverage: 110, handicap: 40, role: "rostered" },
  { ref: "dana", personId: P.dana, displayName: "Dana", startingAverage: 100, handicap: 50, role: "rostered" },
  { ref: "eve", personId: P.eve, displayName: "Eve", startingAverage: 120, handicap: 35, role: "rostered" },
  { ref: "sam", personId: P.sam, displayName: "Sam", startingAverage: 170, handicap: 10, role: "substitute" },
];
const nameOf = (ref: string) => participants.find((p) => p.ref === ref)?.displayName ?? ref;

interface SideSpec {
  scheduled: string; actual: string; status: "rostered" | "substitute" | "absent";
  scores: Trio; entryAverage: number; handicap: number; line?: Line | null;
}
/** Mirrors the server rebuild mapping from stored result rows. */
function mkMatch(slotId: string, weekNumber: number, full: boolean, a: SideSpec, b: SideSpec): HistoricalMatch {
  const side = (s: SideSpec) => s.status === "absent"
    ? { gameScores: [null, null, null] as [null, null, null], handicap: s.handicap,
        participation: { status: "absent" as const, absentScores: s.scores } }
    : { gameScores: s.scores, handicap: s.handicap, participation: { status: s.status } };
  const o = computeHistoricalMatch({ pointSystem: 7, sideA: side(a), sideB: side(b) });
  return {
    slotId, weekNumber, lanePair: "1-2", slot: 1,
    detailMode: full ? "full_linescore" : "game_scores",
    scheduledA: a.scheduled, scheduledB: b.scheduled,
    scheduledNameA: nameOf(a.scheduled), scheduledNameB: nameOf(b.scheduled),
    actualA: a.actual, actualB: b.actual,
    actualNameA: nameOf(a.actual), actualNameB: nameOf(b.actual),
    isSubA: a.status === "substitute", isSubB: b.status === "substitute",
    absentA: a.status === "absent", absentB: b.status === "absent",
    entryAverageA: a.entryAverage, entryAverageB: b.entryAverage,
    handicapA: a.handicap, handicapB: b.handicap,
    hasGameDataA: true, hasGameDataB: true,
    scratchGamesA: a.status !== "absent" ? o.a.gameScoresScratch : null,
    scratchGamesB: b.status !== "absent" ? o.b.gameScoresScratch : null,
    handicapGamesA: o.a.gameScoresHandicap, handicapGamesB: o.b.gameScoresHandicap,
    scratchTotalA: o.a.scratchTotal, scratchTotalB: o.b.scratchTotal,
    handicapTotalA: o.a.handicapTotal, handicapTotalB: o.b.handicapTotal,
    gameAwardsA: o.a.gameAwards, gameAwardsB: o.b.gameAwards,
    gamePointsA: o.a.gamePoints, gamePointsB: o.b.gamePoints,
    setPointA: o.a.setPoint, setPointB: o.b.setPoint,
    totalPointsA: o.a.totalPoints, totalPointsB: o.b.totalPoints,
    finalPointsA: o.finalPointsA, finalPointsB: o.finalPointsB,
    overrideEnabled: false, winner: o.winner,
    linescoreA: full ? (a.line ?? null) : null,
    linescoreB: full ? (b.line ?? null) : null,
  };
}

const SAM: Trio = [180, 190, 200];
const BOB: Trio = [150, 160, 170];
const ALICE: Trio = [120, 130, 140];
const CARL: Trio = [100, 110, 120];

// Wk1: Sam subs for Alice (3 strikes per game → 9 strikes); Bob 1 per game.
const mSub = mkMatch("w1-s1", 1, true,
  { scheduled: "alice", actual: "sam", status: "substitute", scores: SAM, entryAverage: 170, handicap: 10, line: lines(SAM, 3) },
  { scheduled: "bob", actual: "bob", status: "rostered", scores: BOB, entryAverage: 150, handicap: 20, line: lines(BOB, 1) });
// Wk1: Dana absent with scores vs Eve (plain no-sub side).
const mAbsent = mkMatch("w1-s2", 1, false,
  { scheduled: "dana", actual: "dana", status: "absent", scores: [100, 100, 100], entryAverage: 100, handicap: 50 },
  { scheduled: "eve", actual: "eve", status: "rostered", scores: [125, 126, 127], entryAverage: 120, handicap: 35 });
// Wk2: Alice rolls herself, zero strikes; Carl normal.
const mSelf = mkMatch("w2-s1", 2, true,
  { scheduled: "alice", actual: "alice", status: "rostered", scores: ALICE, entryAverage: 130, handicap: 30, line: lines(ALICE, 0) },
  { scheduled: "carl", actual: "carl", status: "rostered", scores: CARL, entryAverage: 110, handicap: 40, line: lines(CARL, 2) });

function snapshotFrom(matches1: HistoricalMatch[], matches2: HistoricalMatch[]): HistoricalSnapshot {
  const weeks = [
    { weekNumber: 1, date: null, published: true, completed: true, schedule: [], matches: matches1 },
    { weekNumber: 2, date: null, published: true, completed: true, schedule: [], matches: matches2 },
  ];
  return {
    version: 1, builtAt: 0, seasonId: "season-x", seasonLabel: "2031 Summer",
    pointSystem: 7, totalWeeks: 2, participants, weeks,
    standings: buildHistoricalStandings({ participants, weeks, summaryRecords: [], pointSystem: 7 }),
    participantStats: buildHistoricalParticipantStats({ participants, weeks }),
    summaryOnly: false, summaryRecords: [],
  };
}

function assertAttribution(label: string, snap: HistoricalSnapshot) {
  const st = (ref: string) => snap.standings.find((r) => r.participantRef === ref);
  const ps = (ref: string) => (snap.participantStats ?? []).find((r) => r.participantRef === ref);
  const alice = st("alice")!, aliceP = ps("alice")!, samP = ps("sam")!;

  // 1. Alice keeps league credit for BOTH scheduled matches.
  //    Wk1 (Sam, hcp 10): 190/200/210 beat Bob 170/180/190 → 7. Wk2: 7.
  eq(alice.matchesPlayed, 2, `${label}: Alice credited matches`);
  eq(alice.points, 14, `${label}: Alice points`);
  eq(alice.pointsLost, 0, `${label}: Alice points lost`);
  eq(alice.handicapPinfall, 600 + 480, `${label}: Alice handicap pinfall credit`);

  // 2–3. Alice personal = only the week she physically rolled.
  for (const [src, r] of [["standings", alice], ["participantStats", aliceP]] as const) {
    eq(r.games, 3, `${label}: Alice ${src} games`);
    eq(r.scratchPinfall, 390, `${label}: Alice ${src} scratch pinfall`);
    eq(r.scratchAverage, 130, `${label}: Alice ${src} average`);
    eq(r.highGame, 140, `${label}: Alice ${src} high game`);
    eq(r.highSet, 390, `${label}: Alice ${src} high set`);
  }
  eq(aliceP.seasonPOA, 0, `${label}: Alice POA from her own games only`);

  // 4. Sam personal.
  eq([samP.role, samP.matches, samP.games, samP.scratchPinfall, samP.highGame, samP.highSet],
     ["substitute", 1, 3, 570, 200, 570], `${label}: Sam personal`);
  eq(samP.seasonPOA, 20, `${label}: Sam POA against his own average`);

  // 5–6. Frame stats: Sam owns his 9 strikes; Alice has none of them.
  eq([samP.advanced?.games, samP.advanced?.strikes], [3, 9], `${label}: Sam advanced`);
  eq([aliceP.advanced?.games, aliceP.advanced?.strikes], [3, 0], `${label}: Alice participant advanced`);
  eq([alice.advanced?.games, alice.advanced?.strikes], [3, 0], `${label}: Alice standings advanced`);

  // 10. Sam has no standings row, so no points / handicap-pinfall credit.
  eq(st("sam"), undefined, `${label}: substitute has no standings row`);

  // 7. Archived Statistics source = roster standings rows with personal
  //    games. Alice can never surface with Sam's 200 / 570.
  const statRows = snap.standings.filter((r) => r.games != null && r.games > 0);
  truthy(!statRows.some((r) => r.highGame === 200 || r.highSet === 570),
    `${label}: no roster statistics row carries the substitute's 200/570`);
  eq(statRows.find((r) => r.participantRef === "alice")?.highGame, 140, `${label}: Alice statistics high game`);

  // 8. Ratings follow the physical bowler.
  const rg = ratingGamesFromHistoricalSnapshot(snap);
  eq(rg.filter((r) => r.personRef === "sam").map((r) => r.scratchScore), SAM, `${label}: Sam rating games`);
  eq(rg.filter((r) => r.personRef === "alice").map((r) => r.scratchScore), ALICE, `${label}: Alice rating games`);
  eq(rg.filter((r) => r.personRef === "bob").map((r) => r.opponentRef), ["sam", "sam", "sam"],
    `${label}: Bob's opponent for ratings is Sam`);
  const ratings = computeSeasonRatings(rg);
  eq(ratings.find((r) => r.personRef === "alice")?.details.actualGames, 3, `${label}: Alice rating sample`);
  eq(ratings.find((r) => r.personRef === "sam")?.details.actualGames, 3, `${label}: Sam rating sample`);

  // 9. All-Time / career contributions.
  const contribs = buildHistoricalSeasonContribs("season-x", snap);
  const cOf = (pid: string, name: string) => contribs.find((c) => c.identity.key === idPerson(pid, name).key)!;
  const cAlice = cOf(P.alice, "Alice"), cSam = cOf(P.sam, "Sam");
  eq([cAlice.games, cAlice.scratchPinfall, cAlice.highGame, cAlice.highSet, cAlice.strikes, cAlice.overallWins],
     [3, 390, 140, 390, 0, 14], `${label}: Alice all-time contribution`);
  eq([cSam.games, cSam.scratchPinfall, cSam.highGame, cSam.highSet, cSam.strikes, cSam.overallWins],
     [3, 570, 200, 570, 9, 0], `${label}: Sam all-time contribution`);
  const perfs = buildHistoricalSeasonPerformances("season-x", snap);
  const samKey = idPerson(P.sam, "Sam").key, aliceKey = idPerson(P.alice, "Alice").key;
  eq(perfs.filter((r) => r.kind === "scratch-set" && r.score === 570).map((r) => r.identity.key), [samKey],
    `${label}: 570 set performance belongs to Sam`);
  eq(perfs.filter((r) => r.kind === "scratch-game" && r.identity.key === aliceKey).map((r) => r.score), ALICE,
    `${label}: Alice performance rows are her own games`);
  const advOf = (ref: string, role: "rostered" | "substitute") => extractHistoricalAdvancedContribution({
    seasonId: "season-x", role, participantRef: ref,
    weeks: snap.weeks, standings: snap.standings, participantStats: snap.participantStats,
  });
  const aAdv = advOf("alice", "rostered"), sAdv = advOf("sam", "substitute");
  eq([aAdv.advGames, aAdv.strikes, aAdv.poaGames, aAdv.points, aAdv.handicapPinfall], [3, 0, 3, 14, 1080],
    `${label}: Alice career advanced`);
  eq([sAdv.advGames, sAdv.strikes, sAdv.poaGames], [3, 9, 3], `${label}: Sam career advanced`);
  truthy(sAdv.points == null && sAdv.handicapPinfall == null, `${label}: Sam gets no roster credit`);
  const sRec = extractHistoricalRecordContribution({
    seasonId: "season-x", role: "substitute", participantRef: "sam",
    weeks: snap.weeks, standings: snap.standings,
  });
  truthy(sRec.pointsWon == null, `${label}: Sam has no overall points record`);

  // 11. Absent-with-scores: standings credit only, no personal scratch.
  const dana = st("dana")!;
  eq([dana.matchesPlayed, dana.handicapPinfall, dana.games, dana.scratchPinfall, dana.highGame],
     [1, 450, null, null, null], `${label}: absent bowler credit only`);
  eq(ps("dana")?.games ?? null, null, `${label}: absent bowler no personal games`);

  // 12. Plain no-sub sides are untouched.
  for (const [ref, pins, hg] of [["bob", 480, 170], ["carl", 330, 120], ["eve", 378, 127]] as const) {
    eq([st(ref)?.games, st(ref)?.scratchPinfall, st(ref)?.highGame, ps(ref)?.games, ps(ref)?.scratchPinfall],
       [3, pins, hg, 3, pins], `${label}: normal bowler ${ref}`);
  }
}

// --- Freshly built snapshot, then the public read path -------------------
const fresh = snapshotFrom([mSub, mAbsent], [mSelf]);
assertAttribution("fresh build", fresh);
assertAttribution("public filter", filterPublicHistoricalSnapshot(fresh));
// A correctly flagged match is passed through untouched (same object).
truthy(normalizeHistoricalMatchIdentity(mSub) === mSub && normalizeHistoricalMatchIdentity(mSelf) === mSelf
  && normalizeHistoricalMatchIdentity(mAbsent) === mAbsent, "normalization is a no-op on well-formed matches");

// --- Legacy stored snapshot: no substitute flags, no participantStats,
//     and a stale standings row that had folded Sam's scores into Alice.
//     Reading it must repair the projections without any rebuild. ----------
{
  const legacyMatch = { ...mSub } as Partial<HistoricalMatch>;
  delete legacyMatch.isSubA;
  delete legacyMatch.isSubB;
  const legacy = snapshotFrom([legacyMatch as HistoricalMatch, mAbsent], [mSelf]);
  delete legacy.participantStats;
  legacy.standings = legacy.standings.map((r) => r.participantRef === "alice"
    ? { ...r, games: 6, scratchPinfall: 960, scratchAverage: 160, highGame: 200, highSet: 570 } : r);
  const read = filterPublicHistoricalSnapshot(legacy);
  assertAttribution("legacy snapshot read", read);
  const fixed = read.weeks[0]!.matches[0]!;
  eq([fixed.isSubA, fixed.actualA, fixed.isSubB], [true, "sam", false], "legacy match flags restored from identity");
  // The stored legacy object itself is never mutated.
  eq("isSubA" in legacy.weeks[0]!.matches[0]!, false, "stored snapshot left untouched");
}

// --- Substitute flagged but identity missing: nobody inherits the scores,
//     and no identity is invented. Scheduled credit is unchanged. ----------
{
  const unknownSub = { ...mSub, actualA: "" };
  const snap = filterPublicHistoricalSnapshot(snapshotFrom([unknownSub, mAbsent], [mSelf]));
  const alice = snap.standings.find((r) => r.participantRef === "alice")!;
  eq([alice.points, alice.handicapPinfall, alice.games, alice.highGame], [14, 1080, 3, 140],
    "unknown substitute: Alice keeps credit, gains no personal stats");
  truthy(!(snap.participantStats ?? []).some((r) => r.highGame === 200),
    "unknown substitute: 200 game attributed to nobody");
  truthy(!ratingGamesFromHistoricalSnapshot(snap).some((r) => r.scratchScore === 200),
    "unknown substitute: no rating rows for unidentified bowler");
}

// eslint-disable-next-line no-console
console.log("historical substitute attribution OK");
