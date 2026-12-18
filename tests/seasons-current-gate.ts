/**
 * v2.0.18 — current-season snapshot readiness must never hide public archives.
 * Pure and deterministic; no database or network access.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  buildSeasonsPageModel,
  isSeasonHistoryPath,
} from "../src/lib/seasons-page";
import type { SeasonRecord } from "../src/lib/season-history";

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`seasons-current-gate: ${message}`);
}

const current: SeasonRecord = {
  id: "2027", label: "2027 Summer", status: "current", publicVisible: true,
};
const archived2026: SeasonRecord = {
  id: "2026", label: "2026 Summer", status: "archived", publicVisible: true,
  startDate: "2026-05-01",
};
const archived2025: SeasonRecord = {
  id: "2025", label: "2025 Summer", status: "archived", publicVisible: true,
  startDate: "2025-05-01",
};
const privateArchive: SeasonRecord = {
  id: "private", label: "Private archive", status: "archived", publicVisible: false,
};

const ready = { hasSnapshot: true, isPending: false, isError: false };
const missing = { hasSnapshot: false, isPending: false, isError: false };

// 1. Current snapshot + public archives: current card and archives both show.
{
  const model = buildSeasonsPageModel([archived2026, current, archived2025], ready);
  assert(model.currentState === "ready", "published current snapshot must render the current card");
  assert(model.archived.map((s) => s.id).join(",") === "2026,2025",
    "archives must render when the current snapshot exists");
}

// 2–4. Missing current snapshot: preparing message is local; archives remain.
{
  const model = buildSeasonsPageModel([current, archived2026], missing);
  assert(model.currentState === "preparing", "missing snapshot must show the preparing state");
  assert(model.archived.length === 1 && model.archived[0]?.id === "2026",
    "the preparing state must not replace the archived section");
}

// Current snapshot missing + no archives: current preparing, archived empty.
{
  const model = buildSeasonsPageModel([current], missing);
  assert(model.currentState === "preparing" && model.archived.length === 0,
    "the two empty states must remain independent");
}

// 5. No current season configured: archives still render, with no current panel.
{
  const model = buildSeasonsPageModel([archived2026, archived2025], missing);
  assert(model.current === null && model.currentState === "none",
    "no current season must not fabricate a current panel");
  assert(model.archived.length === 2, "archives must render without a current season");
}

// 6. Existing visibility rules remain authoritative for archived seasons.
{
  const model = buildSeasonsPageModel([current, archived2026, privateArchive], missing);
  assert(model.archived.length === 1 && model.archived[0]?.id === "2026",
    "private archives must remain hidden");
}

// The entire archived subtree bypasses only the current-season gate; other
// public routes retain their existing behavior, including prefix near-misses.
assert(isSeasonHistoryPath("/seasons"), "the Seasons list must bypass the root snapshot gate");
assert(isSeasonHistoryPath("/seasons/2026/standings"),
  "archived child routes must remain reachable without a current snapshot");
assert(!isSeasonHistoryPath("/standings"), "current standings must keep the existing gate");
assert(!isSeasonHistoryPath("/seasons-old"), "path prefix near-misses must stay gated");

// 7. The archived card keeps its existing typed route and route parameter.
const routeSource = readFileSync(resolve("src/routes/seasons.index.tsx"), "utf8");
assert(routeSource.includes('to="/seasons/$seasonId"'),
  "archived cards must keep linking to the archived season route");
assert(routeSource.includes("params={{ seasonId: season.id }}"),
  "archived cards must keep passing the season id");
const gateSource = readFileSync(resolve("src/lib/public-snapshot.tsx"), "utf8");
assert(gateSource.includes("isSeasonHistoryPath(pathname)"),
  "the root gate must use the tested Seasons-path exemption");

// eslint-disable-next-line no-console
console.log("seasons current-snapshot gate OK");
