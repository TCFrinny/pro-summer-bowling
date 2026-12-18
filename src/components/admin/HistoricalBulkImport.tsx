/**
 * Admin: Bulk Import Historical Season (v2.0.17).
 *
 * Two workbooks (matchups + linescores) are read IN THE BROWSER, matched
 * together and shown as a preview. Selecting or parsing a file never writes
 * anything: the only write is the explicit "Import Historical Data" button,
 * which sends one normalized payload to a single server action. Archived /
 * draft seasons only — the parent section is not rendered for the current
 * season.
 */

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState, type ReactNode } from "react";
import { AlertTriangle, FileSpreadsheet, Loader2, Upload } from "lucide-react";
import {
  adminBulkImportHistoricalSeason, adminGetHistoricalImportContext,
} from "@/lib/historical-repo.functions";
import {
  IGNORE_NAME, buildImportDrafts, draftsToPayload, importBlockingErrors,
  type ImportMatchDraft, type ImportSideDraft, type NameRole,
} from "@/lib/historical-import-build";
import {
  LINESCORE_FIELDS, LINESCORE_FIELD_LABELS, LINESCORE_REQUIRED,
  MATCHUP_FIELDS, MATCHUP_FIELD_LABELS, MATCHUP_REQUIRED,
  columnLetter, detectLinescoreColumns, detectMatchupColumns, parseLinescoreRecords, parseMatchupRows,
  withManualColumns, type ColumnDetection, type ImportIssue,
} from "@/lib/historical-import-parse";
import {
  DEFAULT_IMPORT_OPTIONS, planHistoricalImport,
  type ImportOverride, type ImportPayloadOptions, type PlannedMatch,
} from "@/lib/historical-import-plan";
import { readWorkbookGrids, type LoadedWorkbook } from "@/lib/historical-import-xlsx";
import { sortPersonOptions } from "@/lib/person-sort";

const ACCEPT = ".xlsx,.xls,.csv";
const box = "rounded-md border border-border bg-card p-3";
const input = "rounded border border-border bg-background px-1 text-xs";

interface FileState { book: LoadedWorkbook; sheet: number }

export function HistoricalBulkImport({ seasonId, seasonLabel }: { seasonId: string; seasonLabel: string }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const context = useQuery({
    queryKey: ["admin", "historical", "import-context", seasonId],
    queryFn: () => adminGetHistoricalImportContext({ data: { seasonId } }),
    enabled: open,
  });

  const [matchFile, setMatchFile] = useState<FileState | null>(null);
  const [lineFile, setLineFile] = useState<FileState | null>(null);
  const [matchManual, setMatchManual] = useState<Record<string, number>>({});
  const [lineManual, setLineManual] = useState<Record<string, number>>({});
  const [fileError, setFileError] = useState<string | null>(null);
  const [parsed, setParsed] = useState(false);

  const [options, setOptions] = useState<ImportPayloadOptions>(DEFAULT_IMPORT_OPTIONS);
  const [requireLinescores, setRequireLinescores] = useState(true);
  const [nameMap, setNameMap] = useState<Record<string, string>>({});
  const [notBowled, setNotBowled] = useState<Record<string, boolean>>({});
  const [overrideText, setOverrideText] = useState<Record<string, { a: string; b: string }>>({});
  const [replace, setReplace] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);

  async function pick(kind: "match" | "line", file: File | undefined) {
    setFileError(null); setParsed(false); setDone(null); setFailed(null);
    if (!file) { if (kind === "match") setMatchFile(null); else setLineFile(null); return; }
    try {
      const book = await readWorkbookGrids(await file.arrayBuffer(), file.name);
      if (kind === "match") { setMatchFile({ book, sheet: 0 }); setMatchManual({}); }
      else { setLineFile({ book, sheet: 0 }); setLineManual({}); }
    } catch (e) {
      setFileError(e instanceof Error ? e.message : "The file could not be read.");
    }
  }

  const matchGrid = matchFile?.book.sheets[matchFile.sheet]?.grid ?? null;
  const lineGrid = lineFile?.book.sheets[lineFile.sheet]?.grid ?? null;
  const matchCols = useMemo(
    () => (matchGrid ? withManualColumns(detectMatchupColumns(matchGrid), MATCHUP_REQUIRED, matchManual) : null),
    [matchGrid, matchManual],
  );
  const lineCols = useMemo(
    () => (lineGrid ? withManualColumns(detectLinescoreColumns(lineGrid), LINESCORE_REQUIRED, lineManual) : null),
    [lineGrid, lineManual],
  );
  const matchParse = useMemo(
    () => (parsed && matchGrid && matchCols?.confident ? parseMatchupRows(matchGrid, matchCols.headerRow, matchCols.map) : null),
    [parsed, matchGrid, matchCols],
  );
  const lineParse = useMemo(
    () => (parsed && lineGrid && lineCols?.confident ? parseLinescoreRecords(lineGrid, lineCols.headerRow, lineCols.map) : null),
    [parsed, lineGrid, lineCols],
  );

  const overrides = useMemo(() => {
    const out: Record<string, ImportOverride> = {};
    for (const [key, t] of Object.entries(overrideText)) {
      if (t.a.trim() === "" || t.b.trim() === "") continue;
      const a = Number(t.a), b = Number(t.b);
      if (Number.isFinite(a) && Number.isFinite(b)) out[key] = { pointsA: a, pointsB: b, reason: "Bulk import: unbowled game" };
    }
    return out;
  }, [overrideText]);

  const state = context.data;
  const preview = useMemo(() => {
    if (!state || !matchParse) return null;
    const build = buildImportDrafts({
      pointSystem: state.pointSystem, participants: state.participants, lanePairs: state.lanePairs,
      rows: matchParse.rows, linescores: lineParse ? lineParse.records : null,
      nameMap, requireLinescores, notBowledConfirmed: notBowled, overrides,
    });
    const payload = draftsToPayload(build.matches, replace);
    const plan = planHistoricalImport(state, payload, options);
    const planByKey = new Map(plan.matches.map((p) => [p.key, p] as const));
    const parseIssues = [...matchParse.issues, ...(lineParse?.issues ?? [])];
    const buildErrors = importBlockingErrors(build);
    const errors = [
      ...parseIssues.filter((i) => i.level === "error").map((i) => i.message),
      ...buildErrors.map((i) => i.message),
      // Planner errors only matter once the workbook itself is clean.
      ...(buildErrors.length === 0 ? plan.errors : []),
    ];
    const warnings = [
      ...parseIssues.filter((i) => i.level === "warning"),
      ...build.issues.filter((i) => i.level === "warning"),
      ...build.matches.flatMap((m) => m.issues.filter((i) => i.level === "warning")),
    ].map((i) => i.message);
    return { build, payload, plan, planByKey, errors: [...new Set(errors)], warnings: [...new Set(warnings)] };
  }, [state, matchParse, lineParse, nameMap, requireLinescores, notBowled, overrides, replace, options]);

  const publishedTouched = preview?.plan.publishedWeeksTouched ?? [];
  const toSend = preview ? preview.payload.filter((m) => preview.planByKey.get(m.key)?.action !== "skip") : [];
  const somethingToDo = !!preview && (preview.plan.counts.write > 0 || preview.plan.weeksToPublish.length > 0);
  const canImport = !!preview && preview.errors.length === 0 && somethingToDo && !busy
    && (publishedTouched.length === 0 || options.allowPublished);

  async function runImport() {
    if (!preview || !canImport) return;
    const { plan } = preview;
    let confirmPublishedRisk = false;
    if (publishedTouched.length > 0) {
      confirmPublishedRisk = window.confirm(
        `HIGH RISK: Week ${publishedTouched.join(", ")} is already PUBLISHED and visible to the public.\n\n` +
        "This import will change published schedule slots or results. Continue?",
      );
      if (!confirmPublishedRisk) return;
    }
    const removed = plan.matches.reduce((n, p) => n + p.removes.length, 0);
    if (!window.confirm(
      `Import into ${seasonLabel}?\n\n` +
      `${plan.counts.write} matchup(s) will be written, ${plan.counts.same} already match, ${plan.counts.skip} conflict(s) skipped.` +
      (plan.weeksToCreate.length ? `\nWeeks created: ${plan.weeksToCreate.join(", ")}.` : "") +
      (removed ? `\n${removed} existing schedule slot(s) and their results will be REPLACED.` : "") +
      (plan.weeksToPublish.length ? `\nWeeks published: ${plan.weeksToPublish.join(", ")}.` : ""),
    )) return;
    setBusy(true); setDone(null); setFailed(null);
    try {
      const r = await adminBulkImportHistoricalSeason({
        data: { seasonId, options: { ...options, confirmPublishedRisk }, matches: toSend },
      });
      setDone(
        `Imported: ${r.resultsWritten} result(s), ${r.slotsCreated} schedule slot(s), ${r.weeksCreated} week(s) created` +
        `${r.slotsRemoved ? `, ${r.slotsRemoved} slot(s) replaced` : ""}${r.weeksPublished ? `, ${r.weeksPublished} week(s) published` : ""}. ` +
        `${r.unchanged} unchanged, ${r.skipped} skipped. ` +
        (r.snapshotRebuilt ? "Snapshot rebuilt." : r.snapshotError
          ? `Data was saved but the snapshot rebuild failed: ${r.snapshotError}` : "Snapshot not rebuilt."),
      );
      setReplace({});
      await qc.invalidateQueries({ queryKey: ["admin", "historical"] });
    } catch (e) {
      setFailed(e instanceof Error ? e.message : "Import failed.");
      await qc.invalidateQueries({ queryKey: ["admin", "historical"] });
    } finally { setBusy(false); }
  }

  const personOptions = (role: NameRole) => sortPersonOptions(
    (state?.participants ?? []).filter((p) => role === "any" || p.role === role)
      .map((p) => ({ id: p.ref, name: p.name, bowlerNumber: p.bowlerNumber, role: p.role })),
  );
  const conflictKeys = preview ? preview.plan.matches.filter((p) => p.status === "CONFLICT").map((p) => p.key) : [];

  return (
    <div className={`mt-4 ${box}`}>
      <button type="button" onClick={() => setOpen(!open)} aria-expanded={open}
        className="flex w-full items-center gap-2 text-left text-sm font-semibold">
        <FileSpreadsheet className="h-4 w-4" /> Bulk Import Historical Season
        <span className="ml-auto text-xs font-normal text-muted-foreground">{open ? "Hide" : "Open"}</span>
      </button>
      {open && (
        <div className="mt-3 space-y-3 text-xs">
          <p className="text-muted-foreground">
            Choose the matchups workbook and the linescore workbook (.xlsx, .xls or .csv). Files are read in this
            browser and nothing is saved until you press Import Historical Data. Rostered bowlers, substitutes and
            lane pairs must already be set up for this season.
          </p>
          {context.isLoading && <p className="flex items-center gap-1 text-muted-foreground"><Loader2 className="h-3 w-3 animate-spin" /> Loading season…</p>}
          {context.error && <p role="alert" className="text-destructive">{context.error instanceof Error ? context.error.message : "Season could not be loaded."}</p>}

          <div className="grid gap-3 md:grid-cols-2">
            <FilePicker title="1. Matchups / scores workbook" hint="One row per game: Week, Lanes, Game, Bowler 1, Sub?, Sub For, B1 Score…"
              file={matchFile} onPick={(f) => pick("match", f)}
              onSheet={(i) => { if (matchFile) { setMatchFile({ ...matchFile, sheet: i }); setMatchManual({}); setParsed(false); } }}
              detection={matchCols} fields={MATCHUP_FIELDS} required={MATCHUP_REQUIRED} labels={MATCHUP_FIELD_LABELS}
              onMap={(f, col) => { setMatchManual({ ...matchManual, [f]: col }); setParsed(false); }} />
            <FilePicker title="2. Linescore workbook" hint="Two rows per game: Bowler, Week, Game with frame marks, then cumulative totals."
              file={lineFile} onPick={(f) => pick("line", f)}
              onSheet={(i) => { if (lineFile) { setLineFile({ ...lineFile, sheet: i }); setLineManual({}); setParsed(false); } }}
              detection={lineCols} fields={LINESCORE_FIELDS} required={LINESCORE_REQUIRED} labels={LINESCORE_FIELD_LABELS}
              onMap={(f, col) => { setLineManual({ ...lineManual, [f]: col }); setParsed(false); }} />
          </div>
          {fileError && <p role="alert" className="text-destructive">{fileError}</p>}

          <div className="flex flex-wrap items-center gap-2">
            <button type="button" onClick={() => { setParsed(true); setDone(null); setFailed(null); }}
              disabled={!state || !matchCols?.confident || (!!lineFile && !lineCols?.confident)}
              className="rounded-md bg-primary px-2 py-1 text-xs text-primary-foreground disabled:opacity-60">
              Parse &amp; preview
            </button>
            <span className="text-muted-foreground">
              {!matchFile ? "Choose the matchups workbook to begin."
                : !matchCols?.confident ? "Map the required matchup columns first."
                : lineFile && !lineCols?.confident ? "Map the required linescore columns first."
                : parsed ? "Preview below — nothing has been saved." : "Ready to parse. Nothing is saved by parsing."}
            </span>
          </div>

          {preview && (
            <>
              <fieldset className={box}>
                <legend className="px-1 font-semibold">Import options</legend>
                <div className="grid gap-1 md:grid-cols-2">
                  <Check label="Create missing historical weeks" checked={options.createMissingWeeks}
                    onChange={(v) => setOptions({ ...options, createMissingWeeks: v })} />
                  <Check label="Create/update schedule slots" checked={options.writeSchedule}
                    onChange={(v) => setOptions({ ...options, writeSchedule: v })} />
                  <Check label="Import results" checked={options.importResults}
                    onChange={(v) => setOptions({ ...options, importResults: v })} />
                  <Check label="Rebuild snapshot after import" checked={options.rebuildSnapshot || options.importResults}
                    disabled={options.importResults}
                    onChange={(v) => setOptions({ ...options, rebuildSnapshot: v })} />
                  <Check label="Publish imported weeks" checked={options.publishImportedWeeks}
                    onChange={(v) => setOptions({ ...options, publishImportedWeeks: v })} />
                  <Check label="Require linescores for scored games" checked={requireLinescores}
                    onChange={setRequireLinescores} />
                </div>
                {!requireLinescores && (
                  <p className="mt-1 text-muted-foreground">
                    A match with a missing linescore is imported as game scores only. Frames are never made up from a final score.
                  </p>
                )}
              </fieldset>

              <div className="grid grid-cols-2 gap-2 md:grid-cols-6">
                <Count label="Weeks detected" value={preview.build.stats.weeks} />
                <Count label="Matchups detected" value={preview.build.stats.matchups} />
                <Count label="Game rows detected" value={preview.build.stats.gameRows} />
                <Count label="Linescores detected" value={preview.build.stats.linescores} />
                <Count label="Sub appearances" value={preview.build.stats.subAppearances} />
                <Count label="Missing linescores" value={preview.build.stats.missingLinescores} />
                <Count label="New records" value={preview.plan.counts.new} />
                <Count label="Existing same" value={preview.plan.counts.same} />
                <Count label="Conflicts" value={preview.plan.counts.conflict} />
                <Count label="Warnings" value={preview.warnings.length} />
                <Count label="Errors" value={preview.errors.length} bad={preview.errors.length > 0} />
                <Count label="Unresolved names" value={preview.build.unresolved.length} bad={preview.build.unresolved.length > 0} />
              </div>

              {preview.build.unresolved.length > 0 && (
                <div className={box}>
                  <h4 className="mb-1 font-semibold">Unresolved names</h4>
                  <p className="mb-2 text-muted-foreground">
                    Names are matched exactly, never by similarity. Pick the season participant for each name; the choice applies to every row with that name.
                  </p>
                  <ul className="space-y-1">
                    {preview.build.unresolved.map((u) => (
                      <li key={u.key} className="flex flex-wrap items-center gap-2">
                        <span className="font-medium">{u.name}</span>
                        <span className="text-muted-foreground">
                          {u.role === "rostered" ? "scheduled bowler" : u.role === "substitute" ? "substitute" : "linescore workbook"}
                          {" · "}{u.occurrences} row{u.occurrences === 1 ? "" : "s"}
                          {u.reason === "ambiguous" ? " · matches more than one participant" : ""}
                        </span>
                        <select aria-label={`Participant for ${u.name}`} className={`${input} ml-auto max-w-56`}
                          value={nameMap[u.key] ?? ""}
                          onChange={(e) => setNameMap({ ...nameMap, [u.key]: e.target.value })}>
                          <option value="">Choose participant…</option>
                          {u.role === "any" && <option value={IGNORE_NAME}>Ignore these linescores</option>}
                          {personOptions(u.role).map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.name}{p.bowlerNumber ? ` (#${p.bowlerNumber})` : ""}{p.role === "substitute" ? " · sub" : ""}
                            </option>
                          ))}
                        </select>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              <IssueList title="Errors — fix these before importing" items={preview.errors} bad />
              <IssueList title="Warnings" items={preview.warnings} />

              {publishedTouched.length > 0 && (
                <div role="alert" className="rounded-md border border-destructive p-2">
                  <p className="flex items-center gap-1 font-semibold text-destructive">
                    <AlertTriangle className="h-3.5 w-3.5" /> High risk: Week {publishedTouched.join(", ")} is already published and would be modified.
                  </p>
                  <Check label={`I understand published Week ${publishedTouched.join(", ")} will be changed`}
                    checked={options.allowPublished} onChange={(v) => setOptions({ ...options, allowPublished: v })} />
                </div>
              )}

              {conflictKeys.length > 0 && (
                <div className="flex flex-wrap items-center gap-2">
                  <span>{conflictKeys.length} conflict{conflictKeys.length === 1 ? "" : "s"} with existing data — skipped unless you choose Replace.</span>
                  <button type="button" className="rounded border border-border px-2 py-0.5 hover:bg-accent"
                    onClick={() => {
                      if (!window.confirm(`Replace ALL ${conflictKeys.length} conflicting matchups? Their existing schedule slots and results will be overwritten.`)) return;
                      setReplace(Object.fromEntries(conflictKeys.map((k) => [k, true])));
                    }}>Replace all conflicts</button>
                  <button type="button" className="rounded border border-border px-2 py-0.5 hover:bg-accent"
                    onClick={() => setReplace({})}>Skip all conflicts</button>
                </div>
              )}

              <div className="space-y-1">
                {[...new Set(preview.build.matches.map((m) => m.weekNumber))].map((week) => {
                  const list = preview.build.matches.filter((m) => m.weekNumber === week);
                  const published = state?.weeks.find((w) => w.weekNumber === week)?.published === true;
                  const exists = state?.weeks.some((w) => w.weekNumber === week) === true;
                  const errs = list.filter((m) => m.issues.some((i) => i.level === "error")
                    || (preview.planByKey.get(m.key)?.errors.length ?? 0) > 0).length;
                  return (
                    <details key={week} className="rounded-md border border-border bg-background">
                      <summary className="cursor-pointer px-2 py-1 font-medium">
                        Week {week} · {list.length} matchup{list.length === 1 ? "" : "s"}
                        {!exists && <span className="ml-2 text-muted-foreground">new week</span>}
                        {published && <span className="ml-2 text-destructive">published</span>}
                        {errs > 0 && <span className="ml-2 text-destructive">{errs} with errors</span>}
                      </summary>
                      <div className="divide-y divide-border border-t border-border">
                        {list.map((m) => (
                          <MatchRow key={m.key} draft={m} planned={preview.planByKey.get(m.key) ?? null}
                            replace={replace[m.key] === true}
                            onReplace={(v) => setReplace({ ...replace, [m.key]: v })}
                            notBowled={notBowled} onNotBowled={(k, v) => setNotBowled({ ...notBowled, [k]: v })}
                            override={overrideText[m.key] ?? { a: "", b: "" }}
                            onOverride={(v) => setOverrideText({ ...overrideText, [m.key]: v })}
                            pointSystem={state?.pointSystem ?? 7} />
                        ))}
                      </div>
                    </details>
                  );
                })}
              </div>

              <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
                <button type="button" onClick={runImport} disabled={!canImport}
                  className="inline-flex items-center gap-1 rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground disabled:opacity-60">
                  {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />}
                  Import Historical Data
                </button>
                <span className="text-muted-foreground">
                  {preview.errors.length > 0 ? `${preview.errors.length} error(s) must be fixed first.`
                    : !somethingToDo ? "Nothing to import — everything already matches or is skipped."
                    : publishedTouched.length > 0 && !options.allowPublished ? "Acknowledge the published-week change above."
                    : `${preview.plan.counts.write} matchup(s) will be written in one batch.`}
                </span>
              </div>
            </>
          )}
          {done && <p role="status" className="rounded-md border border-border bg-accent p-2">{done}</p>}
          {failed && <p role="alert" className="rounded-md border border-destructive p-2 text-destructive">{failed}</p>}
        </div>
      )}
    </div>
  );
}

function Check({ label, checked, onChange, disabled }: {
  label: string; checked: boolean; onChange: (v: boolean) => void; disabled?: boolean;
}) {
  return (
    <label className="flex items-center gap-1.5">
      <input type="checkbox" checked={checked} disabled={disabled === true} onChange={(e) => onChange(e.target.checked)} />
      {label}
    </label>
  );
}

function Count({ label, value, bad }: { label: string; value: number; bad?: boolean }) {
  return (
    <div className={`rounded-md border bg-card px-2 py-1 ${bad ? "border-destructive" : "border-border"}`}>
      <div className="text-[9px] uppercase tracking-widest text-muted-foreground">{label}</div>
      <div className={`text-sm font-semibold ${bad ? "text-destructive" : ""}`}>{value}</div>
    </div>
  );
}

function IssueList({ title, items, bad }: { title: string; items: string[]; bad?: boolean }) {
  const [all, setAll] = useState(false);
  if (items.length === 0) return null;
  const shown = all ? items : items.slice(0, 15);
  return (
    <div className={`rounded-md border p-2 ${bad ? "border-destructive" : "border-border"}`} role={bad ? "alert" : undefined}>
      <h4 className={`mb-1 font-semibold ${bad ? "text-destructive" : ""}`}>{title} ({items.length})</h4>
      <ul className="list-disc space-y-0.5 pl-4">
        {shown.map((t) => <li key={t}>{t}</li>)}
      </ul>
      {items.length > 15 && (
        <button type="button" className="mt-1 underline" onClick={() => setAll(!all)}>
          {all ? "Show fewer" : `Show all ${items.length}`}
        </button>
      )}
    </div>
  );
}

function FilePicker<F extends string>({ title, hint, file, onPick, onSheet, detection, fields, required, labels, onMap }: {
  title: string; hint: string; file: FileState | null;
  onPick: (f: File | undefined) => void; onSheet: (i: number) => void;
  detection: ColumnDetection<F> | null; fields: readonly F[]; required: readonly F[];
  labels: Record<F, string>; onMap: (field: F, col: number) => void;
}) {
  const [adjust, setAdjust] = useState(false);
  const showMapping = !!detection && (!detection.confident || adjust);
  return (
    <div className={box}>
      <label className="block font-semibold">
        {title}
        <input type="file" accept={ACCEPT} className="mt-1 block w-full text-xs font-normal"
          onChange={(e) => onPick(e.target.files?.[0])} />
      </label>
      <p className="mt-1 text-muted-foreground">{hint}</p>
      {file && file.book.sheets.length > 1 && (
        <label className="mt-2 flex items-center gap-2">
          Worksheet
          <select className={input} value={file.sheet} onChange={(e) => onSheet(Number(e.target.value))}>
            {file.book.sheets.map((s, i) => <option key={s.name} value={i}>{s.name}</option>)}
          </select>
        </label>
      )}
      {detection && (
        <p className="mt-2">
          {detection.confident
            ? <>Columns found on row {detection.headerRow + 1}. <button type="button" className="underline" onClick={() => setAdjust(!adjust)}>{adjust ? "Hide columns" : "Adjust columns"}</button></>
            : <span className="text-destructive">Some required columns could not be identified{detection.ambiguous.length ? ` (more than one match for: ${detection.ambiguous.map((f) => labels[f]).join(", ")})` : ""}. Choose them below — nothing is guessed.</span>}
        </p>
      )}
      {showMapping && detection && (
        <div className="mt-2 grid grid-cols-2 gap-1">
          {fields.map((f) => (
            <label key={f} className="flex items-center justify-between gap-1">
              <span>{labels[f]}{required.includes(f) ? " *" : ""}</span>
              <select className={`${input} max-w-36`} value={detection.map[f] ?? -1}
                onChange={(e) => onMap(f, Number(e.target.value))}>
                <option value={-1}>— not mapped —</option>
                {detection.headers.map((h, i) => (
                  <option key={i} value={i}>{columnLetter(i)}{h ? `: ${h}` : ""}</option>
                ))}
              </select>
            </label>
          ))}
        </div>
      )}
    </div>
  );
}

function SideCell({ side }: { side: ImportSideDraft }) {
  return (
    <div className="min-w-0">
      <div className="truncate font-medium">
        {side.scheduledName}
        {side.isSub && <span className="font-normal text-muted-foreground"> · sub: {side.actualName}</span>}
        {side.status === "absent" && <span className="font-normal text-muted-foreground"> · absent</span>}
      </div>
      <div className="flex flex-wrap gap-x-2 text-muted-foreground">
        {side.scores.map((s, i) => {
          const j = side.linescores[i];
          const tag: ReactNode = j === "matched" ? "✓ linescore" : j === "missing" ? "no linescore"
            : j === "not_bowled" ? "not bowled?" : "✗ linescore";
          return (
            <span key={i} className={j === "mismatch" || j === "error" ? "text-destructive" : ""}>
              G{i + 1} {s ?? "—"} <span className="text-[10px]">{tag}</span>
            </span>
          );
        })}
      </div>
    </div>
  );
}

function MatchRow({ draft, planned, replace, onReplace, notBowled, onNotBowled, override, onOverride, pointSystem }: {
  draft: ImportMatchDraft; planned: PlannedMatch | null;
  replace: boolean; onReplace: (v: boolean) => void;
  notBowled: Record<string, boolean>; onNotBowled: (key: string, v: boolean) => void;
  override: { a: string; b: string }; onOverride: (v: { a: string; b: string }) => void;
  pointSystem: number;
}) {
  const errors = [...draft.issues.filter((i: ImportIssue) => i.level === "error").map((i) => i.message), ...(planned?.errors ?? [])];
  const warnings = draft.issues.filter((i) => i.level === "warning").map((i) => i.message);
  const status = planned?.status ?? (errors.length > 0 ? "ERROR" : "—");
  const points = planned && planned.pointsA !== null && planned.pointsB !== null
    ? (planned.swapped ? { a: planned.pointsB, b: planned.pointsA } : { a: planned.pointsA, b: planned.pointsB })
    : draft.points;
  return (
    <div className="p-2">
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-2 md:grid-cols-[5rem_minmax(0,1fr)_minmax(0,1fr)_auto]">
        <div className="text-muted-foreground">Lanes {draft.lanePair ?? draft.lanesText}</div>
        <SideCell side={draft.sideA} />
        <SideCell side={draft.sideB} />
        <div className="text-right">
          <div className={`font-semibold ${status === "CONFLICT" || status === "ERROR" ? "text-destructive" : ""}`}>{status}</div>
          <div className="text-muted-foreground">
            {points ? `${points.a}–${points.b} pts` : "points —"} · {draft.detailMode === "full_linescore" ? "linescores" : "game scores"}
          </div>
          {planned?.status === "CONFLICT" && (
            <select aria-label="Conflict action" className={`${input} mt-1`} value={replace ? "replace" : "skip"}
              onChange={(e) => onReplace(e.target.value === "replace")}>
              <option value="skip">Skip</option>
              <option value="replace">Replace</option>
            </select>
          )}
        </div>
      </div>
      {planned && planned.removes.length > 0 && (
        <p className="mt-1 text-destructive">
          Replace removes {planned.removes.length} existing schedule slot{planned.removes.length === 1 ? "" : "s"}
          {planned.removes.some((r) => r.hasResult) ? " and saved result(s)" : ""} for these bowlers in this week.
        </p>
      )}
      {(["A", "B"] as const).map((label) => {
        const side = label === "A" ? draft.sideA : draft.sideB;
        if (side.unbowledGames.length === 0) return null;
        const key = `${draft.key}|${label}`;
        return (
          <label key={label} className="mt-1 flex items-center gap-1.5">
            <input type="checkbox" checked={notBowled[key] === true} onChange={(e) => onNotBowled(key, e.target.checked)} />
            Confirm {side.actualName} did not bowl Game {side.unbowledGames.join(", ")}
            {side.unbowledGames.length === 3 ? " (whole match absent)" : ""}
          </label>
        );
      })}
      {draft.needsOverride && (
        <div className="mt-1 flex flex-wrap items-center gap-1.5">
          Points override (0–{pointSystem}, half points allowed):
          <input aria-label={`Override points for ${draft.sideA.scheduledName}`} type="number" min={0} max={pointSystem} step={0.5}
            className={`${input} w-14 text-right`} value={override.a} onChange={(e) => onOverride({ ...override, a: e.target.value })} />
          <span>–</span>
          <input aria-label={`Override points for ${draft.sideB.scheduledName}`} type="number" min={0} max={pointSystem} step={0.5}
            className={`${input} w-14 text-right`} value={override.b} onChange={(e) => onOverride({ ...override, b: e.target.value })} />
        </div>
      )}
      {errors.length > 0 && (
        <ul className="mt-1 list-disc pl-4 text-destructive">{[...new Set(errors)].map((t) => <li key={t}>{t}</li>)}</ul>
      )}
      {warnings.length > 0 && (
        <ul className="mt-1 list-disc pl-4 text-muted-foreground">{warnings.map((t) => <li key={t}>{t}</li>)}</ul>
      )}
    </div>
  );
}
