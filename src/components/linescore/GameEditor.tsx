/**
 * 10-frame linescore editor for admin result entry.
 *
 * Two inputs per frame: MARK (compact notation) and RUNNING TOTAL. The
 * final frame-10 running total IS the game's scratch score. Validation
 * happens in `buildGameFromInput`; this component just renders the grid
 * and reports the current parse result upstream via `onChange`.
 */

import { useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { buildGameFromInput, type GameBuildResult } from "@/lib/frame-input";
import { LINESCORE_PASTE_HELP, LINESCORE_PASTE_SUCCESS } from "@/lib/linescore-paste";
import { applyLinescorePasteToGame } from "@/lib/historical-partial";

export interface GameEditorState {
  marks: string[];         // length 10
  cumulatives: string[];   // length 10 (raw text so admin can clear)
}

export function emptyGameEditorState(): GameEditorState {
  return { marks: Array(10).fill(""), cumulatives: Array(10).fill("") };
}

export interface GameEditorProps {
  label: string;
  value: GameEditorState;
  onChange: (next: GameEditorState) => void;
  onResult?: (result: GameBuildResult) => void;
  /** Stable prefix for data-testids, e.g. `side-A-g1`. Each frame's mark
   *  input becomes `${testPrefix}-mark-${i}` and cumulative
   *  `${testPrefix}-cum-${i}` where `i` is 0..9. */
  testPrefix?: string;
  /** Show the "Paste Linescore" Excel importer (historical entry only).
   *  Pasting only fills the editable fields — it never saves. */
  enablePaste?: boolean;
  /** Archived partial matches only. When `onBowledChange` is supplied a
   *  per-game "Bowled" checkbox is shown; `bowled === false` hides the
   *  frame fields and the paste importer for this game. */
  bowled?: boolean;
  onBowledChange?: (bowled: boolean) => void;
}

export function GameEditor({
  label, value, onChange, onResult, testPrefix, enablePaste, bowled, onBowledChange,
}: GameEditorProps) {
  const isBowled = bowled !== false;
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteText, setPasteText] = useState("");
  const [pasteError, setPasteError] = useState<string | null>(null);
  const [pasteDone, setPasteDone] = useState(false);

  const populateFromPaste = () => {
    const applied = applyLinescorePasteToGame(isBowled, value, pasteText);
    if (!applied.ok) {
      setPasteError(applied.error);
      setPasteDone(false);
      return;
    }
    onChange(applied.state);
    setPasteText("");
    setPasteError(null);
    setPasteOpen(false);
    setPasteDone(true);
  };

  const result = useMemo(() => {
    // Only attempt to build when every field has content — otherwise we'd
    // spam errors while the admin is still typing.
    const complete = value.marks.every((m) => m.trim() !== "") &&
      value.cumulatives.every((c) => c.trim() !== "");
    if (!complete) {
      return { game: null, errors: [] } satisfies GameBuildResult;
    }
    const cums = value.cumulatives.map((c) => Number(c));
    return buildGameFromInput({ marks: value.marks, cumulatives: cums });
  }, [value]);

  // Notify parent whenever result changes.
  useMemo(() => { onResult?.(result); return null; }, [result, onResult]);

  const setMark = (i: number, v: string) => {
    setPasteDone(false);
    const marks = [...value.marks];
    marks[i] = v;
    onChange({ ...value, marks });
  };
  const setCum = (i: number, v: string) => {
    setPasteDone(false);
    const cumulatives = [...value.cumulatives];
    cumulatives[i] = v;
    onChange({ ...value, cumulatives });
  };

  const currentScratch = result.game?.scratchTotal ?? null;

  const bowledToggle = onBowledChange ? (
    <label className="flex items-center gap-1 text-[10px] text-muted-foreground">
      <input
        type="checkbox"
        checked={isBowled}
        onChange={(e) => {
          setPasteOpen(false);
          setPasteText("");
          setPasteError(null);
          setPasteDone(false);
          onBowledChange(e.target.checked);
        }}
        data-testid={testPrefix ? `${testPrefix}-bowled` : undefined}
      />
      Bowled
    </label>
  ) : null;

  if (!isBowled) {
    return (
      <div className="rounded-md border border-dashed border-border bg-background/20 p-2">
        <div className="flex items-center gap-2">
          <div className="text-[10px] uppercase tracking-widest text-muted-foreground">{label}</div>
          {bowledToggle}
          <span
            className="ml-auto text-[11px] text-muted-foreground"
            data-testid={testPrefix ? `${testPrefix}-not-bowled` : undefined}
          >
            Absent this game — not bowled, no score recorded
          </span>
        </div>
      </div>
    );
  }

  return (
    <div className="rounded-md border border-border bg-background/40 p-2">
      <div className="mb-1 flex items-center justify-between">
        <div className="flex items-center gap-2">
          <div className="text-[10px] uppercase tracking-widest text-muted-foreground">
            {label}
          </div>
          {bowledToggle}
          {enablePaste && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-6 px-2 text-[10px]"
              onClick={() => {
                setPasteOpen((o) => !o);
                setPasteError(null);
              }}
              data-testid={testPrefix ? `${testPrefix}-paste-toggle` : undefined}
            >
              {pasteOpen ? "Cancel Paste" : "Paste Linescore"}
            </Button>
          )}
        </div>
        <div className="text-xs">
          {currentScratch != null ? (
            <span className="font-display text-base text-gold">{currentScratch}</span>
          ) : result.errors.length > 0 ? (
            <span className="text-destructive">{result.errors.length} error(s)</span>
          ) : (
            <span className="text-muted-foreground">—</span>
          )}
        </div>
      </div>
      {enablePaste && pasteOpen && (
        <div className="mb-2 space-y-1 rounded-md border border-dashed border-border p-2">
          <p className="text-[10px] text-muted-foreground">{LINESCORE_PASTE_HELP}</p>
          <Textarea
            autoFocus
            value={pasteText}
            onChange={(e) => {
              setPasteText(e.target.value);
              setPasteError(null);
            }}
            rows={3}
            wrap="off"
            spellCheck={false}
            className="min-h-0 font-mono text-xs"
            aria-label={`${label} paste linescore`}
            data-testid={testPrefix ? `${testPrefix}-paste-text` : undefined}
          />
          {pasteError && (
            <p
              role="alert"
              className="text-[11px] text-destructive"
              data-testid={testPrefix ? `${testPrefix}-paste-error` : undefined}
            >
              {pasteError}
            </p>
          )}
          <Button
            type="button"
            size="sm"
            className="h-7 text-xs"
            onClick={populateFromPaste}
            disabled={pasteText.trim() === ""}
            data-testid={testPrefix ? `${testPrefix}-paste-apply` : undefined}
          >
            Populate Game
          </Button>
        </div>
      )}
      {enablePaste && pasteDone && !pasteOpen && (
        <p
          className="mb-1 text-[11px] text-gold"
          data-testid={testPrefix ? `${testPrefix}-paste-done` : undefined}
        >
          {LINESCORE_PASTE_SUCCESS}
        </p>
      )}
      <div className="grid grid-cols-10 gap-1 text-center">
        {Array.from({ length: 10 }).map((_, i) => (
          <div key={i} className="text-[9px] uppercase tracking-widest text-muted-foreground">
            {i + 1}
          </div>
        ))}
        {Array.from({ length: 10 }).map((_, i) => (
          <Input
            key={`m${i}`}
            value={value.marks[i]}
            onChange={(e) => setMark(i, e.target.value)}
            className="h-8 px-1 text-center text-xs uppercase"
            placeholder={i === 9 ? "XXX" : "X"}
            aria-label={`Frame ${i + 1} mark`}
            data-testid={testPrefix ? `${testPrefix}-mark-${i}` : undefined}
          />
        ))}
        {Array.from({ length: 10 }).map((_, i) => (
          <Input
            key={`c${i}`}
            value={value.cumulatives[i]}
            onChange={(e) => setCum(i, e.target.value.replace(/[^0-9]/g, ""))}
            inputMode="numeric"
            className={cn("h-8 px-1 text-center text-xs")}
            placeholder="0"
            aria-label={`Frame ${i + 1} running total`}
            data-testid={testPrefix ? `${testPrefix}-cum-${i}` : undefined}
          />
        ))}
      </div>
      <p className="mt-1 text-[10px] leading-snug text-muted-foreground">
        Marks: frames 1–9 use <span className="font-mono">X</span> /{" "}
        <span className="font-mono">/</span> / <span className="font-mono">-</span>.
        Frame 10 uses exactly one of{" "}
        <span className="font-mono">XXX · XX · X/ · /X · X · / · -</span>.
        Pin totals live in the running-total row.
      </p>
      {result.errors.length > 0 && (
        <ul className="mt-1 list-disc pl-4 text-[10px] text-destructive">
          {result.errors.slice(0, 4).map((e, idx) => <li key={idx}>{e}</li>)}
        </ul>
      )}
    </div>
  );
}
