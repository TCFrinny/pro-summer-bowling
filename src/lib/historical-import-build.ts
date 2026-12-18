/**
 * v2.0.17 — Bulk historical-season importer: PURE resolve / join / validate.
 *
 *   matchup rows + linescore records + season participants
 *     → one draft per scheduled matchup (Games 1–3 grouped)
 *     → validation report (errors block the import, warnings do not)
 *     → normalized payload for `planHistoricalImport` / the server action.
 *
 * Identity is never guessed. A workbook name resolves only by exact
 * normalized name, then bowler number, then a saved alias of the linked
 * person; anything else is UNRESOLVED until the admin maps it. A
 * substitute's games and linescores belong to the substitute (the actual
 * bowler); the scheduled rostered bowler keeps the schedule slot.
 */

import { computeHistoricalMatch, type HistoricalPointSystem, type HistoricalSideInput } from "./historical-scoring";
import type { GamesBowledMask, NullableGameTriple } from "./historical-partial";
import type {
  GameResultLetter, ImportIssue, LinescoreFrames, LinescoreRecord, MatchupGameRow, MatchupSideCells,
} from "./historical-import-parse";
import { normalizeLaneText } from "./historical-import-parse";
import {
  validateImportOverride,
  type ImportLanePair, type ImportOverride, type ImportParticipant, type ImportPayloadMatch, type ImportPayloadSide,
} from "./historical-import-plan";
import { compareLanePairLabel } from "./lane-pair-order";
import { normalizeName } from "./season-history";

// --------------------------------------------------------- name resolution

export type NameRole = "rostered" | "substitute" | "any";
/** Manual mapping value: leave this linescore-only name out of the import. */
export const IGNORE_NAME = "__ignore__";
/** nameKey → participant ref (or IGNORE_NAME for a linescore-only name). */
export type NameMap = Readonly<Record<string, string>>;

export function nameKey(role: NameRole, name: string): string {
  return `${role}|${normalizeName(name)}`;
}

export type NameResolution =
  | { status: "resolved"; refs: string[]; via: "manual" | "name" | "number" | "alias" }
  | { status: "ignored" }
  | { status: "unresolved"; reason: "not_found" | "ambiguous" };

function resolveInRole(
  pool: readonly ImportParticipant[], name: string, bowlerNumber: string,
): NameResolution {
  const norm = normalizeName(name);
  const byName = pool.filter((p) => normalizeName(p.name) === norm);
  if (byName.length === 1 && byName[0]) return { status: "resolved", refs: [byName[0].ref], via: "name" };
  const num = bowlerNumber.trim();
  if (num !== "") {
    const candidates = byName.length > 1 ? byName : pool;
    const byNumber = candidates.filter((p) => (p.bowlerNumber ?? "").trim() === num);
    if (byNumber.length === 1 && byNumber[0]) return { status: "resolved", refs: [byNumber[0].ref], via: "number" };
  }
  if (byName.length > 1) return { status: "unresolved", reason: "ambiguous" };
  const byAlias = pool.filter((p) => p.aliases.some((a) => normalizeName(a) === norm));
  if (byAlias.length === 1 && byAlias[0]) return { status: "resolved", refs: [byAlias[0].ref], via: "alias" };
  return { status: "unresolved", reason: byAlias.length > 1 ? "ambiguous" : "not_found" };
}

/**
 * Resolve one workbook name against the season's participants. "rostered"
 * and "substitute" return exactly one participant of that role; "any" (a
 * linescore name) may return one per role when the same person is both.
 */
export function resolveImportName(
  participants: readonly ImportParticipant[], role: NameRole, name: string,
  bowlerNumber: string, nameMap: NameMap,
): NameResolution {
  const manual = nameMap[nameKey(role, name)];
  if (manual === IGNORE_NAME && role === "any") return { status: "ignored" };
  if (manual) {
    const hit = participants.find((p) => p.ref === manual && (role === "any" || p.role === role));
    if (hit) return { status: "resolved", refs: [hit.ref], via: "manual" };
  }
  if (role !== "any") return resolveInRole(participants.filter((p) => p.role === role), name, bowlerNumber);
  const r = resolveInRole(participants.filter((p) => p.role === "rostered"), name, bowlerNumber);
  const s = resolveInRole(participants.filter((p) => p.role === "substitute"), name, bowlerNumber);
  if ((r.status === "unresolved" && r.reason === "ambiguous") || (s.status === "unresolved" && s.reason === "ambiguous")) {
    return { status: "unresolved", reason: "ambiguous" };
  }
  const refs = [...(r.status === "resolved" ? r.refs : []), ...(s.status === "resolved" ? s.refs : [])];
  if (refs.length === 0) return { status: "unresolved", reason: "not_found" };
  return { status: "resolved", refs, via: r.status === "resolved" ? r.via : (s.status === "resolved" ? s.via : "name") };
}

// ------------------------------------------------------------------ drafts

export type LinescoreJoin = "matched" | "missing" | "mismatch" | "error" | "not_bowled";

export interface ImportSideDraft {
  scheduledName: string;
  scheduledRef: string | null;
  actualName: string;
  actualRef: string | null;
  isSub: boolean;
  /** "absent" = no score in any of the three games (whole match). */
  status: "rostered" | "substitute" | "absent";
  scores: NullableGameTriple;
  gamesBowled: GamesBowledMask;
  /** Games with no score — must be confirmed as Not Bowled by the admin. */
  unbowledGames: number[];
  linescores: [LinescoreJoin, LinescoreJoin, LinescoreJoin];
  frames: [LinescoreFrames | null, LinescoreFrames | null, LinescoreFrames | null];
  handicap: number | null;
}

export interface ImportMatchDraft {
  key: string;
  weekNumber: number;
  lanesText: string;
  /** Configured lane-pair label, or null when the workbook value is unknown. */
  lanePair: string | null;
  firstRow: number;
  sideA: ImportSideDraft;
  sideB: ImportSideDraft;
  detailMode: "full_linescore" | "game_scores";
  /** A side did not bowl all three games → the points override is required. */
  needsOverride: boolean;
  override: ImportOverride | null;
  /** Points from the existing scoring helper; null until the match is valid. */
  points: { a: number; b: number } | null;
  issues: ImportIssue[];
}

export interface UnresolvedName {
  key: string;
  role: NameRole;
  name: string;
  reason: "not_found" | "ambiguous";
  occurrences: number;
}

export interface ImportBuildInput {
  pointSystem: HistoricalPointSystem;
  participants: readonly ImportParticipant[];
  lanePairs: readonly ImportLanePair[];
  rows: readonly MatchupGameRow[];
  /** null = no linescore workbook loaded. */
  linescores: readonly LinescoreRecord[] | null;
  nameMap: NameMap;
  requireLinescores: boolean;
  /** `${matchKey}|A` / `${matchKey}|B` → admin confirmed the blank games were not bowled. */
  notBowledConfirmed: Readonly<Record<string, boolean>>;
  /** matchKey → points override entered in the preview. */
  overrides: Readonly<Record<string, ImportOverride>>;
}

export interface ImportBuildResult {
  matches: ImportMatchDraft[];
  /** Issues not tied to one match (parse-level problems are added by the caller). */
  issues: ImportIssue[];
  unresolved: UnresolvedName[];
  stats: {
    weeks: number; matchups: number; gameRows: number; linescores: number;
    subAppearances: number; missingLinescores: number; unmatchedLinescores: number;
  };
}

interface SideToken { scheduledName: string; scheduledRef: string | null; token: string }

function gameIndex(game: 1 | 2 | 3): 0 | 1 | 2 { return (game - 1) as 0 | 1 | 2; }

export function buildImportDrafts(input: ImportBuildInput): ImportBuildResult {
  const issues: ImportIssue[] = [];
  const unresolved = new Map<string, UnresolvedName>();
  const byRef = new Map(input.participants.map((p) => [p.ref, p] as const));
  const laneByNorm = new Map<string, string>();
  for (const l of input.lanePairs) if (l.active) laneByNorm.set(normalizeLaneText(l.label), l.label);

  const resolve = (role: NameRole, name: string, bowlerNumber: string): string[] | null => {
    const r = resolveImportName(input.participants, role, name, bowlerNumber, input.nameMap);
    if (r.status === "resolved") return r.refs;
    if (r.status === "ignored") return [];
    const key = nameKey(role, name);
    const prior = unresolved.get(key);
    if (prior) prior.occurrences++;
    else unresolved.set(key, { key, role, name, reason: r.reason, occurrences: 1 });
    return null;
  };

  // ---- group rows into matchups --------------------------------------
  const scheduledOf = (cells: MatchupSideCells): SideToken => {
    const scheduledName = cells.isSub ? cells.subFor : cells.bowler;
    const ref = resolve("rostered", scheduledName, cells.isSub ? "" : cells.bowlerNumber)?.[0] ?? null;
    return { scheduledName, scheduledRef: ref, token: ref ?? `?${normalizeName(scheduledName)}` };
  };
  interface Group {
    key: string; week: number; laneNorm: string; lanesText: string; lanePair: string | null; laneFromDate: boolean;
    firstRow: number; a: SideToken; b: SideToken;
    games: Array<{ row: MatchupGameRow; a: MatchupSideCells; b: MatchupSideCells } | null>;
    issues: ImportIssue[];
  }
  const groups = new Map<string, Group>();
  const sortedRows = [...input.rows].sort((x, y) => x.rowNumber - y.rowNumber);
  for (const row of sortedRows) {
    const s1 = scheduledOf(row.side1);
    const s2 = scheduledOf(row.side2);
    const known = row.laneCandidates.filter((c) => laneByNorm.has(c));
    const laneNorm = (known.length === 1 ? known[0] : row.laneCandidates[0]) ?? "";
    const lanePair = known.length === 1 && known[0] ? (laneByNorm.get(known[0]) ?? null) : null;
    const key = `${row.week}|${laneNorm}|${[s1.token, s2.token].sort().join("~")}`;
    let g = groups.get(key);
    if (!g) {
      g = { key, week: row.week, laneNorm, lanesText: row.lanesText, lanePair, laneFromDate: row.laneFromDate,
        firstRow: row.rowNumber, a: s1, b: s2, games: [null, null, null], issues: [] };
      groups.set(key, g);
    }
    const straight = s1.token === g.a.token;
    const entry = { row, a: straight ? row.side1 : row.side2, b: straight ? row.side2 : row.side1 };
    const prior = g.games[gameIndex(row.game)];
    if (prior) {
      const same = JSON.stringify([prior.a, prior.b]) === JSON.stringify([entry.a, entry.b]);
      g.issues.push({
        level: same ? "warning" : "error", code: "duplicate_row", matchKey: key,
        message: `Week ${row.week} · Lanes ${row.lanesText} · Game ${row.game}: duplicate workbook rows ${prior.row.rowNumber} and ${row.rowNumber}` +
          (same ? " (identical — the second is ignored)." : " with different values."),
      });
      continue;
    }
    g.games[gameIndex(row.game)] = entry;
  }

  // ---- linescore index: participant ref | week | game ------------------
  const lineIndex = new Map<string, LinescoreRecord[]>();
  const usedLines = new Set<LinescoreRecord>();
  for (const rec of input.linescores ?? []) {
    const refs = resolve("any", rec.bowler, "");
    for (const ref of refs ?? []) {
      const k = `${ref}|${rec.week}|${rec.game}`;
      lineIndex.set(k, [...(lineIndex.get(k) ?? []), rec]);
    }
  }

  // ---- one draft per group --------------------------------------------
  let missingLinescores = 0;
  let subAppearances = 0;
  const matches: ImportMatchDraft[] = [];
  for (const g of groups.values()) {
    const where = `Week ${g.week} · Lanes ${g.lanePair ?? g.lanesText}`;
    const mIssues = g.issues;
    const err = (code: string, message: string) => mIssues.push({ level: "error", code, matchKey: g.key, message });
    const warn = (code: string, message: string) => mIssues.push({ level: "warning", code, matchKey: g.key, message });

    if (!g.lanePair) err("lane", `${where}: lane pair "${g.lanesText}" is not configured / active for this season.`);
    else if (g.laneFromDate) warn("lane_date", `${where}: Excel stored the lanes as a date (${g.lanesText}); read as ${g.lanePair}.`);
    g.games.forEach((entry, i) => {
      if (!entry) warn("missing_game_row", `${where} · ${g.a.scheduledName} vs ${g.b.scheduledName}: no row for Game ${i + 1}.`);
    });

    const side = (label: "A" | "B", token: SideToken): ImportSideDraft => {
      const cellsByGame = g.games.map((e) => (e ? (label === "A" ? e.a : e.b) : null));
      const present = cellsByGame.filter((c): c is MatchupSideCells => c !== null);
      const first = present[0];
      const isSub = first?.isSub ?? false;
      const actualName = first?.bowler ?? token.scheduledName;
      if (present.some((c) => c.isSub !== isSub || normalizeName(c.bowler) !== normalizeName(actualName))) {
        err("mixed_bowlers", `${where} · ${token.scheduledName}: different bowlers are listed across the games of this match. Enter this match manually.`);
      }
      const actualRef = isSub
        ? (resolve("substitute", actualName, first?.bowlerNumber ?? "")?.[0] ?? null)
        : token.scheduledRef;
      if (isSub) subAppearances++;
      const scores: NullableGameTriple = [
        cellsByGame[0]?.score ?? null, cellsByGame[1]?.score ?? null, cellsByGame[2]?.score ?? null,
      ];
      const gamesBowled: GamesBowledMask = [scores[0] !== null, scores[1] !== null, scores[2] !== null];
      const unbowledGames = [1, 2, 3].filter((n) => scores[n - 1] === null);
      const absent = unbowledGames.length === 3;
      const handicap = actualRef ? (byRef.get(actualRef)?.handicap ?? null) : null;

      if (unbowledGames.length > 0) {
        const raw = unbowledGames.map((n) => {
          const t = cellsByGame[n - 1]?.scoreRaw ?? "";
          return `Game ${n}${t ? ` ('${t}')` : ""}`;
        }).join(", ");
        if (input.notBowledConfirmed[`${g.key}|${label}`] === true) {
          warn("not_bowled", `${where} · ${actualName}: ${raw} imported as Not Bowled${absent ? " — whole match Absent" : ""}.`);
        } else {
          err("not_bowled_unconfirmed", `${where} · ${actualName}: ${raw} has no score. Not Bowled? Confirm it in the preview, or fix the workbook.`);
        }
      }

      const joins: [LinescoreJoin, LinescoreJoin, LinescoreJoin] = ["not_bowled", "not_bowled", "not_bowled"];
      const frames: ImportSideDraft["frames"] = [null, null, null];
      for (let i = 0; i < 3; i++) {
        const score = scores[i];
        if (score === null || score === undefined) continue;
        const gctx = `${where} · Game ${i + 1} · ${actualName}`;
        const recs = actualRef ? (lineIndex.get(`${actualRef}|${g.week}|${i + 1}`) ?? []) : [];
        for (const rec of recs) usedLines.add(rec);
        const distinct = new Set(recs.map((r) => JSON.stringify(r.frames ?? r.error)));
        const rec = recs[0];
        if (!rec) {
          joins[i] = "missing";
          missingLinescores++;
          if (input.linescores !== null && input.requireLinescores && actualRef) {
            err("linescore_missing", `${gctx}: scored ${score} but no linescore was found.`);
          }
        } else if (distinct.size > 1) {
          joins[i] = "error";
          err("linescore_duplicate", `${gctx}: ${recs.length} different linescores were found (rows ${recs.map((r) => r.rowNumber).join(", ")}).`);
        } else if (!rec.frames) {
          joins[i] = "error";
          err("linescore_unreadable", `${gctx}: linescore row ${rec.rowNumber} could not be read — ${rec.error ?? "unknown problem."}`);
        } else if (rec.frames.cumulatives[9] !== score) {
          joins[i] = "mismatch";
          err("linescore_mismatch", `${gctx}: matchup score ${score} does not match the linescore final cumulative ${String(rec.frames.cumulatives[9])} (row ${rec.rowNumber}).`);
        } else {
          joins[i] = "matched";
          frames[i] = rec.frames;
          if (recs.length > 1) warn("linescore_duplicate", `${gctx}: the same linescore appears ${recs.length} times; one is used.`);
        }
        const cells = cellsByGame[i];
        if (cells && cells.total !== null && handicap !== null && cells.total !== score + handicap) {
          warn("total_mismatch", `${gctx}: workbook Total ${cells.total} differs from scratch ${score} + season handicap ${handicap} = ${score + handicap}.`);
        }
      }
      return {
        scheduledName: token.scheduledName, scheduledRef: token.scheduledRef, actualName, actualRef, isSub,
        status: absent ? "absent" : (isSub ? "substitute" : "rostered"),
        scores, gamesBowled, unbowledGames, linescores: joins, frames, handicap,
      };
    };
    const sideA = side("A", g.a);
    const sideB = side("B", g.b);

    if (sideA.scheduledRef && sideA.scheduledRef === sideB.scheduledRef) {
      err("self_match", `${where}: ${sideA.scheduledName} is scheduled against themselves.`);
    }

    // W/L/T columns are a cross-check only — site scoring stays authoritative.
    for (let i = 0; i < 3; i++) {
      const entry = g.games[i];
      const sa = sideA.scores[i], sb = sideB.scores[i];
      if (!entry || sa == null || sb == null || sideA.handicap === null || sideB.handicap === null) continue;
      const ha = sa + sideA.handicap, hb = sb + sideB.handicap;
      const expectA: GameResultLetter = ha > hb ? "W" : ha < hb ? "L" : "T";
      const expectB: GameResultLetter = expectA === "W" ? "L" : expectA === "L" ? "W" : "T";
      if ((entry.a.result && entry.a.result !== expectA) || (entry.b.result && entry.b.result !== expectB)) {
        warn("result_mismatch",
          `${where} · Game ${i + 1}: workbook result ${entry.a.result ?? "—"}/${entry.b.result ?? "—"} differs from the site's handicap result ` +
          `${expectA}/${expectB} (${sideA.actualName} ${ha} vs ${sideB.actualName} ${hb}). The site's scoring is used.`);
      }
    }

    const bowledSides = [sideA, sideB].filter((s) => s.status !== "absent");
    const scored = bowledSides.flatMap((s) => s.linescores.filter((j) => j !== "not_bowled"));
    const allMatched = scored.length > 0 && scored.every((j) => j === "matched");
    const detailMode: ImportMatchDraft["detailMode"] = allMatched ? "full_linescore" : "game_scores";
    const matchedCount = scored.filter((j) => j === "matched").length;
    if (!allMatched && matchedCount > 0 && scored.every((j) => j === "matched" || j === "missing")) {
      warn("game_scores_only", `${where} · ${sideA.scheduledName} vs ${sideB.scheduledName}: some linescores are missing, so this match imports as game scores only (${matchedCount} matched linescore${matchedCount === 1 ? "" : "s"} not imported).`);
    }

    const needsOverride = sideA.unbowledGames.length > 0 || sideB.unbowledGames.length > 0;
    const override = needsOverride ? (input.overrides[g.key] ?? null) : null;
    if (needsOverride) {
      const bad = validateImportOverride(override, input.pointSystem);
      if (!override) {
        err("override_required", `${where} · ${sideA.scheduledName} vs ${sideB.scheduledName}: this match has an unbowled game. Enter a points override in the preview before importing.`);
      } else if (bad) {
        err("override_invalid", `${where}: ${bad}`);
      }
    }

    let points: ImportMatchDraft["points"] = null;
    if (!mIssues.some((i) => i.level === "error") && sideA.handicap !== null && sideB.handicap !== null) {
      const scoring = (s: ImportSideDraft, handicap: number): HistoricalSideInput => s.status === "absent"
        ? { gameScores: [null, null, null], handicap, participation: { status: "absent" } }
        : { gameScores: s.scores, handicap, participation: { status: s.status } };
      const outcome = computeHistoricalMatch({
        pointSystem: input.pointSystem,
        sideA: scoring(sideA, sideA.handicap), sideB: scoring(sideB, sideB.handicap),
        override: override
          ? { pointsA: override.pointsA, pointsB: override.pointsB, ...(override.reason ? { reason: override.reason } : {}) }
          : null,
      });
      points = { a: outcome.finalPointsA, b: outcome.finalPointsB };
    }

    matches.push({
      key: g.key, weekNumber: g.week, lanesText: g.lanesText, lanePair: g.lanePair, firstRow: g.firstRow,
      sideA, sideB, detailMode, needsOverride, override, points, issues: mIssues,
    });
  }

  // Same scheduled bowler in two matchups of one week.
  const perWeek = new Map<string, ImportMatchDraft[]>();
  for (const m of matches) {
    for (const ref of [m.sideA.scheduledRef, m.sideB.scheduledRef]) {
      if (!ref) continue;
      const k = `${m.weekNumber}|${ref}`;
      perWeek.set(k, [...(perWeek.get(k) ?? []), m]);
    }
  }
  for (const [k, list] of perWeek) {
    if (list.length < 2) continue;
    const name = byRef.get(k.slice(k.indexOf("|") + 1))?.name ?? "A bowler";
    for (const m of list) {
      m.issues.push({ level: "error", code: "double_scheduled", matchKey: m.key,
        message: `Week ${m.weekNumber}: ${name} is scheduled in ${list.length} matchups (lanes ${list.map((x) => x.lanePair ?? x.lanesText).join(", ")}).` });
      m.points = null;
    }
  }

  matches.sort((x, y) => x.weekNumber - y.weekNumber
    || compareLanePairLabel(x.lanePair ?? x.lanesText, y.lanePair ?? y.lanesText) || x.firstRow - y.firstRow);

  const unmatched = (input.linescores ?? []).filter((r) => !usedLines.has(r));
  const unmatchedLinescores = unmatched.length;
  if (unmatchedLinescores > 0) {
    issues.push({ level: "warning", code: "linescore_unmatched",
      message: `${unmatchedLinescores} linescore${unmatchedLinescores === 1 ? "" : "s"} did not match any scored matchup game and will not be imported.` });
  }
  if (input.linescores === null && input.requireLinescores && matches.length > 0) {
    issues.push({ level: "error", code: "linescores_not_loaded",
      message: "No linescore workbook is loaded. Add it, or turn off 'Require linescores for scored games' to import game scores only." });
  }

  return {
    matches, issues, unresolved: [...unresolved.values()].sort((x, y) => x.name.localeCompare(y.name) || x.role.localeCompare(y.role)),
    stats: {
      weeks: new Set(matches.map((m) => m.weekNumber)).size,
      matchups: matches.length, gameRows: input.rows.length,
      linescores: (input.linescores ?? []).length, subAppearances,
      missingLinescores, unmatchedLinescores,
    },
  };
}

/** Every blocking problem: match errors, global errors, unresolved names. */
export function importBlockingErrors(build: ImportBuildResult): ImportIssue[] {
  const out: ImportIssue[] = build.issues.filter((i) => i.level === "error");
  for (const m of build.matches) out.push(...m.issues.filter((i) => i.level === "error"));
  for (const u of build.unresolved) {
    out.push({ level: "error", code: "unresolved_name",
      message: `'${u.name}' (${u.role === "any" ? "linescore workbook" : u.role}) ${u.reason === "ambiguous" ? "matches more than one participant" : "does not match a participant"} for this season.` });
  }
  return out;
}

function payloadSide(s: ImportSideDraft): ImportPayloadSide | null {
  if (!s.scheduledRef) return null;
  if (s.status === "absent") return { status: "absent", actualRef: s.scheduledRef, gamesBowled: null };
  if (!s.actualRef) return null;
  return {
    status: s.status, actualRef: s.actualRef,
    gamesBowled: s.unbowledGames.length > 0 ? [s.gamesBowled[0], s.gamesBowled[1], s.gamesBowled[2]] : null,
  };
}

/** Drafts → the single normalized payload sent to the server. Drafts that
 *  are not fully resolved are left out (the import is blocked anyway). */
export function draftsToPayload(
  drafts: readonly ImportMatchDraft[], replace: Readonly<Record<string, boolean>>,
): ImportPayloadMatch[] {
  const out: ImportPayloadMatch[] = [];
  for (const d of drafts) {
    const a = payloadSide(d.sideA), b = payloadSide(d.sideB);
    if (!a || !b || !d.lanePair || !d.sideA.scheduledRef || !d.sideB.scheduledRef) continue;
    const full = d.detailMode === "full_linescore";
    const line = (s: ImportSideDraft) => (full && s.status !== "absent"
      ? s.frames.map((f) => (f ? { marks: [...f.marks], cumulatives: [...f.cumulatives] } : null)) : null);
    out.push({
      key: d.key, weekNumber: d.weekNumber, lanePair: d.lanePair,
      bowlerARef: d.sideA.scheduledRef, bowlerBRef: d.sideB.scheduledRef,
      action: replace[d.key] === true ? "replace" : "import",
      result: {
        detailMode: d.detailMode, sideA: a, sideB: b,
        gameScoresA: d.sideA.status === "absent" ? null : [...d.sideA.scores] as NullableGameTriple,
        gameScoresB: d.sideB.status === "absent" ? null : [...d.sideB.scores] as NullableGameTriple,
        linescoreA: line(d.sideA), linescoreB: line(d.sideB),
        pointOverride: d.override,
      },
    });
  }
  return out;
}
