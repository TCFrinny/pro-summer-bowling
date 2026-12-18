/**
 * v2.0.18 — Pure view rules for the public Seasons page.
 *
 * Archived history is independent of the current season's public snapshot.
 * The snapshot controls only the current-season panel on `/seasons`.
 */

import { filterPublicSeasons, type SeasonRecord } from "./season-history";

export type CurrentSeasonPanelState = "none" | "loading" | "preparing" | "ready";

export interface CurrentSnapshotStatus {
  hasSnapshot: boolean;
  isPending: boolean;
  isError: boolean;
}

export interface SeasonsPageModel {
  current: SeasonRecord | null;
  archived: SeasonRecord[];
  currentState: CurrentSeasonPanelState;
}

/** `/seasons` and every archived child route must not be replaced by the
 * current-season snapshot gate. The trailing-slash boundary prevents a
 * similarly prefixed route such as `/seasons-old` from being exempted. */
export function isSeasonHistoryPath(pathname: string): boolean {
  return pathname === "/seasons" || pathname.startsWith("/seasons/");
}

/** Filter with the existing public visibility rule, then divide the visible
 * seasons into the independent current and archived areas. */
export function buildSeasonsPageModel(
  seasons: readonly SeasonRecord[],
  snapshot: CurrentSnapshotStatus,
): SeasonsPageModel {
  const visible = filterPublicSeasons(seasons);
  const current = visible.find((s) => s.status === "current") ?? null;
  const archived = visible.filter((s) => s.status === "archived");

  let currentState: CurrentSeasonPanelState = "none";
  if (current) {
    if (snapshot.isPending) currentState = "loading";
    else if (snapshot.isError || !snapshot.hasSnapshot) currentState = "preparing";
    else currentState = "ready";
  }

  return { current, archived, currentState };
}
