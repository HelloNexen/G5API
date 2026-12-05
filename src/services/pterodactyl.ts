/**
 * Game servers hosted on a Pterodactyl panel.
 *
 * The panels (URL and client API key, encrypted) are set up by the super admins (Pterodactyl management,
 * pterodactyl_panel). A game server managed by Pterodactyl refers to one of them, with the identifier of its server on
 * the panel (one game server per panel server) and a shutdown delay.
 * Before a match is loaded, the server is restarted (or started when it is
 * not running) and the match is loaded once the game server answers RCON.
 * When the match ends, the server is stopped after a delay, so that GOTV can
 * finish broadcasting.
 *
 * Uses the Pterodactyl client API:
 *   GET  {panel}/api/client                         servers of the API key's account
 *   GET  {panel}/api/client/account                 account of the API key
 *   GET  {panel}/api/client/servers/{id}            server details
 *   GET  {panel}/api/client/servers/{id}/resources  attributes.current_state
 *   POST {panel}/api/client/servers/{id}/power      { signal: start|stop|restart|kill }
 *
 * @module services/pterodactyl
 */

import fetch, { Response } from "node-fetch";
import config from "config";
import { existsSync } from "fs";
import { RowDataPacket } from "mysql2";

import { db } from "./db.js";
import Utils from "../utility/utils.js";
import GameServer from "../utility/serverrcon.js";

/** Default delay before stopping a server after its match: GOTV broadcast delay plus a margin. */
export const DEFAULT_SHUTDOWN_DELAY_SECONDS = 150;
/** Time allowed for the container to reach "running" after a start / restart. */
const POWER_TIMEOUT_MS = 5 * 60 * 1000;
/** Time allowed, once running, for the game server to answer RCON with MatchZy / get5 loaded. */
const RCON_TIMEOUT_MS = 3 * 60 * 1000;
const POLL_INTERVAL_MS = 5000;
const REQUEST_TIMEOUT_MS = 15000;

export type PowerState = "running" | "starting" | "stopping" | "offline";

export interface PterodactylConfig {
  panelUrl: string;
  serverId: string;
  apiKey: string;
  shutdownDelaySeconds: number;
}

/** Thrown for invalid settings or failed panel calls. Never carries the API key. */
export class PterodactylError extends Error {
  constructor(public status: number, message: string) {
    super(message);
    this.name = "PterodactylError";
  }
}

/** Normalizes a panel URL (https://panel.example.com), or throws. */
export function normalizePanelUrl(raw: string): string {
  const value: string = String(raw ?? "").trim().replace(/\/+$/, "");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new PterodactylError(400, "Invalid Pterodactyl panel URL. Expected e.g. https://panel.example.com.");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new PterodactylError(400, "The Pterodactyl panel URL must start with http:// or https://.");
  }
  return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, "")}`;
}

/** Validates a Pterodactyl server identifier (the short id shown in the panel URL, or the full UUID). */
export function normalizeServerIdentifier(raw: string): string {
  const value: string = String(raw ?? "").trim();
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?$/i.test(value)) {
    throw new PterodactylError(
      400,
      "Invalid Pterodactyl server identifier. Use the 8 characters shown in the panel URL (e.g. 8f79584a)."
    );
  }
  return value.toLowerCase();
}

/** Loads the Pterodactyl settings of a game server, or null if it is not managed by Pterodactyl. */
export async function getPterodactylConfig(gameServerId: number | string | null | undefined): Promise<PterodactylConfig | null> {
  if (gameServerId == null) return null;
  const rows: RowDataPacket[] = await db.query(
    "SELECT p.url, p.api_key, gs.pterodactyl_server_id, gs.pterodactyl_shutdown_delay FROM game_server gs " +
      "JOIN pterodactyl_panel p ON p.id = gs.pterodactyl_panel_id WHERE gs.id = ?",
    [gameServerId]
  );
  const row = rows[0];
  if (!row?.url || !row?.pterodactyl_server_id || !row?.api_key) return null;
  const apiKey: string | null | undefined = Utils.decrypt(row.api_key);
  if (!apiKey) return null;
  return {
    panelUrl: row.url,
    serverId: row.pterodactyl_server_id,
    apiKey,
    shutdownDelaySeconds:
      row.pterodactyl_shutdown_delay != null ? Number(row.pterodactyl_shutdown_delay) : DEFAULT_SHUTDOWN_DELAY_SECONDS
  };
}

async function callPanel(
  cfg: Pick<PterodactylConfig, "panelUrl" | "serverId" | "apiKey">,
  method: "GET" | "POST",
  path: string,
  body?: object
): Promise<any> {
  return requestPanel(cfg, method, `/api/client/servers/${encodeURIComponent(cfg.serverId)}${path}`, body);
}

async function requestPanel(
  cfg: Pick<PterodactylConfig, "panelUrl" | "apiKey">,
  method: "GET" | "POST",
  path: string,
  body?: object
): Promise<any> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(`${cfg.panelUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        Accept: "application/json",
        "Content-Type": "application/json"
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal as any
    });
  } catch (err) {
    throw new PterodactylError(502, `Pterodactyl panel unreachable: ${(err as Error).message}`);
  } finally {
    clearTimeout(timer);
  }
  if (response.status === 204) return null;
  const text: string = await response.text().catch(() => "");
  if (!response.ok) {
    let detail: string = text.substring(0, 200);
    try {
      detail = JSON.parse(text)?.errors?.[0]?.detail ?? detail;
    } catch {
      // Not JSON: keep the raw text.
    }
    const hint: string =
      response.status === 401 || response.status === 403
        ? " (check the client API key, it must be an Account API key starting with ptlc_)"
        : response.status === 404
        ? " (check the server identifier, and that the API key's account has access to it)"
        : "";
    throw new PterodactylError(response.status, `Pterodactyl returned ${response.status}${hint}: ${detail}`);
  }
  return text ? JSON.parse(text) : null;
}

/** Server name and current power state, to check the settings. */
export async function describeServer(
  cfg: Pick<PterodactylConfig, "panelUrl" | "serverId" | "apiKey">
): Promise<{ name: string; state: PowerState }> {
  const details = await callPanel(cfg, "GET", "");
  const state = await getPowerState(cfg);
  return { name: details?.attributes?.name ?? cfg.serverId, state };
}

export async function getPowerState(cfg: Pick<PterodactylConfig, "panelUrl" | "serverId" | "apiKey">): Promise<PowerState> {
  const resources = await callPanel(cfg, "GET", "/resources");
  return (resources?.attributes?.current_state ?? "offline") as PowerState;
}

export async function sendPowerSignal(
  cfg: Pick<PterodactylConfig, "panelUrl" | "serverId" | "apiKey">,
  signal: "start" | "stop" | "restart" | "kill"
): Promise<void> {
  await callPanel(cfg, "POST", "/power", { signal });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits until the container reports the given state. */
async function waitForState(cfg: PterodactylConfig, wanted: PowerState, timeoutMs: number, sawOtherState = false): Promise<void> {
  const start: number = Date.now();
  const deadline: number = start + timeoutMs;
  let left: boolean = sawOtherState;
  while (Date.now() < deadline) {
    const state: PowerState = await getPowerState(cfg);
    // After a restart the container still reports "running" for a moment: wait until it has left that state once.
    // A very fast restart may never be seen between two polls: then the RCON check that follows decides.
    if (state !== wanted) left = true;
    else if (left || Date.now() - start > 30000) return;
    await sleep(POLL_INTERVAL_MS);
  }
  throw new PterodactylError(504, `The Pterodactyl server did not become ${wanted} in time.`);
}

/** Waits until the game server answers RCON and MatchZy / get5 is ready to load a match. */
async function waitForGameServer(gameServer: GameServer, timeoutMs: number): Promise<void> {
  const deadline: number = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if ((await gameServer.isServerAlive()) && (await gameServer.isGet5Available())) return;
    } catch {
      // Not ready yet.
    }
    await sleep(POLL_INTERVAL_MS);
  }
  throw new PterodactylError(504, "The game server did not answer RCON in time after starting.");
}

/** Backup file name stored by G5API for a match (public/backups/<match id>/), or null if invalid / missing. */
export function storedBackupFile(matchId: number | string, backupFile: unknown): string | null {
  if (typeof backupFile !== "string" || !/^[\w.-]+$/.test(backupFile) || backupFile.startsWith(".")) return null;
  return existsSync(`public/backups/${matchId}/${backupFile}`) ? backupFile : null;
}

/**
 * Loads a match on a game server that is up: restores one of the match's
 * backups stored by G5API (the backup brings the match config with it), or
 * loads the match from the start. Returns false when the server refused it.
 */
export async function loadMatchOrBackup(
  gameServer: GameServer,
  matchId: number | string,
  matchApiKey: string,
  backupFile?: string | null
): Promise<boolean> {
  const get5Version: string = await gameServer.getGet5Version();
  await db.query("UPDATE `match` SET plugin_version = ? WHERE id = ?", [get5Version, matchId]);
  if (backupFile) {
    const response: string = await gameServer.restoreBackupFromURL(
      `${config.get("server.apiURL")}/backups/${matchId}/${backupFile}`
    );
    if (/does not exist|invalid url|failed|unknown command/i.test(response)) {
      console.error(`Restoring backup ${backupFile} of match ${matchId} failed: ${response}`);
      return false;
    }
    return true;
  }
  return gameServer.prepareGet5Match(`${config.get("server.apiURL")}/matches/${matchId}/config`, matchApiKey);
}

/* Game servers being started / restarted for a match: they are never stopped meanwhile. */
const preparing: Set<string> = new Set();

/**
 * Prepares a Pterodactyl server (restart or start, wait until ready) and then
 * loads the match on it, or restores one of its backups (server change).
 * Runs in the background after the match was created or moved: failures are
 * logged and the match is kept, so that an admin can restart it from the
 * match page once the server is up. Never throws.
 */
export async function loadMatchOnPterodactylServer(
  gameServerId: number | string,
  matchId: number | string,
  matchApiKey: string,
  backupFile?: string | null
): Promise<boolean> {
  const key: string = String(gameServerId);
  preparing.add(key);
  try {
    const cfg = await getPterodactylConfig(gameServerId);
    if (!cfg) throw new PterodactylError(400, "The server is no longer managed by Pterodactyl.");
    const rows: RowDataPacket[] = await db.query(
      "SELECT ip_string, port, rcon_password FROM game_server WHERE id = ?",
      [gameServerId]
    );
    if (!rows[0]) throw new PterodactylError(404, "Game server not found.");
    const gameServer = new GameServer(rows[0].ip_string, rows[0].port, rows[0].rcon_password);
    await prepareServerForMatch(gameServerId, cfg, gameServer);

    const match: RowDataPacket[] = await db.query(
      "SELECT server_id, end_time, cancelled FROM `match` WHERE id = ?",
      [matchId]
    );
    if (!match[0] || match[0].end_time || match[0].cancelled || String(match[0].server_id) !== String(gameServerId)) {
      console.log(`[Pterodactyl] Match ${matchId} no longer uses game server ${gameServerId}, not loading it.`);
      return false;
    }
    if (!(await loadMatchOrBackup(gameServer, matchId, matchApiKey, backupFile))) {
      throw new PterodactylError(500, backupFile ? `The game server refused backup ${backupFile}.` : "The game server refused to load the match.");
    }
    console.log(
      backupFile
        ? `[Pterodactyl] Backup ${backupFile} of match ${matchId} restored on game server ${gameServerId}.`
        : `[Pterodactyl] Match ${matchId} loaded on game server ${gameServerId}.`
    );
    return true;
  } catch (err) {
    console.error(
      `[Pterodactyl] Could not load match ${matchId} on game server ${gameServerId}: ${(err as Error).message ?? err}. ` +
        "Use \"Restart match\" once the server is up, or cancel the match."
    );
    return false;
  } finally {
    preparing.delete(key);
  }
}

/* Pending shutdowns, keyed by game server id: a new match on the server cancels it. */
const pendingShutdowns: Map<string, NodeJS.Timeout> = new Map();

export function cancelScheduledShutdown(gameServerId: number | string): void {
  const key: string = String(gameServerId);
  const timer = pendingShutdowns.get(key);
  if (timer) {
    clearTimeout(timer);
    pendingShutdowns.delete(key);
    console.log(`[Pterodactyl] Shutdown of game server ${key} cancelled: a new match uses it.`);
  }
}

/**
 * Restarts (or starts) a Pterodactyl server and waits until the game server is
 * ready to load a match. Throws if the panel or the game server does not answer
 * in time.
 */
export async function prepareServerForMatch(gameServerId: number | string, cfg: PterodactylConfig, gameServer: GameServer): Promise<void> {
  cancelScheduledShutdown(gameServerId);
  const state: PowerState = await getPowerState(cfg);
  if (state === "running" || state === "starting") {
    console.log(`[Pterodactyl] Game server ${gameServerId} is ${state}, restarting it before the match.`);
    await sendPowerSignal(cfg, "restart");
    await waitForState(cfg, "running", POWER_TIMEOUT_MS, false);
  } else {
    if (state === "stopping") await waitForState(cfg, "offline", POWER_TIMEOUT_MS, true);
    console.log(`[Pterodactyl] Game server ${gameServerId} is offline, starting it before the match.`);
    await sendPowerSignal(cfg, "start");
    await waitForState(cfg, "running", POWER_TIMEOUT_MS, true);
  }
  await waitForGameServer(gameServer, RCON_TIMEOUT_MS);
  console.log(`[Pterodactyl] Game server ${gameServerId} is ready.`);
}

/**
 * Stops a Pterodactyl server after its shutdown delay (GOTV broadcast delay),
 * unless a new match was put on it in the meantime. No-op for other servers.
 * Never throws.
 */
export async function scheduleShutdown(gameServerId: number | string | null | undefined): Promise<void> {
  try {
    if (gameServerId == null) return;
    const cfg = await getPterodactylConfig(gameServerId);
    if (!cfg) return;
    const key: string = String(gameServerId);
    cancelScheduledShutdown(key);
    const delayMs: number = Math.max(0, cfg.shutdownDelaySeconds) * 1000;
    console.log(`[Pterodactyl] Game server ${key} will be stopped in ${cfg.shutdownDelaySeconds}s.`);
    const timer = setTimeout(async () => {
      pendingShutdowns.delete(key);
      try {
        const rows: RowDataPacket[] = await db.query("SELECT in_use FROM game_server WHERE id = ?", [gameServerId]);
        if (!rows[0] || rows[0].in_use || preparing.has(key)) {
          console.log(`[Pterodactyl] Game server ${key} is in use again, not stopping it.`);
          return;
        }
        const current = await getPterodactylConfig(gameServerId);
        if (!current) return;
        await sendPowerSignal(current, "stop");
        console.log(`[Pterodactyl] Game server ${key} stopped.`);
      } catch (err) {
        console.error(`[Pterodactyl] Failed to stop game server ${key}: ${err}`);
      }
    }, delayMs);
    pendingShutdowns.set(key, timer);
  } catch (err) {
    console.error(`[Pterodactyl] Failed to schedule the shutdown of game server ${gameServerId}: ${err}`);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Pterodactyl panels (Pterodactyl management, super admins)

export interface PterodactylPanel {
  id: number;
  name: string;
  url: string;
  /** Decrypted; never sent to the web client. */
  apiKey: string;
  last_error: string | null;
  checked_at: string | null;
}

/** A server of a panel, to choose the one of a game server. */
export interface PanelServer {
  identifier: string;
  name: string;
  description: string;
  node: string;
  /** Default allocation: address and port of the game server. */
  ip: string | null;
  port: number | null;
  egg: string | null;
  /** A Counter-Strike 2 server (from its egg or image). */
  cs2: boolean;
}

function toPanel(row: RowDataPacket): PterodactylPanel {
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    apiKey: row.api_key ? Utils.decrypt(row.api_key) ?? "" : "",
    last_error: row.last_error ?? null,
    checked_at: row.checked_at ? new Date(row.checked_at).toISOString() : null
  };
}

/** A panel as shown to the web client: without its API key. */
export function publicPanel(panel: PterodactylPanel) {
  const { apiKey, ...rest } = panel;
  return { ...rest, api_key_set: apiKey.length > 0 };
}

export async function getPanel(id: number | string | null | undefined): Promise<PterodactylPanel | null> {
  if (id == null || id === "") return null;
  const rows: RowDataPacket[] = await db.query("SELECT * FROM pterodactyl_panel WHERE id = ?", [id]);
  return rows.length ? toPanel(rows[0]) : null;
}

async function requirePanel(id: number | string | null | undefined): Promise<PterodactylPanel> {
  const panel = await getPanel(id);
  if (!panel) throw new PterodactylError(404, "Unknown Pterodactyl panel: choose one set up in Pterodactyl management.");
  return panel;
}

/** The panels with the game servers managed on each (Pterodactyl management). */
export async function listPanels() {
  const panels: RowDataPacket[] = await db.query("SELECT * FROM pterodactyl_panel ORDER BY name");
  const servers: RowDataPacket[] = await db.query(
    "SELECT id, display_name, pterodactyl_panel_id, pterodactyl_server_id FROM game_server WHERE pterodactyl_panel_id IS NOT NULL ORDER BY display_name"
  );
  return panels.map((row) => ({
    ...publicPanel(toPanel(row)),
    servers: servers
      .filter((s) => s.pterodactyl_panel_id === row.id)
      .map((s) => ({ id: s.id, display_name: s.display_name, pterodactyl_server_id: s.pterodactyl_server_id }))
  }));
}

/** The panels a game server can be managed on: id and name only. */
export async function listPanelOptions(): Promise<Array<{ id: number; name: string }>> {
  return (await db.query("SELECT id, name FROM pterodactyl_panel ORDER BY name")).map((r: RowDataPacket) => ({
    id: r.id,
    name: r.name
  }));
}

/** Checks a panel URL and API key: the account of the key and the number of servers it can manage. */
export async function testPanel(
  panel: Pick<PterodactylConfig, "panelUrl" | "apiKey">
): Promise<{ account: string; admin: boolean; servers: number }> {
  const account = await requestPanel(panel, "GET", "/api/client/account");
  const admin = Boolean(account?.attributes?.admin);
  const servers = await requestPanel(panel, "GET", `/api/client?per_page=1${admin ? ADMIN_ALL : ""}`);
  return {
    account: account?.attributes?.username ?? account?.attributes?.email ?? "",
    admin,
    servers: Number(servers?.meta?.pagination?.total ?? servers?.data?.length ?? 0)
  };
}

/** By default the client API only lists the servers the account owns or is a subuser of: an admin sees them all with this. */
const ADMIN_ALL = "&type=admin-all";

export interface PanelInput {
  name?: string;
  url?: string;
  /** Left out or empty: the saved key is kept. */
  api_key?: string;
}

/** Panel settings from a form, completed with the saved panel (its key is kept when none is given). */
export function panelSettings(input: PanelInput, existing: PterodactylPanel | null): { name: string; panelUrl: string; apiKey: string } {
  const panelUrl = normalizePanelUrl(input.url ?? existing?.url ?? "");
  const apiKey = String(input.api_key ?? "").trim() || existing?.apiKey || "";
  if (!apiKey) throw new PterodactylError(400, "The Pterodactyl client API key is required.");
  const name = String(input.name ?? existing?.name ?? "").trim() || new URL(panelUrl).host;
  return { name, panelUrl, apiKey };
}

/** Saves a panel (Pterodactyl management), once its URL and API key are checked. */
export async function savePanel(input: PanelInput, id?: number | string): Promise<{ panel: PterodactylPanel; test: { account: string; servers: number } }> {
  const existing = id != null ? await requirePanel(id) : null;
  // The saved key is only sent to the saved panel: a new URL needs its key.
  const urlChanged = existing != null && input.url != null && normalizePanelUrl(input.url) !== existing.url;
  const settings = panelSettings(input, existing && urlChanged ? { ...existing, apiKey: "" } : existing);
  const test = await testPanel(settings);
  const values: Record<string, any> = {
    name: settings.name,
    url: settings.panelUrl,
    api_key: Utils.encrypt(settings.apiKey),
    last_error: null,
    checked_at: new Date()
  };
  let panelId = existing?.id;
  if (existing) {
    await db.query("UPDATE pterodactyl_panel SET ? WHERE id = ?", [values, existing.id]);
  } else {
    const result: any = await db.query("INSERT INTO pterodactyl_panel SET ?", [values]);
    panelId = result.insertId;
  }
  return { panel: (await getPanel(panelId))!, test };
}

/** Removes a panel: its game servers are no longer managed by Pterodactyl. */
export async function deletePanel(id: number | string): Promise<void> {
  const panel = await requirePanel(id);
  const servers: RowDataPacket[] = await db.query("SELECT id FROM game_server WHERE pterodactyl_panel_id = ?", [panel.id]);
  for (const server of servers) cancelScheduledShutdown(server.id);
  await db.query(
    "UPDATE game_server SET pterodactyl_panel_id = NULL, pterodactyl_server_id = NULL, pterodactyl_shutdown_delay = NULL WHERE pterodactyl_panel_id = ?",
    [panel.id]
  );
  await db.query("DELETE FROM pterodactyl_panel WHERE id = ?", [panel.id]);
}

const CS2_PATTERN = /counter[\s-]*strike\s*2|\bcs2\b|cs2/i;

/** The servers of a panel the API key can manage (all of them for an admin account), with their address, CS2 servers first. */
export async function listPanelServers(panelId: number | string): Promise<PanelServer[]> {
  const panel = await requirePanel(panelId);
  const access = { panelUrl: panel.url, apiKey: panel.apiKey };
  const account = await requestPanel(access, "GET", "/api/client/account");
  const scope = account?.attributes?.admin ? ADMIN_ALL : "";
  const servers: PanelServer[] = [];
  for (let page = 1; page <= 20; page++) {
    const result = await requestPanel(access, "GET", `/api/client?per_page=100&page=${page}&include=egg,allocations${scope}`);
    for (const item of result?.data ?? []) {
      const a = item.attributes ?? {};
      const allocations: any[] = a.relationships?.allocations?.data ?? [];
      const allocation = (allocations.find((x) => x.attributes?.is_default) ?? allocations[0])?.attributes;
      const egg: string | null = a.relationships?.egg?.attributes?.name ?? null;
      // An allocation on all the addresses (0.0.0.0) is reached through the host of the panel.
      const ip: string | null = allocation
        ? allocation.ip_alias || (allocation.ip === "0.0.0.0" ? new URL(panel.url).hostname : allocation.ip)
        : null;
      servers.push({
        identifier: a.identifier,
        name: a.name ?? a.identifier,
        description: a.description ?? "",
        node: a.node ?? "",
        ip,
        port: allocation?.port ?? null,
        egg,
        cs2: CS2_PATTERN.test(`${egg ?? ""} ${a.docker_image ?? ""} ${a.name ?? ""}`)
      });
    }
    const pagination = result?.meta?.pagination;
    if (!pagination || page >= Number(pagination.total_pages ?? 1)) break;
  }
  return servers.sort((x, y) => Number(y.cs2) - Number(x.cs2) || x.name.localeCompare(y.name));
}

/** The game server (other than this one) managed on this panel server, if any. */
export async function findPanelServerOwner(
  panelId: number,
  serverIdentifier: string,
  exceptGameServerId?: number | string | null
): Promise<{ id: number; display_name: string } | null> {
  const rows: RowDataPacket[] = await db.query(
    "SELECT id, display_name FROM game_server WHERE pterodactyl_panel_id = ? AND pterodactyl_server_id = ? AND id <> ?",
    [panelId, serverIdentifier, exceptGameServerId ?? -1]
  );
  return rows.length ? { id: rows[0].id, display_name: rows[0].display_name } : null;
}

/** The game server is no longer managed by Pterodactyl. */
export async function releasePterodactylServer(gameServerId: number | string): Promise<void> {
  cancelScheduledShutdown(gameServerId);
  await db.query(
    "UPDATE game_server SET pterodactyl_panel_id = NULL, pterodactyl_server_id = NULL, pterodactyl_shutdown_delay = NULL WHERE id = ?",
    [gameServerId]
  );
}

/**
 * Moves the panel URL and API key stored on each game server (before Pterodactyl management) to panels: one panel per
 * URL and API key, then clears them. Runs when G5API starts; does nothing once done. Never throws.
 */
export async function migrateLegacyPterodactylSettings(): Promise<void> {
  try {
    const legacy: RowDataPacket[] = await db.query(
      "SELECT id, pterodactyl_panel_url, pterodactyl_api_key FROM game_server " +
        "WHERE pterodactyl_panel_url IS NOT NULL AND pterodactyl_api_key IS NOT NULL AND pterodactyl_panel_id IS NULL"
    );
    if (!legacy.length) return;
    const panels: PterodactylPanel[] = (await db.query("SELECT * FROM pterodactyl_panel")).map(toPanel);
    for (const row of legacy) {
      const apiKey = Utils.decrypt(row.pterodactyl_api_key);
      let url: string;
      try {
        url = normalizePanelUrl(row.pterodactyl_panel_url);
      } catch {
        console.error(`[Pterodactyl] Game server ${row.id}: invalid panel URL ${row.pterodactyl_panel_url}, not migrated.`);
        continue;
      }
      if (!apiKey) continue;
      let panel = panels.find((p) => p.url === url && p.apiKey === apiKey);
      if (!panel) {
        const host = new URL(url).host;
        const taken = panels.filter((p) => p.name === host || p.name.startsWith(`${host} (`)).length;
        const name = taken ? `${host} (${taken + 1})` : host;
        const result: any = await db.query("INSERT INTO pterodactyl_panel SET ?", [{ name, url, api_key: Utils.encrypt(apiKey) }]);
        panel = { id: result.insertId, name, url, apiKey, last_error: null, checked_at: null };
        panels.push(panel);
        console.log(`[Pterodactyl] Panel "${name}" created from the settings of the game servers.`);
      }
      try {
        await db.query(
          "UPDATE game_server SET pterodactyl_panel_id = ?, pterodactyl_panel_url = NULL, pterodactyl_api_key = NULL WHERE id = ?",
          [panel.id, row.id]
        );
        console.log(`[Pterodactyl] Game server ${row.id} now uses the panel "${panel.name}".`);
      } catch (error) {
        console.error(`[Pterodactyl] Game server ${row.id} not migrated: ${(error as Error).message}`);
      }
    }
  } catch (error) {
    console.error(`[Pterodactyl] Migration of the panel settings failed: ${(error as Error).message}`);
  }
}