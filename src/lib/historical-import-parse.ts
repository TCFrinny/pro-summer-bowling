/**
 * v2.0.17 — Bulk historical-season importer: PURE workbook parsing.
 *
 * Input is a worksheet as a grid of cells (rows of raw cell values), so the
 * spreadsheet library never reaches this file. Two layouts are understood:
 *
 *   MATCHUPS  — one row per game (Week, Lanes, Game, Bowler 1, Sub?, Sub For,
 *               B1 Score, B1 Total, Bowler 2, Sub?2, Sub For 2, B2 Score,
 *               B2 Total, B1 Result, B2 Result). Columns are found by header
 *               text, never by column letter.
 *   LINESCORE — a block per game: a row with Bowler / Week / Game and a
 *               second row underneath. Somewhere in the block is a run of 10
 *               frame marks and a run of 10 cumulative totals.
 *
 * Nothing here guesses: a column that cannot be identified is reported for
 * manual mapping, and a linescore that cannot be read unambiguously is
 * returned as an error — never as fabricated frames. Mark rules are the
 * one-game Paste Linescore rules (`parseLinescorePaste`) and the editor's
 * frame validation (`buildGameFromInput`).
 */

import { buildGameFromInput } from "./frame-input";
import { parseLinescorePaste } from "./linescore-paste";

export type Cell = string | number | boolean | Date | null | undefined;
export type Grid = readonly (readonly Cell[])[];

export interface ImportIssue {
  level: "error" | "warning";
  code: string;
  message: string;
  matchKey?: string;
}

// ------------------------------------------------------------------ cells

export function cellText(c: Cell): string {
  if (c == null) return "";
  if (c instanceof Date) return Number.isNaN(c.getTime()) ? "" : c.toISOString().slice(0, 10);
  if (typeof c === "number") return Number.isFinite(c) ? String(c) : "";
  if (typeof c === "boolean") return c ? "TRUE" : "FALSE";
  return String(c).replace(/\u00a0/g, " ").trim();
}

/** Whole number from an Excel number OR a numeric string ("141", " 141 ",
 *  "141.0"). Anything else is null — never coerced. */
export function cellInt(c: Cell): number | null {
  if (typeof c === "number") return Number.isInteger(c) ? c : null;
  if (typeof c === "string") {
    const t = c.replace(/\u00a0/g, " ").trim();
    return /^-?\d+(\.0+)?$/.test(t) ? Number(t) : null;
  }
  return null;
}

export function isBlankRow(row: readonly Cell[] | undefined): boolean {
  return !row || row.every((c) => cellText(c) === "");
}

/** Case-, spacing- and punctuation-insensitive header key. */
export function normalizeHeader(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function columnLetter(index: number): string {
  let n = index + 1;
  let s = "";
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

// --------------------------------------------------------- column detection

export interface ColumnDetection<F extends string> {
  /** 0-based grid row holding the headers; -1 when the sheet is empty. */
  headerRow: number;
  headers: string[];
  map: Partial<Record<F, number>>;
  /** Required fields with no column. */
  missing: F[];
  /** Fields matched by more than one column (left unmapped). */
  ambiguous: F[];
  /** True only when every required field has exactly one column. */
  confident: boolean;
}

type Classifier<F extends string> = (headers: string[]) => { map: Partial<Record<F, number>>; ambiguous: F[] };

function detectColumns<F extends string>(
  grid: Grid, required: readonly F[], classify: Classifier<F>,
): ColumnDetection<F> {
  let best: { row: number; headers: string[]; map: Partial<Record<F, number>>; ambiguous: F[]; score: number } | null = null;
  let firstNonBlank = -1;
  const limit = Math.min(grid.length, 25);
  for (let r = 0; r < limit; r++) {
    const row = grid[r];
    if (isBlankRow(row)) continue;
    if (firstNonBlank < 0) firstNonBlank = r;
    const headers = (row ?? []).map(cellText);
    const { map, ambiguous } = classify(headers);
    const score = Object.keys(map).length + ambiguous.length;
    if (!best || score > best.score) best = { row: r, headers, map, ambiguous, score };
  }
  if (!best || best.score < 3) {
    const row = firstNonBlank >= 0 ? (grid[firstNonBlank] ?? []) : [];
    return {
      headerRow: firstNonBlank, headers: row.map(cellText), map: {},
      missing: [...required], ambiguous: [], confident: false,
    };
  }
  const missing = required.filter((f) => best.map[f] === undefined);
  return {
    headerRow: best.row, headers: best.headers, map: best.map,
    missing, ambiguous: best.ambiguous, confident: missing.length === 0,
  };
}

/** Re-evaluate a detection after the admin picked columns by hand. */
export function withManualColumns<F extends string>(
  detection: ColumnDetection<F>, required: readonly F[], manual: Partial<Record<F, number>>,
): ColumnDetection<F> {
  const map: Partial<Record<F, number>> = { ...detection.map };
  for (const key of Object.keys(manual) as F[]) {
    const v = manual[key];
    if (v === undefined || v < 0) delete map[key];
    else map[key] = v;
  }
  const missing = required.filter((f) => map[f] === undefined);
  return { ...detection, map, missing, confident: missing.length === 0 };
}

// ------------------------------------------------------- matchups: headers

export const MATCHUP_FIELDS = [
  "week", "lanes", "game",
  "bowler1", "sub1", "subFor1", "score1", "total1", "result1", "id1",
  "bowler2", "sub2", "subFor2", "score2", "total2", "result2", "id2",
] as const;
export type MatchupField = (typeof MATCHUP_FIELDS)[number];
export const MATCHUP_REQUIRED: readonly MatchupField[] =
  ["week", "lanes", "game", "bowler1", "score1", "bowler2", "score2"];

export const MATCHUP_FIELD_LABELS: Record<MatchupField, string> = {
  week: "Week", lanes: "Lanes", game: "Game",
  bowler1: "Bowler 1", sub1: "Sub?", subFor1: "Sub For", score1: "B1 Score", total1: "B1 Total",
  result1: "B1 Result", id1: "Bowler 1 ID",
  bowler2: "Bowler 2", sub2: "Sub?2", subFor2: "Sub For 2", score2: "B2 Score", total2: "B2 Total",
  result2: "B2 Result", id2: "Bowler 2 ID",
};

type SideBase = "bowler" | "sub" | "subFor" | "score" | "total" | "result" | "id";

function sideBase(rest: string): SideBase | null {
  switch (rest) {
    case "": case "name": case "bowler": case "bowlername": return "bowler";
    case "sub": case "issub": case "substitute": return "sub";
    case "subfor": case "substitutefor": case "subbingfor": case "subbedfor": return "subFor";
    case "score": case "scratch": case "scratchscore": case "gamescore": return "score";
    case "total": case "hdcptotal": case "hcptotal": case "handicaptotal": return "total";
    case "result": case "wl": case "wlt": case "winloss": return "result";
    case "id": case "idnumber": case "number": case "bowlerid": case "bowlernumber": return "id";
    default: return null;
  }
}

function classifyMatchupHeader(norm: string):
  | { plain: "week" | "lanes" | "game" }
  | { base: SideBase; side: 1 | 2 | null }
  | null {
  if (norm === "") return null;
  if (/^(week|wk|weekno|weeknum|weeknumber)$/.test(norm)) return { plain: "week" };
  if (/^(lanes?|lanepairs?|lanespair)$/.test(norm)) return { plain: "lanes" };
  if (/^(game|gm|gameno|gamenum|gamenumber)$/.test(norm)) return { plain: "game" };
  const pre = /^(?:b|bowler)([12])(.*)$/.exec(norm);
  if (pre) {
    const base = sideBase(pre[2] ?? "");
    return base ? { base, side: pre[1] === "1" ? 1 : 2 } : null;
  }
  const letter = /^bowler([ab])$/.exec(norm);
  if (letter) return { base: "bowler", side: letter[1] === "a" ? 1 : 2 };
  const suf = /^(.+?)([12])$/.exec(norm);
  if (suf) {
    const base = sideBase(suf[1] ?? "");
    if (base) return { base, side: suf[2] === "1" ? 1 : 2 };
  }
  const base = sideBase(norm);
  return base ? { base, side: null } : null;
}

function classifyMatchupHeaders(headers: string[]): { map: Partial<Record<MatchupField, number>>; ambiguous: MatchupField[] } {
  const map: Partial<Record<MatchupField, number>> = {};
  const ambiguous = new Set<MatchupField>();
  const put = (field: MatchupField, col: number) => {
    if (map[field] !== undefined || ambiguous.has(field)) { ambiguous.add(field); delete map[field]; return; }
    map[field] = col;
  };
  headers.forEach((h, col) => {
    const c = classifyMatchupHeader(normalizeHeader(h));
    if (!c) return;
    if ("plain" in c) { put(c.plain, col); return; }
    // An unnumbered side header ("Sub?", "Sub For") belongs to side 1 the
    // first time it appears and to side 2 the second time.
    const side = c.side ?? (map[`${c.base}1` as MatchupField] === undefined ? 1 : 2);
    put(`${c.base}${side}` as MatchupField, col);
  });
  return { map, ambiguous: [...ambiguous] };
}

export function detectMatchupColumns(grid: Grid): ColumnDetection<MatchupField> {
  return detectColumns(grid, MATCHUP_REQUIRED, classifyMatchupHeaders);
}

// ---------------------------------------------------------- matchups: rows

export type GameResultLetter = "W" | "L" | "T";

export interface MatchupSideCells {
  bowler: string;
  isSub: boolean;
  subFor: string;
  /** Real scratch score, or null when the cell is blank / not a score. */
  score: number | null;
  scoreRaw: string;
  total: number | null;
  result: GameResultLetter | null;
  bowlerNumber: string;
}

export interface MatchupGameRow {
  /** 1-based spreadsheet row. */
  rowNumber: number;
  week: number;
  lanesText: string;
  /** Normalized lane labels this cell could mean (more than one only when
   *  Excel stored the lanes as a date). */
  laneCandidates: string[];
  laneFromDate: boolean;
  game: 1 | 2 | 3;
  side1: MatchupSideCells;
  side2: MatchupSideCells;
}

export function normalizeLaneText(raw: string): string {
  return raw.toLowerCase().replace(/lanes?/g, "")
    .replace(/\s*(?:\u2013|\u2014|&|\/|\+|,|\bto\b|\band\b)\s*/g, "-")
    .replace(/\s+/g, "").replace(/-+/g, "-");
}

function laneCandidates(c: Cell): { candidates: string[]; fromDate: boolean; text: string } {
  if (c instanceof Date && !Number.isNaN(c.getTime())) {
    // Excel turns a typed "3-4" into the date March 4.
    const set = new Set([
      `${c.getUTCMonth() + 1}-${c.getUTCDate()}`,
      `${c.getMonth() + 1}-${c.getDate()}`,
    ]);
    return { candidates: [...set], fromDate: true, text: cellText(c) };
  }
  const text = cellText(c);
  return { candidates: text ? [normalizeLaneText(text)] : [], fromDate: false, text };
}

function parseSubFlag(text: string): boolean | null {
  const t = text.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (t === "" || t === "N" || t === "NO" || t === "FALSE" || t === "F" || t === "0") return false;
  if (t === "Y" || t === "YES" || t === "TRUE" || t === "T" || t === "1" || t === "X") return true;
  return null;
}

function parseResult(text: string): GameResultLetter | null {
  const t = text.toUpperCase().replace(/[^A-Z]/g, "");
  if (t === "W" || t === "WIN" || t === "WON") return "W";
  if (t === "L" || t === "LOSS" || t === "LOST" || t === "LOSE") return "L";
  if (t === "T" || t === "TIE" || t === "TIED" || t === "D" || t === "DRAW") return "T";
  return null;
}

function labelledInt(c: Cell, word: RegExp): number | null {
  const n = cellInt(c);
  if (n !== null) return n;
  const m = word.exec(cellText(c));
  return m ? Number(m[1]) : null;
}

export interface MatchupParseResult {
  rows: MatchupGameRow[];
  issues: ImportIssue[];
  blankRows: number;
}

export function parseMatchupRows(
  grid: Grid, headerRow: number, map: Partial<Record<MatchupField, number>>,
): MatchupParseResult {
  const rows: MatchupGameRow[] = [];
  const issues: ImportIssue[] = [];
  let blankRows = 0;
  const at = (row: readonly Cell[], f: MatchupField): Cell => {
    const col = map[f];
    return col === undefined ? null : row[col];
  };
  for (let r = headerRow + 1; r < grid.length; r++) {
    const row = grid[r];
    if (!row || isBlankRow(row)) { blankRows++; continue; }
    const rowNumber = r + 1;
    const fail = (message: string) =>
      issues.push({ level: "error", code: "matchup_row", message: `Matchups row ${rowNumber}: ${message}` });
    const week = labelledInt(at(row, "week"), /^(?:week|wk)\.?\s*(\d+)$/i);
    const game = labelledInt(at(row, "game"), /^(?:game|gm|g)\.?\s*(\d+)$/i);
    const b1 = cellText(at(row, "bowler1"));
    const b2 = cellText(at(row, "bowler2"));
    if (week === null && game === null && b1 === "" && b2 === "") { blankRows++; continue; }
    if (week === null || week < 1 || week > 60) { fail(`Week '${cellText(at(row, "week"))}' is not a week number.`); continue; }
    if (game !== 1 && game !== 2 && game !== 3) { fail(`Game '${cellText(at(row, "game"))}' must be 1, 2 or 3.`); continue; }
    if (b1 === "" || b2 === "") { fail("Bowler 1 and Bowler 2 are both required."); continue; }
    const lane = laneCandidates(at(row, "lanes"));
    if (lane.candidates.length === 0) { fail("Lanes is blank."); continue; }

    let bad = false;
    const side = (n: 1 | 2, bowler: string): MatchupSideCells => {
      const f = (base: SideBase) => `${base}${n}` as MatchupField;
      const subText = cellText(at(row, f("sub")));
      const flag = parseSubFlag(subText);
      if (flag === null) { fail(`Sub? value '${subText}' for ${bowler} is not Y or N.`); bad = true; }
      const subFor = cellText(at(row, f("subFor")));
      if (flag === true && subFor === "") { fail(`${bowler} is marked as a substitute but Sub For is blank.`); bad = true; }
      if (flag === false && subFor !== "") {
        issues.push({ level: "warning", code: "subfor_without_flag",
          message: `Matchups row ${rowNumber}: Sub For '${subFor}' is filled but Sub? is not Y for ${bowler} — treated as not a substitute.` });
      }
      const scoreCell = at(row, f("score"));
      const scoreRaw = cellText(scoreCell);
      let score = cellInt(scoreCell);
      if (score !== null && (score < 0 || score > 300)) {
        fail(`score ${score} for ${bowler} is outside 0–300.`); bad = true; score = null;
      } else if (score === null && /^-?\d*\.\d+$/.test(scoreRaw)) {
        fail(`score '${scoreRaw}' for ${bowler} is not a whole number.`); bad = true;
      }
      return {
        bowler, isSub: flag === true, subFor: flag === true ? subFor : "",
        score, scoreRaw, total: cellInt(at(row, f("total"))),
        result: parseResult(cellText(at(row, f("result")))),
        bowlerNumber: cellText(at(row, f("id"))),
      };
    };
    const side1 = side(1, b1);
    const side2 = side(2, b2);
    if (bad) continue;
    rows.push({
      rowNumber, week, lanesText: lane.text, laneCandidates: lane.candidates, laneFromDate: lane.fromDate,
      game, side1, side2,
    });
  }
  return { rows, issues, blankRows };
}

// ------------------------------------------------------ linescores: headers

export const LINESCORE_FIELDS = ["bowler", "week", "game", "total"] as const;
export type LinescoreField = (typeof LINESCORE_FIELDS)[number];
export const LINESCORE_REQUIRED: readonly LinescoreField[] = ["bowler", "week", "game"];
export const LINESCORE_FIELD_LABELS: Record<LinescoreField, string> = {
  bowler: "Bowler", week: "Week", game: "Game", total: "Total",
};

function classifyLinescoreHeaders(headers: string[]): { map: Partial<Record<LinescoreField, number>>; ambiguous: LinescoreField[] } {
  const map: Partial<Record<LinescoreField, number>> = {};
  const ambiguous = new Set<LinescoreField>();
  headers.forEach((h, col) => {
    const n = normalizeHeader(h);
    let field: LinescoreField | null = null;
    if (/^(bowler|bowlername|name|player)$/.test(n)) field = "bowler";
    else if (/^(week|wk|weekno|weeknum|weeknumber)$/.test(n)) field = "week";
    else if (/^(game|gm|gameno|gamenum|gamenumber)$/.test(n)) field = "game";
    else if (/^(total|score|final|finalscore|gametotal|scratch|scratchtotal)$/.test(n)) field = "total";
    if (!field) return;
    if (map[field] !== undefined || ambiguous.has(field)) { ambiguous.add(field); delete map[field]; return; }
    map[field] = col;
  });
  return { map, ambiguous: [...ambiguous] };
}

export function detectLinescoreColumns(grid: Grid): ColumnDetection<LinescoreField> {
  return detectColumns(grid, LINESCORE_REQUIRED, classifyLinescoreHeaders);
}

// ------------------------------------------------------- linescores: blocks

export interface LinescoreFrames { marks: string[]; cumulatives: number[] }

export type LinescoreBlockResult =
  | ({ ok: true } & LinescoreFrames)
  | { ok: false; error: string };

interface Window { row: number; col: number }

function markWindows(rows: readonly (readonly Cell[])[], excluded: ReadonlySet<number>): Window[] {
  const out: Window[] = [];
  rows.forEach((row, r) => {
    for (let s = 0; s + 10 <= row.length; s++) {
      let ok = true;
      for (let i = 0; i < 10 && ok; i++) {
        const c = row[s + i];
        if (excluded.has(s + i) || typeof c !== "string") { ok = false; break; }
        const t = c.trim().replace(/x/g, "X");
        ok = i < 9 ? /^(X|\/|-)$/.test(t) : /^(XXX|XX|X\/|\/X|X|\/|-)$/.test(t);
      }
      if (ok) out.push({ row: r, col: s });
    }
  });
  return out;
}

function cumulativeWindows(rows: readonly (readonly Cell[])[], excluded: ReadonlySet<number>): Window[] {
  const out: Window[] = [];
  rows.forEach((row, r) => {
    for (let s = 0; s + 10 <= row.length; s++) {
      let ok = true;
      let prev = 0;
      for (let i = 0; i < 10 && ok; i++) {
        const n = excluded.has(s + i) ? null : cellInt(row[s + i]);
        if (n === null || n < prev || n > 300) { ok = false; break; }
        prev = n;
      }
      if (ok) out.push({ row: r, col: s });
    }
  });
  return out;
}

/**
 * Read one game's linescore out of its block of rows (the identifying row
 * and the row beneath it). `excluded` are the Bowler / Week / Game / Total
 * columns. A cumulative run must be non-decreasing, end on `total` when a
 * Total is available, and pass the site's frame validation against the
 * marks. The run directly under the marks (or directly after them on the
 * same row) is preferred; if several different readings are still valid the
 * block is rejected rather than guessed.
 */
export function extractLinescoreBlock(
  rows: readonly (readonly Cell[])[], excluded: ReadonlySet<number>, total: number | null,
): LinescoreBlockResult {
  const marksW = markWindows(rows, excluded);
  if (marksW.length === 0) {
    return { ok: false, error: "no run of 10 valid frame marks (X, /, - and a valid 10th frame) was found." };
  }
  const cumW = cumulativeWindows(rows, excluded);
  if (cumW.length === 0) {
    return { ok: false, error: "no run of 10 non-decreasing cumulative totals was found." };
  }
  const tier1 = new Map<string, LinescoreFrames>();
  const tier2 = new Map<string, LinescoreFrames>();
  let totalMismatch: number | null = null;
  let frameError: string | null = null;
  for (const m of marksW) {
    const markCells = (rows[m.row] ?? []).slice(m.col, m.col + 10).map(cellText);
    for (const c of cumW) {
      const cums = (rows[c.row] ?? []).slice(c.col, c.col + 10).map((v) => cellInt(v) ?? -1);
      const associated = (c.row === m.row + 1 && c.col === m.col) || (c.row === m.row && c.col === m.col + 10);
      const final = cums[9] ?? -1;
      if (total !== null && final !== total) {
        if (associated && totalMismatch === null) totalMismatch = final;
        continue;
      }
      const pasted = parseLinescorePaste(`${markCells.join("\t")}\n${cums.join("\t")}`);
      if (!pasted.ok) { if (associated && !frameError) frameError = pasted.error; continue; }
      const numeric = pasted.state.cumulatives.map(Number);
      const built = buildGameFromInput({ marks: pasted.state.marks, cumulatives: numeric });
      if (!built.game) { if (associated && !frameError) frameError = built.errors[0] ?? "frames are inconsistent."; continue; }
      const frames: LinescoreFrames = { marks: pasted.state.marks, cumulatives: numeric };
      (associated ? tier1 : tier2).set(JSON.stringify(frames), frames);
    }
  }
  const chosen = tier1.size > 0 ? tier1 : tier2;
  if (chosen.size === 1) {
    const only = [...chosen.values()][0];
    if (only) return { ok: true, ...only };
  }
  if (chosen.size > 1) {
    return { ok: false, error: "more than one equally valid set of marks and cumulative totals was found; it cannot be read without guessing." };
  }
  if (totalMismatch !== null && total !== null) {
    return { ok: false, error: `final cumulative ${totalMismatch} does not match Total ${total}.` };
  }
  if (frameError) return { ok: false, error: frameError };
  return { ok: false, error: "the marks and cumulative totals found do not form a valid game." };
}

export interface LinescoreRecord {
  rowNumber: number;
  bowler: string;
  week: number;
  game: 1 | 2 | 3;
  total: number | null;
  frames: LinescoreFrames | null;
  /** Why the frames could not be read (frames is null). */
  error: string | null;
}

export interface LinescoreParseResult {
  records: LinescoreRecord[];
  issues: ImportIssue[];
}

export function parseLinescoreRecords(
  grid: Grid, headerRow: number, map: Partial<Record<LinescoreField, number>>,
): LinescoreParseResult {
  const records: LinescoreRecord[] = [];
  const issues: ImportIssue[] = [];
  const bCol = map.bowler, wCol = map.week, gCol = map.game, tCol = map.total;
  if (bCol === undefined || wCol === undefined || gCol === undefined) return { records, issues };
  const excluded = new Set<number>([bCol, wCol, gCol]);
  if (tCol !== undefined) excluded.add(tCol);
  const headerName = normalizeHeader(cellText(grid[headerRow]?.[bCol]));
  const identify = (row: readonly Cell[] | undefined) => {
    if (!row) return null;
    const bowler = cellText(row[bCol]);
    if (bowler === "" || normalizeHeader(bowler) === headerName) return null;
    const week = labelledInt(row[wCol], /^(?:week|wk)\.?\s*(\d+)$/i);
    const game = labelledInt(row[gCol], /^(?:game|gm|g)\.?\s*(\d+)$/i);
    return { bowler, week, game };
  };
  for (let r = headerRow + 1; r < grid.length; r++) {
    const row = grid[r];
    const id = identify(row);
    if (!row || !id) continue;
    const rowNumber = r + 1;
    if (id.week === null || id.week < 1 || (id.game !== 1 && id.game !== 2 && id.game !== 3)) {
      issues.push({ level: "error", code: "linescore_row",
        message: `Linescores row ${rowNumber}: ${id.bowler} has no valid Week / Game (found '${cellText(row[wCol])}' / '${cellText(row[gCol])}').` });
      continue;
    }
    const next = grid[r + 1];
    const block: (readonly Cell[])[] = [row];
    if (next && !isBlankRow(next) && !identify(next)) { block.push(next); r++; }
    let total: number | null = null;
    if (tCol !== undefined) total = cellInt(row[tCol]) ?? cellInt(block[1]?.[tCol]);
    const read = extractLinescoreBlock(block, excluded, total);
    records.push({
      rowNumber, bowler: id.bowler, week: id.week, game: id.game, total,
      frames: read.ok ? { marks: read.marks, cumulatives: read.cumulatives } : null,
      error: read.ok ? null : read.error,
    });
  }
  return { records, issues };
}
