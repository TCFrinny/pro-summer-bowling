/**
 * v2.0.12 — historical linescore Excel paste importer.
 */
import {
  applyLinescorePaste,
  parseLinescorePaste,
  type PastedGameState,
} from "../src/lib/linescore-paste";
import { buildGameFromInput } from "../src/lib/frame-input";
import { validateGame } from "../src/lib/duckpin";
import {
  aggregateAcrossModes,
  supportsAdvancedStats,
  supportsPerGameScores,
} from "../src/lib/historical-scoring";

function assert(c: boolean, m: string): void {
  if (!c) throw new Error("linescore-paste: " + m);
}
function ok(text: string): PastedGameState {
  const r = parseLinescorePaste(text);
  if (!r.ok) throw new Error("linescore-paste: expected success, got: " + r.error);
  return r.state;
}
function err(text: string): string {
  const r = parseLinescorePaste(text);
  if (r.ok) throw new Error("linescore-paste: expected failure for " + JSON.stringify(text));
  return r.error;
}
/** Same build path GameEditor / computeSideDerived / Save Result use. */
function build(s: PastedGameState) {
  return buildGameFromInput({ marks: s.marks, cumulatives: s.cumulatives.map((c) => Number(c)) });
}

const MARKS = ["-", "-", "/", "/", "X", "-", "X", "-", "-", "-"];
const TOTALS = ["10", "20", "39", "59", "77", "87", "106", "115", "125", "135"];
const SAMPLE = MARKS.join("\t") + "\n" + TOTALS.join("\t");

// 1. Sample Excel format → exactly 10 frames.
{
  const s = ok(SAMPLE);
  assert(s.marks.length === 10 && s.cumulatives.length === 10, "sample must give 10 frames");
  assert(s.marks.join(",") === MARKS.join(","), "sample marks preserved");
  assert(s.cumulatives.join(",") === TOTALS.join(","), "sample totals preserved");
}

// 2. Tabs + CRLF (Excel on Windows, with trailing line ending).
{
  const s = ok(MARKS.join("\t") + "\r\n" + TOTALS.join("\t") + "\r\n");
  assert(s.marks.join(",") === MARKS.join(","), "CRLF marks");
  assert(s.cumulatives[9] === "135", "CRLF final total");
}

// 3. Blank rows, blank edge cells, and padding whitespace are ignored.
{
  const messy =
    "\n\t\t\n" +
    "\t" + MARKS.map((m) => ` ${m} `).join("\t") + "\t\t\n" +
    "\n" +
    "  " + TOTALS.map((t) => `${t}  `).join("\t") + "\t\n\n";
  const s = ok(messy);
  assert(s.marks.join(",") === MARKS.join(","), "messy marks");
  assert(s.cumulatives.join(",") === TOTALS.join(","), "messy totals");
  // A blank cell BETWEEN values is ambiguous → rejected, not guessed.
  const gap = [...MARKS.slice(0, 4), "", ...MARKS.slice(4)].join("\t") + "\n" + TOTALS.join("\t");
  assert(/blank cell/.test(err(gap)), "interior blank mark cell must be rejected");
}

// 4. Lowercase x → X (regulation frame and tenth).
{
  const lower = ["-", "-", "/", "/", "x", "-", "x", "-", "-", "x/"];
  const s = ok(lower.join("\t") + "\n" + ["10", "20", "39", "59", "77", "87", "106", "115", "125", "145"].join("\t"));
  assert(s.marks[4] === "X" && s.marks[6] === "X" && s.marks[9] === "X/", "lowercase x normalized");
}

// 5. Frames 1–9 reject illegal marks, naming the frame and value.
for (const bad of ["7", "XX", "9/", "X/", "--", "S", "X X"]) {
  const marks = [...MARKS];
  marks[2] = bad;
  const e = err(marks.join("\t") + "\n" + TOTALS.join("\t"));
  assert(e.includes("Frame 3") && e.includes(`'${bad}'`), `frame 3 '${bad}' → ${e}`);
}

// 6. Frame 10 accepts every supported notation.
for (const tenth of ["XXX", "XX", "X/", "/X", "X", "/", "-"]) {
  const marks = [...MARKS];
  marks[9] = tenth;
  const s = ok(marks.join("\t") + "\n" + TOTALS.join("\t"));
  assert(s.marks[9] === tenth, `tenth ${tenth} accepted`);
}

// 7. Frame 10 rejects unsupported notation.
for (const bad of ["X X", "XX7", "9/X", "//", "XXXX", "/-", "X-"]) {
  const marks = [...MARKS];
  marks[9] = bad;
  const e = err(marks.join("\t") + "\n" + TOTALS.join("\t"));
  assert(e === `Frame 10: '${bad}' is not a valid 10th-frame mark.`, `tenth '${bad}' → ${e}`);
}

// 8. 9 marks + 10 totals.
assert(
  err(MARKS.slice(0, 9).join("\t") + "\n" + TOTALS.join("\t")) ===
    "Expected 10 frame marks and 10 cumulative scores. Found 9 marks and 10 scores.",
  "9 marks count error",
);

// 9. 10 marks + 9 totals.
assert(
  err(MARKS.join("\t") + "\n" + TOTALS.slice(0, 9).join("\t")) ===
    "Expected 10 frame marks and 10 cumulative scores. Found 10 marks and 9 scores.",
  "9 totals count error",
);
// Wrong row counts are rejected too.
assert(/Found 1 row\./.test(err(MARKS.join("\t"))), "single row rejected");
assert(/Found 3 rows\./.test(err(SAMPLE + "\n" + TOTALS.join("\t"))), "three rows rejected");
assert(!parseLinescorePaste("  \n\t\n").ok, "empty paste rejected");

// 10. Non-numeric / non-integer cumulative totals are rejected, not coerced.
for (const bad of ["abc", "59.5", "-59", "5 9", "59a", "1e2"]) {
  const totals = [...TOTALS];
  totals[3] = bad;
  const e = err(MARKS.join("\t") + "\n" + totals.join("\t"));
  assert(e.includes("Frame 4") && e.includes(`'${bad}'`), `total '${bad}' → ${e}`);
}

// 11. A failed paste leaves the existing editable game untouched.
{
  const existing: PastedGameState = {
    marks: ["X", "/", "-", "-", "-", "-", "-", "-", "-", "-"],
    cumulatives: ["20", "30", "30", "30", "30", "30", "30", "30", "30", "30"],
  };
  const before = JSON.stringify(existing);
  const r = applyLinescorePaste(existing, MARKS.slice(0, 9).join("\t") + "\n" + TOTALS.join("\t"));
  assert(!r.ok, "bad paste must fail");
  assert(r.state === existing, "failed paste returns the same state object");
  assert(JSON.stringify(existing) === before, "failed paste must not mutate state");
  // And success replaces without mutating the previous object either.
  const good = applyLinescorePaste(existing, SAMPLE);
  assert(good.ok && good.state !== existing, "good paste returns new state");
  assert(JSON.stringify(existing) === before, "good paste must not mutate the old state");
  assert(good.state.cumulatives[9] === "135", "good paste populated");
}

// 12. Successful import passes the existing editor/save validation.
{
  const built = build(ok(SAMPLE));
  assert(built.game != null, "sample must build: " + built.errors.join("; "));
  validateGame(built.game!, "pasted sample");
  assert(built.game!.scratchTotal === 135, "scratch total = final cumulative");
  assert(built.game!.strikes === 2 && built.game!.spares === 2, "mark counts via existing model");
  // Structurally valid paste with impossible totals still populates, and the
  // EXISTING validation is what flags it (paste does not weaken it).
  const badTotals = ok(MARKS.join("\t") + "\n" + ["10", "20", "39", "59", "77", "99", "106", "115", "125", "135"].join("\t"));
  assert(build(badTotals).game == null, "existing validation still rejects impossible totals");
}

// 13. Manually entered FULL_LINESCORE input behaves as before.
{
  const manual = buildGameFromInput({
    marks: ["X", "/", "-", "-", "-", "-", "-", "-", "-", " xxx "],
    cumulatives: [20, 30, 30, 30, 30, 30, 30, 30, 30, 60],
  });
  assert(manual.game != null && manual.game.scratchTotal === 60, "manual entry still valid");
  assert(manual.game!.frames[9]!.mark === "XXX" && manual.game!.strikes === 4, "manual tenth unchanged");
  const manualBad = buildGameFromInput({
    marks: ["7", "/", "-", "-", "-", "-", "-", "-", "-", "-"],
    cumulatives: [7, 20, 30, 30, 30, 30, 30, 30, 30, 30],
  });
  assert(manualBad.game == null, "manual illegal mark still rejected");
}

// 14. GAME_SCORES mode is unaffected (score-only, no frame data).
{
  assert(supportsPerGameScores("game_scores") && !supportsAdvancedStats("game_scores"), "game_scores capabilities");
  const agg = aggregateAcrossModes({ perMatch: [{ mode: "game_scores", scratchGames: [135, 120, 110] }] });
  assert(agg.games === 3 && agg.scratchPinfall === 365 && agg.highGame === 135 && agg.highSet === 365, "game_scores aggregate");
  assert(agg.advancedAvailable === false, "game_scores has no advanced stats");
}

// eslint-disable-next-line no-console
console.log("linescore paste importer OK");
