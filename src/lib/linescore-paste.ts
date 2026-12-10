/**
 * v2.0.12 — Excel copy/paste importer for ONE historical game linescore.
 *
 * Pure parser. Input is the clipboard text Excel produces for two rows of
 * cells: frame marks (frames 1–10), then cumulative totals (frames 1–10).
 * Cells are TAB-separated; rows are separated by CRLF / LF / CR.
 *
 * The parser only fills the editor's existing editable state (10 mark
 * strings + 10 cumulative strings). It NEVER saves anything and it does not
 * introduce a second scoring model: the populated state is validated by the
 * same `buildGameFromInput` path the editor and Save Result already use.
 *
 * Tolerated: surrounding whitespace, blank rows, blank cells at the start or
 * end of a row, lowercase "x". Anything else that is ambiguous or malformed
 * is rejected with a message — nothing is guessed.
 */

import { isValidRegulationMark, isValidTenthMark } from "./duckpin";

/** Structurally identical to the editor's `GameEditorState`. */
export interface PastedGameState {
  marks: string[];
  cumulatives: string[];
}

export type LinescorePasteResult =
  | { ok: true; state: PastedGameState }
  | { ok: false; error: string };

export const LINESCORE_PASTE_HELP =
  "Paste 2 Excel rows: frame marks, then cumulative totals.";
export const LINESCORE_PASTE_SUCCESS = "Game populated — review before saving";

/** Split one clipboard row into trimmed cells, dropping blank cells at the
 *  start and end only. Blank cells in the middle are kept (as ""). */
function rowCells(line: string): string[] {
  const cells = line.split("\t").map((c) => c.trim());
  let start = 0;
  let end = cells.length;
  while (start < end && cells[start] === "") start++;
  while (end > start && cells[end - 1] === "") end--;
  return cells.slice(start, end);
}

export function parseLinescorePaste(text: string): LinescorePasteResult {
  const rows = text
    .split(/\r\n|\r|\n/)
    .map(rowCells)
    .filter((cells) => cells.length > 0);

  if (rows.length === 0) {
    return { ok: false, error: "Nothing to import. " + LINESCORE_PASTE_HELP };
  }
  if (rows.length !== 2) {
    return {
      ok: false,
      error:
        `Expected 2 rows (frame marks, then cumulative scores). Found ${rows.length} row` +
        `${rows.length === 1 ? "" : "s"}.`,
    };
  }

  const markCells = rows[0] ?? [];
  const totalCells = rows[1] ?? [];
  const markCount = markCells.filter((c) => c !== "").length;
  const totalCount = totalCells.filter((c) => c !== "").length;
  if (markCount !== 10 || totalCount !== 10) {
    return {
      ok: false,
      error:
        "Expected 10 frame marks and 10 cumulative scores. " +
        `Found ${markCount} marks and ${totalCount} scores.`,
    };
  }
  // 10 values but a blank cell between them: alignment to frames is unknown.
  if (markCells.length !== 10) {
    return {
      ok: false,
      error: "The frame-mark row has a blank cell between marks. Copy 10 adjacent cells.",
    };
  }
  if (totalCells.length !== 10) {
    return {
      ok: false,
      error: "The cumulative-score row has a blank cell between scores. Copy 10 adjacent cells.",
    };
  }

  const marks: string[] = [];
  for (let i = 0; i < 10; i++) {
    const raw = markCells[i] ?? "";
    const mark = raw.replace(/x/g, "X");
    if (i < 9) {
      if (!isValidRegulationMark(mark)) {
        return {
          ok: false,
          error: `Frame ${i + 1}: '${raw}' is not a valid mark for frames 1–9 (use X, /, or -).`,
        };
      }
    } else if (!isValidTenthMark(mark)) {
      return { ok: false, error: `Frame 10: '${raw}' is not a valid 10th-frame mark.` };
    }
    marks.push(mark);
  }

  const cumulatives: string[] = [];
  for (let i = 0; i < 10; i++) {
    const raw = totalCells[i] ?? "";
    if (!/^\d+$/.test(raw)) {
      return {
        ok: false,
        error: `Frame ${i + 1}: cumulative score '${raw}' is not a whole number.`,
      };
    }
    cumulatives.push(String(Number(raw)));
  }

  return { ok: true, state: { marks, cumulatives } };
}

/**
 * Apply a paste to the current editable game. On failure the ORIGINAL state
 * object is returned untouched together with the error.
 */
export function applyLinescorePaste<T extends PastedGameState>(
  current: T,
  text: string,
): { ok: true; state: T } | { ok: false; state: T; error: string } {
  const parsed = parseLinescorePaste(text);
  if (!parsed.ok) return { ok: false, state: current, error: parsed.error };
  return { ok: true, state: { ...current, ...parsed.state } };
}
