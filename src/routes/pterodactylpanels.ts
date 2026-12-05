/** Express API router for Pterodactyl management: the Pterodactyl panels the game servers can be managed on.
 * @module routes/pterodactylpanels
 * @requires express
 */

/**
 * @swagger
 * resourcePath: /pterodactyl-panels
 * description: Pterodactyl panels (super admins), and the servers of a panel to choose the one of a game server.
 */
import { NextFunction, Request, Response, Router } from "express";
import { RowDataPacket } from "mysql2";
import { db } from "../services/db.js";
import Utils from "../utility/utils.js";
import {
  PterodactylError,
  deletePanel,
  getPanel,
  listPanelOptions,
  listPanelServers,
  listPanels,
  normalizePanelUrl,
  panelSettings,
  publicPanel,
  savePanel,
  testPanel
} from "../services/pterodactyl.js";

const router = Router();

/**
 * @swagger
 *
 * components:
 *   schemas:
 *     PterodactylPanel:
 *       type: object
 *       properties:
 *         name:
 *           type: string
 *           description: Name shown when choosing the panel of a game server. Default the host of the URL.
 *         url:
 *           type: string
 *           description: Panel URL, e.g. https://panel.example.com.
 *         api_key:
 *           type: string
 *           description: Client API key (ptlc_...). Write only; left out or empty keeps the saved one (same URL only).
 */

const bodyOf = (req: Request): any => (Array.isArray(req.body) ? req.body[0] : req.body) ?? {};

function ensureSuperAdmin(req: Request, res: Response, next: NextFunction) {
  if (req.user && Utils.superAdminCheck(req.user)) return next();
  res.status(403).json({ message: "This feature is restricted to super admins." });
}

function sendError(res: Response, error: unknown): void {
  if (error instanceof PterodactylError) {
    res.status(error.status >= 400 && error.status < 600 ? error.status : 502).json({ message: error.message });
  } else {
    console.error(error);
    res.status(500).json({ message: (error as Error)?.message ?? String(error) });
  }
}

/**
 * @swagger
 *
 * /pterodactyl-panels:
 *   get:
 *     description: The Pterodactyl panels (without their API key) and the game servers managed on each. Super admins.
 *     tags:
 *       - pterodactyl
 *     responses:
 *       200:
 *         description: "{ panels: [{ id, name, url, api_key_set, last_error, checked_at, servers: [{ id, display_name,
 *                       pterodactyl_server_id }] }] }"
 */
router.get("/", Utils.ensureAuthenticated, ensureSuperAdmin, async (req, res) => {
  try {
    res.json({ panels: await listPanels() });
  } catch (error) {
    sendError(res, error);
  }
});

/**
 * @swagger
 *
 * /pterodactyl-panels/options:
 *   get:
 *     description: The panels a game server can be managed on (id and name only). Admins.
 *     tags:
 *       - pterodactyl
 *     responses:
 *       200:
 *         description: "{ panels: [{ id, name }] }"
 */
router.get("/options", Utils.ensureAuthenticated, Utils.ensureAdmin, async (req, res) => {
  try {
    res.json({ panels: await listPanelOptions() });
  } catch (error) {
    sendError(res, error);
  }
});

/**
 * @swagger
 *
 * /pterodactyl-panels/test:
 *   post:
 *     description: >
 *       Checks a panel URL and API key without saving them (with id and the same URL, the saved key is used when none is
 *       given): the account of the key and the number of servers it can manage. Super admins.
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/PterodactylPanel'
 *     tags:
 *       - pterodactyl
 *     responses:
 *       200:
 *         description: "{ account, servers }"
 */
router.post("/test", Utils.ensureAuthenticated, ensureSuperAdmin, async (req, res) => {
  try {
    const body = bodyOf(req);
    const existing = body.id ? await getPanel(body.id) : null;
    // The saved key is only sent to the saved panel.
    const sameUrl = existing != null && normalizePanelUrl(body.url ?? existing.url) === existing.url;
    res.json(await testPanel(panelSettings(body, sameUrl ? existing : null)));
  } catch (error) {
    sendError(res, error);
  }
});

/**
 * @swagger
 *
 * /pterodactyl-panels:
 *   post:
 *     description: Adds a Pterodactyl panel, once its URL and API key are checked. Super admins.
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/PterodactylPanel'
 *     tags:
 *       - pterodactyl
 *     responses:
 *       200:
 *         description: "{ panel, test: { account, servers } }"
 */
router.post("/", Utils.ensureAuthenticated, ensureSuperAdmin, async (req, res) => {
  try {
    const { panel, test } = await savePanel(bodyOf(req));
    res.json({ panel: publicPanel(panel), test });
  } catch (error) {
    sendError(res, error);
  }
});

/**
 * @swagger
 *
 * /pterodactyl-panels/:id:
 *   put:
 *     description: Updates a Pterodactyl panel, once its URL and API key are checked. Super admins.
 *     tags:
 *       - pterodactyl
 *     responses:
 *       200:
 *         description: "{ panel, test: { account, servers } }"
 */
router.put("/:id", Utils.ensureAuthenticated, ensureSuperAdmin, async (req, res) => {
  try {
    const { panel, test } = await savePanel(bodyOf(req), req.params.id);
    res.json({ panel: publicPanel(panel), test });
  } catch (error) {
    sendError(res, error);
  }
});

/**
 * @swagger
 *
 * /pterodactyl-panels/:id:
 *   delete:
 *     description: Removes a Pterodactyl panel. Its game servers are no longer managed by Pterodactyl. Super admins.
 *     tags:
 *       - pterodactyl
 *     responses:
 *       200:
 *         $ref: '#/components/schemas/SimpleResponse'
 */
router.delete("/:id", Utils.ensureAuthenticated, ensureSuperAdmin, async (req, res) => {
  try {
    await deletePanel(req.params.id);
    res.json({ message: "Pterodactyl panel removed." });
  } catch (error) {
    sendError(res, error);
  }
});

/**
 * @swagger
 *
 * /pterodactyl-panels/:id/servers:
 *   get:
 *     description: >
 *       The servers of a panel (CS2 servers first), with their address and the game server already managed on each, to
 *       choose the one of a game server. Admins.
 *     tags:
 *       - pterodactyl
 *     responses:
 *       200:
 *         description: "{ servers: [{ identifier, name, description, node, ip, port, egg, cs2, used_by: { id,
 *                       display_name } | null }] }"
 */
router.get("/:id/servers", Utils.ensureAuthenticated, Utils.ensureAdmin, async (req, res) => {
  try {
    const servers = await listPanelServers(req.params.id);
    const used: RowDataPacket[] = await db.query(
      "SELECT id, display_name, pterodactyl_server_id FROM game_server WHERE pterodactyl_panel_id = ?",
      [req.params.id]
    );
    res.json({
      servers: servers.map((server) => {
        const owner = used.find((u) => u.pterodactyl_server_id === server.identifier);
        return { ...server, used_by: owner ? { id: owner.id, display_name: owner.display_name } : null };
      })
    });
  } catch (error) {
    sendError(res, error);
  }
});

export default router;
