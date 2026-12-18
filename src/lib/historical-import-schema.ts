/**
 * v2.0.17 — input schema of the bulk historical-season import action.
 *
 * Client-safe and explicit (fixed three-game tuples, never an open-ended
 * rest-element tuple) so the exact validator the server function runs can be
 * tested directly.
 */
import { z } from "zod";

// A `null` entry is a game that was NOT BOWLED (partial match).
const importGameScore = z.number().int().min(0).max(300).nullable();
const importGameScores = z.tuple([importGameScore, importGameScore, importGameScore]).nullable();
const importMask = z.tuple([z.boolean(), z.boolean(), z.boolean()]).nullable();
const importLinescoreGame = z.object({
  marks: z.array(z.string().max(4)).length(10),
  cumulatives: z.array(z.number().int().min(0).max(300)).length(10),
}).nullable();
const importSide = z.object({
  status: z.enum(["rostered", "substitute", "absent"]),
  actualRef: z.string().min(1),
  gamesBowled: importMask,
});

export const bulkImportSchema = z.object({
  seasonId: z.string().uuid(),
  options: z.object({
    createMissingWeeks: z.boolean(),
    writeSchedule: z.boolean(),
    importResults: z.boolean(),
    rebuildSnapshot: z.boolean(),
    publishImportedWeeks: z.boolean(),
    allowPublished: z.boolean(),
    confirmPublishedRisk: z.boolean(),
  }),
  matches: z.array(z.object({
    key: z.string().min(1).max(400),
    weekNumber: z.number().int().min(1).max(60),
    lanePair: z.string().min(1).max(20),
    bowlerARef: z.string().min(1),
    bowlerBRef: z.string().min(1),
    action: z.enum(["import", "replace"]),
    result: z.object({
      detailMode: z.enum(["full_linescore", "game_scores"]),
      sideA: importSide,
      sideB: importSide,
      gameScoresA: importGameScores,
      gameScoresB: importGameScores,
      linescoreA: z.array(importLinescoreGame).length(3).nullable(),
      linescoreB: z.array(importLinescoreGame).length(3).nullable(),
      pointOverride: z.object({
        pointsA: z.number().min(0),
        pointsB: z.number().min(0),
        reason: z.string().max(500).optional(),
      }).nullable(),
    }).nullable(),
  })).min(1).max(5000),
});

export type BulkImportInput = z.infer<typeof bulkImportSchema>;
