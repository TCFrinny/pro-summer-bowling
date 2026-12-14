<!-- LOVABLE:BEGIN -->
> [!IMPORTANT]
> This project is connected to [Lovable](https://lovable.dev). Avoid rewriting
> published git history — force pushing, or rebasing/amending/squashing commits
> that are already pushed — as it rewrites history on Lovable's side and the
> user will likely lose their project history.
>
> Commits you push to the connected branch sync back to Lovable and show up in
> the editor, so keep the branch in a working state.
<!-- LOVABLE:END -->
- Archived Statistics eligibility (Scratch Average, Offense, Defense, Two-Way) lives only in `src/lib/archived-stat-qualification.ts`; the route renders `buildArchivedStatisticsBoards` output. Why: one shared season-to-date rule, kept out of current-season/All-Time boards and out of `ratings.ts`.
- Archived partial matches: a game not bowled is `null` in `game_scores_*`/`linescore_*` and snapshot `scratchGames*`/`handicapGames*`/`linescore*`, with the mask in `side_*.gamesBowled` (snapshot `gamesBowled*`) written only for partial sides; a missing mask means all three bowled. Rules live in `src/lib/historical-partial.ts`; stored rows become snapshot matches only via `buildHistoricalMatchFromStored`. Why: no fake zeros, no schema change, legacy rows unchanged; current-season entry does not use it.
