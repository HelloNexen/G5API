/** Express API router for the TeamSpeak of the teams.
 * @module routes/teamspeak
 * @requires express
 * @requires db
 */

/**
 * @swagger
 * resourcePath: /teams/:team_id/teamspeak
 * description: TeamSpeak of a team, on one of the servers of TeamSpeak management. Who may talk in the team's channel
 *              follows its live match.
 */
import { Request, Response, Router } from "express";
import { RowDataPacket } from "mysql2";
import { db } from "../services/db.js";
import Utils from "../utility/utils.js";
import {
  TeamSpeakChannelNotFoundError,
  TeamSpeakChannelTakenError,
  TeamSpeakConfig,
  TeamSpeakSettingsError,
  createTeamChannel,
  deleteTeamSpeakConfig,
  findChannelOwner,
  findChannels,
  fixTeamChannel,
  getTeamSpeakConfig,
  listChannelClients,
  listChannels,
  publicConfig,
  releaseTeamChannel,
  resolveServerChannel,
  saveTeamSpeakConfig,
  serverAccess,
  setClientRole,
  setupTeamSpeak,
  TEAMSPEAK_ROLES
} from "../services/teamspeak.js";

const router = Router();

/**
 * @swagger
 *
 * components:
 *   schemas:
 *     TeamSpeakConfig:
 *       type: object
 *       properties:
 *         enabled:
 *           type: boolean
 *           description: Whether the team's TeamSpeak is managed. Default false.
 *         server_id:
 *           type: integer
 *           description: TeamSpeak server of the team, from TeamSpeak management (GET /teamspeak-servers/options).
 *         channel_name:
 *           type: string
 *           description: Name (or Parent/Child path) of the team's channel. A channel belongs to one team.
 *         force:
 *           type: boolean
 *           description: The channel is used by another team, which is then no longer managed by TeamSpeak.
 *     TeamSpeakChannel:
 *       type: object
 *       properties:
 *         cid:
 *           type: integer
 *         pid:
 *           type: integer
 *         name:
 *           type: string
 *         path:
 *           type: string
 *         total_clients:
 *           type: integer
 *         max_clients:
 *           type: integer
 *           description: Maximum number of clients, null when unlimited. A team's channel has 7.
 *         codec:
 *           type: integer
 *           description: 4 = Opus Voice, as a team's channel.
 *         codec_quality:
 *           type: integer
 *           description: 10 for a team's channel.
 */

const bodyOf = (req: Request): any => (Array.isArray(req.body) ? req.body[0] : req.body) ?? {};

/** The team's owner, an admin or a super admin. Answers 404 / 403 otherwise and returns false. */
async function checkTeamAccess(req: Request, res: Response): Promise<boolean> {
  if (!Utils.isNumericId(req.params.team_id)) {
    res.status(404).json({ message: "Team does not exist." });
    return false;
  }
  const team: RowDataPacket[] = await db.query("SELECT user_id FROM team WHERE id = ?", [req.params.team_id]);
  if (!team.length) {
    res.status(404).json({ message: "Team does not exist." });
    return false;
  }
  if (!req.user || (team[0].user_id != req.user.id && !Utils.adminCheck(req.user))) {
    res.status(403).json({ message: "User is not authorized to perform action." });
    return false;
  }
  return true;
}

async function requireConfig(req: Request, res: Response): Promise<TeamSpeakConfig | null> {
  const config = await getTeamSpeakConfig(req.params.team_id);
  if (!config?.enabled) {
    res.status(404).json({ message: "TeamSpeak is not enabled for this team." });
    return null;
  }
  return config;
}

function sendError(res: Response, error: unknown, status: number = 502): void {
  if (error instanceof TeamSpeakChannelNotFoundError) {
    res.status(404).json({ message: error.message, suggestions: error.suggestions });
  } else if (error instanceof TeamSpeakChannelTakenError) {
    res.status(409).json({ message: error.message, conflict: error.owner });
  } else if (error instanceof TeamSpeakSettingsError) {
    res.status(error.status).json({ message: error.message });
  } else {
    res.status(status).json({ message: (error as Error)?.message ?? String(error) });
  }
}

/**
 * @swagger
 *
 * /teams/:team_id/teamspeak:
 *   get:
 *     description: TeamSpeak configuration of a team (its server by name), with the state of the team's channel.
 *     tags:
 *       - teams
 *     responses:
 *       200:
 *         description: "{ teamspeak: TeamSpeakConfig | null }"
 */
router.get("/:team_id/teamspeak", Utils.ensureAuthenticated, async (req, res) => {
  try {
    if (!(await checkTeamAccess(req, res))) return;
    const config = await getTeamSpeakConfig(req.params.team_id);
    res.json({ teamspeak: config ? publicConfig(config) : null });
  } catch (error) {
    sendError(res, error, 500);
  }
});

/**
 * @swagger
 *
 * /teams/:team_id/teamspeak:
 *   put:
 *     description: >
 *       Saves the TeamSpeak configuration of a team, then sets up its channel. When the channel is the channel of another
 *       team, answers 409 with that team (conflict), unless force is set: the other team is then no longer managed by
 *       TeamSpeak. A channel that cannot be found is saved, with suggestions.
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/TeamSpeakConfig'
 *     tags:
 *       - teams
 *     responses:
 *       200:
 *         description: "{ teamspeak, setup: { channel, warnings } | null, error, suggestions }"
 *       409:
 *         description: "{ message, conflict: { team_id, team_name, enabled } }"
 */
router.put("/:team_id/teamspeak", Utils.ensureAuthenticated, async (req, res) => {
  try {
    if (!(await checkTeamAccess(req, res))) return;
    const body = bodyOf(req);
    const teamId = req.params.team_id;
    if (body.enabled) {
      // A channel belongs to one team: checked before anything is saved.
      let channel = null;
      try {
        channel = await resolveServerChannel(body.server_id, String(body.channel_name ?? ""));
      } catch (error) {
        if (!(error instanceof TeamSpeakChannelNotFoundError)) return sendError(res, error);
      }
      if (channel) {
        const owner = await findChannelOwner(Number(body.server_id), channel.cid, teamId);
        if (owner && !body.force) return sendError(res, new TeamSpeakChannelTakenError(owner));
        if (owner) await releaseTeamChannel(owner.team_id);
      }
    }
    let config: TeamSpeakConfig;
    try {
      config = await saveTeamSpeakConfig(teamId, body);
    } catch (error) {
      return sendError(res, error, 400);
    }
    if (!config.enabled) return res.json({ teamspeak: publicConfig(config), setup: null });
    try {
      const setup = await setupTeamSpeak(config);
      res.json({ teamspeak: publicConfig((await getTeamSpeakConfig(teamId))!), setup });
    } catch (error) {
      if (error instanceof TeamSpeakChannelTakenError) return sendError(res, error);
      res.json({
        teamspeak: publicConfig((await getTeamSpeakConfig(teamId))!),
        setup: null,
        error: (error as Error)?.message ?? String(error),
        suggestions: error instanceof TeamSpeakChannelNotFoundError ? error.suggestions : undefined
      });
    }
  } catch (error) {
    sendError(res, error, 500);
  }
});

/**
 * @swagger
 *
 * /teams/:team_id/teamspeak:
 *   delete:
 *     description: Removes the TeamSpeak configuration of a team, after giving its channel back its normal rights.
 *     tags:
 *       - teams
 *     responses:
 *       200:
 *         $ref: '#/components/schemas/SimpleResponse'
 */
router.delete("/:team_id/teamspeak", Utils.ensureAuthenticated, async (req, res) => {
  try {
    if (!(await checkTeamAccess(req, res))) return;
    await deleteTeamSpeakConfig(req.params.team_id);
    res.json({ message: "TeamSpeak configuration removed." });
  } catch (error) {
    sendError(res, error, 500);
  }
});

/**
 * @swagger
 *
 * /teams/teamspeak/channels:
 *   post:
 *     description: >
 *       Channels of a TeamSpeak server of TeamSpeak management (server_id), or those whose name contains "pattern", to
 *       choose a team's channel (edition or creation of a team).
 *     tags:
 *       - teams
 *     responses:
 *       200:
 *         description: "{ channels: TeamSpeakChannel[] }"
 */
router.post("/teamspeak/channels", Utils.ensureAuthenticated, async (req, res) => {
  try {
    const body = bodyOf(req);
    const server = await serverAccess(body.server_id);
    const pattern = String(body.pattern ?? "").trim();
    res.json({ channels: pattern ? await findChannels(server, pattern) : await listChannels(server) });
  } catch (error) {
    sendError(res, error);
  }
});

/**
 * @swagger
 *
 * /teams/teamspeak/channels/create:
 *   post:
 *     description: >
 *       Creates a permanent channel with the settings of a team's channel (7 clients at most, Opus Voice quality 10) on a
 *       TeamSpeak server of TeamSpeak management. Body: server_id, name, parent_id (optional).
 *     tags:
 *       - teams
 *     responses:
 *       200:
 *         description: "{ channel: TeamSpeakChannel }"
 */
router.post("/teamspeak/channels/create", Utils.ensureAuthenticated, async (req, res) => {
  try {
    const body = bodyOf(req);
    const server = await serverAccess(body.server_id);
    res.json({ channel: await createTeamChannel(server, String(body.name ?? ""), Number(body.parent_id) || null) });
  } catch (error) {
    sendError(res, error);
  }
});

/**
 * @swagger
 *
 * /teams/teamspeak/channels/:cid/fix:
 *   post:
 *     description: >
 *       Gives a channel of a TeamSpeak server of TeamSpeak management (server_id) the settings of a team's channel (7
 *       clients at most, Opus Voice quality 10).
 *     tags:
 *       - teams
 *     responses:
 *       200:
 *         description: "{ channel: TeamSpeakChannel }"
 */
router.post("/teamspeak/channels/:cid/fix", Utils.ensureAuthenticated, async (req, res) => {
  try {
    if (!Utils.isNumericId(req.params.cid)) return res.status(400).json({ message: "Invalid channel id." });
    const server = await serverAccess(bodyOf(req).server_id);
    res.json({ channel: await fixTeamChannel(server, Number(req.params.cid)) });
  } catch (error) {
    sendError(res, error);
  }
});

/**
 * @swagger
 *
 * /teams/teamspeak/check:
 *   post:
 *     description: >
 *       Whether a channel of a TeamSpeak server can be a team's channel, before the team is created or saved: the channel
 *       (or 404 with suggestions) and the team already using it, if any. Body: server_id, channel_name, team_id
 *       (optional, the team being edited).
 *     tags:
 *       - teams
 *     responses:
 *       200:
 *         description: "{ channel: TeamSpeakChannel, conflict: { team_id, team_name, enabled } | null }"
 */
router.post("/teamspeak/check", Utils.ensureAuthenticated, async (req, res) => {
  try {
    const body = bodyOf(req);
    const channel = await resolveServerChannel(body.server_id, String(body.channel_name ?? ""));
    const conflict = await findChannelOwner(Number(body.server_id), channel.cid, body.team_id ?? null);
    res.json({ channel, conflict });
  } catch (error) {
    sendError(res, error);
  }
});

/**
 * @swagger
 *
 * /teams/:team_id/teamspeak/setup:
 *   post:
 *     description: Sets up the team's channel again.
 *     tags:
 *       - teams
 *     responses:
 *       200:
 *         description: "{ setup: { channel, warnings } }"
 */
router.post("/:team_id/teamspeak/setup", Utils.ensureAuthenticated, async (req, res) => {
  try {
    if (!(await checkTeamAccess(req, res))) return;
    const config = await requireConfig(req, res);
    if (!config) return;
    res.json({ setup: await setupTeamSpeak(config) });
  } catch (error) {
    sendError(res, error);
  }
});

/**
 * @swagger
 *
 * /teams/:team_id/teamspeak/clients:
 *   get:
 *     description: The clients in the team's channel, with their role (player, coach or stream).
 *     tags:
 *       - teams
 *     responses:
 *       200:
 *         description: "{ clients: [{ clid, cldbid, nickname, channel_group_id, role }] }"
 */
router.get("/:team_id/teamspeak/clients", Utils.ensureAuthenticated, async (req, res) => {
  try {
    if (!(await checkTeamAccess(req, res))) return;
    const config = await requireConfig(req, res);
    if (!config) return;
    res.json({ clients: await listChannelClients(config) });
  } catch (error) {
    sendError(res, error);
  }
});

/**
 * @swagger
 *
 * /teams/:team_id/teamspeak/clients/:cldbid:
 *   put:
 *     description: Gives a client of the team's channel a role (its channel group in the team's channel) - player, coach or
 *                  stream (casters, never muted).
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               role:
 *                 type: string
 *                 enum: [player, coach, stream]
 *     tags:
 *       - teams
 *     responses:
 *       200:
 *         $ref: '#/components/schemas/SimpleResponse'
 */
router.put("/:team_id/teamspeak/clients/:cldbid", Utils.ensureAuthenticated, async (req, res) => {
  try {
    if (!(await checkTeamAccess(req, res))) return;
    const role = bodyOf(req).role;
    if (!TEAMSPEAK_ROLES.includes(role) || !Utils.isNumericId(req.params.cldbid)) {
      return res.status(400).json({ message: "Expected a client database id and a role: player, coach or stream." });
    }
    const config = await requireConfig(req, res);
    if (!config) return;
    await setClientRole(config, Number(req.params.cldbid), role);
    res.json({ message: `Client is now ${role}.` });
  } catch (error) {
    sendError(res, error);
  }
});

export default router;
