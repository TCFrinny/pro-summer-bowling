/** Placeholder for a game that was not bowled in an archived partial match.
 *  Shows no frames and no score — never a 0. */
export function NotBowledGame({ index }: { index: number }) {
  return (
    <div
      className="rounded-md border border-dashed border-border bg-background/20 px-3 py-2 text-[10px] uppercase tracking-widest text-muted-foreground"
      data-testid={`not-bowled-game-${index + 1}`}
    >
      Game {index + 1} · Absent — not bowled
    </div>
  );
}
