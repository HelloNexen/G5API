/**
 * Super admin tools on matches: deleting a finished match with everything linked to it, and unlinking a match from its
 * Toornament match so that the Toornament match can be imported again.
 *
 * @module services/matchadmin
 */
import { RowDataPacket } from "mysql2";
import { existsSync } from "fs";
import { rm } from "fs/promises";
import { db } from "./db.js";
import Utils from "../utility/utils.js";
import { clearMatchMessages } from "./discord.js";
import { invalidateSeasonBoard } from "./toornamentSeason.js";

export class MatchAdminError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/** Rows linked to a match, children first (the foreign keys of most of them only set the match to NULL). */
const LINKED_TABLES = [
  "match_bomb_plants",
  "player_stat_extras",
  "player_stats",
  "veto_side",
  "veto",
  "map_stats",
  "match_pause",
  "match_cvar",
  "match_spectator",
  "match_audit"
] as const;

export interface DeletedMatch {
  match_id: number;
  rows: Record<string, number>;
  demos: string[];
  backups: boolean;
}

async function getMatch(matchId: number): Promise<RowDataPacket> {
  const rows: RowDataPacket[] = await db.query(
    "SELECT id, cancelled, forfeit, end_time, season_id, toornament_match_id FROM `match` WHERE id = ?",
    [matchId]
  );
  if (!rows.length) throw new MatchAdminError(404, "Match not found.");
  return rows[0];
}

/**
 * Deletes a finished (or cancelled / forfeited) match: its stats, vetoes, pauses, cvars, spectators and audit in one
 * transaction, then its demos, its backups stored on the API and its Discord messages.
 */
export async function deleteFinishedMatch(matchId: number): Promise<DeletedMatch> {
  const match = await getMatch(matchId);
  if (!match.end_time && !match.cancelled && !match.forfeit) {
    throw new MatchAdminError(409, "The match is not finished: end or cancel it first.");
  }
  const demoRows: RowDataPacket[] = await db.query(
    "SELECT demoFile FROM map_stats WHERE match_id = ? AND demoFile IS NOT NULL AND demoFile <> ''",
    [matchId]
  );
  const rows: Record<string, number> = {};
  await db.transaction(async (query) => {
    for (const table of LINKED_TABLES) {
      const result: any = await query(`DELETE FROM ${table} WHERE match_id = ?`, [matchId]);
      rows[table] = result.affectedRows ?? 0;
    }
    const result: any = await query("DELETE FROM `match` WHERE id = ?", [matchId]);
    if (!result.affectedRows) throw new MatchAdminError(404, "Match not found.");
  });

  // The files go once the rows are gone: a file left behind is harmless, a row pointing to a removed file is not.
  const demos: string[] = [];
  for (const { demoFile } of demoRows) {
    const name = String(demoFile);
    const path = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(name) ? Utils.resolveInside("public/demos", name) : null;
    if (path && existsSync(path)) {
      await rm(path, { force: true }).then(
        () => demos.push(name),
        (error) => console.error(`[DeleteMatch] demo ${name}:`, error)
      );
    }
  }
  const backupDir = Utils.resolveInside("public/backups", String(matchId));
  const backups = Boolean(backupDir && existsSync(backupDir));
  if (backups) await rm(backupDir!, { recursive: true, force: true }).catch((error) => console.error("[DeleteMatch] backups:", error));
  await clearMatchMessages(matchId).catch((error) => console.error("[DeleteMatch] Discord messages:", error));
  if (match.season_id && match.toornament_match_id) invalidateSeasonBoard(match.season_id);
  return { match_id: matchId, rows, demos, backups };
}

/**
 * The match is no longer linked to its Toornament match: its results are no longer reported to Toornament, and the
 * Toornament match (reset there, for example) can be imported again from the season.
 */
export async function unlinkToornamentMatch(matchId: number): Promise<{ toornament_match_id: string }> {
  const match = await getMatch(matchId);
  if (!match.toornament_match_id) throw new MatchAdminError(409, "The match is not linked to Toornament.");
  await db.query("UPDATE `match` SET toornament_match_id = NULL WHERE id = ?", [matchId]);
  if (match.season_id) invalidateSeasonBoard(match.season_id);
  return { toornament_match_id: String(match.toornament_match_id) };
}
