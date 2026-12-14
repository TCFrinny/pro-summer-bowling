/**
 * v2.0.15 — archived PARTIAL-MATCH participation.
 *
 * A non-absent side may have physically bowled only some of the three
 * games. A game that was not bowled is `null` everywhere (never 0), counts
 * for no personal statistic, never forms a 3-game set, and the match needs
 * the existing points override.
 *
 * Every snapshot match here is produced by `buildHistoricalMatchFromStored`
 * — the same function the server rebuild uses on saved result rows.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  buildHistoricalMatchFromStored,
  buildHistoricalParticipantStats,
  buildHistoricalStandings,
  filterPublicHistoricalSnapshot,
  normalizeHistoricalMatchIdentity,
  type HistoricalMatch,
  type HistoricalParticipantMeta,
  type HistoricalSnapshot,
  type StoredHistoricalSide,
} from "../src/lib/historical-snapshot";
import { aggregateAcrossModes, computeHistoricalMatch } from "../src/lib/historical-scoring";
import {
  NOT_BOWLED_PASTE_MESSAGE,
  PARTIAL_OVERRIDE_REQUIRED_MESSAGE,
  applyLinescorePasteToGame,
  buildGameScoresSubmission,
  buildLinescoreSubmission,
  formatHistoricalGame,
  isCompleteSet,
  resolveGamesBowled,
  validatePartialMatch,
  type PartialSideInput,
} from "../src/lib/historical-partial";
import { canonicalizeSideLinescore } from "../src/lib/historical-repo.functions";
import { summarizeGame, type FrameLinescore, type GameLinescore } from "../src/lib/duckpin";
import { buildGameFromInput } from "../src/lib/frame-input";
import { ratingGamesFromHistoricalSnapshot } from "../src/lib/ratings-extract";
import { computeSeasonRatings } from "../src/lib/ratings";
import {
  buildHistoricalSeasonContribs,
  buildHistoricalSeasonPerformances,
  idPerson,
} from "../src/lib/leaderboards-contrib";
import {
  archivedQualification,
  buildArchivedStatisticsBoards,
  meetsGamesQualification,
} from "../src/lib/archived-stat-qualification";
import { extractHistoricalAdvancedContribution } from "../src/lib/career-advanced";
import { extractHistoricalRecordContribution } from "../src/lib/career-records";

function eq<T>(a: T, b: T, msg: string) {
  if (JSON.stringify(a) !== JSON.stringify(b)) {
    throw new Error(`partial-match: ${msg}\n  expected ${JSON.stringify(b)}\n  got      ${JSON.stringify(a)}`);
  }
}
function truthy(v: unknown, msg: string) { if (!v) throw new Error(`partial-match: ${msg}`); }

/** Linescore with `strikes` strikes then opens, ending on `total`. */
function line(total: number, strikes: number): GameLinescore {
  const frames: FrameLinescore[] = [];
  for (let i = 0; i < 10; i++) {
    frames.push({ frameNumber: i + 1, mark: i < strikes ? "X" : "-", cumulativeScore: Math.round((total * (i + 1)) / 10) });
  }
  return summarizeGame(frames);
}

const P = { alice: "p-alice", bob: "p-bob", carl: "p-carl", dana: "p-dana", sam: "p-sam" };
const participants: HistoricalParticipantMeta[] = [
  { ref: "alice", personId: P.alice, displayName: "Alice", startingAverage: 120, handicap: 30, role: "rostered" },
  { ref: "bob", personId: P.bob, displayName: "Bob", startingAverage: 150, handicap: 20, role: "rostered" },
  { ref: "carl", personId: P.carl, displayName: "Carl", startingAverage: 110, handicap: 40, role: "rostered" },
  { ref: "dana", personId: P.dana, displayName: "Dana", startingAverage: 100, handicap: 50, role: "rostered" },
  { ref: "sam", personId: P.sam, displayName: "Sam", startingAverage: 170, handicap: 10, role: "substitute" },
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
function snapshotOf(weeksIn: Array<{ n: number; matches: HistoricalMatch[] }>): HistoricalSnapshot {
  const weeks = weeksIn.map((w) => ({
    weekNumber: w.n, date: null, published: true, completed: true, schedule: [], matches: w.matches,
  }));
  return {
    version: 1, builtAt: 0, seasonId: "season-p", seasonLabel: "2032 Summer",
    pointSystem: 7, totalWeeks: weeks.length, participants, weeks,
    standings: buildHistoricalStandings({ participants, weeks, summaryRecords: [], pointSystem: 7 }),
    participantStats: buildHistoricalParticipantStats({ participants, weeks }),
    summaryOnly: false, summaryRecords: [],
  };
}
const st = (s: HistoricalSnapshot, ref: string) => s.standings.find((r) => r.participantRef === ref);
const ps = (s: HistoricalSnapshot, ref: string) => (s.participantStats ?? []).find((r) => r.participantRef === ref);

const BOB = [150, 160, 170];
const OVERRIDE = { pointsA: 2.5, pointsB: 4, reason: "Alice left after Game 2" };

// ---------------------------------------------------------------------
// The user's scenario, in both entry modes: Alice bowls 120, 130 and is
// absent for Game 3. Saved with the existing points override.
// ---------------------------------------------------------------------
const partialScores = build({
  slotId: "gs", week: 1, schedA: "alice", schedB: "bob",
  sideA: stored("alice", "rostered", { gamesBowled: [true, true, false] }),
  sideB: stored("bob", "rostered"),
  gsA: [120, 130, null], gsB: BOB, override: OVERRIDE,
});
const partialFull = build({
  slotId: "fl", week: 1, full: true, schedA: "alice", schedB: "bob",
  sideA: stored("alice", "rostered", { gamesBowled: [true, true, false] }),
  sideB: stored("bob", "rostered"),
  gsA: [120, 130, null], gsB: BOB,
  lineA: [line(120, 2), line(130, 3), null],
  lineB: [line(150, 1), line(160, 1), line(170, 1)],
  override: OVERRIDE,
});

for (const [label, m] of [["GAME_SCORES", partialScores], ["FULL_LINESCORE", partialFull]] as const) {
  // The match itself: Game 3 is null on every array, never 0.
  eq(m.scratchGamesA, [120, 130, null], `${label}: scratch games`);
  eq(m.handicapGamesA, [150, 160, null], `${label}: handicap games`);
  eq(m.gamesBowledA, [true, true, false], `${label}: mask on snapshot match`);
  eq(m.gamesBowledB, undefined, `${label}: fully bowled side carries no mask`);
  eq([m.scratchTotalA, m.handicapTotalA], [250, 310], `${label}: totals sum only games bowled`);
  truthy(m.scratchGamesA?.[2] === null && !m.scratchGamesA.includes(0) && !m.handicapGamesA.includes(0),
    `${label}: no fake zero`);

  const snap = snapshotOf([{ n: 1, matches: [m] }]);
  for (const s of [snap, filterPublicHistoricalSnapshot(snap)]) {
    // 1 / 3. Personal stats: 2 games, 250 pins, 125.000, high game 130, no high set.
    for (const [src, r] of [["standings", st(s, "alice")!], ["participantStats", ps(s, "alice")!]] as const) {
      eq([r.games, r.scratchPinfall, r.scratchAverage, r.highGame, r.highSet], [2, 250, 125, 130, null],
        `${label}: Alice ${src}`);
    }
    // POA from the two games only: (0 + 10) / 2; no set POA.
    eq([ps(s, "alice")!.seasonPOA, ps(s, "alice")!.bestGamePOA, ps(s, "alice")!.bestSetPOA], [5, 10, null],
      `${label}: Alice POA`);
    // 8. Scheduled bowler receives exactly the override points.
    eq([st(s, "alice")!.points, st(s, "alice")!.pointsLost, st(s, "bob")!.points, st(s, "alice")!.matchesPlayed],
      [2.5, 4.5, 4, 1], `${label}: override points credit`);
    eq(st(s, "alice")!.handicapPinfall, 310, `${label}: handicap pinfall from games bowled only`);
    // Bob is a normal 3-game bowler.
    eq([st(s, "bob")!.games, st(s, "bob")!.scratchPinfall, st(s, "bob")!.highSet], [3, 480, 480], `${label}: Bob unchanged`);

    // 4. No scratch-set / hdcp-set performance, no All-Time high set.
    const perfs = buildHistoricalSeasonPerformances("season-p", s);
    const aKey = idPerson(P.alice, "Alice").key;
    const mine = perfs.filter((r) => r.identity.key === aKey);
    eq(mine.filter((r) => r.kind === "scratch-game").map((r) => r.score), [120, 130], `${label}: game performances`);
    eq(mine.filter((r) => r.kind === "hdcp-game").map((r) => r.score), [150, 160], `${label}: hdcp game performances`);
    eq(mine.filter((r) => r.kind === "scratch-set" || r.kind === "hdcp-set").length, 0, `${label}: no set performance`);
    const contrib = buildHistoricalSeasonContribs("season-p", s).find((c) => c.identity.key === aKey)!;
    eq([contrib.games, contrib.scratchPinfall, contrib.highGame, contrib.highSet], [2, 250, 130, null],
      `${label}: All-Time contribution`);

    // 5. Ratings: exactly 2 actual games; Bob's Game 3 has no opponent.
    const rg = ratingGamesFromHistoricalSnapshot(s);
    eq(rg.filter((r) => r.personRef === "alice").map((r) => r.scratchScore), [120, 130], `${label}: Alice rating games`);
    eq(rg.filter((r) => r.personRef === "bob").map((r) => r.opponentRef), ["alice", "alice", null],
      `${label}: Bob has no opponent in the unbowled game`);
    eq(computeSeasonRatings(rg).find((r) => r.personRef === "alice")?.details.actualGames, 2, `${label}: rating sample`);

    // Career: game record from 2 games, no set record; POA over 2 games.
    const rec = extractHistoricalRecordContribution({
      seasonId: "season-p", role: "rostered", participantRef: "alice", weeks: s.weeks, standings: s.standings,
    });
    eq([rec.personalGames, rec.gameW, rec.gameL, rec.gameT, rec.pointsWon], [2, 0, 2, 0, 2.5], `${label}: career record`);
    eq([rec.setW, rec.setL, rec.setT], [null, null, null], `${label}: no set record from a partial match`);
    const adv = extractHistoricalAdvancedContribution({
      seasonId: "season-p", role: "rostered", participantRef: "alice",
      weeks: s.weeks, standings: s.standings, participantStats: s.participantStats,
    });
    eq(adv.poaGames, 2, `${label}: career POA games`);
    eq(adv.advGames ?? 0, label === "FULL_LINESCORE" ? 2 : 0, `${label}: career frame games`);
  }

  // 7. Public rendering: Game 3 reads "Absent", never 0.
  eq(m.scratchGamesA!.map(formatHistoricalGame), ["120", "130", "Absent"], `${label}: public game cells`);
  truthy(!isCompleteSet(m.scratchGamesA), `${label}: not a complete set`);
  // A correctly built partial match passes through the read guard untouched.
  truthy(normalizeHistoricalMatchIdentity(m) === m, `${label}: read guard is a no-op`);
}

// 2. FULL_LINESCORE: frame stats from Games 1–2 only (2 + 3 strikes).
{
  eq(partialFull.linescoreA?.map((g) => g?.scratchTotal ?? null), [120, 130, null], "linescore has no Game 3");
  const snap = snapshotOf([{ n: 1, matches: [partialFull] }]);
  for (const adv of [st(snap, "alice")!.advanced!, ps(snap, "alice")!.advanced!]) {
    eq([adv.games, adv.framesRolled, adv.strikes, adv.opens], [2, 20, 5, 15], "advanced stats from 2 games");
  }
  eq(ps(snap, "bob")!.advanced!.games, 3, "Bob advanced unaffected");
  // GAME_SCORES partial has no frame stats at all.
  eq(ps(snapshotOf([{ n: 1, matches: [partialScores] }]), "alice")!.advanced, null, "game-scores: no advanced");
}

// Automatic scoring: only games both sides bowled are awarded; no set point.
{
  const o = computeHistoricalMatch({
    pointSystem: 7,
    sideA: { gameScores: [120, 130, null], handicap: 30, participation: { status: "rostered" } },
    sideB: { gameScores: [150, 160, 170], handicap: 20, participation: { status: "rostered" } },
  });
  eq([o.a.gameAwards, o.b.gameAwards], [[0, 0, 0], [2, 2, 0]], "no award for the unbowled game");
  eq([o.a.setPoint, o.b.setPoint, o.finalPointsA, o.finalPointsB], [0, 0, 0, 4], "no set point for an incomplete set");
  eq(o.a.gameScoresScratch, [120, 130, null], "outcome keeps null");
}

// 6. Archived 2/3 qualification counts exactly the 2 games.
{
  // Week 1: Alice partial (2 games). Week 2: Alice full (3 games) → 5 games.
  const wk2 = build({
    slotId: "w2", week: 2, schedA: "alice", schedB: "carl",
    sideA: stored("alice", "rostered"), sideB: stored("carl", "rostered"),
    gsA: [125, 125, 125], gsB: [100, 110, 120],
  });
  const snap = snapshotOf([{ n: 1, matches: [partialScores] }, { n: 2, matches: [wk2] }]);
  const q = archivedQualification(snap);
  eq([q.throughWeek, q.minGames], [2, 4], "qualification threshold");
  eq(st(snap, "alice")!.games, 5, "Alice has 5 games, not 6");
  truthy(meetsGamesQualification(st(snap, "alice")!.games, q), "5 games qualifies at minimum 4");
  truthy(buildArchivedStatisticsBoards(snap).average.some((r) => r.participantRef === "alice"), "Alice on Average board");
  // With only the partial week she has 2 games against a minimum of 2.
  const one = snapshotOf([{ n: 1, matches: [partialScores] }]);
  eq([archivedQualification(one).minGames, st(one, "alice")!.games], [2, 2], "week-1 qualification uses 2 games");
  // A bowler whose ONLY games are one partial 1-game match fails a minimum of 2.
  const oneGame = build({
    slotId: "og", week: 1, schedA: "carl", schedB: "dana",
    sideA: stored("carl", "rostered", { gamesBowled: [true, false, false] }), sideB: stored("dana", "rostered"),
    gsA: [111, null, null], gsB: [90, 95, 100], override: { pointsA: 1, pointsB: 6 },
  });
  const s1 = snapshotOf([{ n: 1, matches: [oneGame] }]);
  // 17. One-game partial: exactly 1 personal game.
  eq([st(s1, "carl")!.games, st(s1, "carl")!.scratchPinfall, st(s1, "carl")!.highGame, st(s1, "carl")!.highSet, st(s1, "carl")!.points],
    [1, 111, 111, null, 1], "1-game partial counts one game");
  truthy(!buildArchivedStatisticsBoards(s1).average.some((r) => r.participantRef === "carl"), "1 game < minimum 2");
  eq(ratingGamesFromHistoricalSnapshot(s1).filter((r) => r.personRef === "carl").length, 1, "1 rating game");
}

// ---------------------------------------------------------------------
// Save validation (the pure rule the server save calls).
// ---------------------------------------------------------------------
const sideIn = (name: string, over: Partial<PartialSideInput> = {}): PartialSideInput => ({
  name, status: "rostered", gameScores: [150, 160, 170], ...over,
});
const alicePartial = sideIn("Alice", { gamesBowled: [true, true, false], gameScores: [120, 130, null] });
{
  // 8. Partial + override saves.
  eq(validatePartialMatch({ detailMode: "game_scores", sideA: alicePartial, sideB: sideIn("Bob"), hasOverride: true }),
    null, "partial with override is valid");
  // 9. Partial without override is rejected with the clear message.
  eq(validatePartialMatch({ detailMode: "game_scores", sideA: alicePartial, sideB: sideIn("Bob"), hasOverride: false }),
    PARTIAL_OVERRIDE_REQUIRED_MESSAGE, "partial without override");
  eq(PARTIAL_OVERRIDE_REQUIRED_MESSAGE, "This match has an unbowled game. Enter a points override before saving.",
    "override message text");
  // 13. Normal 3-game match needs no override.
  eq(validatePartialMatch({ detailMode: "game_scores", sideA: sideIn("Alice"), sideB: sideIn("Bob"), hasOverride: false }),
    null, "normal match valid without override");
  // Bowled game needs a score; Not Bowled game must have none.
  truthy(validatePartialMatch({ detailMode: "game_scores",
    sideA: sideIn("Alice", { gamesBowled: [true, true, false], gameScores: [120, null, null] }),
    sideB: sideIn("Bob"), hasOverride: true })?.includes("Game 2 is marked Bowled and needs a score"), "bowled needs score");
  truthy(validatePartialMatch({ detailMode: "game_scores",
    sideA: sideIn("Alice", { gamesBowled: [true, true, false], gameScores: [120, 130, 140] }),
    sideB: sideIn("Bob"), hasOverride: true })?.includes("Game 3 is marked Not Bowled and must not have a score"),
    "not-bowled must not carry a score");
  truthy(validatePartialMatch({ detailMode: "full_linescore",
    sideA: { ...alicePartial, linescore: [line(120, 0), line(130, 0), line(140, 0)] },
    sideB: sideIn("Bob", { linescore: [line(150, 0), line(160, 0), line(170, 0)] }), hasOverride: true })
    ?.includes("Game 3 is marked Not Bowled and must not have a frame linescore"), "not-bowled must not carry frames");
  truthy(validatePartialMatch({ detailMode: "full_linescore",
    sideA: { ...alicePartial, linescore: [line(120, 0), null, null] },
    sideB: sideIn("Bob", { linescore: [line(150, 0), line(160, 0), line(170, 0)] }), hasOverride: true })
    ?.includes("Game 2 is marked Bowled and needs a frame linescore"), "bowled needs frames");
  // 17. One game bowled is allowed (with override).
  eq(validatePartialMatch({ detailMode: "game_scores",
    sideA: sideIn("Carl", { gamesBowled: [true, false, false], gameScores: [111, null, null] }),
    sideB: sideIn("Bob"), hasOverride: true }), null, "1-game partial valid");
  eq(validatePartialMatch({ detailMode: "game_scores",
    sideA: sideIn("Carl", { gamesBowled: [true, false, false], gameScores: [111, null, null] }),
    sideB: sideIn("Bob"), hasOverride: false }), PARTIAL_OVERRIDE_REQUIRED_MESSAGE, "1-game partial needs override");
  // 18. All three not bowled → use whole-match Absent.
  const none = validatePartialMatch({ detailMode: "game_scores",
    sideA: sideIn("Alice", { gamesBowled: [false, false, false], gameScores: [null, null, null] }),
    sideB: sideIn("Bob"), hasOverride: true });
  truthy(none?.includes("all three games are marked Not Bowled") && none.includes("Absent"), "all-not-bowled routed to Absent");
  // Whole-match Absent and per-game toggles are mutually exclusive.
  truthy(validatePartialMatch({ detailMode: "game_scores",
    sideA: sideIn("Alice", { status: "absent", gamesBowled: [true, false, true], gameScores: null }),
    sideB: sideIn("Bob"), hasOverride: true })?.includes("whole-match Absent"), "absent + mask rejected");
  // 11. Whole-match absent (no mask) is not a partial match.
  eq(validatePartialMatch({ detailMode: "game_scores",
    sideA: sideIn("Alice", { status: "absent", gameScores: null }), sideB: sideIn("Bob"), hasOverride: false }),
    null, "whole-match absent untouched by partial rule");
}

// 10. Existing override validation is still in the save path, ahead of the
//     partial rule (source check, as in historical-override-semantics).
{
  const src = readFileSync(resolve(__dirname, "../src/lib/historical-repo.functions.ts"), "utf8");
  const between = src.indexOf("Override points ${label} must be between 0 and ${ps}");
  const half = src.indexOf("must be in 0.5 increments");
  const partial = src.indexOf("validatePartialMatch({");
  truthy(between > 0 && half > between && partial > half, "override range + 0.5 checks precede the partial rule");
  truthy(src.includes("if (partialError) throw new Error(partialError);"), "save rejects on partial rule failure");
  truthy(src.includes("Absent side without three absent scores requires an explicit points override."),
    "absent-without-scores override rule kept");
}

// Server linescore canonicalisation with a mask.
{
  const MARKS = ["-", "-", "/", "/", "X", "-", "X", "-", "-", "-"];
  const TOTALS = [10, 20, 39, 59, 77, 87, 106, 115, 125, 135];
  const g = buildGameFromInput({ marks: MARKS, cumulatives: TOTALS }).game!;
  truthy(g && g.scratchTotal === 135, "fixture game valid");
  const canon = canonicalizeSideLinescore([g, g, null], [135, 135, null], "Alice", [true, true, false]);
  eq(canon.map((x) => x?.scratchTotal ?? null), [135, 135, null], "canonical partial linescore");
  let threw = "";
  try { canonicalizeSideLinescore([g, g, g], [135, 135, null], "Alice", [true, true, false]); }
  catch (e) { threw = (e as Error).message; }
  truthy(threw.includes("marked Not Bowled"), "server rejects frames on a not-bowled game");
  // 13. No mask → all three required, exactly as before.
  eq(canonicalizeSideLinescore([g, g, g], [135, 135, 135], "Alice").length, 3, "normal canonicalisation unchanged");

  // 15 (editor). A populated Game 3 marked Not Bowled never reaches the payload.
  const typed = { marks: MARKS, cumulatives: TOTALS.map(String) };
  const sub = buildLinescoreSubmission("Alice", [typed, typed, typed], [true, true, false]);
  truthy(sub.ok, "linescore submission ok");
  if (sub.ok) {
    eq([sub.gameScores, sub.linescore?.[2] ?? null, sub.gamesBowled], [[135, 135, null], null, [true, true, false]],
      "stale Game 3 frames dropped from payload");
  }
  const subScores = buildGameScoresSubmission("Alice", ["120", "130", "140"], [true, true, false]);
  truthy(subScores.ok, "game-scores submission ok");
  if (subScores.ok) eq([subScores.gameScores, subScores.gamesBowled], [[120, 130, null], [true, true, false]],
    "stale Game 3 score dropped from payload");
  // Fully bowled side sends no mask (payload identical to pre-2.0.15).
  const full = buildGameScoresSubmission("Alice", ["120", "130", "140"], [true, true, true]);
  truthy(full.ok && full.gamesBowled === null, "no mask for a full match");
  truthy(!buildGameScoresSubmission("Alice", ["120", "", "140"], [true, true, true]).ok, "bowled game still needs its score");
  truthy(!buildGameScoresSubmission("Alice", ["", "", ""], [false, false, false]).ok, "all not bowled rejected in editor");

  // 16. Paste Linescore cannot populate a not-bowled game.
  const empty = { marks: Array(10).fill("") as string[], cumulatives: Array(10).fill("") as string[] };
  const text = MARKS.join("\t") + "\n" + TOTALS.join("\t");
  const blocked = applyLinescorePasteToGame(false, empty, text);
  truthy(!blocked.ok && blocked.state === empty, "paste blocked on not-bowled game");
  if (!blocked.ok) eq(blocked.error, NOT_BOWLED_PASTE_MESSAGE, "paste blocked message");
  const pasted = applyLinescorePasteToGame(true, empty, text);
  truthy(pasted.ok && pasted.state.cumulatives[9] === "135", "paste works on a bowled game");
}

// 15 (stored data). A stale score / linescore left behind a Not Bowled mask
//    cannot leak into any personal stat.
{
  const stale = build({
    slotId: "stale", week: 1, full: true, schedA: "alice", schedB: "bob",
    sideA: stored("alice", "rostered", { gamesBowled: [true, true, false] }), sideB: stored("bob", "rostered"),
    gsA: [120, 130, 299], gsB: BOB,
    lineA: [line(120, 2), line(130, 3), line(299, 9)],
    lineB: [line(150, 1), line(160, 1), line(170, 1)], override: OVERRIDE,
  });
  eq([stale.scratchGamesA, stale.scratchTotalA, stale.linescoreA?.[2] ?? null], [[120, 130, null], 250, null],
    "stale stored Game 3 masked at rebuild");
  const s = snapshotOf([{ n: 1, matches: [stale] }]);
  eq([ps(s, "alice")!.games, ps(s, "alice")!.highGame, ps(s, "alice")!.advanced?.strikes], [2, 130, 5], "no leak into stats");

  // Same for an already-built snapshot match that carries a mask but stale values.
  const dirty: HistoricalMatch = {
    ...partialFull, scratchGamesA: [120, 130, 299], handicapGamesA: [150, 160, 329],
    linescoreA: [line(120, 2), line(130, 3), line(299, 9)], scratchTotalA: 549, handicapTotalA: 639,
  };
  const pub = filterPublicHistoricalSnapshot(snapshotOf([{ n: 1, matches: [dirty] }]));
  const fixed = pub.weeks[0]!.matches[0]!;
  eq([fixed.scratchGamesA, fixed.scratchTotalA, fixed.handicapTotalA, fixed.linescoreA?.[2] ?? null],
    [[120, 130, null], 250, 310, null], "read guard repairs a stale masked match");
  eq([ps(pub, "alice")!.games, ps(pub, "alice")!.scratchPinfall, ps(pub, "alice")!.highGame, ps(pub, "alice")!.highSet],
    [2, 250, 130, null], "read guard: no leak");
}

// 14 / 13. Legacy rows and snapshots with NO mask mean all three games bowled.
{
  eq(resolveGamesBowled(undefined), [true, true, true], "missing mask");
  eq(resolveGamesBowled(null), [true, true, true], "null mask");
  eq(resolveGamesBowled("x"), [true, true, true], "malformed mask");
  const legacy = build({
    slotId: "leg", week: 1, schedA: "alice", schedB: "bob",
    sideA: stored("alice", "rostered"), sideB: stored("bob", "rostered"),
    gsA: [120, 130, 140], gsB: BOB,
  });
  eq([legacy.scratchGamesA, legacy.gamesBowledA, legacy.scratchTotalA, legacy.handicapGamesA],
    [[120, 130, 140], undefined, 390, [150, 160, 170]], "legacy row: 3 games, no mask");
  // 7-point: Bob wins all three games (170/180/190 vs 150/160/170) and the set.
  eq([legacy.finalPointsA, legacy.finalPointsB, legacy.setPointB, legacy.overrideEnabled], [0, 7, 1, false],
    "normal 3-game scoring unchanged");
  const s = snapshotOf([{ n: 1, matches: [legacy] }]);
  eq([st(s, "alice")!.games, st(s, "alice")!.scratchPinfall, st(s, "alice")!.highGame, st(s, "alice")!.highSet,
      ps(s, "alice")!.bestSetPOA], [3, 390, 140, 390, 30], "normal 3-game stats unchanged");
  const perfs = buildHistoricalSeasonPerformances("season-p", s).filter((r) => r.identity.key === idPerson(P.alice, "Alice").key);
  eq(perfs.filter((r) => r.kind === "scratch-set").map((r) => r.score), [390], "normal match still yields a set performance");
  eq(perfs.filter((r) => r.kind === "hdcp-set").map((r) => r.score), [480], "normal match still yields a hdcp set");
  truthy(normalizeHistoricalMatchIdentity(legacy) === legacy, "legacy match untouched by read guard");
  eq(aggregateAcrossModes({ perMatch: [{ mode: "game_scores", scratchGames: [120, 130, 140] }] }).highSet, 390,
    "cross-mode aggregate unchanged for full sets");
  eq(aggregateAcrossModes({ perMatch: [{ mode: "game_scores", scratchGames: [120, 130, null] }] }),
    { games: 2, scratchPinfall: 250, average: 125, highGame: 130, highSet: null, advancedAvailable: false },
    "cross-mode aggregate for a partial match");
}

// 11. Whole-match absent, with and without scores — unchanged.
{
  const withScores = build({
    slotId: "abs1", week: 1, schedA: "dana", schedB: "bob",
    sideA: stored("dana", "absent", { absentScores: [100, 100, 100] }), sideB: stored("bob", "rostered"),
    gsA: [100, 100, 100], gsB: BOB,
  });
  eq([withScores.absentA, withScores.hasGameDataA, withScores.scratchGamesA, withScores.handicapTotalA, withScores.gamesBowledA],
    [true, true, null, 450, undefined], "absent-with-scores match shape");
  eq([withScores.finalPointsA, withScores.finalPointsB], [0, 7], "absent-with-scores still scored automatically");
  const without = build({
    slotId: "abs2", week: 1, schedA: "dana", schedB: "bob",
    sideA: stored("dana", "absent", { absentScores: null, gamesBowled: [true, false, true] }), sideB: stored("bob", "rostered"),
    gsA: null, gsB: BOB, override: { pointsA: 0, pointsB: 7 },
  });
  eq([without.absentA, without.hasGameDataA, without.scratchGamesA, without.handicapGamesA, without.gamesBowledA, without.finalPointsB],
    [true, false, null, [0, 0, 0], undefined, 7], "absent-without-scores match shape (mask ignored)");
  const s = snapshotOf([{ n: 1, matches: [withScores] }]);
  eq([st(s, "dana")!.games, st(s, "dana")!.handicapPinfall, st(s, "dana")!.points, ps(s, "dana")!.games],
    [null, 450, 0, null], "absent bowler: credit only, no personal games");
}

// 12. Substitute flow unchanged, and a substitute may also bowl a partial match.
{
  const sub = build({
    slotId: "sub", week: 1, schedA: "alice", schedB: "bob",
    sideA: stored("sam", "substitute"), sideB: stored("bob", "rostered"),
    gsA: [180, 190, 200], gsB: BOB,
  });
  const s = snapshotOf([{ n: 1, matches: [sub] }]);
  eq([st(s, "alice")!.points, st(s, "alice")!.games, st(s, "alice")!.handicapPinfall], [7, null, 600],
    "scheduled bowler keeps credit, no personal games");
  eq([ps(s, "sam")!.games, ps(s, "sam")!.scratchPinfall, ps(s, "sam")!.highSet, ps(s, "alice")!.games],
    [3, 570, 570, null], "substitute owns the personal stats");

  const subPartial = build({
    slotId: "subp", week: 1, schedA: "alice", schedB: "bob",
    sideA: stored("sam", "substitute", { gamesBowled: [true, true, false] }), sideB: stored("bob", "rostered"),
    gsA: [180, 190, null], gsB: BOB, override: { pointsA: 4, pointsB: 2 },
  });
  const sp = snapshotOf([{ n: 1, matches: [subPartial] }]);
  eq([ps(sp, "sam")!.games, ps(sp, "sam")!.scratchPinfall, ps(sp, "sam")!.highSet], [2, 370, null], "partial substitute");
  eq([st(sp, "alice")!.points, st(sp, "alice")!.games], [4, null], "override points stay with the scheduled bowler");
}

// eslint-disable-next-line no-console
console.log("historical partial-match participation OK");
