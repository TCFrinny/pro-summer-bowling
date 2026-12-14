/**
 * v2.0.16 — All-Time "Career Consistency" leaderboard.
 *
 * Career Consistency is the POPULATION standard deviation of every
 * individual scratch game a person physically bowled, pooled across the
 * whole career (count / sum / sum-of-squares add across seasons). It is
 * never an average of per-season standard deviations, never includes a
 * game that was not bowled, and never comes from a totals-only season.
 */
import { stdev, summarizeGame, type FrameLinescore, type GameLinescore } from "../src/lib/duckpin";
import {
  LEADERBOARD_CATEGORIES,
  MIN_GAMES_CONSISTENCY,
  addScoresToMoments,
  aggregateSeasonContributions,
  buildLeaderboard,
  emptyScoreMoments,
  findCategory,
  stdevFromMoments,
  type AllTimeRow,
  type LeaderboardIdentity,
  type SeasonContribution,
} from "../src/lib/leaderboards";
import {
  buildCurrentSeasonContribs,
  buildHistoricalSeasonContribs,
  idHistorical,
  idPerson,
} from "../src/lib/leaderboards-contrib";
import {
  buildHistoricalMatchFromStored,
  buildHistoricalParticipantStats,
  buildHistoricalStandings,
  filterPublicHistoricalSnapshot,
  type HistoricalMatch,
  type HistoricalParticipantMeta,
  type HistoricalSnapshot,
  type StoredHistoricalSide,
} from "../src/lib/historical-snapshot";
import type { PublicSnapshot } from "../src/lib/mock-data";

function truthy(v: unknown, msg: string) { if (!v) throw new Error(`career-consistency: ${msg}`); }
function eq<T>(a: T, b: T, msg: string) {
  if (JSON.stringify(a) !== JSON.stringify(b)) {
    throw new Error(`career-consistency: ${msg}\n  expected ${JSON.stringify(b)}\n  got      ${JSON.stringify(a)}`);
  }
}
function close(a: number | null | undefined, b: number, msg: string) {
  if (typeof a !== "number" || Math.abs(a - b) > 1e-6) {
    throw new Error(`career-consistency: ${msg}\n  expected ${b}\n  got      ${String(a)}`);
  }
}

const moments = (scores: number[]) => addScoresToMoments(emptyScoreMoments(), scores);

function base(identity: LeaderboardIdentity, over: Partial<SeasonContribution> = {}): SeasonContribution {
  return {
    identityKey: identity.key, identity, championship: false,
    gameWins: 0, setWins: 0, overallWins: 0,
    games: 0, scratchPinfall: 0, highGame: null, highSet: null,
    poaSum: null, poaGames: null,
    strikes: null, spares: null, opens: null,
    framesRolled: null, openPinsLeft: null,
    clutchMarks: null, clutchOpportunities: null,
    offense: null, defense: null,
    actualRatingGames: 0, opponentRatingGames: 0, fullLinescoreGames: 0,
    ...over,
  };
}
/** A season contribution built from an explicit list of game scores. */
function season(identity: LeaderboardIdentity, scores: number[]): SeasonContribution {
  return base(identity, {
    games: scores.length,
    scratchPinfall: scores.reduce((s, x) => s + x, 0),
    scoreMoments: moments(scores),
  });
}
const rowOf = (rows: AllTimeRow[], key: string) => rows.find((r) => r.identity.key === key)!;
const board = (rows: AllTimeRow[]) => buildLeaderboard(rows, "careerConsistency");

// ---------------------------------------------------------------------
// 1. Nine identical games → consistency 0.
// ---------------------------------------------------------------------
{
  const p = idPerson("flat", "Flat");
  const rows = aggregateSeasonContributions([season(p, Array<number>(9).fill(100))]);
  eq([rowOf(rows, p.key).consistency, rowOf(rows, p.key).consistencyGames], [0, 9], "1: flat career");
  eq(board(rows).entries.map((e) => [e.primary, e.primaryDisplay, e.sampleDisplay]), [[0, "0.00", "9"]],
    "1: flat career on the board");
}

// ---------------------------------------------------------------------
// 2. Variable scores equal the site's `stdev` helper over the same list.
// ---------------------------------------------------------------------
const VARIED = [97, 143, 121, 168, 110, 205, 132, 89, 154, 176, 118];
{
  const p = idPerson("var", "Varied");
  const row = rowOf(aggregateSeasonContributions([season(p, VARIED)]), p.key);
  close(row.consistency, stdev(VARIED), "2: matches stdev() over the career game list");
  eq(row.consistency!.toFixed(2), stdev(VARIED).toFixed(2), "2: identical displayed value");
  // Convention: population (divide by n), and fewer than two games is 0.
  close(stdevFromMoments(moments([100, 110])), 5, "2: population convention (sample would be 7.07)");
  eq([stdevFromMoments(moments([150])), stdev([150])], [0, 0], "2: single game is 0, like stdev()");
  eq(stdevFromMoments(emptyScoreMoments()), null, "2: no games → no value");
}

// ---------------------------------------------------------------------
// 3. Two seasons are POOLED, not averaged.
// ---------------------------------------------------------------------
{
  const p = idPerson("pool", "Pooled");
  const A = [100, 110, 120];
  const B = [130, 140, 150];
  const row = rowOf(aggregateSeasonContributions([season(p, A), season(p, B)]), p.key);
  const pooled = stdev([...A, ...B]);
  const averaged = (stdev(A) + stdev(B)) / 2;
  close(row.consistency, pooled, "3: pooled across seasons");
  truthy(Math.abs(pooled - averaged) > 5 && Math.abs(row.consistency! - averaged) > 5,
    "3: pooled value differs from the average of season values");
  eq(row.consistencyGames, 6, "3: pooled sample");
}

// ---------------------------------------------------------------------
// 4 / 5. Eligibility: below the minimum is excluded; exactly the minimum
//        qualifies. The minimum is the Scratch Average / POA minimum.
// ---------------------------------------------------------------------
{
  eq(MIN_GAMES_CONSISTENCY, 9, "threshold is 9 games");
  const eight = idPerson("e8", "Eight");
  const nine = idPerson("e9", "Nine");
  const rows = aggregateSeasonContributions([
    season(eight, [100, 100, 100, 100, 100, 100, 100, 100]),
    season(nine, [100, 110, 120, 130, 140, 150, 160, 170, 180]),
  ]);
  eq(board(rows).entries.map((e) => e.identity.key), [nine.key], "4/5: 8 games excluded, 9 games qualify");
  // Same sample floor as Scratch Average on the same rows.
  eq(buildLeaderboard(rows, "scratchAverage").entries.map((e) => e.identity.key), [nine.key],
    "4/5: same floor as Scratch Average");
}

// ---------------------------------------------------------------------
// 6 / 7. Lower σ first; equal σ → larger sample; then alphabetical.
//        Equal values share a rank (competition ranking).
// ---------------------------------------------------------------------
{
  const NINE = [100, 110, 120, 100, 110, 120, 100, 110, 120];
  const steady = idPerson("s", "Steady");
  const wild = idPerson("w", "Wild");
  const big = idPerson("b", "Zoe Big");     // same spread, 18 games
  const small = idPerson("m", "Amy Small"); // same spread, 9 games
  const twin = idPerson("t", "Bea Small");  // same spread, 9 games
  const rows = aggregateSeasonContributions([
    season(wild, [80, 200, 90, 190, 100, 180, 110, 170, 120]),
    season(small, NINE),
    season(twin, NINE),
    season(big, [...NINE, ...NINE]),
    season(steady, [120, 121, 120, 121, 120, 121, 120, 121, 120]),
  ]);
  const b = board(rows);
  eq(b.entries.map((e) => e.identity.displayName), ["Steady", "Zoe Big", "Amy Small", "Bea Small", "Wild"],
    "6/7: order — lowest σ, larger sample, alphabetical");
  eq(b.entries.map((e) => e.rank), [1, 2, 2, 2, 5], "6/7: equal σ shares a rank");
  truthy(rowOf(rows, big.key).consistency === rowOf(rows, small.key).consistency,
    "7: same spread at different sample sizes is exactly equal");
}

// Top 10 keeps every row tied at the cutoff, like the other All-Time boards.
{
  const contribs: SeasonContribution[] = [];
  for (let i = 0; i < 9; i++) {
    const hi = 101 + i; // spreads 1..9, all distinct
    contribs.push(season(idPerson(`r${i}`, `R${i}`), [100, hi, 100, hi, 100, hi, 100, hi, 100]));
  }
  const tied = [100, 140, 100, 140, 100, 140, 100, 140, 100];
  for (const n of ["T1", "T2", "T3"]) contribs.push(season(idPerson(n, n), tied));
  contribs.push(season(idPerson("out", "Out"), [100, 190, 100, 190, 100, 190, 100, 190, 100]));
  const b = board(aggregateSeasonContributions(contribs));
  eq(b.entries.length, 12, "cutoff: 9 + three tied at rank 10");
  eq(b.entries.slice(9).map((e) => [e.identity.displayName, e.rank]), [["T1", 10], ["T2", 10], ["T3", 10]],
    "cutoff: ties at rank 10 included, rank 13 excluded");
}

// ---------------------------------------------------------------------
// Archived seasons — built through the same stored-row → snapshot path
// the server rebuild uses.
// ---------------------------------------------------------------------
function line(total: number, strikes: number): GameLinescore {
  const frames: FrameLinescore[] = [];
  for (let i = 0; i < 10; i++) {
    frames.push({ frameNumber: i + 1, mark: i < strikes ? "X" : "-", cumulativeScore: Math.round((total * (i + 1)) / 10) });
  }
  return summarizeGame(frames);
}
const P = { alice: "p-alice", bob: "p-bob", sam: "p-sam", dana: "p-dana" };
const participants: HistoricalParticipantMeta[] = [
  { ref: "alice", personId: P.alice, displayName: "Alice", startingAverage: 120, handicap: 30, role: "rostered" },
  { ref: "bob", personId: P.bob, displayName: "Bob", startingAverage: 150, handicap: 20, role: "rostered" },
  { ref: "dana", personId: P.dana, displayName: "Dana", startingAverage: 100, handicap: 50, role: "rostered" },
  { ref: "sam", personId: P.sam, displayName: "Sam", startingAverage: 170, handicap: 10, role: "substitute" },
  { ref: "joe", personId: null, displayName: "John Doe", startingAverage: 130, handicap: 25, role: "rostered" },
];
const meta = (ref: string) => participants.find((p) => p.ref === ref)!;
const stored = (ref: string, status: string, extra: Partial<StoredHistoricalSide> = {}): StoredHistoricalSide => ({
  status, actualRef: ref, actualName: meta(ref).displayName,
  entryAverage: meta(ref).startingAverage ?? 0, handicap: meta(ref).handicap ?? 0, ...extra,
});
interface RowSpec {
  slotId: string; week: number; full?: boolean;
  schedA: string; schedB: string;
  sideA: StoredHistoricalSide; sideB: StoredHistoricalSide;
  gsA: (number | null)[] | null; gsB: (number | null)[] | null;
  lineA?: unknown; lineB?: unknown;
  override?: { pointsA: number; pointsB: number; reason?: string } | null;
}
function build(r: RowSpec): HistoricalMatch {
  return buildHistoricalMatchFromStored({
    slotId: r.slotId, weekNumber: r.week, lanePair: "1-2", slot: 1,
    detailMode: r.full ? "full_linescore" : "game_scores",
    scheduledA: r.schedA, scheduledB: r.schedB,
    nameA: meta(r.schedA).displayName, nameB: meta(r.schedB).displayName,
    sideA: r.sideA, sideB: r.sideB,
    gameScoresA: r.gsA, gameScoresB: r.gsB,
    linescoreA: r.lineA ?? null, linescoreB: r.lineB ?? null,
    override: r.override ?? null, pointSystem: 7,
  });
}
function snapshotOf(
  seasonId: string, label: string,
  weeksIn: Array<{ n: number; matches: HistoricalMatch[] }>,
  summaryRecords: HistoricalSnapshot["summaryRecords"] = [],
  people: HistoricalParticipantMeta[] = participants,
): HistoricalSnapshot {
  const weeks = weeksIn.map((w) => ({
    weekNumber: w.n, date: null, published: true, completed: true, schedule: [], matches: w.matches,
  }));
  return filterPublicHistoricalSnapshot({
    version: 1, builtAt: 0, seasonId, seasonLabel: label,
    pointSystem: 7, totalWeeks: Math.max(1, weeks.length), participants: people, weeks,
    standings: buildHistoricalStandings({ participants: people, weeks, summaryRecords, pointSystem: 7 }),
    participantStats: buildHistoricalParticipantStats({ participants: people, weeks }),
    summaryOnly: weeks.length === 0, summaryRecords,
  });
}
const contribOf = (cs: SeasonContribution[], key: string) => cs.find((c) => c.identity.key === key);
const m3 = (c: SeasonContribution | undefined) =>
  c?.scoreMoments ? [c.scoreMoments.n, c.scoreMoments.sum, c.scoreMoments.sumSq] : null;
const sq = (xs: number[]) => xs.reduce((s, x) => s + x * x, 0);
const sum = (xs: number[]) => xs.reduce((s, x) => s + x, 0);
const key = (id: string) => `person:${id}`;

const SAM = [180, 190, 200];
const BOB = [150, 160, 170];
const ALICE = [120, 130, 140];

// ---------------------------------------------------------------------
// 8. A substitute's games belong to the substitute, never the scheduled
//    rostered bowler. 10. GAME_SCORES games contribute normally.
// ---------------------------------------------------------------------
{
  const snap = snapshotOf("s-sub", "2031 Summer", [
    { n: 1, matches: [build({ slotId: "w1", week: 1, schedA: "alice", schedB: "bob",
        sideA: stored("sam", "substitute"), sideB: stored("bob", "rostered"), gsA: SAM, gsB: BOB })] },
    { n: 2, matches: [build({ slotId: "w2", week: 2, schedA: "alice", schedB: "bob",
        sideA: stored("alice", "rostered"), sideB: stored("bob", "rostered"), gsA: ALICE, gsB: BOB })] },
  ]);
  const cs = buildHistoricalSeasonContribs("s-sub", snap);
  eq(m3(contribOf(cs, key(P.sam))), [3, 570, sq(SAM)], "8: substitute owns the substitute's games");
  eq(m3(contribOf(cs, key(P.alice))), [3, 390, sq(ALICE)], "8: scheduled bowler has only the games she bowled");
  eq(m3(contribOf(cs, key(P.bob))), [6, 960, 2 * sq(BOB)], "10: GAME_SCORES games contribute");
  const rows = aggregateSeasonContributions(cs);
  close(rowOf(rows, key(P.alice)).consistency, stdev(ALICE), "8: Alice σ excludes Sam's 180/190/200");
  close(rowOf(rows, key(P.sam)).consistency, stdev(SAM), "8: Sam σ from his own games");
  // The moments describe exactly the games counted on the contribution.
  for (const c of cs.filter((x) => x.games > 0)) {
    eq([c.scoreMoments?.n, c.scoreMoments?.sum], [c.games, c.scratchPinfall], `moments match games/pinfall (${c.identity.displayName})`);
  }
}

// ---------------------------------------------------------------------
// 9 / 11. Partial match: the Not Bowled game never enters n / Σx / Σx².
//         FULL_LINESCORE games contribute normally. Whole-match absent
//         (even with scores) contributes nothing.
// ---------------------------------------------------------------------
{
  for (const full of [false, true]) {
    const snap = snapshotOf("s-part", "2032 Summer", [
      { n: 1, matches: [
        build({ slotId: "p1", week: 1, full, schedA: "alice", schedB: "bob",
          sideA: stored("alice", "rostered", { gamesBowled: [true, true, false] }), sideB: stored("bob", "rostered"),
          gsA: [120, 130, null], gsB: BOB,
          ...(full ? { lineA: [line(120, 2), line(130, 3), null], lineB: [line(150, 1), line(160, 1), line(170, 1)] } : {}),
          override: { pointsA: 2.5, pointsB: 4 } }),
      ] },
      { n: 2, matches: [
        build({ slotId: "p2", week: 2, schedA: "dana", schedB: "bob",
          sideA: stored("dana", "absent", { absentScores: [100, 100, 100] }), sideB: stored("bob", "rostered"),
          gsA: [100, 100, 100], gsB: BOB }),
      ] },
    ]);
    const cs = buildHistoricalSeasonContribs("s-part", snap);
    const label = full ? "FULL_LINESCORE" : "GAME_SCORES";
    eq(m3(contribOf(cs, key(P.alice))), [2, 250, 120 * 120 + 130 * 130], `9: ${label} partial — two games only, no zero`);
    eq(m3(contribOf(cs, key(P.bob))), [6, 960, 2 * sq(BOB)], `11: ${label} opponent games contribute`);
    eq(m3(contribOf(cs, key(P.dana))), null, `9: ${label} whole-match absent contributes nothing`);
    close(rowOf(aggregateSeasonContributions(cs), key(P.alice)).consistency, stdev([120, 130]),
      `9: ${label} σ over the two bowled games`);
  }
}

// ---------------------------------------------------------------------
// 12 / 13. A totals-only season has no game distribution: it adds games
//          and pinfall but no moments. Consistency comes only from the
//          detailed season.
// ---------------------------------------------------------------------
{
  const summary = snapshotOf("s-sum", "2020 Summer", [], [{
    participantRef: "alice", personId: P.alice, role: "rostered", displayName: "Alice", bowlerNumber: null,
    games: 30, scratchPinfall: 3900, average: 130, highGame: 190, highSet: 480,
    points: 100, pointsLost: 54, finalFinish: 1, isChampion: false,
  }], [meta("alice")]);
  const sumContribs = buildHistoricalSeasonContribs("s-sum", summary);
  const sc = contribOf(sumContribs, key(P.alice))!;
  eq([sc.games, sc.scratchPinfall, sc.highGame, m3(sc)], [30, 3900, 190, null],
    "12: totals-only season carries totals but no distribution");
  eq(board(aggregateSeasonContributions(sumContribs)).entries.length, 0,
    "12: 30 totals-only games never qualify for consistency");
  eq(rowOf(aggregateSeasonContributions(sumContribs), key(P.alice)).consistency, null, "12: no fabricated value");

  const DETAIL = [[110, 125, 140], [118, 150, 133], [160, 121, 147]];
  const detailed = snapshotOf("s-det", "2033 Summer", DETAIL.map((g, i) => ({
    n: i + 1,
    matches: [build({ slotId: `d${i}`, week: i + 1, schedA: "alice", schedB: "bob",
      sideA: stored("alice", "rostered"), sideB: stored("bob", "rostered"), gsA: g, gsB: BOB })],
  })));
  const rows = aggregateSeasonContributions([
    ...sumContribs, ...buildHistoricalSeasonContribs("s-det", detailed),
  ]);
  const a = rowOf(rows, key(P.alice));
  eq([a.games, a.consistencyGames], [39, 9], "13: 39 career games, 9 with a known score");
  close(a.consistency, stdev(DETAIL.flat()), "13: σ from the detailed season only");
  truthy(board(rows).entries.some((e) => e.identity.key === key(P.alice) && e.sample === 9),
    "13: qualifies on the detailed games; Games column shows the σ sample");
}

// ---------------------------------------------------------------------
// 14. Current season + archived season pool for a linked person; the
//     current season follows the actual bowler and published weeks only.
// ---------------------------------------------------------------------
function currentSnapshot(): PublicSnapshot {
  const roster = { id: "b01", name: "Alice", entryAverage: 120, handicap: 0, personId: P.alice };
  const opp = { id: "b02", name: "Opp", entryAverage: 150, handicap: 0 };
  const sub = { id: "s01", name: "Sam", entryAverage: 170, handicap: 0, personId: P.sam };
  const ls = (scores: number[], entryAverage: number) => ({
    entryAverage, handicap: 0,
    games: scores.map((s) => ({
      frames: [], strikes: 1, spares: 1, opens: 8, openPinsLeft: 10, scratchTotal: s, scratchByFrame: [], marks: 2,
      segments: { first5: 0, last5: 0, bigOpening: 0, bigFinish: 0, clutchMarks: 0, clutchOpportunities: 2 },
    })),
  });
  const match = (week: number, kind: "self" | "sub" | "absent" | "scoreOnly", a: number[], b: number[]) => {
    const status = kind === "sub" ? "substitute" : kind === "absent" ? "absent" : "rostered";
    const actual = kind === "sub" ? sub : roster;
    return {
      id: `m-${week}`, week, lanePair: "1-2", slot: 1, status: "completed", bowlerA: roster.id, bowlerB: opp.id,
      result: {
        scheduledA: roster.id, scheduledB: opp.id,
        participationA: { scheduledId: roster.id, status, actualId: actual.id, actualName: actual.name },
        participationB: { scheduledId: opp.id, status: "rostered", actualId: opp.id, actualName: opp.name },
        entryAverageA: actual.entryAverage, entryAverageB: opp.entryAverage,
        ...(kind === "scoreOnly"
          ? { scoreOnly: true, pairCompleted: [true, true, false] }
          : { linescoreA: ls(a, actual.entryAverage), linescoreB: ls(b, opp.entryAverage) }),
        gamesA: a, gamesB: b, handicapGamesA: a, handicapGamesB: b,
        gameAwardsA: [2, 2, 2], gameAwardsB: [0, 0, 0], gamePointsA: 6, gamePointsB: 0,
        setPointA: 1, setPointB: 0, totalPointsA: 7, totalPointsB: 0, pointsOverride: null,
      },
    };
  };
  const weeks = [
    match(1, "self", [125, 135, 145], [150, 150, 150]),
    match(2, "sub", [181, 191, 201], [150, 150, 150]),       // Sam for Alice
    match(3, "absent", [100, 100, 100], [150, 150, 150]),    // absent with scores
    match(4, "scoreOnly", [111, 122, 0], [150, 150, 0]),     // third game not completed
    match(5, "self", [300, 300, 300], [150, 150, 150]),      // UNPUBLISHED
  ];
  return {
    builtAt: 0,
    bowlers: [roster, opp],
    substitutes: [sub],
    weeks: weeks.map((_, i) => ({ week: i + 1, date: "", completed: true, published: i + 1 !== 5 })),
    matchesByWeek: Object.fromEntries(weeks.map((m) => [m.week, [m]])),
  } as unknown as PublicSnapshot;
}
{
  const cur = buildCurrentSeasonContribs({
    seasonId: "cur", seasonLabel: "2036 Summer", seasonSortYear: 2036, championPersonId: null,
    snapshot: currentSnapshot(),
  });
  const CUR_ALICE = [125, 135, 145, 111, 122];
  const a = contribOf(cur, key(P.alice))!;
  eq(m3(a), [5, sum(CUR_ALICE), sq(CUR_ALICE)],
    "14: current — own games only (no sub, absent, uncompleted or unpublished games)");
  eq([a.games, a.scratchPinfall], [5, sum(CUR_ALICE)], "14: current moments match games/pinfall");
  eq(m3(contribOf(cur, key(P.sam))), [3, 573, sq([181, 191, 201])], "14: current substitute owns the games");

  const hist = buildHistoricalSeasonContribs("s-old", snapshotOf("s-old", "2030 Summer", [
    { n: 1, matches: [build({ slotId: "h1", week: 1, schedA: "alice", schedB: "bob",
        sideA: stored("alice", "rostered"), sideB: stored("bob", "rostered"), gsA: ALICE, gsB: BOB })] },
    { n: 2, matches: [build({ slotId: "h2", week: 2, schedA: "alice", schedB: "bob",
        sideA: stored("alice", "rostered", { gamesBowled: [true, false, false] }), sideB: stored("bob", "rostered"),
        gsA: [99, null, null], gsB: BOB, override: { pointsA: 0, pointsB: 7 } })] },
  ]));
  const career = [...CUR_ALICE, ...ALICE, 99];
  const row = rowOf(aggregateSeasonContributions([...cur, ...hist]), key(P.alice));
  eq(row.consistencyGames, 9, "14: 5 current + 4 archived games");
  close(row.consistency, stdev(career), "14: current and archived games pooled for the linked person");
  eq(row.consistency!.toFixed(2), stdev(career).toFixed(2), "14: displayed value");
}

// ---------------------------------------------------------------------
// 15. Unlinked identities with the same display name never merge.
// ---------------------------------------------------------------------
{
  const mk = (seasonId: string, label: string, scores: number[][]) =>
    buildHistoricalSeasonContribs(seasonId, snapshotOf(seasonId, label, scores.map((g, i) => ({
      n: i + 1,
      matches: [build({ slotId: `${seasonId}-${i}`, week: i + 1, schedA: "joe", schedB: "bob",
        sideA: stored("joe", "rostered"), sideB: stored("bob", "rostered"), gsA: g, gsB: BOB })],
    }))));
  const s1 = [[100, 110, 120], [100, 110, 120]];
  const s2 = [[150, 190, 170]];
  const rows = aggregateSeasonContributions([...mk("u-2024", "2024 Summer", s1), ...mk("u-2025", "2025 Summer", s2)]);
  const j1 = rowOf(rows, idHistorical("u-2024", "joe", "John Doe").key);
  const j2 = rowOf(rows, idHistorical("u-2025", "joe", "John Doe").key);
  eq([j1.consistencyGames, j2.consistencyGames], [6, 3], "15: same name, separate season-scoped identities");
  close(j1.consistency, stdev(s1.flat()), "15: first John Doe");
  close(j2.consistency, stdev(s2.flat()), "15: second John Doe");
  truthy(board(rows).entries.every((e) => e.identity.displayName !== "John Doe"),
    "15: neither reaches 9 games — a name merge would have made 9");
}

// ---------------------------------------------------------------------
// 16. Adding moments changes no other All-Time result.
// ---------------------------------------------------------------------
{
  const prov = (value: number, week: number) =>
    ({ seasonId: "x", seasonLabel: "2030 Summer", seasonSortYear: 2030, week, value });
  const mk = (withMoments: boolean): SeasonContribution[] =>
    [["a", "Ann", [200, 150, 160, 170, 180, 190, 140, 130, 120]], ["b", "Ben", [100, 105, 110, 115, 120, 125, 130, 135, 215]]]
      .map(([id, name, scores]) => {
        const xs = scores as number[];
        return base(idPerson(id as string, name as string), {
          games: xs.length, scratchPinfall: sum(xs),
          highGame: Math.max(...xs), highGameProvenance: prov(Math.max(...xs), 3),
          highSet: xs[0]! + xs[1]! + xs[2]!, highSetProvenance: prov(xs[0]! + xs[1]! + xs[2]!, 1),
          poaSum: sum(xs) - 140 * xs.length, poaGames: xs.length,
          ...(withMoments ? { scoreMoments: moments(xs) } : {}),
        });
      });
  const without = aggregateSeasonContributions(mk(false));
  const withM = aggregateSeasonContributions(mk(true));
  const strip = (rows: AllTimeRow[]) => rows.map(({ consistency: _c, consistencyGames: _g, ...rest }) => rest);
  eq(strip(withM), strip(without), "16: every other career field identical");
  for (const id of LEADERBOARD_CATEGORIES.map((c) => c.id).filter((c) => c !== "careerConsistency")) {
    eq(buildLeaderboard(withM, id).entries, buildLeaderboard(without, id).entries, `16: ${id} board unchanged`);
  }
  eq(buildLeaderboard(withM, "scratchAverage").entries.map((e) => e.primaryDisplay), ["160.000", "128.333"], "16: Scratch Average values");
  eq(buildLeaderboard(withM, "careerPOA").entries.map((e) => e.primaryDisplay), ["+20.00", "-11.67"], "16: Career POA values");
  eq(buildLeaderboard(withM, "highGame").entries.map((e) => e.primary), [215, 200], "16: High Game values");
  eq(buildLeaderboard(withM, "highSet").entries.map((e) => e.primary), [510, 315], "16: High Set values");
  eq(board(without).entries.length, 0, "16: contributions without moments simply do not rank");
}

// ---------------------------------------------------------------------
// 17. Catalogue: Scoring group, ascending, labels, placement.
// 18. Display precision: two decimals, like every "Consistency (σ)" card.
// ---------------------------------------------------------------------
{
  const cat = findCategory("careerConsistency");
  eq([cat.group, cat.direction, cat.label, cat.primaryLabel, cat.secondaryLabel],
    ["scoring", "asc", "Career Consistency", "σ", "Games"], "17: category definition");
  const scoring = LEADERBOARD_CATEGORIES.filter((c) => c.group === "scoring").map((c) => c.id);
  eq(scoring, ["games", "scratchPinfall", "scratchAverage", "highGame", "highSet", "careerPOA", "careerConsistency"],
    "17: listed in Scoring after Career POA; existing order untouched");
  eq(LEADERBOARD_CATEGORIES.filter((c) => c.id === "careerConsistency").length, 1, "17: defined once");

  eq([cat.format(12.3456), cat.format(0), cat.format(7.005)], [(12.3456).toFixed(2), "0.00", (7.005).toFixed(2)],
    "18: formatted with toFixed(2)");
  const p = idPerson("fmt", "Fmt");
  const entry = board(aggregateSeasonContributions([season(p, VARIED)])).entries[0]!;
  eq(entry.primaryDisplay, stdev(VARIED).toFixed(2), "18: board shows what a profile card would show");
}

// eslint-disable-next-line no-console
console.log("career consistency leaderboard OK");
