/**
 * @swagger
 * resourcePath: /matches
 * description: Express API router for matche server calls in get5.
 */
import { Router } from "express";

const router = Router();

import { db } from "../../services/db.js";
import { releaseManagedServer } from "../../services/dathost.js";
import {
  getPterodactylConfig,
  loadMatchOnPterodactylServer,
  loadMatchOrBackup,
  storedBackupFile
} from "../../services/pterodactyl.js";
import { finishMatch } from "../../services/discord.js";
import Utils from "../../utility/utils.js";

import GameServer, { BackupInfo, describeBackup, sortBackups } from "../../utility/serverrcon.js";
import GlobalEmitter from "../../utility/emitter.js";

import config from "config";

import { readdir, readFile } from "fs/promises";
import { AccessMessage } from "../../types/mapstats/AccessMessage.js";
import { RowDataPacket } from "mysql2";
import { MapStats } from "../../types/mapstats/MapStats.js";
import { MatchData } from "../../types/matches/MatchData.js";

/**
 * @swagger
 *
 *  /matches/:match_id/forfeit/:winner_id:
 *   get:
 *     description: Forfeits a current match with a given team ID as the winner, if the match is running.
 *     parameters:
 *       - in: path
 *         name: winner_id
 *         schema:
 *           type: integer
 *         required: true
 *       - in: path
 *         name: match_id
 *         schema:
 *           type: integer
 *         required: true
 *     produces:
 *       - application/json
 *     tags:
 *       - matches
 *     responses:
 *       200:
 *         description: Match information
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SimpleResponseStatus'
 *       401:
 *         $ref: '#/components/responses/MatchFinished'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       403:
 *         $ref: '#/components/responses/Unauthorized'
 *       412:
 *         $ref: '#/components/responses/MatchInvalidData'
 */
router.get(
  "/:match_id/forfeit/:winner_id",
  Utils.ensureAuthenticated,
  async (req, res, next) => {
    try {
      let errMessage: AccessMessage | null = await Utils.getUserMatchAccess(
        req.params.match_id,
        req.user!,
        false
      );
      if (errMessage != null) {
        res.status(errMessage.status).json({ message: errMessage.message });
        return;
      } else if (req.params.winner_id != "1" && req.params.winner_id != "2") {
        res
          .status(412)
          .json({ message: "Winner number invalid. Please provide 1 or 2." });
      } else {
        let currentMatchInfo: string =
          "SELECT server_id, team1_id, team2_id, is_pug FROM `match` WHERE id = ?";
        const matchRow: RowDataPacket[] = await db.query(
          currentMatchInfo,
          [req.params.match_id]
        );
        let teamIdWinner: number =
          req.params.winner_id == "1"
            ? matchRow[0].team1_id
            : matchRow[0].team2_id;
        let mapStatSql: string =
          "SELECT id FROM map_stats WHERE match_id=? AND map_number=0";
        const mapStat: RowDataPacket[] = await db.query(mapStatSql, [
          req.params.match_id,
        ]);
        let mapStatId: RowDataPacket[];
        let newStatStmt: MapStats = {
          start_time: new Date().toISOString().slice(0, 19).replace("T", " "),
          end_time: new Date().toISOString().slice(0, 19).replace("T", " "),
          winner: teamIdWinner,
          team1_score: req.params.winner_id == "1" ? 13 : 0,
          team2_score: req.params.winner_id == "2" ? 13 : 0,
          match_id: req.params.match_id,
        };
        let matchUpdateStmt: MatchData = {
          team1_score: req.params.winner_id == "1" ? 1 : 0,
          team2_score: req.params.winner_id == "2" ? 1 : 0,
          start_time: new Date().toISOString().slice(0, 19).replace("T", " "),
          end_time: new Date().toISOString().slice(0, 19).replace("T", " "),
          winner: teamIdWinner,
        };
        if (!mapStat.length) {
          mapStatSql = "INSERT map_stats SET ?";
        } else {
          mapStatSql =
            "UPDATE map_stats SET ? WHERE match_id=? AND map_number=0";
        }
        let matchSql: string = "UPDATE `match` SET ? WHERE id=?";
        if (!mapStat.length) {
          mapStatId = await db.query(mapStatSql, [newStatStmt]);
        }
        else
          await db.query(mapStatSql, [
            newStatStmt,
            req.params.match_id,
          ]);
        await db.query(matchSql, [
          matchUpdateStmt,
          req.params.match_id,
        ]);
        if (matchRow[0].is_pug != null && matchRow[0].is_pug == 1) {
          await Utils.updatePugStats(
              req.params.match_id,
              //@ts-ignore
              !mapStat.length ? mapStatId.insertId : mapStat[0].id,
              matchRow[0].team1_id,
              matchRow[0].team2_id,
              teamIdWinner == 1 ? matchRow[0].team1_id : matchRow[0].team2_id
            );
        }
        if (matchRow[0].server_id != null) {
          try {
            const serverUpdate: GameServer = await getGameServer(req.params.match_id);
            if (!serverUpdate.endGet5Match()) {
              console.log(
                "Error attempting to stop match on game server side. Will continue."
              );
            }
          } catch (e) {
            console.log("Could not end match on server (e.g. managed server). Will continue.", e);
          }
        }
        await releaseManagedServer(matchRow[0].server_id);
        await finishMatch(req.params.match_id);
        GlobalEmitter.emit("matchUpdate");
        res.json({ message: "Match has been forfeitted successfully." });
        return;
      }
    } catch (err) {
      console.error(err);
      res.status(500).json({ message: "Error on game server.", response: err });
    }
  }
);

/**
 * @swagger
 *
 *  /matches/:match_id/cancel:
 *   get:
 *     description: Cancels the given match, provided it isn't finished and the user has the ability to do so. The user must either own the match or be an admin.
 *     produces:
 *       - application/json
 *     parameters:
 *       - name: match_id
 *         description: The current matches identification number.
 *         schema:
 *            type: integer
 *
 *     tags:
 *       - matches
 *     responses:
 *       200:
 *         description: Match response.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SimpleResponse'
 *       401:
 *         $ref: '#/components/responses/MatchFinished'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       403:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get(
  "/:match_id/cancel/",
  Utils.ensureAuthenticated,
  async (req, res, next) => {
    try {
      let errMessage: AccessMessage | null = await Utils.getUserMatchAccess(
        req.params.match_id,
        req.user!,
        true
      );
      if (errMessage != null) {
        res.status(errMessage.status).json({ message: errMessage.message });
        return;
      } else {

        let currentMatchInfo: string =
          "SELECT server_id, team1_id, team2_id, is_pug FROM `match` WHERE id = ?";
        const matchRow: RowDataPacket[] = await db.query(
          currentMatchInfo,
          [req.params.match_id]
        );
        let mapStatSql: string =
          "SELECT id FROM map_stats WHERE match_id=? AND map_number=0";
        const mapStat: RowDataPacket[] = await db.query(mapStatSql, [
          req.params.match_id,
        ]);
        let mapStatId: RowDataPacket[];
        let newStatStmt: MapStats = {
          end_time: new Date().toISOString().slice(0, 19).replace("T", " "),
          winner: null,
          team1_score: 0,
          team2_score: 0,
          match_id: req.params.match_id,
        };
        let matchUpdateStmt: MatchData = {
          team1_score: 0,
          team2_score: 0,
          end_time: new Date().toISOString().slice(0, 19).replace("T", " "),
          winner: null,
          cancelled: 1,
        };
        if (!mapStat.length) {
          mapStatSql = "INSERT map_stats SET ?";
        } else {
          mapStatSql =
            "UPDATE map_stats SET ? WHERE match_id=? AND map_number=0";
        }
        let matchSql: string = "UPDATE `match` SET ? WHERE id=?";
        if (!mapStat.length) {
          mapStatId = await db.query(mapStatSql, [newStatStmt]);
        }
        else
          await db.query(mapStatSql, [
            newStatStmt,
            req.params.match_id,
          ]);
        await db.query(matchSql, [
          matchUpdateStmt,
          req.params.match_id,
        ]);
        if (matchRow[0].is_pug != null && matchRow[0].is_pug == 1) {
          await Utils.updatePugStats(
            req.params.match_id,
            //@ts-ignore
            !mapStat.length ? mapStatId.insertId : mapStat[0].id,
            matchRow[0].team1_id,
            matchRow[0].team2_id,
            null
          );
        }
        if (matchRow[0].server_id != null) {
          try {
            const serverUpdate: GameServer = await getGameServer(req.params.match_id);
            if (!serverUpdate.endGet5Match()) {
              console.log(
                "Error attempting to stop match on game server side. Will continue."
              );
            }
          } catch (e) {
            console.log("Could not end match on server (e.g. managed server). Will continue.", e);
          }
        }
        await releaseManagedServer(matchRow[0].server_id);
        await finishMatch(req.params.match_id);
        GlobalEmitter.emit("matchUpdate");
        res.json({ message: "Match has been cancelled successfully." });
        return;
      }
    } catch (err) {
      console.error(err);
      res.status(500).json({ message: "Error on game server.", response: err });
    }
  }
);

/**
 * @swagger
 *
 *  /matches/:match_id/restart:
 *   get:
 *     description: Restarts the given match, provided it isn't finished and the user has the ability to do so. The user must either own the match or be an admin.
 *     produces:
 *       - application/json
 *     parameters:
 *       - name: match_id
 *         description: The current matches identification number.
 *         schema:
 *            type: integer
 *
 *     tags:
 *       - matches
 *     responses:
 *       200:
 *         description: Match response.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SimpleResponse'
 *       401:
 *         $ref: '#/components/responses/MatchFinished'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       403:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get(
  "/:match_id/restart/",
  Utils.ensureAuthenticated,
  async (req, res, next) => {
    try {
      let errMessage: AccessMessage | null = await Utils.getUserMatchAccess(
        req.params.match_id,
        req.user!,
        true
      );
      if (errMessage != null) {
        res.status(errMessage.status).json({ message: errMessage.message });
        return;
      } else {
        let currentMatchInfo: string =
          "SELECT server_id, team1_id, team2_id, is_pug, api_key FROM `match` WHERE id = ?";
        const matchRow: RowDataPacket[] = await db.query(
          currentMatchInfo,
          [req.params.match_id]
        );
        let mapStatSql: string =
          "SELECT id FROM map_stats WHERE match_id=?";
        const mapStat: RowDataPacket[] = await db.query(mapStatSql, [
          req.params.match_id,
        ]);
        let playerStatSql: string =
          "SELECT id FROM player_stats WHERE match_id=?";
        const playerStats: RowDataPacket[] = await db.query(playerStatSql, [
          req.params.match_id,
        ]);
        let vetoSql: string =
          "SELECT id FROM veto WHERE match_id=?";
        const vetoData: RowDataPacket[] = await db.query(vetoSql, [
          req.params.match_id,
        ]);
        let matchUpdateStmt: MatchData = {
          start_time: new Date().toISOString().slice(0, 19).replace("T", " "),
          cancelled: 0,
          end_time: null
        };
        if (mapStat.length) {
          mapStatSql = "DELETE FROM map_stats WHERE match_id = ?";
          await db.query(mapStatSql, [req.params.match_id]);
        }
        if (playerStats.length) {
          playerStatSql = "DELETE FROM player_stats WHERE match_id = ?";
          await db.query(playerStatSql, [req.params.match_id]);
        }
        if (vetoData.length) {
          vetoSql = "DELETE FROM veto WHERE match_id = ?";
          await db.query(vetoSql, [req.params.match_id]);
        }
        // Let the server cancel the match first, or attempt to?
        let restartMessage: string = "Match has been restarted successfully.";
        if (matchRow[0].server_id != null) {
          let serverUpdate: GameServer = await getGameServer(req.params.match_id);
          if (
            (await getPterodactylConfig(matchRow[0].server_id)) &&
            !(await serverUpdate.isServerAlive())
          ) {
            // Pterodactyl server down (e.g. stopped after a previous match): start it, then load the match.
            loadMatchOnPterodactylServer(matchRow[0].server_id, req.params.match_id, matchRow[0].api_key);
            restartMessage =
              "Match has been restarted successfully. The Pterodactyl server is starting, the match will be loaded once it is up.";
          } else {
          if (!await serverUpdate.endGet5Match()) {
            console.log(
              "Error attempting to stop match on game server side. Will continue."
            );
          }
          await serverUpdate.prepareGet5Match(
            config.get("server.apiURL")  +
            "/matches/" +
            req.params.match_id +
            "/config",
            matchRow[0].api_key
          );
          }
          let matchSql: string = "UPDATE `match` SET ? WHERE id=?";
          await db.query(matchSql, [
            matchUpdateStmt,
            req.params.match_id,
          ]);
        }
        GlobalEmitter.emit("matchUpdate");
        res.json({ message: restartMessage });
        return;
      }
    } catch (err) {
      console.error(err);
      res.status(500).json({ message: "Error on game server.", response: err });
    }
  }
);

/**
 * @swagger
 *
 *  /matches/:match_id/rcon:
 *   put:
 *     description: Sends out an RCON Command to the server, and returns the response if retrieved. Super admins can only use this, as you can retrieve RCON Passwords using this.
 *     produces:
 *       - application/json
 *     parameters:
 *       - name: match_id
 *         description: The current matches identification number.
 *         schema:
 *            type: integer
 *     requestBody:
 *      required: true
 *      content:
 *        application/json:
 *          schema:
 *            type: array
 *            items:
 *              type: object
 *              properties:
 *                rcon_command:
 *                  type: string
 *                  description: The rcon command that the user has sent in.
 *     tags:
 *       - matches
 *     responses:
 *       200:
 *         description: Match response.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SimpleResponseStatus'
 *       401:
 *         $ref: '#/components/responses/MatchFinished'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       403:
 *         $ref: '#/components/responses/Unauthorized'
 *       500:
 *         $ref: '#/components/responses/Error'
 */
router.put(
  "/:match_id/rcon/",
  Utils.ensureAuthenticated,
  async (req, res, next) => {
    try {
      let errMessage: AccessMessage | null = await Utils.getUserMatchAccess(
        req.params.match_id,
        req.user!,
        true,
        true
      );
      if (errMessage != null) {
        res.status(errMessage.status).json({ message: errMessage.message });
        return;
      } else {
        let strRconCommand: string = req.body[0].rcon_command;
        let currentMatchInfo: string = "SELECT server_id FROM `match` WHERE id = ?";
        let getServerSQL: string =
          "SELECT user_id FROM game_server WHERE id=?";
        const matchServerId: RowDataPacket[] = await db.query(
          currentMatchInfo,
          [req.params.match_id]
        );
        const serverRow: RowDataPacket[] = await db.query(getServerSQL, [
          matchServerId[0].server_id,
        ]);
        if (
          req.user &&
          !Utils.superAdminCheck(req.user) &&
          serverRow[0].user_id != req.user.id
        ) {
          res
            .status(403)
            .json({ message: "User is not authorized to perform action." });
          return;
        }
        let serverUpdate: GameServer = await getGameServer(req.params.match_id);
        try {
          let rconResponse: string = await serverUpdate.sendRconCommand(
            strRconCommand
          );
          res.json({
            message: "Command Sent Successfully.",
            response: rconResponse,
          });
          return;
        } catch (err) {
          console.error(
            "Error attempting to send RCON Command. Please check server log."
          );
          res.status(500).json({
            message:
              "Error attempting to send RCON Command. Please check server log.",
          });
          return;
        }
      }
    } catch (err) {
      console.error(err);
      res.status(500).json({ message: "Error on game server.", response: err });
    }
  }
);

/**
 * @swagger
 *
 *  /matches/:match_id/pause:
 *   get:
 *     description: Pauses a given match (technical pause with MatchZy's matchzy_pause, sm_pause on a Get5 server).
 *     produces:
 *       - application/json
 *     parameters:
 *       - name: match_id
 *         description: The current matches identification number.
 *         schema:
 *            type: integer
 *
 *     tags:
 *       - matches
 *     responses:
 *       200:
 *         description: Match response.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SimpleResponse'
 *       401:
 *         $ref: '#/components/responses/MatchFinished'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       403:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get(
  "/:match_id/pause/",
  Utils.ensureAuthenticated,
  async (req, res, next) => {
    try {
      let errMessage: AccessMessage | null = await Utils.getUserMatchAccess(
        req.params.match_id,
        req.user!,
        true
      );
      if (errMessage != null) {
        res.status(errMessage.status).json({ message: errMessage.message });
        return;
      } else {
        let serverUpdate: GameServer = await getGameServer(req.params.match_id);
        let rconResponse: boolean = await serverUpdate.pauseMatch();
        if (rconResponse) {
          res.json({ message: "Match paused." });
        } else {
          res.json({
            message: "Match not paused. Check server log for details.",
          });
        }
        return;
      }
    } catch (err) {
      console.error(err);
      res.status(500).json({ message: "Error on game server.", response: err });
    }
  }
);

/**
 * @swagger
 *
 *  /matches/:match_id/unpause:
 *   get:
 *     description: Unpauses a given match (matchzy_unpause with MatchZy, sm_unpause on a Get5 server).
 *     produces:
 *       - application/json
 *     parameters:
 *       - name: match_id
 *         description: The current matches identification number.
 *         schema:
 *            type: integer
 *
 *     tags:
 *       - matches
 *     responses:
 *       200:
 *         description: Match response.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SimpleResponse'
 *       401:
 *         $ref: '#/components/responses/MatchFinished'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       403:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get(
  "/:match_id/unpause/",
  Utils.ensureAuthenticated,
  async (req, res, next) => {
    try {
      let errMessage: AccessMessage | null = await Utils.getUserMatchAccess(
        req.params.match_id,
        req.user!,
        true
      );
      if (errMessage != null) {
        res.status(errMessage.status).json({ message: errMessage.message });
        return;
      } else {
        let serverUpdate: GameServer = await getGameServer(req.params.match_id);
        let rconResponse: boolean = await serverUpdate.unpauseMatch();
        if (rconResponse) {
          res.json({ message: "Match unpaused." });
        } else {
          res.json({
            message: "Match not unpaused. Check server log for details.",
          });
        }
        return;
      }
    } catch (err) {
      console.error(err);
      res.status(500).json({ message: "Error on game server.", response: err });
    }
  }
);

/**
 * @swagger
 *
 *  /matches/:match_id/adduser:
 *   put:
 *     description: Sends an add user commamd to a given team.
 *     produces:
 *       - application/json
 *     parameters:
 *       - name: match_id
 *         description: The current matches identification number.
 *         schema:
 *            type: integer
 *     requestBody:
 *      required: true
 *      content:
 *        application/json:
 *          schema:
 *            type: array
 *            items:
 *              type: object
 *              properties:
 *                steam_id:
 *                  type: string
 *                  description: The formatted Steam ID of a user. Can be url, steam64, ID3, vanity URL.
 *                team_id:
 *                  type: string
 *                  description: Either the first or second team in the match, team1 or team2.
 *                nickname:
 *                  type: string
 *                  description: Optional nickname for the user being added into the match.
 *                  required: false
 *     tags:
 *       - matches
 *     responses:
 *       200:
 *         description: Match response.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SimpleResponseStatus'
 *       401:
 *         $ref: '#/components/responses/MatchFinished'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       403:
 *         $ref: '#/components/responses/Unauthorized'
 *       500:
 *         $ref: '#/components/responses/Error'
 */
router.put(
  "/:match_id/adduser/",
  Utils.ensureAuthenticated,
  async (req, res, next) => {
    try {
      let errMessage: AccessMessage | null = await Utils.getUserMatchAccess(
        req.params.match_id,
        req.user!,
        true
      );
      if (errMessage != null) {
        res.status(errMessage.status).json({ message: errMessage.message });
        return;
      } else {
        let serverUpdate: GameServer = await getGameServer(req.params.match_id);
        let steamID: string = await Utils.getSteamPID(req.body[0].steam_id);
        let teamId: string = req.body[0].team_id;
        let nickName: string = req.body[0].nickname;
        if (teamId != "team1" && teamId != "team2") {
          res
            .status(400)
            .json({ message: "Please choose either team1 or team2." });
          return;
        }
        try {
          let rconResponse: string = await serverUpdate.addUser(
            teamId,
            steamID,
            nickName
          );
          res.json({
            message: "User added successfully.",
            response: rconResponse,
          });
        } catch (err) {
          res
            .status(500)
            .json({ message: "Error on game server.", response: err });
        } finally {
          return;
        }
      }
    } catch (err) {
      console.error(err);
      res.status(500).json({ message: "Error on game server.", response: err });
    }
  }
);

/**
 * @swagger
 *
 *  /matches/:match_id/addcoach:
 *   put:
 *     description: Sends an add coach commamd to a given team.
 *     produces:
 *       - application/json
 *     parameters:
 *       - name: match_id
 *         description: The current matches identification number.
 *         schema:
 *            type: integer
 *     requestBody:
 *      required: true
 *      content:
 *        application/json:
 *          schema:
 *            type: array
 *            items:
 *              type: object
 *              properties:
 *                steam_id:
 *                  type: string
 *                  description: The formatted Steam ID of a user. Can be url, steam64, ID3, vanity URL.
 *                team_id:
 *                  type: string
 *                  description: Either the first or second team in the match, team1 or team2.
 *     tags:
 *       - matches
 *     responses:
 *       200:
 *         description: Match response.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SimpleResponseStatus'
 *       401:
 *         $ref: '#/components/responses/MatchFinished'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       403:
 *         $ref: '#/components/responses/Unauthorized'
 *       500:
 *         $ref: '#/components/responses/Error'
 */
 router.put(
  "/:match_id/addcoach/",
  Utils.ensureAuthenticated,
  async (req, res, next) => {
    try {
      let errMessage: AccessMessage | null = await Utils.getUserMatchAccess(
        req.params.match_id,
        req.user!,
        true
      );
      if (errMessage != null) {
        res.status(errMessage.status).json({ message: errMessage.message });
        return;
      } else {
        let serverUpdate: GameServer = await getGameServer(req.params.match_id);
        let steamID: string = await Utils.getSteamPID(req.body[0].steam_id);
        let teamId: string = req.body[0].team_id;
        if (teamId != "team1" && teamId != "team2") {
          res
            .status(400)
            .json({ message: "Please choose either team1 or team2." });
          return;
        }
        try {
          let rconResponse: string = await serverUpdate.addCoach(
            teamId,
            steamID
          );
          res.json({
            message: "User added successfully.",
            response: rconResponse,
          });
        } catch (err) {
          res
            .status(500)
            .json({ message: "Error on game server.", response: err });
        } finally {
          return;
        }
      }
    } catch (err) {
      console.error(err);
      res.status(500).json({ message: "Error on game server.", response: err });
    }
  }
);

/**
 * @swagger
 *
 *  /matches/:match_id/addspec:
 *   put:
 *     description: Sends an add player to spectator command.
 *     produces:
 *       - application/json
 *     parameters:
 *       - name: match_id
 *         description: The current matches identification number.
 *         schema:
 *            type: integer
 *     requestBody:
 *      required: true
 *      content:
 *        application/json:
 *          schema:
 *            type: array
 *            items:
 *              type: object
 *              properties:
 *                steam_id:
 *                  type: string
 *                  description: The formatted Steam ID of a user. Can be url, steam64, ID3, vanity URL.
 *     tags:
 *       - matches
 *     responses:
 *       200:
 *         description: Match response.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SimpleResponseStatus'
 *       401:
 *         $ref: '#/components/responses/MatchFinished'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       403:
 *         $ref: '#/components/responses/Unauthorized'
 *       500:
 *         $ref: '#/components/responses/Error'
 */
router.put(
  "/:match_id/addspec/",
  Utils.ensureAuthenticated,
  async (req, res, next) => {
    try {
      let errMessage: AccessMessage | null = await Utils.getUserMatchAccess(
        req.params.match_id,
        req.user!,
        true
      );
      if (errMessage != null) {
        res.status(errMessage.status).json({ message: errMessage.message });
        return;
      } else {
        let serverUpdate: GameServer = await getGameServer(req.params.match_id);
        let steamID: string = await Utils.getSteamPID(req.body[0].steam_id);
        try {
          let rconResponse: string = await serverUpdate.addUser("spec", steamID);
          res.json({
            message: "User added to spectator successfully.",
            response: rconResponse,
          });
        } catch (err) {
          res
            .status(500)
            .json({ message: "Error on game server.", response: err });
        } finally {
          return;
        }
      }
    } catch (err) {
      console.error(err);
      res.status(500).json({ message: "Error on game server.", response: err });
    }
  }
);

/**
 * @swagger
 *
 *  /matches/:match_id/removeuser:
 *   put:
 *     description: Sends a get5_removeplayer command to the game server with a given steam ID.
 *     produces:
 *       - application/json
 *     parameters:
 *       - name: match_id
 *         description: The current matches identification number.
 *         schema:
 *            type: integer
 *     requestBody:
 *      required: true
 *      content:
 *        application/json:
 *          schema:
 *            type: array
 *            items:
 *              type: object
 *              properties:
 *                steam_id:
 *                  type: string
 *                  description: The formatted Steam ID of a user. Can be url, steam64, ID3, vanity URL.
 *     tags:
 *       - matches
 *     responses:
 *       200:
 *         description: Match response.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SimpleResponseStatus'
 *       401:
 *         $ref: '#/components/responses/MatchFinished'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       403:
 *         $ref: '#/components/responses/Unauthorized'
 *       500:
 *         $ref: '#/components/responses/Error'
 */
router.put(
  "/:match_id/removeuser/",
  Utils.ensureAuthenticated,
  async (req, res, next) => {
    try {
      let errMessage: AccessMessage | null = await Utils.getUserMatchAccess(
        req.params.match_id,
        req.user!,
        true
      );
      if (errMessage != null) {
        res.status(errMessage.status).json({ message: errMessage.message });
        return;
      } else {
        let serverUpdate: GameServer = await getGameServer(req.params.match_id);
        let steamID: string = await Utils.getSteamPID(req.body[0].steam_id);
        try {
          let rconResponse: string = await serverUpdate.removeUser(steamID);
          res.json({
            message: "User removed from match successfully.",
            response: rconResponse,
          });
        } catch (err) {
          res
            .status(500)
            .json({ message: "Error on game server.", response: err });
        } finally {
          return;
        }
      }
    } catch (err) {
      console.error(err);
      res.status(500).json({ message: "Error on game server.", response: err });
    }
  }
);

/**
 * @swagger
 *
 *  /matches/:match_id/backup:
 *   get:
 *     description: Retrieves the name of backups on the game server.
 *     produces:
 *       - application/json
 *     parameters:
 *       - name: match_id
 *         description: The current matches identification number.
 *         schema:
 *            type: integer
 *
 *     tags:
 *       - matches
 *     responses:
 *       200:
 *         description: Match response.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SimpleResponse'
 *       401:
 *         $ref: '#/components/responses/MatchFinished'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       403:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get(
  "/:match_id/backup/",
  Utils.ensureAuthenticated,
  async (req, res, next) => {
    try {
      let errMessage: AccessMessage | null = await Utils.getUserMatchAccess(
        req.params.match_id,
        req.user!,
        true
      );
      if (errMessage != null) {
        res.status(errMessage.status).json({ message: errMessage.message });
        return;
      } else {
        let serverUpdate: GameServer = await getGameServer(req.params.match_id);
        try {
          let rconResponse: string = await serverUpdate.getBackups();
          res.json({
            message: "Backups retrieved.",
            response: rconResponse,
            backups: GameServer.parseBackupList(rconResponse)
          });
        } catch (err) {
          res
            .status(500)
            .json({ message: "Error on game server.", response: err });
        } finally {
          return;
        }
      }
    } catch (err) {
      console.error(err);
      res.status(500).json({ message: "Error on game server.", response: err });
    }
  }
);

/**
 * @swagger
 *
 *  /matches/:match_id/backup:
 *   post:
 *     description: Runs a backup file on the game server.
 *     produces:
 *       - application/json
 *     parameters:
 *       - name: match_id
 *         description: The current matches identification number.
 *         schema:
 *            type: integer
 *     requestBody:
 *      required: true
 *      content:
 *        application/json:
 *          schema:
 *            type: array
 *            items:
 *              type: object
 *              properties:
 *                backup_name:
 *                  type: string
 *                  description: Filename of the backup located on the game server.
 *     tags:
 *       - matches
 *     responses:
 *       200:
 *         description: Match response.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SimpleResponseStatus'
 *       401:
 *         $ref: '#/components/responses/MatchFinished'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       403:
 *         $ref: '#/components/responses/Unauthorized'
 *       412:
 *         $ref: '#/components/responses/MatchInvalidData'
 *       500:
 *         $ref: '#/components/responses/Error'
 */
router.post(
  "/:match_id/backup/",
  Utils.ensureAuthenticated,
  async (req, res, next) => {
    try {
      let errMessage: AccessMessage | null = await Utils.getUserMatchAccess(
        req.params.match_id,
        req.user!,
        true
      );
      if (errMessage != null) {
        res.status(errMessage.status).json({ message: errMessage.message });
        return;
      } else {
        let serverUpdate: GameServer = await getGameServer(req.params.match_id);
        if (req.body[0].backup_name == null) {
          res
            .status(412)
            .json({ message: "Please provide the backup name." });
          return;
        }
        if (!GameServer.parseBackupName(req.body[0].backup_name)) {
          res.status(412).json({ message: "Invalid backup name." });
          return;
        }
        try {
          let rconResponse: string = await serverUpdate.restoreBackup(
            req.body[0].backup_name
          );
          res.json({ message: "Restored backup.", response: rconResponse });
        } catch (err) {
          res
            .status(500)
            .json({ message: "Error on game server.", response: err });
        } finally {
          return;
        }
      }
    } catch (err) {
      console.error(err);
      res.status(500).json({ message: "Error on game server.", response: err });
    }
  }
);

/**
 * @swagger
 *
 *  /matches/:match_id/backup/remote:
 *   post:
 *     description: >
 *       Restores a backup stored on the API on the match's current server. To restore it
 *       on another server, change the match's server with PUT /matches and backup_file.
 *     produces:
 *       - application/json
 *     parameters:
 *       - name: match_id
 *         description: The current matches identification number.
 *         schema:
 *            type: integer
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
 *                  description: Optional, must be the match's current server (409 otherwise).
 *                backup_file:
 *                  type: string
 *                  description: The name of the backup file. This can be retrieved via a GET.
 *     tags:
 *       - matches
 *     responses:
 *       200:
 *         description: Match response.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SimpleResponseStatus'
 *       401:
 *         $ref: '#/components/responses/MatchFinished'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       403:
 *         $ref: '#/components/responses/Unauthorized'
 *       412:
 *         $ref: '#/components/responses/MatchInvalidData'
 *       500:
 *         $ref: '#/components/responses/Error'
 */
router.post(
  "/:match_id/backup/remote",
  Utils.ensureAuthenticated,
  async (req, res, next) => {
    try {
      let errMessage: AccessMessage | null = await Utils.getUserMatchAccess(
        req.params.match_id,
        req.user!,
        true
      );
      if (errMessage != null) {
        res.status(errMessage.status).json({ message: errMessage.message });
        return;
      } else {
        const matchRow: RowDataPacket[] = await db.query(
          "SELECT server_id, api_key FROM `match` WHERE id = ?",
          [req.params.match_id]
        );
        const requestedServer = req.body?.[0]?.server_id;
        if (requestedServer != null && String(requestedServer) !== String(matchRow[0]?.server_id)) {
          // Moving the match is done by PUT /matches with server_id and backup_file, which also releases the old server.
          res.status(409).json({
            message: "The match is not on this server: change its server (with this backup) instead."
          });
          return;
        }
        const backupFile: string | null = storedBackupFile(req.params.match_id, req.body?.[0]?.backup_file);
        if (!backupFile) {
          res.status(412).json({ message: "Backup name invalid." });
          return;
        }
        if (matchRow[0]?.server_id == null) {
          res.status(412).json({ message: "The match has no server." });
          return;
        }
        const serverUpdate: GameServer = await getGameServer(req.params.match_id);
        try {
          if (!(await serverUpdate.isServerAlive())) {
            res.status(412).json({ message: "The game server does not answer." });
            return;
          }
          if (await loadMatchOrBackup(serverUpdate, req.params.match_id, matchRow[0].api_key, backupFile)) {
            res.json({ message: "Restored backup.", response: `Backup ${backupFile} restored.` });
          } else {
            res.status(412).json({ message: `The game server refused backup ${backupFile}.` });
          }
        } catch (err) {
          res
            .status(500)
            .json({ message: "Error on game server.", response: (err as Error).toString() });
        }
        return;
      }
    } catch (err) {
      console.error(err);
      res.status(500).json({ message: "Error on game server.", response: err });
    }
  }
);

/**
 * @swagger
 *
 *  /matches/:match_id/backup/remote:
 *   get:
 *     description: Retrieves the name of backups available for a match on the API.
 *     produces:
 *       - application/json
 *     parameters:
 *       - name: match_id
 *         description: The current matches identification number.
 *         schema:
 *            type: integer
 *
 *     tags:
 *       - matches
 *     responses:
 *       200:
 *         description: Match response.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SimpleResponse'
 *       401:
 *         $ref: '#/components/responses/MatchFinished'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       403:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get(
  "/:match_id/backup/remote",
  Utils.ensureAuthenticated,
  async (req, res, next) => {
    try {
      let errMessage: AccessMessage | null = await Utils.getUserMatchAccess(
        req.params.match_id,
        req.user!,
        true
      );
      if (errMessage != null) {
        res.status(errMessage.status).json({ message: errMessage.message });
        return;
      } else {
        const dir = `public/backups/${req.params.match_id}`;
        let files: string[];
        try {
          files = (await readdir(dir)).filter((file) => GameServer.parseBackupName(file) === file);
        } catch {
          res.status(404).json({ message: "No backups found.", response: [], backups: [] });
          return;
        }
        // The stored files are MatchZy's JSON backups: their map, score and time are read from them.
        const backups: BackupInfo[] = await Promise.all(
          files.map(async (file) => {
            try {
              const data = JSON.parse(await readFile(`${dir}/${file}`, "utf8"));
              const score = (value: unknown) => (value == null || value === "" || isNaN(Number(value)) ? null : Number(value));
              return describeBackup(file, {
                map_name: data.map_name || null,
                team1_score: score(data.team1_score),
                team2_score: score(data.team2_score),
                saved_at: data.timestamp || null
              });
            } catch {
              return describeBackup(file);
            }
          })
        );
        sortBackups(backups);
        res.json({ message: "Backups retrieved.", response: backups.map((b) => b.file), backups });
        return;
      }
    } catch (err) {
      console.error(err);
      res.status(500).json({ message: "API Error.", response: err });
    }
  }
);

async function getGameServer(match_id: string): Promise<GameServer> {
  let currentMatchInfo: string = "SELECT server_id FROM `match` WHERE id = ?";
  const matchServerId: RowDataPacket[] = await db.query(
    currentMatchInfo,
    [match_id]
  );
  let getServerSQL: string =
    "SELECT ip_string, port, rcon_password FROM game_server WHERE id=?";
  const serverRow: RowDataPacket[] = await db.query(getServerSQL, [
    matchServerId[0].server_id,
  ]);
  return new GameServer(
    serverRow[0].ip_string,
    serverRow[0].port,
    serverRow[0].rcon_password
  );
}

export default router;
