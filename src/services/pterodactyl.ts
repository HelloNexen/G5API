/**
 * Game servers hosted on a Pterodactyl panel.
 *
 * Each server stores its own panel URL, client API key (encrypted), server
 * identifier and shutdown delay, as servers may live on different panels.
 * Before a match is loaded, the server is restarted (or started when it is
 * not running) and the match is loaded once the game server answers RCON.
 * When the match ends, the server is stopped after a delay, so that GOTV can
 * finish broadcasting.
 *
 * Uses the Pterodactyl client API:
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
    "SELECT pterodactyl_panel_url, pterodactyl_server_id, pterodactyl_api_key, pterodactyl_shutdown_delay FROM game_server WHERE id = ?",
    [gameServerId]
  );
  const row = rows[0];
  if (!row?.pterodactyl_panel_url || !row?.pterodactyl_server_id || !row?.pterodactyl_api_key) return null;
  const apiKey: string | null | undefined = Utils.decrypt(row.pterodactyl_api_key);
  if (!apiKey) return null;
  return {
    panelUrl: row.pterodactyl_panel_url,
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
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(`${cfg.panelUrl}/api/client/servers/${encodeURIComponent(cfg.serverId)}${path}`, {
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
