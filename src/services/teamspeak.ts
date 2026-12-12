/**
 * TeamSpeak voice servers of the teams: who may talk in a team's channel follows the phase of its live match
 * (match_phase events sent by MatchZy).
 *
 *  - Rounds being played ("live"): the players talk, the coach is muted.
 *  - Tactical timeout, halftime, between overtimes ("with_coach"): the players and the coach talk.
 *  - Technical pause, also a pause from the panel ("all_muted"): nobody talks.
 *  - No live map (warmup, knife round, veto, between maps, end or cancel of the match, or no news from the game server for
 *    3 minutes) ("open"): everyone talks. This is the default: both channel groups have the talk power to speak and the
 *    per-client talk powers are all removed.
 *
 * Talk rights are only changed with per-client channel permissions (channelclientaddperm i_client_talk_power) in the
 * team's channel, which notifies nobody, never with channeledit, which notifies everyone on the server. The channel needs
 * a talk power to speak (i_client_needed_talk_power channel permission), the players' and coach's groups their base
 * permissions: these are only set when the team's settings are saved / its server set up from the panel, never while a
 * match is played (see ensureSetUp). The players are the
 * members of the default channel group ("Guest", renamed "Joueur"), so anyone joining is a player; the coach is a member
 * of the "Coach" channel group (created when missing) in the team's channel. Members of the "Stream" channel group
 * (casters, created when missing) are never muted: their talk power is never changed.
 *
 * The TeamSpeak servers are set up by the super admins (TeamSpeak management, teamspeak_server): ServerQuery access, and
 * the channel groups, created / checked when a server is saved. A team chooses one of them and its channel there; a
 * channel belongs to one team only.
 *
 * @module services/teamspeak
 */
import { RowDataPacket } from "mysql2";
import { createHash } from "crypto";
import { db } from "./db.js";
import Utils from "../utility/utils.js";
import {
  TeamSpeakQueryClient,
  TeamSpeakQueryError,
  TsRecord,
  buildCommand,
  TS_ERROR_DUPLICATE_ENTRY
} from "./teamspeakquery.js";
import {
  CommsState,
  MATCH_PHASES,
  MatchPhaseName,
  TeamSpeakChannel,
  TeamSpeakRole,
  canTalk,
  channelIssues,
  CODEC_OPUS_VOICE,
  parseChannelList,
  phaseToCommsState,
  resolveChannel,
  sameName,
  suggestChannels,
  TEAM_CHANNEL_CODEC_QUALITY,
  TEAM_CHANNEL_MAX_CLIENTS
} from "./teamspeaklogic.js";
export * from "./teamspeaklogic.js";

/** Channel list with the codec (-voice) and maximum clients (-limits) of each channel. */
const CHANNEL_LIST = "channellist -voice -limits";
/** Settings of a team's channel: 7 clients at most, Opus Voice quality 10. */
const TEAM_CHANNEL_SETTINGS = {
  channel_maxclients: TEAM_CHANNEL_MAX_CLIENTS,
  channel_flag_maxclients_unlimited: 0,
  channel_codec: CODEC_OPUS_VOICE,
  channel_codec_quality: TEAM_CHANNEL_CODEC_QUALITY
};

/** Talk power needed to speak in a team's channel, and the talk power given to someone allowed / not allowed to. */
export const NEEDED_TALK_POWER = 50;
export const TALK_POWER_ALLOWED = 100;
export const TALK_POWER_MUTED = 0;
/**
 * Channel groups, not configurable: the players (the default channel group "Guest", renamed, so anyone joining is a
 * player), the coach, and "Stream" (casters / streamers: they can always talk, a match never mutes them).
 */
export const PLAYER_GROUP_NAME = "Joueur";
export const COACH_GROUP_NAME = "Coach";
export const STREAM_GROUP_NAME = "Stream";
/** Group powers needed to add / remove members of the Coach and Stream groups (server and channel admins). */
const GROUP_MEMBER_POWER = 75;
/** Shows the name of the channel group after the nickname. */
const SHOW_GROUP_NAME_AFTER_NICKNAME = 2;

const DEFAULT_QUERY_PORT = 10011;
const DEFAULT_LOGIN = "serveradmin";
const QUERY_NICKNAME = "G5API";
/** Connections unused for this long are closed (the ServerQuery idle timeout is longer). */
const IDLE_CONNECTION_MS = 60 * 1000;
/** Every live match's channels are checked this often, for the clients joining them. */
const RECONCILE_INTERVAL_MS = 5 * 1000;

export interface TeamSpeakConfig {
  team_id: number;
  /** Off by default: nothing is done on the team's TeamSpeak until it is enabled. */
  enabled: boolean;
  /** TeamSpeak server of the team, set up in TeamSpeak management (teamspeak_server). */
  server_id: number | null;
  server_name: string | null;
  /** Access to the server and ids of its channel groups, from teamspeak_server. */
  host: string;
  query_port: number;
  login: string;
  /** Decrypted; never sent to the web client. */
  password: string;
  virtual_server_id: number;
  channel_name: string;
  channel_id: number | null;
  player_group_id: number | null;
  coach_group_id: number | null;
  stream_group_id: number | null;
  comms_state: CommsState | null;
  last_error: string | null;
  initialized_at: string | null;
}

/** Connection settings of a TeamSpeak server. */
export interface TeamSpeakServerAccess {
  host: string;
  query_port: number;
  login: string;
  password: string;
  virtual_server_id: number;
}

/** A TeamSpeak server set up in TeamSpeak management. */
export interface TeamSpeakServer extends TeamSpeakServerAccess {
  id: number;
  name: string;
  player_group_id: number | null;
  coach_group_id: number | null;
  stream_group_id: number | null;
  last_error: string | null;
  checked_at: string | null;
}

/** The channel groups of a TeamSpeak server, as set up. */
export interface TeamSpeakGroups {
  player_group_id: number;
  coach_group_id: number;
  stream_group_id: number;
  warnings: string[];
}

export interface TeamSpeakClient {
  clid: number;
  cldbid: number;
  nickname: string;
  channel_group_id: number;
  role: TeamSpeakRole;
}

export interface TeamSpeakSetupResult {
  channel: TeamSpeakChannel;
  player_group_id: number;
  coach_group_id: number;
  stream_group_id: number;
  warnings: string[];
}

export class TeamSpeakChannelNotFoundError extends Error {
  constructor(public readonly channelName: string, public readonly suggestions: TeamSpeakChannel[]) {
    super(
      `TeamSpeak channel "${channelName}" not found.` +
        (suggestions.length ? ` Did you mean: ${suggestions.map((c) => `"${c.path}"`).join(", ")}?` : "")
    );
  }
}

/** The channel is already the channel of another team. */
export class TeamSpeakChannelTakenError extends Error {
  constructor(public readonly owner: { team_id: number; team_name: string; enabled: boolean }) {
    super(`This TeamSpeak channel is already used by the team "${owner.team_name}".`);
  }
}

/** Invalid settings (400), unknown server (404)... */
export class TeamSpeakSettingsError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Connections

interface PooledConnection {
  /** Set once connected and logged in. */
  client: TeamSpeakQueryClient | null;
  ready: Promise<TeamSpeakQueryClient>;
}

const pool: Map<string, PooledConnection> = new Map();

function accessKey(access: TeamSpeakServerAccess): string {
  const password = createHash("sha256").update(access.password ?? "").digest("hex").slice(0, 16);
  return [access.host, access.query_port, access.login, access.virtual_server_id, password].join("|");
}

async function openConnection(access: TeamSpeakServerAccess): Promise<TeamSpeakQueryClient> {
  const client = new TeamSpeakQueryClient(access.host, access.query_port || DEFAULT_QUERY_PORT);
  await client.connect();
  try {
    await client.execute(
      buildCommand("login", { client_login_name: access.login || DEFAULT_LOGIN, client_login_password: access.password ?? "" })
    );
    await client.execute(buildCommand("use", { sid: access.virtual_server_id || 1 }));
    // Nickname shown if the query client is seen; already taken (several connections) is not a problem.
    await client.execute(buildCommand("clientupdate", { client_nickname: QUERY_NICKNAME })).catch(() => undefined);
    return client;
  } catch (error) {
    client.close();
    throw error;
  }
}

/** Runs fn with a logged-in connection to the server (shared by the teams on the same server). */
async function withConnection<T>(access: TeamSpeakServerAccess, fn: (client: TeamSpeakQueryClient) => Promise<T>): Promise<T> {
  const key = accessKey(access);
  let pooled = pool.get(key);
  if (!pooled || (pooled.client && !pooled.client.isOpen)) {
    const entry: PooledConnection = { client: null, ready: openConnection(access) };
    entry.ready.then(
      (client) => (entry.client = client),
      () => pool.get(key) === entry && pool.delete(key)
    );
    pool.set(key, entry);
    pooled = entry;
  }
  const client = await pooled.ready;
  try {
    return await fn(client);
  } catch (error) {
    // A server error answer keeps the connection; a network problem drops it.
    if (!(error instanceof TeamSpeakQueryError)) {
      client.close();
      if (pool.get(key) === pooled) pool.delete(key);
    }
    throw error;
  }
}

setInterval(() => {
  const now = Date.now();
  for (const [key, pooled] of pool) {
    if (!pooled.client) continue;
    if (!pooled.client.isOpen || (!pooled.client.isBusy && now - pooled.client.lastActivity > IDLE_CONNECTION_MS)) {
      pooled.client.close();
      pool.delete(key);
    }
  }
}, IDLE_CONNECTION_MS).unref();

// ---------------------------------------------------------------------------------------------------------------------
// TeamSpeak servers (TeamSpeak management, super admins)

function toServer(row: RowDataPacket): TeamSpeakServer {
  return {
    id: row.id,
    name: row.name,
    host: row.host,
    query_port: row.query_port ?? DEFAULT_QUERY_PORT,
    login: row.login || DEFAULT_LOGIN,
    password: row.password ? Utils.decrypt(row.password) ?? "" : "",
    virtual_server_id: row.virtual_server_id ?? 1,
    player_group_id: row.player_group_id ?? null,
    coach_group_id: row.coach_group_id ?? null,
    stream_group_id: row.stream_group_id ?? null,
    last_error: row.last_error ?? null,
    checked_at: row.checked_at ? new Date(row.checked_at).toISOString() : null
  };
}

/** A server as shown to the web client: without its password, with whether one is set. */
export function publicServer(server: TeamSpeakServer): Omit<TeamSpeakServer, "password"> & { has_password: boolean } {
  const { password, ...rest } = server;
  return { ...rest, has_password: password.length > 0 };
}

export async function getTeamSpeakServer(id: number | string): Promise<TeamSpeakServer | null> {
  const rows: RowDataPacket[] = await db.query("SELECT * FROM teamspeak_server WHERE id = ?", [id]);
  return rows.length ? toServer(rows[0]) : null;
}

async function requireServer(id: number | string | null | undefined): Promise<TeamSpeakServer> {
  const server = id != null && id !== "" ? await getTeamSpeakServer(id) : null;
  if (!server) throw new TeamSpeakSettingsError(404, "Unknown TeamSpeak server: choose one set up in TeamSpeak management.");
  return server;
}

/** The servers with the teams managed on them (TeamSpeak management). */
export async function listTeamSpeakServers(): Promise<
  Array<ReturnType<typeof publicServer> & { teams: Array<{ team_id: number; team_name: string; enabled: boolean; channel_name: string | null }> }>
> {
  const servers: RowDataPacket[] = await db.query("SELECT * FROM teamspeak_server ORDER BY name");
  const teams: RowDataPacket[] = await db.query(
    "SELECT tt.server_id, tt.team_id, t.name AS team_name, tt.enabled, tt.channel_name FROM team_teamspeak tt " +
      "JOIN team t ON t.id = tt.team_id WHERE tt.server_id IS NOT NULL ORDER BY t.name"
  );
  return servers.map((row) => ({
    ...publicServer(toServer(row)),
    teams: teams
      .filter((t) => t.server_id === row.id)
      .map((t) => ({ team_id: t.team_id, team_name: t.team_name, enabled: Boolean(t.enabled), channel_name: t.channel_name }))
  }));
}

/** The servers a team can be managed on: id and name only. */
export async function listTeamSpeakServerOptions(): Promise<Array<{ id: number; name: string }>> {
  return (await db.query("SELECT id, name FROM teamspeak_server ORDER BY name")).map((r: RowDataPacket) => ({
    id: r.id,
    name: r.name
  }));
}

export interface TeamSpeakServerInput {
  name?: string;
  host?: string;
  query_port?: number;
  login?: string;
  /** Left out or empty: the saved password is kept. */
  password?: string;
  virtual_server_id?: number;
}

function toPort(value: unknown, fallback: number): number {
  if (value === undefined || value === null || value === "") return fallback;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new TeamSpeakSettingsError(400, "Invalid port.");
  return port;
}

/** Server settings from a form, completed with the saved server (its password is kept when none is given). */
export function serverSettings(input: TeamSpeakServerInput, existing: TeamSpeakServer | null): TeamSpeakServerAccess & { name: string } {
  const host = String(input.host ?? existing?.host ?? "").trim();
  if (!host) throw new TeamSpeakSettingsError(400, "The TeamSpeak host is required.");
  const name = String(input.name ?? existing?.name ?? "").trim() || host;
  return {
    name,
    host,
    query_port: toPort(input.query_port, existing?.query_port ?? DEFAULT_QUERY_PORT),
    login: String(input.login ?? existing?.login ?? DEFAULT_LOGIN).trim() || DEFAULT_LOGIN,
    password: input.password ? String(input.password) : existing?.password ?? "",
    virtual_server_id: Number(input.virtual_server_id ?? existing?.virtual_server_id ?? 1) || 1
  };
}

/** Connects to a server: its name, version and the clients connected, to check its settings. */
export async function testTeamSpeakServer(
  access: TeamSpeakServerAccess
): Promise<{ name: string; version: string; platform: string; clients: number; max_clients: number }> {
  return withConnection(access, async (client) => {
    const info = (await client.execute("serverinfo"))[0] ?? {};
    return {
      name: info.virtualserver_name ?? "",
      version: (info.virtualserver_version ?? "").split(" ")[0],
      platform: info.virtualserver_platform ?? "",
      clients: Number(info.virtualserver_clientsonline ?? 0) - Number(info.virtualserver_queryclientsonline ?? 0),
      max_clients: Number(info.virtualserver_maxclients ?? 0)
    };
  });
}

/**
 * Saves a TeamSpeak server (TeamSpeak management): connects to it and sets up its channel groups first, so that a
 * server that cannot be reached is not saved. Returns the server and the warnings of the setup.
 */
export async function saveTeamSpeakServer(
  input: TeamSpeakServerInput,
  id?: number | string
): Promise<{ server: TeamSpeakServer; warnings: string[] }> {
  const existing = id != null ? await requireServer(id) : null;
  const settings = serverSettings(input, existing);
  const groups = await setupServerGroups(settings);
  const values: Record<string, any> = {
    name: settings.name,
    host: settings.host,
    query_port: settings.query_port,
    login: settings.login,
    virtual_server_id: settings.virtual_server_id,
    player_group_id: groups.player_group_id,
    coach_group_id: groups.coach_group_id,
    stream_group_id: groups.stream_group_id,
    last_error: groups.warnings.length ? groups.warnings.join(" ").slice(0, 1000) : null,
    checked_at: new Date()
  };
  if (input.password) values.password = Utils.encrypt(String(input.password));
  let serverId = existing?.id;
  try {
    if (existing) {
      await db.query("UPDATE teamspeak_server SET ? WHERE id = ?", [values, existing.id]);
      const moved =
        existing.host !== settings.host ||
        existing.query_port !== settings.query_port ||
        existing.virtual_server_id !== settings.virtual_server_id;
      // Another virtual server: the channels of its teams are found again on their next setup.
      if (moved) {
        await db.query("UPDATE team_teamspeak SET channel_id = NULL, initialized_at = NULL WHERE server_id = ?", [existing.id]);
      }
    } else {
      const result: any = await db.query("INSERT INTO teamspeak_server SET ?", [values]);
      serverId = result.insertId;
    }
  } catch (error) {
    if ((error as any)?.code === "ER_DUP_ENTRY") {
      throw new TeamSpeakSettingsError(409, "This TeamSpeak server (host, query port and virtual server) is already set up.");
    }
    throw error;
  }
  return { server: (await getTeamSpeakServer(serverId!))!, warnings: groups.warnings };
}

/** Sets up the channel groups of a saved server again. */
export async function setupTeamSpeakServer(id: number | string): Promise<{ server: TeamSpeakServer; warnings: string[] }> {
  const server = await requireServer(id);
  try {
    const groups = await setupServerGroups(server);
    await db.query("UPDATE teamspeak_server SET ? WHERE id = ?", [
      {
        player_group_id: groups.player_group_id,
        coach_group_id: groups.coach_group_id,
        stream_group_id: groups.stream_group_id,
        last_error: groups.warnings.length ? groups.warnings.join(" ").slice(0, 1000) : null,
        checked_at: new Date()
      },
      server.id
    ]);
    return { server: (await getTeamSpeakServer(server.id))!, warnings: groups.warnings };
  } catch (error) {
    await db.query("UPDATE teamspeak_server SET last_error = ?, checked_at = ? WHERE id = ?", [
      errorMessage(error),
      new Date(),
      server.id
    ]);
    throw error;
  }
}

/**
 * Removes a server: its teams get the normal rights back in their channels (best effort) and are no longer managed by
 * TeamSpeak.
 */
export async function deleteTeamSpeakServer(id: number | string): Promise<void> {
  const server = await requireServer(id);
  await unassignTeamSpeakTeams(server.id);
  await db.query("DELETE FROM teamspeak_server WHERE id = ?", [server.id]);
}

/**
 * Unassigns the teams of a server (of every server without id): their channels get their normal rights back (per-client
 * talk powers and needed talk power removed) and the teams are no longer managed by TeamSpeak. A server that cannot be
 * reached does not stop it: its teams are unassigned anyway, with a warning.
 */
export async function unassignTeamSpeakTeams(serverId?: number | string | null): Promise<{ teams: number; warnings: string[] }> {
  const oneServer = serverId != null && serverId !== "";
  if (oneServer) await requireServer(serverId);
  const rows: RowDataPacket[] = await db.query(
    `${CONFIG_SELECT} WHERE tt.server_id IS NOT NULL${oneServer ? " AND tt.server_id = ?" : ""}`,
    oneServer ? [serverId] : []
  );
  const configs = rows.map(toConfig);
  if (!configs.length) return { teams: 0, warnings: [] };
  const teamIds = configs.map((c) => c.team_id);
  const names: Map<number, string> = new Map(
    (await db.query("SELECT id, name FROM team WHERE id IN (?)", [teamIds])).map((r: RowDataPacket) => [r.id, r.name])
  );
  const warnings: string[] = [];
  const byServer: Map<number, TeamSpeakConfig[]> = new Map();
  for (const config of configs.filter((c) => c.channel_id != null)) {
    byServer.set(config.server_id!, [...(byServer.get(config.server_id!) ?? []), config]);
  }
  for (const channels of byServer.values()) {
    try {
      await withConnection(channels[0], async (client) => {
        for (const config of channels) {
          try {
            await resetChannelRights(client, config);
          } catch (error) {
            if (!client.isOpen) throw error;
            warnings.push(`${names.get(config.team_id) ?? config.team_id} (${config.channel_name}): ${errorMessage(error)}`);
          }
        }
      });
    } catch (error) {
      warnings.push(`${channels[0].server_name}: ${errorMessage(error)}`);
    }
  }
  await db.query(
    "UPDATE team_teamspeak SET enabled = 0, server_id = NULL, channel_name = NULL, channel_id = NULL, comms_state = NULL, " +
      "initialized_at = NULL, last_error = NULL WHERE team_id IN (?)",
    [teamIds]
  );
  if (warnings.length) console.error("[TeamSpeak] unassigning teams:", warnings.join(" | "));
  return { teams: configs.length, warnings };
}

// ---------------------------------------------------------------------------------------------------------------------
// Configuration of the teams (team_teamspeak)

const CONFIG_SELECT =
  "SELECT tt.*, s.name AS server_name, s.host, s.query_port, s.login, s.password, s.virtual_server_id, " +
  "s.player_group_id, s.coach_group_id, s.stream_group_id FROM team_teamspeak tt " +
  "LEFT JOIN teamspeak_server s ON s.id = tt.server_id";

function toConfig(row: RowDataPacket): TeamSpeakConfig {
  return {
    team_id: row.team_id,
    enabled: Boolean(row.enabled),
    server_id: row.server_id ?? null,
    server_name: row.server_name ?? null,
    host: row.host ?? "",
    query_port: row.query_port ?? DEFAULT_QUERY_PORT,
    login: row.login || DEFAULT_LOGIN,
    password: row.password ? Utils.decrypt(row.password) ?? "" : "",
    virtual_server_id: row.virtual_server_id ?? 1,
    channel_name: row.channel_name ?? "",
    channel_id: row.channel_id ?? null,
    player_group_id: row.player_group_id ?? null,
    coach_group_id: row.coach_group_id ?? null,
    stream_group_id: row.stream_group_id ?? null,
    // "coach_only" was the name of "with_coach" before the players could talk in it too.
    comms_state: row.comms_state === "coach_only" ? "with_coach" : row.comms_state ?? null,
    last_error: row.last_error ?? null,
    initialized_at: row.initialized_at ? new Date(row.initialized_at).toISOString() : null
  };
}

export async function getTeamSpeakConfig(teamId: number | string): Promise<TeamSpeakConfig | null> {
  const rows: RowDataPacket[] = await db.query(`${CONFIG_SELECT} WHERE tt.team_id = ?`, [teamId]);
  return rows.length ? toConfig(rows[0]) : null;
}

/** The configuration of a team as shown to the web client: its server by name, never its access. */
export function publicConfig(config: TeamSpeakConfig) {
  const { password, host, query_port, login, virtual_server_id, ...rest } = config;
  return rest;
}

export interface TeamSpeakConfigInput {
  enabled?: boolean;
  server_id?: number | null;
  channel_name?: string;
}

/**
 * Saves (creates or updates) the configuration of a team. The server and channel are only required once it is enabled.
 * The channel is found again on the next setup when it changes.
 */
export async function saveTeamSpeakConfig(teamId: number | string, input: TeamSpeakConfigInput): Promise<TeamSpeakConfig> {
  const existing = await getTeamSpeakConfig(teamId);
  const enabled = Boolean(input.enabled ?? existing?.enabled ?? false);
  const serverId = input.server_id !== undefined ? (input.server_id ? Number(input.server_id) : null) : existing?.server_id ?? null;
  const channelName = String(input.channel_name ?? existing?.channel_name ?? "").trim();
  if (enabled) {
    await requireServer(serverId);
    if (!channelName) throw new TeamSpeakSettingsError(400, "The TeamSpeak channel name is required.");
  }
  const changed = serverId !== (existing?.server_id ?? null) || channelName !== (existing?.channel_name ?? "");
  // Moved to another channel, or turned off: the old channel gets its normal rights back (no per-client talk powers nor
  // needed talk power), silently except for the needed talk power.
  if (existing?.channel_id != null && (changed || (existing.enabled && !enabled))) {
    await resetTeamSpeakChannel(existing).catch((error) => console.error("[TeamSpeak] resetting the old channel:", errorMessage(error)));
  }
  const values: Record<string, any> = {
    enabled: enabled ? 1 : 0,
    server_id: serverId,
    channel_name: channelName || null,
    ...(changed ? { channel_id: null, comms_state: null, initialized_at: null } : {})
  };
  if (existing) {
    await db.query("UPDATE team_teamspeak SET ? WHERE team_id = ?", [values, teamId]);
  } else {
    await db.query("INSERT INTO team_teamspeak SET ?", [{ ...values, team_id: teamId }]);
  }
  return (await getTeamSpeakConfig(teamId))!;
}

/** Removes a team's configuration, after giving its channel back its normal rights (best effort). */
export async function deleteTeamSpeakConfig(teamId: number | string): Promise<void> {
  const config = await getTeamSpeakConfig(teamId);
  if (config) await resetTeamSpeakChannel(config).catch((error) => console.error("[TeamSpeak] reset:", error));
  await db.query("DELETE FROM team_teamspeak WHERE team_id = ?", [teamId]);
}

/** The team (other than this one) whose channel this is, if any. */
export async function findChannelOwner(
  serverId: number,
  channelId: number,
  exceptTeamId?: number | string | null
): Promise<{ team_id: number; team_name: string; enabled: boolean } | null> {
  const rows: RowDataPacket[] = await db.query(
    "SELECT tt.team_id, t.name AS team_name, tt.enabled FROM team_teamspeak tt JOIN team t ON t.id = tt.team_id " +
      "WHERE tt.server_id = ? AND tt.channel_id = ? AND tt.team_id <> ?",
    [serverId, channelId, exceptTeamId ?? -1]
  );
  return rows.length ? { team_id: rows[0].team_id, team_name: rows[0].team_name, enabled: Boolean(rows[0].enabled) } : null;
}

/** The team gives its channel up: everyone can talk in it again, and the team is no longer managed by TeamSpeak. */
export async function releaseTeamChannel(teamId: number | string): Promise<void> {
  const config = await getTeamSpeakConfig(teamId);
  if (!config) return;
  if (config.enabled && config.comms_state && config.comms_state !== "open") {
    await applyCommsState(config, "open").catch((error) => console.error("[TeamSpeak] releasing channel:", errorMessage(error)));
  }
  await db.query(
    "UPDATE team_teamspeak SET enabled = 0, channel_id = NULL, channel_name = NULL, comms_state = NULL, initialized_at = NULL " +
      "WHERE team_id = ?",
    [teamId]
  );
}

/** Access to a server of the registry, by id. */
export async function serverAccess(serverId: number | string | null | undefined): Promise<TeamSpeakServer> {
  return requireServer(serverId);
}

/** The channel of a server with this name or path, or TeamSpeakChannelNotFoundError with the closest ones. */
export async function resolveServerChannel(serverId: number | string, channelName: string): Promise<TeamSpeakChannel> {
  const channels = await listChannels(await requireServer(serverId));
  const channel = resolveChannel(channels, channelName);
  if (!channel) throw new TeamSpeakChannelNotFoundError(channelName, suggestChannels(channels, channelName));
  return channel;
}

async function updateRow(teamId: number, values: Record<string, any>): Promise<void> {
  await db.query("UPDATE team_teamspeak SET ? WHERE team_id = ?", [values, teamId]);
}

async function updateServerGroups(serverId: number | null, values: Record<string, any>): Promise<void> {
  if (serverId != null) await db.query("UPDATE teamspeak_server SET ? WHERE id = ?", [values, serverId]);
}
const errorMessage = (error: unknown): string => String((error as Error)?.message ?? error).slice(0, 1000);

// ---------------------------------------------------------------------------------------------------------------------
// Server setup

/** Lists the channels of a TeamSpeak server, to choose the team's channel. */
export async function listChannels(access: TeamSpeakServerAccess): Promise<TeamSpeakChannel[]> {
  return withConnection(access, async (client) => parseChannelList(await client.query(CHANNEL_LIST)));
}

/** Channels whose name contains the text (channelfind). */
export async function findChannels(access: TeamSpeakServerAccess, pattern: string): Promise<TeamSpeakChannel[]> {
  return withConnection(access, async (client) => {
    const found: Set<number> = new Set((await client.query(buildCommand("channelfind", { pattern }))).map((r) => Number(r.cid)));
    return parseChannelList(await client.query(CHANNEL_LIST)).filter((c) => found.has(c.cid));
  });
}

/**
 * Creates a permanent channel with the settings of a team's channel (7 clients at most, Opus Voice quality 10), at the
 * top level or under the given parent channel. Returns it as listed.
 */
export async function createTeamChannel(
  access: TeamSpeakServerAccess,
  name: string,
  parentId?: number | null
): Promise<TeamSpeakChannel> {
  const channelName = name.trim();
  if (!channelName) throw new Error("The channel name is required.");
  return withConnection(access, async (client) => {
    const created = await client.execute(
      buildCommand("channelcreate", {
        channel_name: channelName,
        channel_flag_permanent: 1,
        cpid: parentId || undefined,
        ...TEAM_CHANNEL_SETTINGS
      })
    );
    const cid = Number(created[0]?.cid);
    const channel = parseChannelList(await client.query(CHANNEL_LIST)).find((c) => c.cid === cid);
    if (!channel) throw new Error(`The channel "${channelName}" was created but could not be found.`);
    return channel;
  });
}

/** Gives an existing channel the settings of a team's channel (7 clients at most, Opus Voice quality 10). */
export async function fixTeamChannel(access: TeamSpeakServerAccess, cid: number): Promise<TeamSpeakChannel> {
  return withConnection(access, async (client) => {
    await client.execute(buildCommand("channeledit", { cid, ...TEAM_CHANNEL_SETTINGS }));
    const channel = parseChannelList(await client.query(CHANNEL_LIST)).find((c) => c.cid === cid);
    if (!channel) throw new Error("The channel could not be found.");
    return channel;
  });
}

async function getPermissions(client: TeamSpeakQueryClient, command: string): Promise<Map<string, number>> {
  const records = await client.query(command);
  return new Map(records.filter((r) => r.permsid).map((r) => [r.permsid, Number(r.permvalue)]));
}

/** Sets channel group permissions that do not have the value yet. */
async function ensureGroupPermissions(client: TeamSpeakQueryClient, cgid: number, permissions: Record<string, number>): Promise<void> {
  const current = await getPermissions(client, buildCommand("channelgrouppermlist", { cgid }, ["-permsid"]));
  for (const [permsid, permvalue] of Object.entries(permissions)) {
    if (current.get(permsid) === permvalue) continue;
    await client.execute(buildCommand("channelgroupaddperm", { cgid, permsid, permvalue, permnegated: 0, permskip: 0 }));
  }
}

/**
 * Sets up the channel groups of a TeamSpeak server: the default channel group "Guest" renamed into the players' group
 * ("Joueur") so that anyone joining is a player, the coach's ("Coach") and casters' ("Stream") groups created when
 * missing, and their base permissions. Only what differs is changed.
 */
export async function setupServerGroups(access: TeamSpeakServerAccess): Promise<TeamSpeakGroups> {
  return withConnection(access, async (client) => {
    const warnings: string[] = [];

    // Players: the default channel group, renamed.
    const serverInfo = (await client.execute("serverinfo"))[0] ?? {};
    const defaultGroupId = Number(serverInfo.virtualserver_default_channel_group);
    let groups = await client.query("channelgrouplist");
    const regularGroups = () => groups.filter((g) => g.type === "1");
    const defaultGroup = groups.find((g) => Number(g.cgid) === defaultGroupId);
    if (!defaultGroup) throw new Error("The default channel group of the TeamSpeak server was not found.");
    if (defaultGroup.name !== PLAYER_GROUP_NAME) {
      const taken = regularGroups().find((g) => sameName(g.name, PLAYER_GROUP_NAME) && Number(g.cgid) !== defaultGroupId);
      if (taken) {
        warnings.push(
          `The default channel group "${defaultGroup.name}" was not renamed: a group "${PLAYER_GROUP_NAME}" already exists.`
        );
      } else {
        await client.execute(buildCommand("channelgrouprename", { cgid: defaultGroupId, name: PLAYER_GROUP_NAME }));
      }
    }
    await ensureGroupPermissions(client, defaultGroupId, {
      i_client_talk_power: TALK_POWER_ALLOWED,
      i_group_show_name_in_tree: SHOW_GROUP_NAME_AFTER_NICKNAME
    });

    // Coach and Stream: found by name, created when missing. Both can talk outside the matches; during a match, a
    // per-client permission mutes the coach when needed, and Stream is never muted.
    const ensureGroup = async (name: string): Promise<number> => {
      let groupId = Number(regularGroups().find((g) => sameName(g.name, name))?.cgid);
      if (!Number.isFinite(groupId)) {
        try {
          groupId = Number((await client.execute(buildCommand("channelgroupadd", { name, type: 1 })))[0]?.cgid);
        } catch (error) {
          if (!(error instanceof TeamSpeakQueryError) || error.id !== TS_ERROR_DUPLICATE_ENTRY) throw error;
          groups = await client.query("channelgrouplist");
          groupId = Number(regularGroups().find((g) => sameName(g.name, name))?.cgid);
        }
        if (!Number.isFinite(groupId)) throw new Error(`The channel group "${name}" could not be created.`);
      }
      if (groupId === defaultGroupId) throw new Error(`The group "${name}" cannot be the default channel group.`);
      await ensureGroupPermissions(client, groupId, {
        // Members are saved: they keep the group when leaving or when the server restarts (no "[Temp]").
        b_group_is_permanent: 1,
        i_client_talk_power: TALK_POWER_ALLOWED,
        i_group_show_name_in_tree: SHOW_GROUP_NAME_AFTER_NICKNAME,
        i_group_needed_member_add_power: GROUP_MEMBER_POWER,
        i_group_needed_member_remove_power: GROUP_MEMBER_POWER
      });
      return groupId;
    };
    const coachGroupId = await ensureGroup(COACH_GROUP_NAME);
    const streamGroupId = await ensureGroup(STREAM_GROUP_NAME);
    return { player_group_id: defaultGroupId, coach_group_id: coachGroupId, stream_group_id: streamGroupId, warnings };
  });
}

/**
 * Sets up the team's channel on its TeamSpeak server: the channel found from its name (a channel belongs to one team),
 * its settings checked (7 clients at most, Opus Voice quality 10) and the talk power needed to speak in it. The groups of
 * the server are set up first when they were not (TeamSpeak management). Saves the channel id.
 */
export async function setupTeamSpeak(config: TeamSpeakConfig): Promise<TeamSpeakSetupResult> {
  try {
    if (config.server_id == null) throw new TeamSpeakSettingsError(400, "Choose the TeamSpeak server of the team.");
    const warnings: string[] = [];
    if (config.player_group_id == null || config.coach_group_id == null || config.stream_group_id == null) {
      const groups = await setupServerGroups(config);
      warnings.push(...groups.warnings);
      const ids = {
        player_group_id: groups.player_group_id,
        coach_group_id: groups.coach_group_id,
        stream_group_id: groups.stream_group_id
      };
      await updateServerGroups(config.server_id, { ...ids, checked_at: new Date() });
      Object.assign(config, ids);
    }
    const channel = await withConnection(config, async (client) => {
      const channels = parseChannelList(await client.query(CHANNEL_LIST));
      const found = resolveChannel(channels, config.channel_name);
      if (!found) throw new TeamSpeakChannelNotFoundError(config.channel_name, suggestChannels(channels, config.channel_name));
      const owner = await findChannelOwner(config.server_id!, found.cid, config.team_id);
      if (owner) throw new TeamSpeakChannelTakenError(owner);
      const issues = channelIssues(found);
      if (issues.length) {
        warnings.push(
          `The channel "${found.path}" should have ${TEAM_CHANNEL_MAX_CLIENTS} clients at most and the Opus Voice codec, ` +
            `quality ${TEAM_CHANNEL_CODEC_QUALITY} (differs: ${issues.join(", ")}).`
        );
      }
      const channelPermissions = await getPermissions(client, buildCommand("channelpermlist", { cid: found.cid }, ["-permsid"]));
      if (channelPermissions.get("i_client_needed_talk_power") !== NEEDED_TALK_POWER) {
        await client.execute(
          buildCommand("channeladdperm", { cid: found.cid, permsid: "i_client_needed_talk_power", permvalue: NEEDED_TALK_POWER })
        );
      }
      return found;
    });
    await updateRow(config.team_id, {
      channel_id: channel.cid,
      initialized_at: new Date(),
      last_error: warnings.length ? warnings.join(" ").slice(0, 1000) : null
    });
    config.channel_id = channel.cid;
    return {
      channel,
      player_group_id: config.player_group_id!,
      coach_group_id: config.coach_group_id!,
      stream_group_id: config.stream_group_id!,
      warnings
    };
  } catch (error) {
    await updateRow(config.team_id, { last_error: errorMessage(error) }).catch(() => undefined);
    throw error;
  }
}
/**
 * Finds the ids of the team's channel and of the server's groups without changing anything on the server: a change of the
 * channel or of the groups notifies everyone on it, so it is only made when a server or a team is set up from the panel,
 * never while a match is played. Throws when the server or the team has not been set up.
 */
async function ensureSetUp(config: TeamSpeakConfig): Promise<void> {
  if (config.server_id == null) throw new TeamSpeakSettingsError(400, "The team has no TeamSpeak server.");
  if (config.channel_id != null && config.player_group_id != null && config.coach_group_id != null && config.stream_group_id != null) {
    return;
  }
  const found = await withConnection(config, async (client) => {
    const serverInfo = (await client.execute("serverinfo"))[0] ?? {};
    const groups = (await client.query("channelgrouplist")).filter((g) => g.type === "1");
    const coach = groups.find((g) => sameName(g.name, COACH_GROUP_NAME));
    const stream = groups.find((g) => sameName(g.name, STREAM_GROUP_NAME));
    const channel = resolveChannel(parseChannelList(await client.query(CHANNEL_LIST)), config.channel_name);
    if (!coach || !stream || !channel) return null;
    const channelPermissions = await getPermissions(client, buildCommand("channelpermlist", { cid: channel.cid }, ["-permsid"]));
    if (channelPermissions.get("i_client_needed_talk_power") !== NEEDED_TALK_POWER) return null;
    return {
      channel_id: channel.cid,
      groups: {
        player_group_id: Number(serverInfo.virtualserver_default_channel_group),
        coach_group_id: Number(coach.cgid),
        stream_group_id: Number(stream.cgid)
      }
    };
  });
  if (!found) throw new Error("The TeamSpeak server is not set up for this team: save its TeamSpeak settings again.");
  Object.assign(config, found.groups, { channel_id: found.channel_id });
  await updateServerGroups(config.server_id, found.groups);
  await updateRow(config.team_id, { channel_id: found.channel_id });
}
// ---------------------------------------------------------------------------------------------------------------------
// Clients and talk rights

/** Talk power given to each client (by database id) in a channel, as last set, per server and channel. */
const talkPowerCache: Map<string, Map<number, number | null>> = new Map();

function channelCacheKey(config: TeamSpeakConfig): string {
  return `${config.host}|${config.query_port}|${config.virtual_server_id}|${config.channel_id}`;
}

function roleOf(config: TeamSpeakConfig, channelGroupId: number): TeamSpeakRole {
  if (channelGroupId === config.coach_group_id) return "coach";
  if (channelGroupId === config.stream_group_id) return "stream";
  return "player";
}

function toClients(records: TsRecord[], config: TeamSpeakConfig): TeamSpeakClient[] {
  return records
    .filter((r) => r.client_type === "0" && Number(r.cid) === config.channel_id)
    .map((r) => ({
      clid: Number(r.clid),
      cldbid: Number(r.client_database_id),
      nickname: r.client_nickname ?? "",
      channel_group_id: Number(r.client_channel_group_id),
      role: roleOf(config, Number(r.client_channel_group_id))
    }));
}

/** The clients in the team's channel, with their role. */
export async function listChannelClients(config: TeamSpeakConfig): Promise<TeamSpeakClient[]> {
  await ensureSetUp(config);
  return withConnection(config, async (client) => toClients(await client.query(buildCommand("clientlist", {}, ["-groups"])), config));
}

/** Makes a client of the team's channel a player, its coach or a caster ("Stream"): channel group in the team's channel. */
export async function setClientRole(config: TeamSpeakConfig, cldbid: number, role: TeamSpeakRole): Promise<void> {
  await ensureSetUp(config);
  const cgid = role === "coach" ? config.coach_group_id : role === "stream" ? config.stream_group_id : config.player_group_id;
  await withConnection(config, (client) =>
    client.execute(buildCommand("setclientchannelgroup", { cgid, cid: config.channel_id, cldbid }))
  );
  if (config.comms_state) await applyCommsState(config, config.comms_state);
}

/**
 * Removes every per-client talk power set in the team's channel (also of clients who are not in it any more, found with
 * permfind): everyone gets the talk power of their channel group back, with which players and coach can all talk.
 */
async function clearTalkPowers(client: TeamSpeakQueryClient, config: TeamSpeakConfig, known: Map<number, number | null>): Promise<void> {
  const cldbids: Set<number> = new Set([...known].filter(([, value]) => value !== null).map(([cldbid]) => cldbid));
  const permid = (await client.query(buildCommand("permidgetbyname", { permsid: "i_client_talk_power" })))[0]?.permid;
  if (permid) {
    // t=4: channel client permission, id1 = channel, id2 = client database id.
    for (const found of await client.query(buildCommand("permfind", { permid }))) {
      if (found.t === "4" && Number(found.id1) === config.channel_id) cldbids.add(Number(found.id2));
    }
  }
  for (const cldbid of cldbids) {
    await client
      .execute(buildCommand("channelclientdelperm", { cid: config.channel_id, cldbid, permsid: "i_client_talk_power" }))
      .catch(() => undefined);
    known.set(cldbid, null);
  }
}

/**
 * Gives every client of the team's channel the talk power of its role in this state. Only the talk powers that change are
 * sent; the ones already set are read once per client (the cache is lost when the API restarts). "open" (no live map,
 * end or cancel of the match) removes them all: everyone can talk with the rights of their group.
 */
export async function applyCommsState(config: TeamSpeakConfig, state: CommsState): Promise<void> {
  try {
    await ensureSetUp(config);
    const cacheKey = channelCacheKey(config);
    let cache = talkPowerCache.get(cacheKey);
    if (!cache) talkPowerCache.set(cacheKey, (cache = new Map()));
    const known = cache;
    await withConnection(config, async (client) => {
      if (state === "open") return clearTalkPowers(client, config, known);
      const clients = toClients(await client.query(buildCommand("clientlist", {}, ["-groups"])), config);
      for (const tsClient of clients) {
        // Stream is never touched: it talks with the rights of its group (a talk power left from another role is removed).
        const wanted =
          tsClient.role === "stream" ? null : canTalk(state, tsClient.role) ? TALK_POWER_ALLOWED : TALK_POWER_MUTED;
        if (!known.has(tsClient.cldbid)) {
          const current = await getPermissions(
            client,
            buildCommand("channelclientpermlist", { cid: config.channel_id, cldbid: tsClient.cldbid }, ["-permsid"])
          );
          known.set(tsClient.cldbid, current.get("i_client_talk_power") ?? null);
        }
        if (known.get(tsClient.cldbid) === wanted) continue;
        if (wanted === null) {
          await client.execute(
            buildCommand("channelclientdelperm", { cid: config.channel_id, cldbid: tsClient.cldbid, permsid: "i_client_talk_power" })
          );
        } else {
          await client.execute(
            buildCommand("channelclientaddperm", {
              cid: config.channel_id,
              cldbid: tsClient.cldbid,
              permsid: "i_client_talk_power",
              permvalue: wanted
            })
          );
        }
        known.set(tsClient.cldbid, wanted);
      }
    });
    if (config.comms_state !== state || config.last_error) {
      config.comms_state = state;
      config.last_error = null;
      await updateRow(config.team_id, { comms_state: state, last_error: null });
    }
  } catch (error) {
    config.last_error = errorMessage(error);
    await updateRow(config.team_id, { last_error: config.last_error }).catch(() => undefined);
    throw error;
  }
}

/**
 * Gives the team's channel its normal rights back: the per-client talk powers and the talk power needed to speak are
 * removed.
 */
export async function resetTeamSpeakChannel(config: TeamSpeakConfig): Promise<void> {
  if (config.channel_id == null) return;
  await withConnection(config, (client) => resetChannelRights(client, config));
  await updateRow(config.team_id, { comms_state: null });
}

async function resetChannelRights(client: TeamSpeakQueryClient, config: TeamSpeakConfig): Promise<void> {
  const cacheKey = channelCacheKey(config);
  await clearTalkPowers(client, config, talkPowerCache.get(cacheKey) ?? new Map());
  await client
    .execute(buildCommand("channeldelperm", { cid: config.channel_id, permsid: "i_client_needed_talk_power" }))
    .catch((error) => {
      if (!client.isOpen) throw error;
    });
  talkPowerCache.delete(cacheKey);
}

// ---------------------------------------------------------------------------------------------------------------------
// Matches

/**
 * Live matches whose channels are not in the default state, with when MatchZy last reported their phase. Checked again
 * regularly for the clients joining the channels.
 */
const liveMatches: Map<number, { state: CommsState; lastEvent: number; teams: number[] }> = new Map();
/**
 * MatchZy sends the phase again every 30 seconds while a map is live: without news for this long (game server down, match
 * abandoned without an end event), the channels go back to the default state.
 */
const STALE_MATCH_MS = 3 * 60 * 1000;
/** How often the channels left muted by no live match (G5API restarted meanwhile, for example) are looked for. */
const ORPHAN_CHECK_MS = 30 * 1000;
/** How often the talk powers are read again from the servers, to correct the ones changed by hand on TeamSpeak. */
const TALK_POWER_CACHE_MS = 5 * 60 * 1000;

async function getMatchConfigs(matchId: number): Promise<TeamSpeakConfig[]> {
  const rows: RowDataPacket[] = await db.query(
    `${CONFIG_SELECT} JOIN \`match\` m ON tt.team_id IN (m.team1_id, m.team2_id) ` +
      "WHERE m.id = ? AND tt.enabled = 1 AND tt.server_id IS NOT NULL",
    [matchId]
  );
  return rows.map(toConfig);
}

/** Applies the state to the enabled TeamSpeaks of the match's teams; returns their team ids. */
async function applyToMatch(matchId: number, state: CommsState): Promise<number[]> {
  const configs = await getMatchConfigs(matchId);
  await Promise.all(
    configs.map((config) =>
      applyCommsState(config, state).catch((error) =>
        console.error(`[TeamSpeak] match ${matchId}, team ${config.team_id}: ${errorMessage(error)}`)
      )
    )
  );
  return configs.map((config) => config.team_id);
}

/**
 * A match_phase event from MatchZy: the teams' channels get the rights of the phase. Nothing is done for a match whose
 * teams have no TeamSpeak enabled.
 */
export async function onMatchPhase(matchId: number | string, phase: string): Promise<CommsState> {
  const id = Number(matchId);
  const state = phaseToCommsState((MATCH_PHASES as readonly string[]).includes(phase) ? (phase as MatchPhaseName) : "none");
  const teams = await applyToMatch(id, state);
  // The default state needs no checking: anyone joining can talk with the rights of their group.
  if (teams.length && state !== "open") liveMatches.set(id, { state, lastEvent: Date.now(), teams });
  else liveMatches.delete(id);
  return state;
}

/** The match is over or cancelled: everyone can talk again in the teams' channels. */
export async function onMatchEnded(matchId: number | string): Promise<void> {
  const id = Number(matchId);
  liveMatches.delete(id);
  await applyToMatch(id, "open");
}

const startedAt = Date.now();
let lastOrphanCheck = 0;
let lastCacheReset = Date.now();

/**
 * Channels left muted by no live match (the end of the match was missed, or G5API restarted meanwhile: the live matches are
 * only known in memory) get the default state back. Not before the first STALE_MATCH_MS after a start, so that MatchZy
 * (which sends the phase every 30 seconds) can report the matches still live first.
 */
async function releaseOrphanChannels(): Promise<void> {
  if (Date.now() - startedAt < STALE_MATCH_MS || Date.now() - lastOrphanCheck < ORPHAN_CHECK_MS) return;
  lastOrphanCheck = Date.now();
  const tracked = new Set([...liveMatches.values()].flatMap((match) => match.teams));
  const rows: RowDataPacket[] = await db.query(
    `${CONFIG_SELECT} WHERE tt.enabled = 1 AND tt.server_id IS NOT NULL AND tt.comms_state IS NOT NULL AND tt.comms_state <> 'open'`
  );
  for (const config of rows.map(toConfig).filter((c) => !tracked.has(c.team_id))) {
    console.warn(`[TeamSpeak] team ${config.team_id}: channel left ${config.comms_state} by no live match, everyone can talk again.`);
    await applyCommsState(config, "open").catch((error) =>
      console.error(`[TeamSpeak] team ${config.team_id}: ${errorMessage(error)}`)
    );
  }
}

let reconciling = false;
setInterval(async () => {
  if (reconciling) return;
  reconciling = true;
  try {
    if (Date.now() - lastCacheReset > TALK_POWER_CACHE_MS) {
      talkPowerCache.clear();
      lastCacheReset = Date.now();
    }
    for (const [matchId, { state, lastEvent }] of liveMatches) {
      if (Date.now() - lastEvent > STALE_MATCH_MS) {
        console.warn(`[TeamSpeak] match ${matchId}: no news from the game server, everyone can talk again.`);
        await onMatchEnded(matchId);
      } else {
        const teams = await applyToMatch(matchId, state);
        // The teams' TeamSpeak was turned off meanwhile.
        if (!teams.length) liveMatches.delete(matchId);
        else liveMatches.get(matchId)!.teams = teams;
      }
    }
    await releaseOrphanChannels();
  } catch (error) {
    console.error("[TeamSpeak] checking the channels:", errorMessage(error));
  } finally {
    reconciling = false;
  }
}, RECONCILE_INTERVAL_MS).unref();
