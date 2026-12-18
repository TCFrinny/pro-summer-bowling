/**
 * v2.0.17 — two-workbook historical season bulk importer.
 *
 * Pure pipeline under test:
 *   grids → parseMatchupRows / parseLinescoreRecords
 *         → buildImportDrafts (resolve names, group games, join linescores)
 *         → draftsToPayload → planHistoricalImport (NEW / SAME / CONFLICT)
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import * as XLSX from "xlsx";
import {
  detectLinescoreColumns, detectMatchupColumns, extractLinescoreBlock, parseLinescoreRecords,
  parseMatchupRows, withManualColumns, MATCHUP_REQUIRED, type Cell, type Grid, type LinescoreRecord,
} from "../src/lib/historical-import-parse";
import {
  buildImportDrafts, draftsToPayload, importBlockingErrors, nameKey, resolveImportName,
  type ImportBuildInput, type ImportBuildResult,
} from "../src/lib/historical-import-build";
import {
  DEFAULT_IMPORT_OPTIONS, buildImportResultRow, planHistoricalImport, resultSignature,
  type ImportExistingState, type ImportParticipant, type ImportPayloadMatch, type ImportPayloadOptions,
} from "../src/lib/historical-import-plan";
import { readWorkbookGrids } from "../src/lib/historical-import-xlsx";
import { computeHistoricalMatch } from "../src/lib/historical-scoring";
import { PARTIAL_OVERRIDE_REQUIRED_MESSAGE } from "../src/lib/historical-partial";
import { buildGameFromInput } from "../src/lib/frame-input";

function assert(c: boolean, m: string): void {
  if (!c) throw new Error("historical-bulk-import: " + m);
}
function eq(a: unknown, b: unknown, m: string): void {
  const x = JSON.stringify(a), y = JSON.stringify(b);
  if (x !== y) throw new Error(`historical-bulk-import: ${m}\n  got      ${x}\n  expected ${y}`);
}

// ------------------------------------------------------------------ fixtures

const part = (ref: string, role: "rostered" | "substitute", name: string, handicap: number, extra: Partial<ImportParticipant> = {}): ImportParticipant =>
  ({ ref, role, name, bowlerNumber: null, handicap, entryAverage: 100, aliases: [], ...extra });
const PARTICIPANTS: ImportParticipant[] = [
  part("alice", "rostered", "Alice Smith", 30),
  part("bob", "rostered", "Bob Jones", 20),
  part("carl", "rostered", "Carl Diaz", 40),
  part("dana", "rostered", "Dana Wu", 10),
  part("shawn", "rostered", "Shawn Steger", 25, { aliases: ["S. Steger"] }),
  part("erin", "rostered", "Erin Park", 35),
  part("mike", "substitute", "Mike Clay", 15),
  part("sam", "substitute", "Sam Reed", 5),
];
const LANES = ["1-2", "3-4", "5-6", "9-10", "11-12"].map((label) => ({ label, matchupCapacity: 1, active: true }));
const EMPTY_STATE: ImportExistingState = {
  pointSystem: 7, participants: PARTICIPANTS, lanePairs: LANES, weeks: [], slots: [], results: [],
};

const HEADER = ["Week", "Lanes", "Game", "Bowler 1", "Sub?", "Sub For", "B1 Score", "B1 Total",
  "Bowler 2", "Sub?2", "Sub For 2", "B2 Score", "B2 Total", "B1 Result", "B2 Result"];

/** [week, lanes, game, b1, sub, subFor, score, total, b2, sub2, subFor2, score2, total2, r1, r2] */
type Row = Cell[];
const game = (week: number, lanes: string, g: number, b1: string, s1: Cell, b2: string, s2: Cell, o: {
  sub1?: string; sub2?: string; t1?: Cell; t2?: Cell; r1?: string; r2?: string } = {}): Row =>
  [week, lanes, g, b1, o.sub1 ? "Y" : "", o.sub1 ?? "", s1, o.t1 ?? null, b2, o.sub2 ? "Y" : "", o.sub2 ?? "", s2, o.t2 ?? null, o.r1 ?? "", o.r2 ?? ""];
const match = (week: number, lanes: string, b1: string, s1: Cell[], b2: string, s2: Cell[], o: Parameters<typeof game>[7] = {}): Row[] =>
  [1, 2, 3].map((g) => game(week, lanes, g, b1, s1[g - 1], b2, s2[g - 1], o));

function rowsOf(body: Row[], header: Cell[] = HEADER) {
  const grid: Grid = [header, ...body];
  const det = detectMatchupColumns(grid);
  assert(det.confident, "fixture header must be detected");
  return parseMatchupRows(grid, det.headerRow, det.map);
}

/** A valid all-open game for any score up to 100. */
function openFrames(score: number) {
  const cumulatives = Array.from({ length: 10 }, (_, i) => Math.round((score * (i + 1)) / 10));
  const marks = Array.from({ length: 10 }, () => "-");
  assert(!!buildGameFromInput({ marks, cumulatives }).game, `fixture game ${score} must be valid`);
  return { marks, cumulatives };
}
const LINE_HEADER = ["Bowler", "Week", "Game", "1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "Total"];
/** Two-row block: marks row, then cumulative row underneath. */
function lineBlock(bowler: string, week: number, g: number, score: number): Cell[][] {
  const f = openFrames(score);
  return [[bowler, week, g, ...f.marks, score], [null, null, null, ...f.cumulatives, null]];
}
function linesOf(blocks: Cell[][][], header: Cell[] = LINE_HEADER) {
  const grid: Grid = [header, ...blocks.flat()];
  const det = detectLinescoreColumns(grid);
  assert(det.confident, "linescore header must be detected");
  return parseLinescoreRecords(grid, det.headerRow, det.map);
}
function linesForMatch(week: number, a: string, sa: number[], b: string, sb: number[]): Cell[][][] {
  return [1, 2, 3].flatMap((g) => [lineBlock(a, week, g, sa[g - 1] ?? 0), lineBlock(b, week, g, sb[g - 1] ?? 0)]);
}

function build(over: Partial<ImportBuildInput> & Pick<ImportBuildInput, "rows">): ImportBuildResult {
  return buildImportDrafts({
    pointSystem: 7, participants: PARTICIPANTS, lanePairs: LANES, linescores: null, nameMap: {},
    requireLinescores: false, notBowledConfirmed: {}, overrides: {}, ...over,
  });
}
const OPTS: ImportPayloadOptions = DEFAULT_IMPORT_OPTIONS;
const plan = (state: ImportExistingState, payload: ImportPayloadMatch[], o: Partial<ImportPayloadOptions> = {}) =>
  planHistoricalImport(state, payload, { ...OPTS, ...o });

const A = [90, 95, 100], B = [80, 85, 99];
const NORMAL = match(1, "1-2", "Alice Smith", A, "Bob Jones", B);
const NORMAL_LINES = linesOf(linesForMatch(1, "Alice Smith", A, "Bob Jones", B)).records;

// 1. Header auto-detection with the workbook's own column names.
{
  const det = detectMatchupColumns([HEADER]);
  assert(det.confident && det.missing.length === 0 && det.ambiguous.length === 0, "shown headers detected");
  eq(det.map, { week: 0, lanes: 1, game: 2, bowler1: 3, sub1: 4, subFor1: 5, score1: 6, total1: 7,
    bowler2: 8, sub2: 9, subFor2: 10, score2: 11, total2: 12, result1: 13, result2: 14 }, "shown header map");
}

// 2. Spacing / case / punctuation variants; unknown headers are NOT guessed.
{
  const variant = ["  WEEK # ", "Lane Pair", "game #", "Bowler1", "sub", "SubFor", "Bowler 1 Score", "bowler 1 total",
    "B2", "Sub 2?", "sub-for-2", "B2  score", "B2_Total", "b1 result", "B2 Result"];
  const det = detectMatchupColumns([["Pro Summer Singles 2019"], [], variant]);
  assert(det.confident && det.headerRow === 2, "variant headers detected below a title row");
  eq(det.map, detectMatchupColumns([HEADER]).map, "variant header map equals the standard map");
  // "Sub?" twice with no number: first is side 1, second is side 2.
  const twice = detectMatchupColumns([["Week", "Lanes", "Game", "Bowler 1", "Sub?", "Sub For", "B1 Score", "Bowler 2", "Sub?", "Sub For", "B2 Score"]]);
  eq([twice.map.sub1, twice.map.sub2, twice.map.subFor1, twice.map.subFor2], [4, 8, 5, 9], "unnumbered Sub? assigned by position");
  const unknown = detectMatchupColumns([["Col A", "Col B", "Col C", "Col D"]]);
  assert(!unknown.confident && unknown.missing.length === MATCHUP_REQUIRED.length, "unknown headers need manual mapping");
  const mapped = withManualColumns(unknown, MATCHUP_REQUIRED, { week: 0, lanes: 1, game: 2, bowler1: 3, score1: 4, bowler2: 5, score2: 6 });
  assert(mapped.confident, "manual mapping completes the detection");
  const dup = detectMatchupColumns([["Week", "Week", "Lanes", "Game", "Bowler 1", "B1 Score", "Bowler 2", "B2 Score"]]);
  assert(!dup.confident && dup.ambiguous.includes("week"), "a field matched by two columns is not guessed");
}

// 3. Games 1–3 group into one match.
{
  const b = build({ rows: rowsOf(NORMAL).rows });
  assert(b.matches.length === 1 && b.stats.gameRows === 3, "three game rows → one match");
  const m = b.matches[0]!;
  eq([m.weekNumber, m.lanePair, m.sideA.scheduledRef, m.sideB.scheduledRef], [1, "1-2", "alice", "bob"], "grouped match identity");
  eq([m.sideA.scores, m.sideB.scores], [A, B], "grouped scores per side");
  // Side order flipped on one row still lands in the same match.
  const flipped = [NORMAL[0]!, game(1, "1-2", 2, "Bob Jones", 85, "Alice Smith", 95), NORMAL[2]!];
  const f = build({ rows: rowsOf(flipped).rows });
  eq([f.matches.length, f.matches[0]!.sideA.scores, f.matches[0]!.sideB.scores], [1, A, B], "flipped row re-oriented");
}

// 4 + 5. Sub? = Y with Sub For → scheduled vs actual, on either side.
{
  const b1 = build({ rows: rowsOf(match(6, "3-4", "Mike Clay", A, "Bob Jones", B, { sub1: "Shawn Steger" })).rows });
  const m1 = b1.matches[0]!;
  eq([m1.sideA.scheduledRef, m1.sideA.actualRef, m1.sideA.isSub, m1.sideA.status], ["shawn", "mike", true, "substitute"], "side 1 substitute");
  eq([m1.sideB.scheduledRef, m1.sideB.actualRef, m1.sideB.isSub], ["bob", "bob", false], "side 2 unaffected");
  const b2 = build({ rows: rowsOf(match(6, "3-4", "Bob Jones", B, "Mike Clay", A, { sub2: "Shawn Steger" })).rows });
  const m2 = b2.matches[0]!;
  eq([m2.sideB.scheduledRef, m2.sideB.actualRef, m2.sideB.isSub, m2.sideB.status], ["shawn", "mike", true, "substitute"], "side 2 substitute");
  eq(b2.stats.subAppearances, 1, "sub appearances counted per match side");
  const p = draftsToPayload(b2.matches, {})[0]!;
  eq([p.bowlerBRef, p.result!.sideB.status, p.result!.sideB.actualRef], ["shawn", "substitute", "mike"], "payload keeps scheduled slot + actual sub");
  // A substitute must be a registered substitute; a rostered name is not accepted.
  const wrong = build({ rows: rowsOf(match(6, "3-4", "Carl Diaz", A, "Bob Jones", B, { sub1: "Shawn Steger" })).rows });
  assert(wrong.unresolved.some((u) => u.role === "substitute" && u.name === "Carl Diaz"), "rostered bowler is not a substitute");
}

// 6. Exact normalized name; alias; no fuzzy matching.
{
  const r = resolveImportName(PARTICIPANTS, "rostered", "  alice   SMITH ", "", {});
  eq(r, { status: "resolved", refs: ["alice"], via: "name" }, "normalized exact name");
  eq(resolveImportName(PARTICIPANTS, "rostered", "s. steger", "", {}), { status: "resolved", refs: ["shawn"], via: "alias" }, "saved alias");
  eq(resolveImportName(PARTICIPANTS, "rostered", "Alice Smyth", "", {}), { status: "unresolved", reason: "not_found" }, "near miss is not matched");
  eq(resolveImportName(PARTICIPANTS, "rostered", "Mike Clay", "", {}), { status: "unresolved", reason: "not_found" }, "role is respected");
}

// 7. An unresolved name blocks the import until the admin maps it.
{
  const rows = rowsOf(match(1, "1-2", "Allie Smith", A, "Bob Jones", B)).rows;
  const b = build({ rows });
  eq(b.unresolved.map((u) => [u.role, u.name, u.reason, u.occurrences]), [["rostered", "Allie Smith", "not_found", 3]], "unresolved once per unique name");
  assert(importBlockingErrors(b).some((i) => i.code === "unresolved_name"), "unresolved name blocks");
  assert(draftsToPayload(b.matches, {}).length === 0, "unresolved match is not in the payload");
  const mapped = build({ rows, nameMap: { [nameKey("rostered", "Allie Smith")]: "alice" } });
  assert(mapped.unresolved.length === 0 && importBlockingErrors(mapped).length === 0, "mapping applies to every occurrence");
  eq(mapped.matches[0]!.sideA.scheduledRef, "alice", "mapped participant used");
}

// 8. Two participants with the same normalized name → ambiguous, blocked.
{
  const twins = [...PARTICIPANTS, part("pat1", "rostered", "Pat Lee", 10, { bowlerNumber: "7" }), part("pat2", "rostered", "pat  lee", 12, { bowlerNumber: "8" })];
  const rows = rowsOf(match(1, "1-2", "Pat Lee", A, "Bob Jones", B)).rows;
  const b = build({ rows, participants: twins });
  eq(b.unresolved.map((u) => u.reason), ["ambiguous"], "duplicate normalized name is ambiguous");
  assert(importBlockingErrors(b).length > 0, "ambiguous name blocks");
  eq(resolveImportName(twins, "rostered", "Pat Lee", "8", {}), { status: "resolved", refs: ["pat2"], via: "number" }, "bowler number disambiguates");
  const picked = build({ rows, participants: twins, nameMap: { [nameKey("rostered", "Pat Lee")]: "pat1" } });
  eq(picked.matches[0]!.sideA.scheduledRef, "pat1", "admin mapping resolves the ambiguity");
}

// 9. Two-row linescore block → 10 marks + 10 cumulative values.
const MARKS = ["-", "-", "/", "/", "X", "-", "X", "-", "-", "-"];
const TOTALS = [10, 20, 39, 59, 77, 87, 106, 115, 125, 135];
{
  const r = linesOf([[["Alice Smith", 1, 1, ...MARKS, 135], [null, null, null, ...TOTALS, null]]]);
  eq(r.issues, [], "no linescore issues");
  eq(r.records.map((x) => [x.bowler, x.week, x.game, x.total, x.error]), [["Alice Smith", 1, 1, 135, null]], "record identity");
  eq(r.records[0]!.frames, { marks: MARKS, cumulatives: TOTALS }, "10 marks + 10 cumulative totals");
  // Marks followed by cumulative totals on ONE row (the paste-importer block).
  const oneRow = linesOf([[["Alice Smith", 1, 1, ...MARKS, ...TOTALS, 135]]],
    ["Bowler", "Week", "Game", ...Array.from({ length: 20 }, (_, i) => `c${i}`), "Total"]);
  eq(oneRow.records[0]!.frames, { marks: MARKS, cumulatives: TOTALS }, "single-row marks + cumulatives");
}

// 10. Lowercase x is normalized.
{
  const lower = MARKS.map((m) => m.toLowerCase());
  lower[9] = "-";
  const tenth = [...MARKS.slice(0, 9).map((m) => m.toLowerCase()), "xx"];
  const r = linesOf([[["Alice Smith", 1, 1, ...lower, 135], [null, null, null, ...TOTALS, null]]]);
  eq(r.records[0]!.frames!.marks, MARKS, "lowercase x → X");
  const t = extractLinescoreBlock([[...tenth], [10, 20, 39, 59, 77, 87, 106, 115, 125, 145]], new Set(), null);
  assert(t.ok && t.marks[9] === "XX" && t.marks[4] === "X", "lowercase 10th frame normalized");
}

// 11. Cumulative block chosen over the per-frame value block.
{
  const perFrame = [10, 10, 19, 20, 18, 10, 19, 9, 10, 10];
  const header = ["Bowler", "Week", "Game", ...Array.from({ length: 10 }, (_, i) => `F${i + 1}`), "Total", "", ...Array.from({ length: 10 }, (_, i) => `${i + 1}`)];
  const top = ["Alice Smith", 1, 1, ...MARKS, 135, null, ...MARKS];
  const bottom = [null, null, null, ...perFrame, null, null, ...TOTALS];
  const r = linesOf([[top, bottom]], header);
  eq(r.records[0]!.frames, { marks: MARKS, cumulatives: TOTALS }, "cumulative block, not per-frame values");
  // Two different valid cumulative readings and no Total → rejected, never guessed.
  const other = [10, 20, 38, 58, 76, 86, 105, 114, 124, 134];
  const amb = extractLinescoreBlock([[...MARKS, null, ...MARKS], [...TOTALS, null, ...other]], new Set(), null);
  assert(!amb.ok && amb.error.includes("more than one"), "two equally valid blocks are an error");
  const withTotal = extractLinescoreBlock([[...MARKS, null, ...MARKS], [...TOTALS, null, ...other]], new Set(), 134);
  assert(withTotal.ok && withTotal.cumulatives[9] === 134, "Total picks the matching block");
}

// 12. Final cumulative must equal Total when a Total exists.
{
  const r = linesOf([[["Alice Smith", 1, 1, ...MARKS, 141], [null, null, null, ...TOTALS, null]]]);
  assert(r.records[0]!.frames === null, "no frames when Total disagrees");
  assert(r.records[0]!.error === "final cumulative 135 does not match Total 141.", "Total mismatch message: " + r.records[0]!.error);
  const bad = linesOf([[["Alice Smith", 1, 2, "-", "-", "7", "/", "X", "-", "X", "-", "-", "-", 135], [null, null, null, ...TOTALS, null]]]);
  assert(bad.records[0]!.frames === null && !!bad.records[0]!.error, "invalid mark is an error, not a guess");
}

// 13. Matchup score vs linescore final cumulative mismatch.
{
  const lines = linesOf(linesForMatch(1, "Alice Smith", [91, 95, 100], "Bob Jones", B)).records;
  const b = build({ rows: rowsOf(NORMAL).rows, linescores: lines, requireLinescores: true });
  const m = b.matches[0]!;
  eq(m.sideA.linescores, ["mismatch", "matched", "matched"], "mismatch flagged on the right game");
  const e = m.issues.find((i) => i.code === "linescore_mismatch");
  assert(!!e && e.level === "error" && e.message.includes("Week 1") && e.message.includes("Lanes 1-2")
    && e.message.includes("Game 1") && e.message.includes("Alice Smith") && e.message.includes("90") && e.message.includes("91"),
    "mismatch has full context: " + e?.message);
  eq([m.sideA.scores[0], m.sideA.frames[0]], [90, null], "neither source overwrites the other");
}

// 14. Missing linescore: Require ON blocks, OFF imports game scores only.
{
  const lines = NORMAL_LINES.filter((r) => !(r.bowler === "Bob Jones" && r.game === 2));
  const on = build({ rows: rowsOf(NORMAL).rows, linescores: lines, requireLinescores: true });
  assert(on.matches[0]!.issues.some((i) => i.code === "linescore_missing" && i.level === "error"), "Require ON → error");
  assert(importBlockingErrors(on).length === 1, "exactly the missing linescore blocks");
  const off = build({ rows: rowsOf(NORMAL).rows, linescores: lines, requireLinescores: false });
  eq([importBlockingErrors(off).length, off.matches[0]!.detailMode, off.stats.missingLinescores], [0, "game_scores", 1], "Require OFF → game scores");
  assert(off.matches[0]!.issues.some((i) => i.code === "game_scores_only" && i.level === "warning"), "downgrade is announced");
  const none = build({ rows: rowsOf(NORMAL).rows, linescores: null, requireLinescores: true });
  assert(none.issues.some((i) => i.code === "linescores_not_loaded" && i.level === "error"), "no workbook + Require ON blocks once");
  const full = build({ rows: rowsOf(NORMAL).rows, linescores: NORMAL_LINES, requireLinescores: true });
  eq([importBlockingErrors(full).length, full.matches[0]!.detailMode], [0, "full_linescore"], "all matched → full linescore");
}

// 15. A substitute's linescore joins to the substitute, not the scheduled bowler.
{
  const rows = rowsOf(match(6, "3-4", "Mike Clay", A, "Bob Jones", B, { sub1: "Shawn Steger" })).rows;
  const right = linesOf(linesForMatch(6, "Mike Clay", A, "Bob Jones", B)).records;
  const ok = build({ rows, linescores: right, requireLinescores: true });
  eq([ok.matches[0]!.sideA.linescores, importBlockingErrors(ok).length], [["matched", "matched", "matched"], 0], "sub linescores matched under the sub");
  const row = plan(EMPTY_STATE, draftsToPayload(ok.matches, {})).matches[0]!.row!;
  eq([row.side_a["actualRef"], row.side_a["status"], row.side_a["handicap"], row.linescore_a?.[0]?.scratchTotal], ["mike", "substitute", 15, 90], "row credits the substitute");
  const wrong = linesOf(linesForMatch(6, "Shawn Steger", A, "Bob Jones", B)).records;
  const bad = build({ rows, linescores: wrong, requireLinescores: true });
  eq(bad.matches[0]!.sideA.linescores, ["missing", "missing", "missing"], "scheduled bowler's linescores are not used for the sub");
  eq(bad.stats.unmatchedLinescores, 3, "unused linescores reported");
}

// 16. Normal three-game match scores exactly like the existing helper.
{
  const b = build({ rows: rowsOf(NORMAL).rows, linescores: NORMAL_LINES, requireLinescores: true });
  const p = plan(EMPTY_STATE, draftsToPayload(b.matches, {}));
  eq(p.errors, [], "normal match plans cleanly");
  const expected = computeHistoricalMatch({
    pointSystem: 7,
    sideA: { gameScores: [90, 95, 100], handicap: 30, participation: { status: "rostered" } },
    sideB: { gameScores: [80, 85, 99], handicap: 20, participation: { status: "rostered" } },
    override: null,
  });
  const row = p.matches[0]!.row!;
  eq([row.points_a, row.points_b], [expected.finalPointsA, expected.finalPointsB], "points from computeHistoricalMatch");
  eq([row.derived["a"], row.derived["b"], row.derived["winner"]], [expected.a, expected.b, expected.winner], "derived block from computeHistoricalMatch");
  eq(b.matches[0]!.points, { a: expected.finalPointsA, b: expected.finalPointsB }, "preview points agree");
  const four = planHistoricalImport({ ...EMPTY_STATE, pointSystem: 4 }, draftsToPayload(b.matches, {}), OPTS).matches[0]!.row!;
  eq(four.points_a + four.points_b, 4, "season point system is honoured");
}

// 17 + 18. Partial match: mask, null (never 0), override required.
{
  const rows = rowsOf(match(2, "5-6", "Alice Smith", [90, 95, ""], "Bob Jones", B)).rows;
  const lines = linesOf(linesForMatch(2, "Alice Smith", A, "Bob Jones", B)).records.filter((r) => !(r.bowler === "Alice Smith" && r.game === 3));
  const key = build({ rows }).matches[0]!.key;
  const raw = build({ rows, linescores: lines, requireLinescores: true });
  const codes = raw.matches[0]!.issues.filter((i) => i.level === "error").map((i) => i.code).sort();
  eq(codes, ["not_bowled_unconfirmed", "override_required"], "blank score needs confirmation and an override");
  assert(raw.matches[0]!.issues.some((i) => i.message.includes("Not Bowled?")), "blank is previewed as Not Bowled?");
  const confirmed = build({ rows, linescores: lines, requireLinescores: true, notBowledConfirmed: { [`${key}|A`]: true } });
  eq(confirmed.matches[0]!.issues.filter((i) => i.level === "error").map((i) => i.code), ["override_required"], "18: no override → still blocked");
  // The existing validation is what blocks it server-side as well.
  const noOverride = draftsToPayload(confirmed.matches, {})[0]!;
  const built = buildImportResultRow({
    pointSystem: 7, result: noOverride.result!, scheduledA: PARTICIPANTS[0]!, scheduledB: PARTICIPANTS[1]!, substitutes: new Map(),
  });
  assert(!built.ok && built.error === PARTIAL_OVERRIDE_REQUIRED_MESSAGE, "18: existing partial-match rule blocks the row");
  assert(plan(EMPTY_STATE, [noOverride]).errors.length === 1, "18: plan carries the block");

  const done = build({ rows, linescores: lines, requireLinescores: true,
    notBowledConfirmed: { [`${key}|A`]: true }, overrides: { [key]: { pointsA: 3, pointsB: 4 } } });
  eq(importBlockingErrors(done), [], "17: confirmed + override imports");
  const payload = draftsToPayload(done.matches, {})[0]!;
  eq([payload.result!.sideA.gamesBowled, payload.result!.gameScoresA, payload.result!.linescoreA?.[2]],
    [[true, true, false], [90, 95, null], null], "17: mask + null, no zero, no linescore");
  const row = plan(EMPTY_STATE, [payload]).matches[0]!.row!;
  eq([row.game_scores_a, row.side_a["gamesBowled"], row.linescore_a?.[2], row.points_a, row.points_b, row.side_b["gamesBowled"]],
    [[90, 95, null], [true, true, false], null, 3, 4, undefined], "17: stored row");
  assert(!JSON.stringify(row.game_scores_a).includes("0,") && row.derived["a"] !== null, "17: no fabricated zero");
  const badOverride = build({ rows, notBowledConfirmed: { [`${key}|A`]: true }, overrides: { [key]: { pointsA: 3.25, pointsB: 9 } } });
  assert(badOverride.matches[0]!.issues.some((i) => i.code === "override_invalid"), "override rules unchanged (0.5 steps, range)");
  // No scores at all → whole-match Absent, never three fake zeros.
  const absentRows = rowsOf(match(2, "5-6", "Alice Smith", ["", "ABS", ""], "Bob Jones", B)).rows;
  const ak = build({ rows: absentRows }).matches[0]!.key;
  const absent = build({ rows: absentRows, notBowledConfirmed: { [`${ak}|A`]: true }, overrides: { [ak]: { pointsA: 0, pointsB: 7 } } });
  const ap = draftsToPayload(absent.matches, {})[0]!;
  eq([absent.matches[0]!.sideA.status, ap.result!.sideA, ap.result!.gameScoresA], ["absent", { status: "absent", actualRef: "alice", gamesBowled: null }, null], "all blank → Absent");
  eq(plan(EMPTY_STATE, [ap]).errors, [], "absent with override plans");
}

// 19–21. NEW / SAME / CONFLICT against existing data; published weeks.
{
  const b = build({ rows: rowsOf(NORMAL).rows, linescores: NORMAL_LINES, requireLinescores: true });
  const payload = draftsToPayload(b.matches, {});
  const first = plan(EMPTY_STATE, payload);
  eq([first.matches[0]!.status, first.matches[0]!.action, first.matches[0]!.slot, first.weeksToCreate], ["NEW", "write", 1, [1]], "NEW into an empty season");
  const row = first.matches[0]!.row!;
  const sig = resultSignature({
    detailMode: row.detail_mode, sideA: row.side_a, sideB: row.side_b, gameScoresA: row.game_scores_a,
    gameScoresB: row.game_scores_b, linescoreA: row.linescore_a, linescoreB: row.linescore_b, pointOverride: row.point_override,
  });
  const slot = { id: "s1", weekId: "w1", lanePair: "1-2", slot: 1, bowlerARef: "alice", bowlerBRef: "bob" };
  const imported: ImportExistingState = {
    ...EMPTY_STATE, weeks: [{ id: "w1", weekNumber: 1, published: false }], slots: [slot], results: [{ slotId: "s1", signature: sig }],
  };

  // 20. SAME is not rewritten.
  const again = plan(imported, payload);
  eq([again.matches[0]!.status, again.matches[0]!.action, again.counts.write, again.weeksToCreate], ["SAME", "unchanged", 0, []], "20: SAME → no write");
  const flippedSlot: ImportExistingState = { ...imported, slots: [{ ...slot, bowlerARef: "bob", bowlerBRef: "alice" }],
    results: [{ slotId: "s1", signature: plan({ ...EMPTY_STATE, weeks: imported.weeks, slots: [{ ...slot, bowlerARef: "bob", bowlerBRef: "alice" }] }, payload).matches[0]!.row
      ? (() => { const r = plan({ ...EMPTY_STATE, weeks: imported.weeks, slots: [{ ...slot, bowlerARef: "bob", bowlerBRef: "alice" }] }, payload).matches[0]!.row!;
          return resultSignature({ detailMode: r.detail_mode, sideA: r.side_a, sideB: r.side_b, gameScoresA: r.game_scores_a, gameScoresB: r.game_scores_b,
            linescoreA: r.linescore_a, linescoreB: r.linescore_b, pointOverride: r.point_override }); })()
      : "" }] };
  const flipped = plan(flippedSlot, payload).matches[0]!;
  eq([flipped.status, flipped.swapped, flipped.bowlerARef], ["SAME", true, "bob"], "20: existing slot's A/B order is respected");

  // 19. Different existing result → CONFLICT, default Skip; Replace is explicit.
  const changed = build({ rows: rowsOf(match(1, "1-2", "Alice Smith", [90, 95, 99], "Bob Jones", B)).rows });
  const conflictPayload = draftsToPayload(changed.matches, {});
  const conflict = plan(imported, conflictPayload);
  eq([conflict.matches[0]!.status, conflict.matches[0]!.resultStatus, conflict.matches[0]!.action, conflict.counts.write, conflict.counts.skip],
    ["CONFLICT", "conflict", "skip", 0, 1], "19: conflict defaults to Skip");
  eq(conflictPayload[0]!.action, "import", "19: payload default is not replace");
  const replaced = plan(imported, draftsToPayload(changed.matches, { [changed.matches[0]!.key]: true })).matches[0]!;
  eq([replaced.action, replaced.existingSlotId, replaced.removes.length], ["write", "s1", 0], "19: Replace rewrites the result on the same slot");
  // Schedule conflict: Alice already faces Carl that week.
  const other: ImportExistingState = { ...imported, slots: [{ ...slot, bowlerBRef: "carl" }] };
  const sched = plan(other, payload).matches[0]!;
  eq([sched.status, sched.scheduleStatus, sched.action], ["CONFLICT", "conflict", "skip"], "19: schedule conflict defaults to Skip");
  const schedReplace = plan(other, payload.map((m) => ({ ...m, action: "replace" as const }))).matches[0]!;
  eq([schedReplace.action, schedReplace.removes.map((r) => [r.slotId, r.hasResult]), schedReplace.slot], ["write", [["s1", true]], 1],
    "19: Replace removes the old slot and reuses its freed lane slot");
  // An unrelated matchup already fills the lane → hard error, not an overwrite.
  const full = plan({ ...imported, slots: [{ ...slot, bowlerARef: "carl", bowlerBRef: "dana" }], results: [] }, payload);
  assert(full.errors.some((e) => e.includes("no free matchup slot")), "lane capacity is enforced");

  // 21. Writing into a published week is high risk and needs both acknowledgements.
  const published: ImportExistingState = { ...EMPTY_STATE, weeks: [{ id: "w1", weekNumber: 1, published: true }] };
  const risky = plan(published, payload);
  eq([risky.publishedWeeksTouched, risky.publishedAckMissing, risky.matches[0]!.publishedWeek], [[1], true, true], "21: published week flagged");
  assert(plan(published, payload, { allowPublished: true }).publishedAckMissing, "21: allowPublished alone is not enough");
  assert(!plan(published, payload, { allowPublished: true, confirmPublishedRisk: true }).publishedAckMissing, "21: both confirmations clear it");
  const samePublished = plan({ ...imported, weeks: [{ id: "w1", weekNumber: 1, published: true }] }, payload);
  eq([samePublished.publishedWeeksTouched, samePublished.publishedAckMissing], [[], false], "21: unchanged data in a published week is not a modification");
  // Options.
  assert(plan(EMPTY_STATE, payload, { createMissingWeeks: false }).errors.some((e) => e.includes("does not exist")), "missing week needs the option");
  assert(plan(EMPTY_STATE, payload, { writeSchedule: false }).errors.some((e) => e.includes("needs a schedule slot")), "new slot needs the option");
  const schedOnly = plan(EMPTY_STATE, payload, { importResults: false }).matches[0]!;
  eq([schedOnly.action, schedOnly.row, schedOnly.resultStatus], ["write", null, "none"], "schedule-only import writes no result");
  eq(plan(EMPTY_STATE, payload).weeksToPublish, [], "weeks are not published by default");
  eq(plan(EMPTY_STATE, payload, { publishImportedWeeks: true }).weeksToPublish, [1], "publish only when chosen");
}

// 22 + 23. Deterministic week / lane / game order across several weeks.
{
  const body = [
    ...match(2, "11-12", "Alice Smith", A, "Bob Jones", B),
    ...match(1, "9-10", "Carl Diaz", A, "Dana Wu", B),
    ...match(2, "9-10", "Carl Diaz", B, "Dana Wu", A),
    ...match(1, "11-12", "Alice Smith", A, "Bob Jones", B),
    ...match(1, "3-4", "Shawn Steger", A, "Erin Park", B),
  ];
  const order = (b: ImportBuildResult) => b.matches.map((m) => `${m.weekNumber}:${m.lanePair}`);
  const forward = build({ rows: rowsOf(body).rows });
  const expected = ["1:3-4", "1:9-10", "1:11-12", "2:9-10", "2:11-12"];
  eq(order(forward), expected, "22: week, then lane pair (11-12 after 9-10)");
  const shuffled = build({ rows: rowsOf([...body].reverse()).rows });
  eq(order(shuffled), expected, "22: row order in the workbook does not matter");
  eq(shuffled.matches.map((m) => [m.sideA.scores, m.sideB.scores].flat().slice().sort()),
    forward.matches.map((m) => [m.sideA.scores, m.sideB.scores].flat().slice().sort()), "22: games land in the same matches");
  const p = plan(EMPTY_STATE, draftsToPayload(shuffled.matches, {}));
  eq([p.errors, p.weeksToCreate, p.counts.new, p.matches.map((m) => `${m.weekNumber}:${m.lanePair}`)], [[], [1, 2], 5, expected], "23: multiple weeks import");
  eq(forward.stats.weeks, 2, "23: weeks detected");
  // Same bowler in two matchups of a week is an error.
  const dbl = build({ rows: rowsOf([...match(1, "1-2", "Alice Smith", A, "Bob Jones", B), ...match(1, "3-4", "Alice Smith", A, "Carl Diaz", B)]).rows });
  assert(importBlockingErrors(dbl).some((i) => i.code === "double_scheduled"), "double-scheduled bowler blocks");
}

// 24. Duplicate workbook rows are detected.
{
  const same = build({ rows: rowsOf([...NORMAL, NORMAL[1]!]).rows });
  const w = same.matches[0]!.issues.filter((i) => i.code === "duplicate_row");
  eq([w.length, w[0]!.level, same.matches.length, same.matches[0]!.sideA.scores], [1, "warning", 1, A], "identical duplicate: warned, ignored");
  const diff = build({ rows: rowsOf([...NORMAL, game(1, "1-2", 2, "Alice Smith", 60, "Bob Jones", 85)]).rows });
  assert(importBlockingErrors(diff).some((i) => i.code === "duplicate_row"), "conflicting duplicate blocks");
}

// 25. Blank Excel rows are ignored.
{
  const r = rowsOf([NORMAL[0]!, [], [null, "", "  ", null], NORMAL[1]!, ["", "", ""], NORMAL[2]!]);
  eq([r.rows.length, r.blankRows, r.issues], [3, 3, []], "blank rows skipped without issues");
  const l = linesOf([lineBlock("Alice Smith", 1, 1, 90), [[], []], lineBlock("Alice Smith", 1, 2, 95)]);
  eq(l.records.map((x) => [x.game, x.error]), [[1, null], [2, null]], "blank rows between linescore blocks");
}

// 26. Numbers and numeric strings both work — also through a real workbook.
{
  const asText = match(1, "1-2", "Alice Smith", ["90", " 95 ", "100.0"], "Bob Jones", B.map(String))
    .map((row) => row.map((c, i) => (i === 0 || i === 2 ? String(c) : c)));
  const t = build({ rows: rowsOf(asText).rows });
  eq([t.matches[0]!.weekNumber, t.matches[0]!.sideA.scores, t.matches[0]!.sideB.scores], [1, A, B], "numeric strings parsed");
  const textLine = linesOf([[["Alice Smith", "1", "1", ...MARKS, "135"], [null, null, null, ...TOTALS.map(String), null]]]);
  eq(textLine.records[0]!.frames, { marks: MARKS, cumulatives: TOTALS }, "text cumulative totals parsed");
  assert(rowsOf([game(1, "1-2", 1, "Alice Smith", "9o", "Bob Jones", 80)]).rows[0]!.side1.score === null, "non-numeric text is not coerced");
  assert(rowsOf([game(1, "1-2", 1, "Alice Smith", 301, "Bob Jones", 80)]).issues.length === 1, "out-of-range score is an error");

  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([HEADER, ...NORMAL]), "Matchups");
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([["notes"]]), "Notes");
  const bytes = XLSX.write(book, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
  const loaded = await readWorkbookGrids(bytes, "matchups.xlsx");
  eq(loaded.sheets.map((s) => s.name), ["Matchups", "Notes"], "every worksheet is offered");
  const grid = loaded.sheets[0]!.grid;
  const det = detectMatchupColumns(grid);
  const fromFile = build({ rows: parseMatchupRows(grid, det.headerRow, det.map).rows });
  eq([det.confident, fromFile.matches.length, fromFile.matches[0]!.sideA.scores, fromFile.matches[0]!.lanePair], [true, 1, A, "1-2"], "xlsx round trip");
  const csv = new TextEncoder().encode([HEADER, ...NORMAL].map((r) => r.map((c) => c ?? "").join(",")).join("\n"));
  const fromCsv = await readWorkbookGrids(csv.buffer as ArrayBuffer, "matchups.csv");
  const cdet = detectMatchupColumns(fromCsv.sheets[0]!.grid);
  const csvBuild = build({ rows: parseMatchupRows(fromCsv.sheets[0]!.grid, cdet.headerRow, cdet.map).rows });
  eq([csvBuild.matches[0]!.lanePair, csvBuild.matches[0]!.sideB.scores], ["1-2", B], "csv keeps '1-2' as text");
  // Excel turned "3-4" into a date: accepted only because it names a configured lane pair.
  const dated = rowsOf([game(1, "x", 1, "Alice Smith", 90, "Bob Jones", 80)].map((r) => { r[1] = new Date(Date.UTC(2024, 2, 4, 12)); return r; }));
  const d = build({ rows: dated.rows }).matches[0]!;
  assert(d.lanePair === "3-4" && d.issues.some((i) => i.code === "lane_date"), "date-converted lanes read with a warning");
  const unknownLane = build({ rows: rowsOf([game(1, "7-8", 1, "Alice Smith", 90, "Bob Jones", 80)]).rows });
  assert(importBlockingErrors(unknownLane).some((i) => i.code === "lane"), "unconfigured lane pair blocks");
}

// 27. W/L columns only warn; the site's scoring stays authoritative.
{
  const wrong = match(1, "1-2", "Alice Smith", A, "Bob Jones", B, { r1: "L", r2: "W", t1: 999 });
  const b = build({ rows: rowsOf(wrong).rows });
  const plain = build({ rows: rowsOf(NORMAL).rows });
  const m = b.matches[0]!;
  eq(m.issues.filter((i) => i.code === "result_mismatch").map((i) => i.level), ["warning", "warning", "warning"], "W/L mismatch is a warning per game");
  eq(m.issues.filter((i) => i.code === "total_mismatch").length, 3, "Total mismatch is a warning");
  eq([importBlockingErrors(b).length, m.points], [0, plain.matches[0]!.points], "points unchanged by workbook W/L");
  eq(plan(EMPTY_STATE, draftsToPayload(b.matches, {})).matches[0]!.row, plan(EMPTY_STATE, draftsToPayload(plain.matches, {})).matches[0]!.row,
    "stored row identical with or without W/L columns");
  const right = build({ rows: rowsOf(match(1, "1-2", "Alice Smith", A, "Bob Jones", B, { r1: "W", r2: "L", t1: null })).rows });
  eq(right.matches[0]!.issues, [], "matching W/L produces no warning");
}

// 28. No linescore is ever fabricated from a final score.
{
  const b = build({ rows: rowsOf(NORMAL).rows, linescores: null, requireLinescores: false });
  const payload = draftsToPayload(b.matches, {})[0]!;
  eq([payload.result!.detailMode, payload.result!.linescoreA, payload.result!.linescoreB], ["game_scores", null, null], "payload has no frames");
  const row = plan(EMPTY_STATE, [payload]).matches[0]!.row!;
  eq([row.detail_mode, row.linescore_a, row.linescore_b, row.game_scores_a], ["game_scores", null, null, A], "row has no frames");
  // A full-linescore row whose frames disagree with the score is refused.
  const full = build({ rows: rowsOf(NORMAL).rows, linescores: NORMAL_LINES, requireLinescores: true });
  const tampered = draftsToPayload(full.matches, {})[0]!;
  tampered.result!.gameScoresA = [91, 95, 100];
  assert(plan(EMPTY_STATE, [tampered]).errors.some((e) => e.includes("disagrees with frame total")), "score/frames mismatch rejected");
  const forged: ImportPayloadMatch = { ...payload, result: { ...payload.result!, detailMode: "full_linescore" } };
  assert(plan(EMPTY_STATE, [forged]).errors.some((e) => e.includes("linescore missing")), "full linescore without frames rejected");
}

// Safety: parsing never writes; the server validates before its first write.
{
  const ui = readFileSync(resolve(__dirname, "../src/components/admin/HistoricalBulkImport.tsx"), "utf8");
  eq(ui.split("adminBulkImportHistoricalSeason(").length - 1, 1, "the import action is called from exactly one place");
  const call = ui.indexOf("adminBulkImportHistoricalSeason(");
  assert(ui.lastIndexOf("async function runImport()", call) > ui.lastIndexOf("async function pick(", call), "…inside runImport, not the file picker");
  const repo = readFileSync(resolve(__dirname, "../src/lib/historical-repo.functions.ts"), "utf8");
  const start = repo.indexOf("export const adminBulkImportHistoricalSeason");
  const body = repo.slice(start, repo.indexOf("// PUBLIC READS", start));
  const planAt = body.indexOf("planHistoricalImport(");
  const firstWrite = Math.min(...[".insert(", ".upsert(", ".delete()", ".update("].map((w) => body.indexOf(w)).filter((i) => i >= 0));
  assert(planAt > 0 && planAt < firstWrite && body.indexOf("plan.errors.length > 0") < firstWrite, "whole payload validated before any write");
  eq(body.split("rebuildHistoricalSnapshotServer(").length - 1, 1, "snapshot rebuilt once per batch");
  assert(body.indexOf("ensureAdmin(") < planAt, "admin check first");
  const ctx = repo.slice(repo.indexOf("export const adminGetHistoricalImportContext"), start);
  assert(![".insert(", ".upsert(", ".delete()", ".update("].some((w) => ctx.includes(w)), "preview context is read-only");
  const current = readFileSync(resolve(__dirname, "../src/routes/admin.results.tsx"), "utf8");
  assert(!current.includes("HistoricalBulkImport"), "not exposed on current-season results");
}

// eslint-disable-next-line no-console
console.log("historical bulk import OK");
