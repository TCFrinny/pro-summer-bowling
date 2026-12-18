/**
 * v2.0.17 regression — "Cannot read properties of undefined (reading 'rest')"
 * when opening Bulk Import Historical Season.
 *
 * Root cause: the importer's server code detached the database client's
 * `from` method (`const from = sb.from`), and `from` reads `this.rest`.
 * Covered here:
 *   • the receiver-safe `looseFrom` helper against a real client
 *   • the exact input validator of the import action
 *   • the importer with no uploaded files
 *   • source-level guards against reintroducing the detached call
 */
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { createClient } from "@supabase/supabase-js";
import { ZodError } from "zod";
import { bulkImportSchema } from "../src/lib/historical-import-schema";
import { looseFrom } from "../src/lib/supabase-loose-from";
import { buildImportDrafts, importBlockingErrors } from "../src/lib/historical-import-build";
import {
  DEFAULT_IMPORT_OPTIONS, planHistoricalImport, type ImportExistingState,
} from "../src/lib/historical-import-plan";

function assert(c: boolean, m: string): void {
  if (!c) throw new Error("historical-bulk-import-crash: " + m);
}

// ---------------------------------------------------- 1. detached `from`

const requested: string[] = [];
const fakeFetch = (async (input: unknown) => {
  requested.push(String(input instanceof Request ? input.url : input));
  return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
}) as unknown as typeof fetch;
const client = createClient("http://localhost:54321", "test-key", {
  auth: { persistSession: false, autoRefreshToken: false },
  global: { fetch: fakeFetch },
});

{
  // The shipped bug, reproduced exactly.
  const detached = client.from as unknown as (t: string) => unknown;
  let message = "";
  try { detached("historical_weeks"); } catch (e) { message = e instanceof Error ? e.message : String(e); }
  // V8 words it "reading 'rest'", JavaScriptCore "evaluating 'this.rest'".
  assert(/\brest\b/.test(message), `detached from should reproduce the reported crash, got "${message}"`);
}

const from = looseFrom(client);
const weeks = await from("historical_weeks").select("id,week_number,published").eq("season_id", "s1");
assert(weeks.error === null, "looseFrom query should not error");
assert(Array.isArray(weeks.data) && weeks.data.length === 0, "looseFrom query returns the (empty) rows");
assert(requested.some((u) => u.includes("/rest/v1/historical_weeks")), "looseFrom reaches the table endpoint");

// ------------------------------------------- 2. the action's input validator

const SEASON = "11111111-1111-4111-8111-111111111111";
const game = { marks: ["X", "/", "-", "X", "/", "-", "X", "/", "-", "XXX"], cumulatives: [10, 20, 25, 40, 50, 55, 70, 80, 85, 115] };
const minimal = {
  seasonId: SEASON,
  options: { ...DEFAULT_IMPORT_OPTIONS },
  matches: [{
    key: "1|1-2|alice|bob", weekNumber: 1, lanePair: "1-2", bowlerARef: "alice", bowlerBRef: "bob",
    action: "import",
    result: {
      detailMode: "game_scores",
      sideA: { status: "rostered", actualRef: "alice", gamesBowled: null },
      sideB: { status: "substitute", actualRef: "mike", gamesBowled: [true, true, false] },
      gameScoresA: [101, 102, 103],
      gameScoresB: [90, 95, null],
      linescoreA: null,
      linescoreB: null,
      pointOverride: { pointsA: 5, pointsB: 2 },
    },
  }],
};
const parsed = bulkImportSchema.parse(minimal);
assert(parsed.matches.length === 1, "minimal payload parses");
assert(parsed.matches[0]?.result?.gameScoresB?.[2] === null, "a not-bowled game stays null, never 0");
assert(JSON.stringify(parsed.matches[0]?.result?.sideB.gamesBowled) === "[true,true,false]", "games-bowled mask survives");

const full = structuredClone(minimal) as typeof minimal & { matches: Array<{ result: Record<string, unknown> }> };
full.matches[0]!.result["detailMode"] = "full_linescore";
full.matches[0]!.result["linescoreA"] = [game, game, game];
full.matches[0]!.result["linescoreB"] = [game, game, null];
assert(bulkImportSchema.safeParse(full).success, "full-linescore payload parses");
const scheduleOnly = structuredClone(minimal) as { matches: Array<{ result: unknown }> };
scheduleOnly.matches[0]!.result = null;
assert(bulkImportSchema.safeParse(scheduleOnly).success, "schedule-only match (no result) parses");

/** Every bad payload must fail as a normal validation error. */
function mustReject(label: string, mutate: (p: Record<string, any>) => void): void { // eslint-disable-line @typescript-eslint/no-explicit-any
  const bad = structuredClone(minimal) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  mutate(bad);
  try {
    bulkImportSchema.parse(bad);
  } catch (e) {
    assert(e instanceof ZodError, `${label}: expected a validation error, got ${e instanceof Error ? e.constructor.name + ": " + e.message : String(e)}`);
    return;
  }
  throw new Error(`historical-bulk-import-crash: ${label}: invalid payload was accepted`);
}
mustReject("two game scores", (p) => { p["matches"][0].result.gameScoresA = [101, 102]; });
mustReject("four game scores", (p) => { p["matches"][0].result.gameScoresA = [101, 102, 103, 104]; });
mustReject("score out of range", (p) => { p["matches"][0].result.gameScoresA = [101, 102, 301]; });
mustReject("non-numeric score", (p) => { p["matches"][0].result.gameScoresA = [101, "102", 103]; });
mustReject("mask too short", (p) => { p["matches"][0].result.sideB.gamesBowled = [true, false]; });
mustReject("mask not boolean", (p) => { p["matches"][0].result.sideB.gamesBowled = [1, 1, 0]; });
mustReject("missing side", (p) => { delete p["matches"][0].result.sideA; });
mustReject("unknown status", (p) => { p["matches"][0].result.sideA.status = "ghost"; });
mustReject("nine marks", (p) => { p["matches"][0].result.linescoreA = [{ ...game, marks: game.marks.slice(0, 9) }, game, game]; });
mustReject("two linescore games", (p) => { p["matches"][0].result.linescoreA = [game, game]; });
mustReject("linescore not an object", (p) => { p["matches"][0].result.linescoreA = [undefined, game, game]; });
mustReject("result undefined", (p) => { delete p["matches"][0].result; });
mustReject("match is null", (p) => { p["matches"] = [null]; });
mustReject("matches missing", (p) => { delete p["matches"]; });
mustReject("no matches", (p) => { p["matches"] = []; });
mustReject("options missing", (p) => { delete p["options"]; });
mustReject("option not boolean", (p) => { p["options"].allowPublished = "yes"; });
mustReject("bad season id", (p) => { p["seasonId"] = "not-a-uuid"; });
mustReject("bad action", (p) => { p["matches"][0].action = "overwrite"; });
for (const junk of [undefined, null, 5, "x", []]) {
  try { bulkImportSchema.parse(junk); assert(false, "junk payload accepted"); } catch (e) {
    assert(e instanceof ZodError, `junk payload ${JSON.stringify(junk)} must fail as a validation error`);
  }
}

// ------------------------------------------- 3. importer with no files

const EMPTY_SEASON: ImportExistingState = {
  pointSystem: 7, participants: [], lanePairs: [], weeks: [], slots: [], results: [],
};
const noFiles = buildImportDrafts({
  pointSystem: EMPTY_SEASON.pointSystem, participants: [], lanePairs: [], rows: [], linescores: null,
  nameMap: {}, requireLinescores: true, notBowledConfirmed: {}, overrides: {},
});
assert(noFiles.matches.length === 0, "no files → no matches");
assert(Array.isArray(importBlockingErrors(noFiles)), "no files → blocking-error list is still a list");
const emptyPlan = planHistoricalImport(EMPTY_SEASON, [], DEFAULT_IMPORT_OPTIONS);
assert(emptyPlan.matches.length === 0, "empty payload plans to nothing");

// ------------------------------------------------ 4. source-level guards

const root = resolve(import.meta.dir, "..");
const libDir = resolve(root, "src/lib");
for (const name of readdirSync(libDir)) {
  if (!/\.tsx?$/.test(name)) continue;
  const src = readFileSync(resolve(libDir, name), "utf8");
  // `const x = sb.from …;` (no call) hands out the method without its client.
  const detached = src.match(/(?:const|let|var)\s+\w+(?:\s*:\s*[^=]+)?=\s*[\w.]+\.from\b(?!\s*\()(?!\.bind\()[^\n(]*;/);
  assert(!detached, `${name}: database client "from" is detached from its client: ${detached?.[0] ?? ""}`);
}
const repo = readFileSync(resolve(libDir, "historical-repo.functions.ts"), "utf8");
assert(/\.inputValidator\(\(v\) => bulkImportSchema\.parse\(v\)\)/.test(repo), "import action must validate with bulkImportSchema");
assert(/from "@\/lib\/historical-import-schema"/.test(repo), "import action must use the shared schema module");
assert((repo.match(/const from = looseFrom\(sb\);/g) ?? []).length === 2, "importer load + write paths use looseFrom");
const schemaSrc = readFileSync(resolve(libDir, "historical-import-schema.ts"), "utf8");
assert(!/\.rest\(/.test(schemaSrc), "import schema must not use open-ended .rest() tuples");

console.log("historical bulk import crash regression OK");
