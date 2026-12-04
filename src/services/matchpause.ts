/**
 * Pause state of live matches: whether a match is paused, by whom and since
 * when, and the tactical timeouts each team has used (sent by MatchZy).
 * One row per match in match_pause.
 *
 * @module services/matchpause
 */

import { RowDataPacket } from "mysql2";
import { db } from "./db.js";

export type PauseType = "tactical" | "technical" | "admin" | "backup";

export interface TimeoutCount {
  used: number;
  max: number;
}

export interface TacticalTimeouts {
  team1: TimeoutCount;
  team2: TimeoutCount;
  overtime: boolean;
}

export interface PauseState {
  match_id: number;
  paused: boolean;
  /** Set while paused. */
  type: PauseType | null;
  /** "team1" / "team2" for a team pause, null for an admin or backup pause. */
  team: "team1" | "team2" | null;
  team_name: string | null;
  /** When the pause began (ISO), while paused. */
  since: string | null;
  /** Tactical timeouts used on the current map, once MatchZy has reported them. */
  tactical: TacticalTimeouts | null;
}

const PAUSE_TYPES: string[] = ["tactical", "technical", "admin", "backup"];

function toCount(value: any): TimeoutCount | null {
  const used = Number(value?.used);
  const max = Number(value?.max);
  if (!Number.isFinite(used) || !Number.isFinite(max) || used < 0 || max < 0) return null;
  return { used: Math.trunc(used), max: Math.trunc(max) };
}

/** Validates the tactical_timeouts object of a MatchZy event. */
export function parseTacticalTimeouts(value: any): TacticalTimeouts | null {
  if (!value || typeof value !== "object") return null;
  const team1 = toCount(value.team1);
  const team2 = toCount(value.team2);
  if (!team1 || !team2) return null;
  return { team1, team2, overtime: Boolean(value.overtime) };
}

function tacticalColumns(tactical: TacticalTimeouts | null): Record<string, number | null> {
  if (!tactical) return {};
  return {
    team1_tactical_used: tactical.team1.used,
    team1_tactical_max: tactical.team1.max,
    team2_tactical_used: tactical.team2.used,
    team2_tactical_max: tactical.team2.max,
    tactical_overtime: tactical.overtime ? 1 : 0
  };
}

async function upsert(matchId: number | string, values: Record<string, any>): Promise<void> {
  const existing: RowDataPacket[] = await db.query("SELECT id FROM match_pause WHERE match_id = ?", [matchId]);
  if (existing.length) {
    await db.query("UPDATE match_pause SET ? WHERE match_id = ?", [values, matchId]);
  } else {
    await db.query("INSERT INTO match_pause SET ?", [{ paused: 0, ...values, match_id: matchId }]);
  }
}

/** Records a game_paused / game_unpaused event. */
export async function recordPauseEvent(event: {
  event: string;
  matchid: number | string;
  map_number?: number;
  team?: string;
  pause_type?: string;
  tactical_timeouts?: unknown;
}): Promise<void> {
  const paused: boolean = event.event === "game_paused";
  const pauseTeam: "team1" | "team2" | null =
    event.team === "team1" || event.team === "team2" ? event.team : null;
  const match: RowDataPacket[] = await db.query(
    "SELECT team1_string, team2_string FROM `match` WHERE id = ?",
    [event.matchid]
  );
  if (!match.length) return;
  const teamName: string =
    pauseTeam === "team1" ? match[0].team1_string : pauseTeam === "team2" ? match[0].team2_string : "Admin";
  const type: string | null = PAUSE_TYPES.includes(String(event.pause_type)) ? String(event.pause_type) : null;

  const values: Record<string, any> = {
    paused: paused ? 1 : 0,
    pause_type: type,
    team_paused: teamName,
    pause_team: pauseTeam,
    map_number: event.map_number ?? null,
    ...tacticalColumns(parseTacticalTimeouts(event.tactical_timeouts))
  };
  if (paused) {
    values.paused_at = new Date();
  } else {
    // An unpause of another pause than the one in progress (they can overlap for a moment) does not end it.
    const current: RowDataPacket[] = await db.query(
      "SELECT paused, pause_type FROM match_pause WHERE match_id = ?",
      [event.matchid]
    );
    if (current[0]?.paused && type && current[0].pause_type && current[0].pause_type !== type) {
      await upsert(event.matchid, tacticalColumns(parseTacticalTimeouts(event.tactical_timeouts)));
      return;
    }
    values.paused_at = null;
  }
  await upsert(event.matchid, values);
}

/** Records the tactical timeouts used by each team (MatchZy tactical_timeouts event). */
export async function recordTacticalTimeouts(matchId: number | string, value: unknown): Promise<boolean> {
  const tactical: TacticalTimeouts | null = parseTacticalTimeouts(value);
  if (!tactical) return false;
  await upsert(matchId, tacticalColumns(tactical));
  return true;
}

/** A map went live: a pause left over from before (e.g. a map change while paused) is over. */
export async function clearPause(matchId: number | string): Promise<void> {
  await db.query("UPDATE match_pause SET paused = 0, paused_at = NULL WHERE match_id = ? AND paused = 1", [matchId]);
}

/**
 * A map ended (or the series): a pause does not carry over, and the timeouts
 * of the next map are reported by MatchZy once it is live.
 */
export async function resetPauseState(matchId: number | string): Promise<void> {
  await db.query(
    "UPDATE match_pause SET paused = 0, paused_at = NULL, team1_tactical_used = NULL, team1_tactical_max = NULL, " +
      "team2_tactical_used = NULL, team2_tactical_max = NULL, tactical_overtime = NULL WHERE match_id = ?",
    [matchId]
  );
}

function toState(row: RowDataPacket): PauseState {
  const paused: boolean = Boolean(row.paused);
  const tactical: TacticalTimeouts | null =
    row.team1_tactical_max != null && row.team2_tactical_max != null
      ? {
          team1: { used: row.team1_tactical_used ?? 0, max: row.team1_tactical_max },
          team2: { used: row.team2_tactical_used ?? 0, max: row.team2_tactical_max },
          overtime: Boolean(row.tactical_overtime)
        }
      : null;
  return {
    match_id: row.match_id,
    paused,
    type: paused && PAUSE_TYPES.includes(row.pause_type) ? (row.pause_type as PauseType) : null,
    team: paused && (row.pause_team === "team1" || row.pause_team === "team2") ? row.pause_team : null,
    team_name: paused ? row.team_paused ?? null : null,
    since: paused && row.paused_at ? new Date(row.paused_at).toISOString() : null,
    tactical
  };
}

/** Pause state of the given matches (only those that are still live), keyed by match id. */
export async function getPauseStates(matchIds?: Array<number | string>): Promise<Map<number, PauseState>> {
  const states: Map<number, PauseState> = new Map();
  if (matchIds && !matchIds.length) return states;
  let sql: string =
    "SELECT mp.* FROM match_pause mp JOIN `match` m ON m.id = mp.match_id " +
    "WHERE m.end_time IS NULL AND (m.cancelled IS NULL OR m.cancelled = 0)";
  const params: any[] = [];
  if (matchIds) {
    sql += " AND mp.match_id IN (?)";
    params.push(matchIds.map(Number));
  }
  const rows: RowDataPacket[] = await db.query(sql, params);
  for (const row of rows) states.set(Number(row.match_id), toState(row));
  return states;
}

export async function getPauseState(matchId: number | string): Promise<PauseState | null> {
  return (await getPauseStates([matchId])).get(Number(matchId)) ?? null;
}
