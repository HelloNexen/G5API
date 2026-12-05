/**
 * @swagger
 * resourcePath: /servers
 * description: Express API router for servers in get5.
 */

import { Router } from "express";

const router = Router();

import {db} from "../services/db.js";

import GameServer from "../utility/serverrcon.js";

import Utils from "../utility/utils.js";
import { RowDataPacket } from "mysql2";
import { GameServerObject } from "../types/servers/GameServerObject.js";
import {
  DEFAULT_SHUTDOWN_DELAY_SECONDS,
  PterodactylError,
  cancelScheduledShutdown,
  describeServer,
  findPanelServerOwner,
  getPanel,
  normalizeServerIdentifier,
  releasePterodactylServer
} from "../services/pterodactyl.js";

/**
 * @swagger
 *
 * components:
 *   schemas:
 *    ServerData:
 *      type: object
 *      required:
 *        - server_id
 *        - ip_string
 *        - port
 *        - rcon_password
 *      properties:
 *        server_id:
 *          type: integer
 *          description: Unique Server ID.
 *        ip_string:
 *          type: string
 *          description: The IP or host name of the server.
 *        port:
 *          type: integer
 *          description: Port of the server.
 *        display_name:
 *          type: string
 *          description: Visible name of the server.
 *        rcon_password:
 *          type: string
 *          description: RCON password of the server.
 *        public_server:
 *          type: boolean
 *          description: Whether a server can be publically used.
 *        flag:
 *          type: string
 *          description: Two character code representing a flag, like teams.
 *        gotv_port:
 *          type: integer
 *          description: The optional GOTV port for a server.
 *
 *   responses:
 *     NoServerData:
 *       description: No server data was provided.
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/SimpleResponse'
 */

/**
 * @swagger
 *
 * /servers/:
 *   get:
 *     description: Get all servers from the application. RCON passwords, too, if an admin.
 *     produces:
 *       - application/json
 *     tags:
 *       - servers
 *     responses:
 *       200:
 *         description: All visible server information
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 servers:
 *                   type: array
 *                   items:
 *                     $ref: '#/components/schemas/ServerData'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       500:
 *         $ref: '#/components/responses/Error'
 */
router.get("/", Utils.ensureAuthenticated, async (req, res, next) => {
  try {
    // Check if admin or super admin, adjust by providing rcon password or not.
    let sql: string;
    if (req.user && Utils.superAdminCheck(req.user)) {
      sql =
        "SELECT gs.id, gs.in_use, gs.ip_string, gs.port, gs.rcon_password, gs.display_name, gs.public_server, usr.name, usr.id as user_id, gs.flag, gs.gotv_port, (gs.pterodactyl_server_id IS NOT NULL AND gs.pterodactyl_panel_id IS NOT NULL) AS pterodactyl FROM game_server gs, user usr WHERE usr.id = gs.user_id";
    } else if (req.user && Utils.adminCheck(req.user)) {
      sql =
        "SELECT gs.id, gs.in_use, gs.display_name, gs.ip_string, gs.port, gs.public_server, usr.name, usr.id as user_id, gs.flag, gs.gotv_port , (gs.pterodactyl_server_id IS NOT NULL AND gs.pterodactyl_panel_id IS NOT NULL) AS pterodactyl FROM game_server gs, user usr WHERE usr.id = gs.user_id";
    } else {
      sql =
        "SELECT gs.id, gs.in_use, gs.display_name, usr.name, gs.public_server, gs.flag, (gs.pterodactyl_server_id IS NOT NULL AND gs.pterodactyl_panel_id IS NOT NULL) AS pterodactyl FROM game_server gs, user usr WHERE gs.public_server=1 AND usr.id = gs.user_id";
    }
    let servers: RowDataPacket[] = await db.query(sql);
    if (req.user && Utils.superAdminCheck(req.user)) {
      for (let serverRow of servers) {
        serverRow.rcon_password = Utils.decrypt(serverRow.rcon_password);
      }
    }
    res.json({ servers });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: (err as Error).toString() });
  }
});

/**
 * @swagger
 *
 * /servers/publiccount:
 *   get:
 *     description: Get a count of all public servers available.
 *     produces:
 *       - application/json
 *     tags:
 *       - servers
 *     responses:
 *       200:
 *         description: An integrer representing the amount of publically usable servers.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 servers:
 *                   type: integer
 *                   description: Count of all public servers.
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       500:
 *         $ref: '#/components/responses/Error'
 */
 router.get("/publiccount", async (req, res, next) => {
  try {
    let sql: string = 
      "SELECT COUNT(*) as cnt FROM game_server gs WHERE gs.public_server=1";
    let servers: RowDataPacket[] = await db.query(sql);
    res.json({ "servers": servers[0].cnt });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: (err as Error).toString() });
  }
});

/**
 * @swagger
 *
 * /servers/available:
 *   get:
 *     description: Get all available servers depending on access level.
 *     produces:
 *       - application/json
 *     tags:
 *       - servers
 *     responses:
 *       200:
 *         description: All visible server information
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 servers:
 *                   type: array
 *                   items:
 *                     $ref: '#/components/schemas/ServerData'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       500:
 *         $ref: '#/components/responses/Error'
 */
router.get("/available", Utils.ensureAuthenticated, async (req, res, next) => {
  try {
    // Check if admin or super admin, adjust by providing rcon password or not.
    let sql: string;
    let servers: RowDataPacket[];
    if (req.user && Utils.superAdminCheck(req.user)) {
      sql =
        "SELECT gs.id, gs.ip_string, gs.port, gs.rcon_password, gs.display_name, gs.public_server, usr.name, usr.id as user_id, gs.flag, gs.gotv_port, (gs.pterodactyl_server_id IS NOT NULL AND gs.pterodactyl_panel_id IS NOT NULL) AS pterodactyl FROM game_server gs, user usr WHERE usr.id = gs.user_id AND gs.in_use=0";
    } else if (req.user && Utils.adminCheck(req.user)) {
      sql =
        "SELECT gs.id, gs.display_name, gs.ip_string, gs.port, gs.public_server, usr.name, usr.id as user_id, gs.flag, gs.gotv_port, (gs.pterodactyl_server_id IS NOT NULL AND gs.pterodactyl_panel_id IS NOT NULL) AS pterodactyl FROM game_server gs, user usr WHERE usr.id = gs.user_id AND gs.in_use=0";
    } else if (req.user) {
      sql =
        "SELECT gs.id, gs.display_name, gs.ip_string, gs.port, gs.public_server, usr.name, usr.id as user_id, gs.flag, gs.gotv_port, (gs.pterodactyl_server_id IS NOT NULL AND gs.pterodactyl_panel_id IS NOT NULL) AS pterodactyl FROM game_server gs, user usr WHERE usr.id = gs.user_id AND (gs.public_server=1 OR gs.user_id = ?) AND gs.in_use=0";
    } else {
      sql =
        "SELECT gs.id, gs.display_name, usr.name, usr.id as user_id, gs.flag, (gs.pterodactyl_server_id IS NOT NULL AND gs.pterodactyl_panel_id IS NOT NULL) AS pterodactyl FROM game_server gs, user usr WHERE gs.public_server=1 AND usr.id = gs.user_id AND gs.in_use=0";
    }
    if (req.user) servers = await db.query(sql, [req.user.id]);
    else servers = await db.query(sql);
    if (req.user && Utils.superAdminCheck(req.user)) {
      for (let serverRow of servers) {
        serverRow.rcon_password = Utils.decrypt(serverRow.rcon_password);
      }
    }
    res.json({ servers });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: (err as Error).toString() });
  }
});

/**
 * @swagger
 *
 * /servers/myservers:
 *   get:
 *     description: Set of servers from the logged in user.
 *     produces:
 *       - application/json
 *     tags:
 *       - servers
 *     responses:
 *       200:
 *         description: Server information
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 servers:
 *                   type: array
 *                   items:
 *                     $ref: '#/components/schemas/ServerData'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       500:
 *         $ref: '#/components/responses/Error'
 */
router.get("/myservers", Utils.ensureAuthenticated, async (req, res, next) => {
  try {
    // Check if admin, if they are use this query.
    let sql: string =
      "SELECT gs.id, gs.in_use, gs.ip_string, gs.port, gs.rcon_password, gs.display_name, gs.public_server, usr.name, usr.id as user_id, gs.flag, gs.gotv_port, (gs.pterodactyl_server_id IS NOT NULL AND gs.pterodactyl_panel_id IS NOT NULL) AS pterodactyl FROM game_server gs, user usr WHERE usr.id = gs.user_id AND usr.id=?";
    let servers: RowDataPacket[] = await db.query(sql, [req.user?.id]);
    for (let serverRow of servers) {
      serverRow.rcon_password = Utils.decrypt(serverRow.rcon_password);
    }
    res.json({ servers });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: (err as Error).toString() });
  }
});

/**
 * @swagger
 *
 * /servers/:server_id:
 *   get:
 *     description: Returns a provided server info.
 *     produces:
 *       - application/json
 *     parameters:
 *       - name: server_id
 *         required: true
 *         schema:
 *          type: integer
 *     tags:
 *       - servers
 *     responses:
 *       200:
 *         description: Specific server information
 *         content:
 *           application/json:
 *             schema:
 *                type: object
 *                properties:
 *                  server:
 *                    $ref: '#/components/schemas/ServerData'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       403:
 *         $ref: '#/components/responses/Unauthorized'
 *       500:
 *         $ref: '#/components/responses/Error'
 */
router.get("/:server_id", Utils.ensureAuthenticated, async (req, res, next) => {
  try {
    let serverID: number = parseInt(req.params.server_id, 10);
    if (Number.isNaN(serverID) || serverID < 1) {
      res.status(400).json({ message: "Invalid server ID." });
      return;
    }
    let sql: string;
    let server: RowDataPacket[];
    if (req.user && Utils.superAdminCheck(req.user)) {
      sql =
        "SELECT gs.id, gs.in_use, gs.ip_string, gs.port, gs.rcon_password, gs.display_name, gs.public_server, usr.name, gs.flag, gs.gotv_port, (gs.pterodactyl_server_id IS NOT NULL AND gs.pterodactyl_panel_id IS NOT NULL) AS pterodactyl FROM game_server gs, user usr WHERE usr.id = gs.user_id AND gs.id = ?";
      server = await db.query(sql, [serverID]);
    } else {
      sql =
        "SELECT gs.id, gs.in_use, gs.ip_string, gs.port, gs.rcon_password, gs.display_name, gs.public_server, usr.name, gs.flag, gs.gotv_port, (gs.pterodactyl_server_id IS NOT NULL AND gs.pterodactyl_panel_id IS NOT NULL) AS pterodactyl FROM game_server gs, user usr WHERE usr.id = gs.user_id AND gs.id = ? AND usr.id = ?";
      server = await db.query(sql, [serverID, req.user?.id]);
    }
    if (server.length < 1) {
      // Grab bare min. so a user can see a connect button or the like.
      sql = "SELECT gs.ip_string, gs.port FROM game_server gs WHERE gs.id = ?";
      server = await db.query(sql, [serverID]);
      if (server[0]) {
        server = JSON.parse(JSON.stringify(server[0]));
        res.json({ server });
      } else {
        res.status(404).json({ message: "Server not found." });
      }
    } else {
      server[0].rcon_password = Utils.decrypt(server[0].rcon_password);
      server = JSON.parse(JSON.stringify(server[0]));
      res.json({ server });
    }
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: (err as Error).toString() });
  }
});

/**
 * @swagger
 *
 * /servers/:server_id:/status:
 *   get:
 *     description: Returns a provided server status.
 *     produces:
 *       - application/json
 *     parameters:
 *       - name: server_id
 *         required: true
 *         schema:
 *            type: integer
 *     tags:
 *       - servers
 *     responses:
 *       200:
 *         description: Server info, if available.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SimpleResponse'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       403:
 *         $ref: '#/components/responses/Unauthorized'
 *       500:
 *         $ref: '#/components/responses/Error'
 */
router.get(
  "/:server_id/status",
  Utils.ensureAuthenticated,
  async (req, res, next) => {
    try {
      const serverID = parseInt(req.params.server_id, 10);
      if (Number.isNaN(serverID) || serverID < 1) {
        res.status(400).json({ message: "Invalid server ID." });
        return;
      }
      let userCheckSql: string =
        "SELECT user_id, ip_string, port, rcon_password FROM game_server WHERE id=?";
      let userId: number = req.user!.id;
      let serverInfo: RowDataPacket[] = await db.query(userCheckSql, [serverID]);
      if (!serverInfo.length) {
        res.status(404).json({ message: "Server does not exist." });
        return;
      } else if (
        req.user && 
        serverInfo[0].user_id != userId &&
        !Utils.superAdminCheck(req.user)
      ) {
        res.status(403).json({
          message: "User is not authorized to perform action.",
        });
        return;
      } else {
        let ourServer: GameServer = new GameServer(
          serverInfo[0].ip_string,
          serverInfo[0].port,
          serverInfo[0].rcon_password
        );
        let serverUp: boolean = await ourServer.isServerAlive();
        let serverUpToDate: boolean = await ourServer.isServerUpToDate();
        if (!serverUp) {
          res.status(408).json({
            message:
              "Server did not respond in 2500 ms. Please check if server is online and password is correct.",
          });
        } else if (!serverUpToDate) {
          res.status(412).json({
            message:
              "Server is not up to date - please update your game server instance.",
          });
        } else {
          res.json({ message: "Server is alive and up to date." });
        }
      }
    } catch (err) {
      console.error(err);
      res.status(500).json({ message: (err as Error).toString() });
    }
  }
);

/**
 * @swagger
 *
 * /servers:
 *   post:
 *     description: Creates a new server to use.
 *     produces:
 *       - application/json
 *     requestBody:
 *      required: true
 *      content:
 *        application/json:
 *          schema:
 *            type: array
 *            items:
 *              $ref: '#/components/schemas/ServerData'
 *     tags:
 *       - servers
 *     responses:
 *       200:
 *         description: Server created successfully.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SimpleResponse'
 *       400:
 *         $ref: '#/components/responses/BadRequest'
 *       500:
 *         $ref: '#/components/responses/Error'
 */
router.post("/", Utils.ensureAuthenticated, async (req, res, next) => {
  try {
    let insertServer: RowDataPacket[];
    let userId: number = req.user!.id;
    let ipString: string = req.body[0].ip_string;
    let port: number = req.body[0].port;
    let displayName: string = req.body[0].display_name;
    let rconPass: string = Utils.encrypt(req.body[0].rcon_password)!;
    let publicServer: number = req.body[0].public_server;
    let flagCode: string = req.body[0].flag;
    let gotvPort: number = req.body[0].gotv_port;
    let sql: string =
      "INSERT INTO game_server (user_id, ip_string, port, rcon_password, display_name, public_server, flag, gotv_port) VALUES (?,?,?,?,?,?,?,?)";
    insertServer = await db.query(sql, [
      userId,
      ipString,
      port,
      rconPass,
      displayName,
      publicServer,
      flagCode,
      gotvPort,
    ]);
    let ourServer: GameServer = new GameServer(
      req.body[0].ip_string,
      req.body[0].port,
      rconPass
    );
    let serverUp: boolean = await ourServer.isServerAlive();
    if (!serverUp) {
      res.json({
        message:
          "Game Server did not respond in time. However, we have still inserted the server successfully.",
        //@ts-ignore
        id: insertServer.insertId,
      });
    } else {
      res.json({
        message: "Game server inserted successfully!",
        //@ts-ignore
        id: insertServer.insertId,
      });
    }
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: (err as Error).toString() });
  }
});

/**
 * @swagger
 *
 * /servers:
 *   put:
 *     description: Updates an existing server.
 *     produces:
 *       - application/json
 *     requestBody:
 *      required: true
 *      content:
 *        application/json:
 *          schema:
 *            type: array
 *            items:
 *              $ref: '#/components/schemas/ServerData'
 *     tags:
 *       - servers
 *     responses:
 *       200:
 *         description: Server updated successfully.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SimpleResponse'
 *       400:
 *         $ref: '#/components/responses/BadRequest'
 *       403:
 *         $ref: '#/components/responses/Unauthorized'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       412:
 *         $ref: '#/components/responses/NoServerData'
 *       500:
 *         $ref: '#/components/responses/Error'
 */
router.put("/", Utils.ensureAuthenticated, async (req, res, next) => {
  try {
    let userCheckSql: string = "SELECT user_id FROM game_server WHERE id = ?";
    let userId: number = req.user!.id;
    const checkUser: RowDataPacket[] = await db.query(userCheckSql, [req.body[0].server_id]);
    if (checkUser[0] == null) {
      res.status(404).json({ message: "Server does not exist." });
      return;
    } else if (
      req.user &&
      checkUser[0].user_id != userId &&
      !Utils.superAdminCheck(req.user)
    ) {
      res.status(403).json({
        message: "User is not authorized to perform action.",
      });
      return;
    } else {
      let serverId: number = req.body[0].server_id;
      let updateStmt: GameServerObject = {
        ip_string: req.body[0].ip_string,
        port: req.body[0].port,
        display_name: req.body[0].display_name,
        rcon_password:
          req.body[0].rcon_password == null
            ? null
            : Utils.encrypt(req.body[0].rcon_password),
        public_server: req.body[0].public_server,
        user_id: req.body[0].user_id,
        flag: req.body[0].flag,
        gotv_port: req.body[0].gotv_port,
      };
      // Remove any unwanted nulls.
      updateStmt = await db.buildUpdateStatement(updateStmt);
      if (!Object.keys(updateStmt)) {
        res.status(412).json({
          message: "No update data has been provided.",
        });
        return;
      }
      let sql: string = "UPDATE game_server SET ? WHERE id = ?";
      let updatedServer: RowDataPacket[];
      let serveInfo: RowDataPacket[];
      updatedServer = await db.query(sql, [updateStmt, serverId]);
      //@ts-ignore
      if (updatedServer.affectedRows > 0) {
        // Get all server info
        sql =
          "SELECT ip_string, port, rcon_password FROM game_server WHERE id = ?";
        serveInfo = await db.query(sql, [serverId]);
        let ourServer: GameServer = new GameServer(
          req.body[0].ip_string == null
            ? serveInfo[0].ip_string
            : req.body[0].ip_string,
          req.body[0].port == null ? serveInfo[0].port : req.body[0].port,
          req.body[0].rcon_password == null
            ? serveInfo[0].rcon_password
            : Utils.encrypt(req.body[0].rcon_password)
        );
        let serverUp: boolean = await ourServer.isServerAlive();
        if (!serverUp) {
          res.json({
            message:
              "Game Server did not respond in time. However, we have still updated the server successfully.",
          });
        } else {
          res.json({ message: "Game server updated successfully!" });
        }
      } else throw "ERROR - Game server not updated.";
    }
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: (err as Error).toString() });
  }
});

/**
 * @swagger
 *
 * /servers:
 *   delete:
 *     description: Delete a server object.
 *     produces:
 *       - application/json
 *     requestBody:
 *      required: true
 *      content:
 *        application/json:
 *          schema:
 *            type: array
 *            items:
 *              type: object
 *              properties:
 *                server_id:
 *                  type: integer
 *                  required: true
 *     tags:
 *       - servers
 *     responses:
 *       200:
 *         description: Server deleted
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SimpleResponse'
 *       400:
 *         $ref: '#/components/responses/BadRequest'
 *       403:
 *         $ref: '#/components/responses/Unauthorized'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       500:
 *         $ref: '#/components/responses/Error'
 */
router.delete("/", Utils.ensureAuthenticated, async (req, res, next) => {
  try {
    let userCheckSql: string = "SELECT user_id, in_use FROM game_server WHERE id = ?";
    const checkUser: RowDataPacket[] = await db.query(userCheckSql, [req.body[0].server_id]);
    if (checkUser[0] == null) {
      res.status(404).json({ message: "Server does not exist." });
      return;
    } else if (
      req.user &&
      checkUser[0].user_id != req.user.id &&
      !Utils.superAdminCheck(req.user)
    ) {
      res.status(403).json({
        message: "User is not authorized to perform action.",
      });
      return;
    } else if (checkUser[0].in_use == 1) {
      res.status(403).json({
        message: "Please cancel the match before deleting this server.",
      });
    } else {
      let userId: number = req.user!.id;
      let serverId: number = parseInt(req.body[0].server_id);
      let sql: string;
      let delRows: RowDataPacket[];
      if (req.user && Utils.superAdminCheck(req.user)) {
        sql = "DELETE FROM game_server WHERE id = ?";
        delRows = await db.query(sql, [serverId]);
      } else {
        sql = "DELETE FROM game_server WHERE id = ? AND user_id = ?";
        delRows = await db.query(sql, [serverId, userId]);
      }
      //@ts-ignore
      if (delRows.affectedRows > 0)
        res.json({ message: "Game server deleted successfully!" });
      else {
        throw "Error! Unable to delete record.";
      }
    }
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: (err as Error).toString() });
  }
});

/** Loads a server for its owner or a super admin, or answers with an error and returns null. */
async function getOwnedServer(req: any, res: any): Promise<RowDataPacket | null> {
  const serverID = parseInt(req.params.server_id, 10);
  if (Number.isNaN(serverID) || serverID < 1) {
    res.status(400).json({ message: "Invalid server ID." });
    return null;
  }
  const rows: RowDataPacket[] = await db.query(
    "SELECT gs.id, gs.user_id, gs.pterodactyl_panel_id, p.name AS pterodactyl_panel_name, gs.pterodactyl_server_id, " +
      "gs.pterodactyl_shutdown_delay FROM game_server gs LEFT JOIN pterodactyl_panel p ON p.id = gs.pterodactyl_panel_id WHERE gs.id = ?",
    [serverID]
  );
  if (!rows.length) {
    res.status(404).json({ message: "Server does not exist." });
    return null;
  }
  if (rows[0].user_id != req.user!.id && !Utils.superAdminCheck(req.user)) {
    res.status(403).json({ message: "User is not authorized to perform action." });
    return null;
  }
  return rows[0];
}

function sendPterodactylError(res: any, err: unknown): void {
  if (err instanceof PterodactylError) {
    res.status(err.status >= 400 && err.status < 600 ? err.status : 502).json({ message: err.message });
  } else {
    console.error(err);
    res.status(500).json({ message: (err as Error).toString() });
  }
}

/**
 * Pterodactyl settings from a request body: a panel of Pterodactyl management, the identifier of the server on it and
 * the shutdown delay. Returns null when the body disables Pterodactyl management.
 */
async function readPterodactylBody(body: any): Promise<{ panelId: number; panelUrl: string; apiKey: string; serverId: string; shutdownDelaySeconds: number } | null> {
  if (body?.enabled === false) return null;
  const panel = await getPanel(body?.panel_id);
  if (!panel) throw new PterodactylError(400, "Choose a Pterodactyl panel set up in Pterodactyl management.");
  const serverId: string = normalizeServerIdentifier(body?.server_id);
  let shutdownDelaySeconds: number = DEFAULT_SHUTDOWN_DELAY_SECONDS;
  if (body?.shutdown_delay != null && body.shutdown_delay !== "") {
    shutdownDelaySeconds = Number(body.shutdown_delay);
    if (!Number.isInteger(shutdownDelaySeconds) || shutdownDelaySeconds < 0 || shutdownDelaySeconds > 3600) {
      throw new PterodactylError(400, "The shutdown delay must be a number of seconds between 0 and 3600.");
    }
  }
  return { panelId: panel.id, panelUrl: panel.url, apiKey: panel.apiKey, serverId, shutdownDelaySeconds };
}

/**
 * @swagger
 *
 * /servers/:server_id/pterodactyl:
 *   get:
 *     description: Pterodactyl settings of a game server (its panel by name). Owner or super admin.
 *     tags:
 *       - servers
 *     responses:
 *       200:
 *         description: "{ enabled, panel_id, panel_name, server_id, shutdown_delay }"
 */
router.get("/:server_id/pterodactyl", Utils.ensureAuthenticated, async (req, res) => {
  try {
    const server = await getOwnedServer(req, res);
    if (!server) return;
    res.json({
      enabled: !!(server.pterodactyl_panel_id && server.pterodactyl_server_id),
      panel_id: server.pterodactyl_panel_id ?? null,
      panel_name: server.pterodactyl_panel_name ?? null,
      server_id: server.pterodactyl_server_id ?? "",
      shutdown_delay: server.pterodactyl_shutdown_delay ?? DEFAULT_SHUTDOWN_DELAY_SECONDS,
      default_shutdown_delay: DEFAULT_SHUTDOWN_DELAY_SECONDS
    });
  } catch (err) {
    sendPterodactylError(res, err);
  }
});

/**
 * @swagger
 *
 * /servers/:server_id/pterodactyl:
 *   put:
 *     description: >
 *       Sets the Pterodactyl settings of a game server: panel_id (Pterodactyl management), server_id (identifier of the
 *       server on the panel, from GET /pterodactyl-panels/:id/servers) and shutdown_delay (seconds, after the end of a
 *       match). The server is checked on the panel before being saved. A panel server belongs to one game server: when
 *       another one uses it, answers 409 with that game server (conflict), unless force is set; the other game server is
 *       then no longer managed by Pterodactyl. { enabled: false } removes the settings. Admins and super admins (the panels
 *       are shared); the owner can only remove them.
 *     tags:
 *       - servers
 *     responses:
 *       409:
 *         description: "{ message, conflict: { id, display_name } }"
 */
router.put("/:server_id/pterodactyl", Utils.ensureAuthenticated, async (req, res) => {
  try {
    const server = await getOwnedServer(req, res);
    if (!server) return;
    const body = Array.isArray(req.body) ? req.body[0] : req.body;
    const settings = await readPterodactylBody(body);
    if (!settings) {
      await releasePterodactylServer(server.id);
      res.json({ message: "The server is no longer managed by Pterodactyl." });
      return;
    }
    if (!Utils.adminCheck(req.user!)) {
      res.status(403).json({ message: "Only admins can manage a server with a Pterodactyl panel." });
      return;
    }
    const owner = await findPanelServerOwner(settings.panelId, settings.serverId, server.id);
    if (owner && !body?.force) {
      res.status(409).json({
        message: `This Pterodactyl server is already used by the game server "${owner.display_name}".`,
        conflict: owner
      });
      return;
    }
    const info = await describeServer(settings);
    if (owner) await releasePterodactylServer(owner.id);
    await db.query(
      "UPDATE game_server SET pterodactyl_panel_id = ?, pterodactyl_server_id = ?, pterodactyl_shutdown_delay = ?, " +
        "pterodactyl_panel_url = NULL, pterodactyl_api_key = NULL WHERE id = ?",
      [settings.panelId, settings.serverId, settings.shutdownDelaySeconds, server.id]
    );
    res.json({ message: `Pterodactyl settings saved (${info.name}, ${info.state}).`, name: info.name, state: info.state });
  } catch (err) {
    sendPterodactylError(res, err);
  }
});

/**
 * @swagger
 *
 * /servers/:server_id/pterodactyl/test:
 *   post:
 *     description: >
 *       Checks Pterodactyl settings against the panel without saving them (same body as PUT). Returns the server name and
 *       power state.
 *     tags:
 *       - servers
 */
router.post("/:server_id/pterodactyl/test", Utils.ensureAuthenticated, async (req, res) => {
  try {
    const server = await getOwnedServer(req, res);
    if (!server) return;
    const body = Array.isArray(req.body) ? req.body[0] : req.body;
    const settings = (await readPterodactylBody({ ...body, enabled: true }))!;
    const info = await describeServer(settings);
    res.json({ message: `Connected: ${info.name} (${info.state}).`, name: info.name, state: info.state });
  } catch (err) {
    sendPterodactylError(res, err);
  }
});

export default router;
