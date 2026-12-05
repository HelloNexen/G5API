/** Express API router for TeamSpeak management: the TeamSpeak servers the teams can be managed on.
 * @module routes/teamspeakservers
 * @requires express
 */

/**
 * @swagger
 * resourcePath: /teamspeak-servers
 * description: TeamSpeak servers (super admins). Saving a server sets up its channel groups (Joueur, Coach, Stream).
 */
import { NextFunction, Request, Response, Router } from "express";
import Utils from "../utility/utils.js";
import {
  TeamSpeakSettingsError,
  deleteTeamSpeakServer,
  getTeamSpeakServer,
  listTeamSpeakServerOptions,
  listTeamSpeakServers,
  publicServer,
  saveTeamSpeakServer,
  serverSettings,
  setupTeamSpeakServer,
  testTeamSpeakServer,
  unassignTeamSpeakTeams
} from "../services/teamspeak.js";

const router = Router();

/**
 * @swagger
 *
 * components:
 *   schemas:
 *     TeamSpeakServer:
 *       type: object
 *       properties:
 *         name:
 *           type: string
 *           description: Name shown to the teams. Default the host.
 *         host:
 *           type: string
 *           description: IP or host name of the TeamSpeak server.
 *         query_port:
 *           type: integer
 *           description: ServerQuery port. Default 10011.
 *         login:
 *           type: string
 *           description: ServerQuery login. Default serveradmin.
 *         password:
 *           type: string
 *           description: ServerQuery password. Write only; left out or empty keeps the saved one.
 *         virtual_server_id:
 *           type: integer
 *           description: Virtual server id. Default 1.
 */

const bodyOf = (req: Request): any => (Array.isArray(req.body) ? req.body[0] : req.body) ?? {};

function ensureSuperAdmin(req: Request, res: Response, next: NextFunction) {
  if (req.user && Utils.superAdminCheck(req.user)) return next();
  res.status(403).json({ message: "This feature is restricted to super admins." });
}

function sendError(res: Response, error: unknown, status: number = 502): void {
  if (error instanceof TeamSpeakSettingsError) {
    res.status(error.status).json({ message: error.message });
  } else {
    res.status(status).json({ message: (error as Error)?.message ?? String(error) });
  }
}

/**
 * @swagger
 *
 * /teamspeak-servers:
 *   get:
 *     description: The TeamSpeak servers (without their password) and the teams managed on each. Super admins.
 *     tags:
 *       - teamspeak
 *     responses:
 *       200:
 *         description: "{ servers: [{ id, name, host, query_port, login, virtual_server_id, has_password, player_group_id,
 *                       coach_group_id, stream_group_id, last_error, checked_at, teams: [{ team_id, team_name, enabled,
 *                       channel_name }] }] }"
 */
router.get("/", Utils.ensureAuthenticated, ensureSuperAdmin, async (req, res) => {
  try {
    res.json({ servers: await listTeamSpeakServers() });
  } catch (error) {
    sendError(res, error, 500);
  }
});

/**
 * @swagger
 *
 * /teamspeak-servers/options:
 *   get:
 *     description: The TeamSpeak servers a team can be managed on (id and name only).
 *     tags:
 *       - teamspeak
 *     responses:
 *       200:
 *         description: "{ servers: [{ id, name }] }"
 */
router.get("/options", Utils.ensureAuthenticated, async (req, res) => {
  try {
    res.json({ servers: await listTeamSpeakServerOptions() });
  } catch (error) {
    sendError(res, error, 500);
  }
});

/**
 * @swagger
 *
 * /teamspeak-servers/test:
 *   post:
 *     description: >
 *       Connects to a TeamSpeak server with the settings of the form, without saving them (with id, the saved password
 *       is used when none is given). Returns its name, version and connected clients. Super admins.
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/TeamSpeakServer'
 *     tags:
 *       - teamspeak
 *     responses:
 *       200:
 *         description: "{ name, version, platform, clients, max_clients }"
 */
router.post("/test", Utils.ensureAuthenticated, ensureSuperAdmin, async (req, res) => {
  try {
    const body = bodyOf(req);
    const existing = body.id ? await getTeamSpeakServer(body.id) : null;
    // The saved password is only sent to the saved server.
    const sameServer = existing != null && existing.host === String(body.host ?? "").trim() && existing.query_port === Number(body.query_port || 10011);
    res.json(await testTeamSpeakServer(serverSettings(body, sameServer ? existing : null)));
  } catch (error) {
    sendError(res, error);
  }
});

/**
 * @swagger
 *
 * /teamspeak-servers:
 *   post:
 *     description: >
 *       Adds a TeamSpeak server: connects to it and sets up its channel groups (Guest renamed Joueur, Coach and Stream
 *       created when missing) before saving it. Super admins.
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/TeamSpeakServer'
 *     tags:
 *       - teamspeak
 *     responses:
 *       200:
 *         description: "{ server, warnings }"
 */
router.post("/", Utils.ensureAuthenticated, ensureSuperAdmin, async (req, res) => {
  try {
    const { server, warnings } = await saveTeamSpeakServer(bodyOf(req));
    res.json({ server: publicServer(server), warnings });
  } catch (error) {
    sendError(res, error);
  }
});

/**
 * @swagger
 *
 * /teamspeak-servers/:id:
 *   put:
 *     description: Updates a TeamSpeak server and sets up its channel groups again. Super admins.
 *     tags:
 *       - teamspeak
 *     responses:
 *       200:
 *         description: "{ server, warnings }"
 */
router.put("/:id", Utils.ensureAuthenticated, ensureSuperAdmin, async (req, res) => {
  try {
    const { server, warnings } = await saveTeamSpeakServer(bodyOf(req), req.params.id);
    res.json({ server: publicServer(server), warnings });
  } catch (error) {
    sendError(res, error);
  }
});

/**
 * @swagger
 *
 * /teamspeak-servers/:id/setup:
 *   post:
 *     description: Sets up the channel groups of a TeamSpeak server again. Super admins.
 *     tags:
 *       - teamspeak
 *     responses:
 *       200:
 *         description: "{ server, warnings }"
 */
router.post("/:id/setup", Utils.ensureAuthenticated, ensureSuperAdmin, async (req, res) => {
  try {
    const { server, warnings } = await setupTeamSpeakServer(req.params.id);
    res.json({ server: publicServer(server), warnings });
  } catch (error) {
    sendError(res, error);
  }
});

/**
 * @swagger
 *
 * /teamspeak-servers/unassign:
 *   post:
 *     description: >
 *       Unassigns the teams of every TeamSpeak server: their channels get their normal rights back and they are no longer
 *       managed by TeamSpeak, even when a server cannot be reached (a warning is returned then). Super admins.
 *     tags:
 *       - teamspeak
 *     responses:
 *       200:
 *         description: "{ teams, warnings }"
 */
router.post("/unassign", Utils.ensureAuthenticated, ensureSuperAdmin, async (req, res) => {
  try {
    res.json(await unassignTeamSpeakTeams());
  } catch (error) {
    sendError(res, error, 500);
  }
});

/**
 * @swagger
 *
 * /teamspeak-servers/:id/unassign:
 *   post:
 *     description: Unassigns the teams of this TeamSpeak server, like /teamspeak-servers/unassign. Super admins.
 *     tags:
 *       - teamspeak
 *     responses:
 *       200:
 *         description: "{ teams, warnings }"
 */
router.post("/:id/unassign", Utils.ensureAuthenticated, ensureSuperAdmin, async (req, res) => {
  try {
    res.json(await unassignTeamSpeakTeams(req.params.id));
  } catch (error) {
    sendError(res, error, 500);
  }
});

/**
 * @swagger
 *
 * /teamspeak-servers/:id:
 *   delete:
 *     description: >
 *       Removes a TeamSpeak server. Its teams get the normal rights back in their channels and are no longer managed by
 *       TeamSpeak. Super admins.
 *     tags:
 *       - teamspeak
 *     responses:
 *       200:
 *         $ref: '#/components/schemas/SimpleResponse'
 */
router.delete("/:id", Utils.ensureAuthenticated, ensureSuperAdmin, async (req, res) => {
  try {
    await deleteTeamSpeakServer(req.params.id);
    res.json({ message: "TeamSpeak server removed." });
  } catch (error) {
    sendError(res, error, 500);
  }
});

export default router;
