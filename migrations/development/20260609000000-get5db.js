'use strict';

var dbm;
var type;
var seed;

exports.setup = function (options, seedLink) {
  dbm = options.dbmigrate;
  type = dbm.dataType;
  seed = seedLink;
};

// TeamSpeak voice servers, set up by the super admins (TeamSpeak management): ServerQuery access (the password is
// encrypted like the RCON passwords) and the ids of the players' ("Joueur"), coach's ("Coach") and casters' ("Stream")
// channel groups, created / checked when the server is saved.
// A team can be managed on one of them (off until enabled), in its own channel: a channel belongs to one team only.
exports.up = function (db) {
  return db
    .runSql(
      'CREATE TABLE IF NOT EXISTS teamspeak_server (' +
        'id INT NOT NULL AUTO_INCREMENT, ' +
        'name VARCHAR(100) NOT NULL, ' +
        'host VARCHAR(255) NOT NULL, ' +
        'query_port INT NOT NULL DEFAULT 10011, ' +
        "login VARCHAR(128) NOT NULL DEFAULT 'serveradmin', " +
        'password VARCHAR(512) NULL, ' +
        'virtual_server_id INT NOT NULL DEFAULT 1, ' +
        'player_group_id INT NULL, ' +
        'coach_group_id INT NULL, ' +
        'stream_group_id INT NULL, ' +
        'last_error VARCHAR(1024) NULL, ' +
        'checked_at DATETIME NULL, ' +
        'PRIMARY KEY (id), ' +
        'UNIQUE INDEX uq_teamspeak_server_address (host, query_port, virtual_server_id)' +
        ')'
    )
    .then(() =>
      db.runSql(
        'CREATE TABLE IF NOT EXISTS team_teamspeak (' +
          'id INT NOT NULL AUTO_INCREMENT, ' +
          'team_id INT NOT NULL, ' +
          'enabled TINYINT(1) NOT NULL DEFAULT 0, ' +
          'server_id INT NULL, ' +
          'channel_name VARCHAR(255) NULL, ' +
          'channel_id INT NULL, ' +
          'comms_state VARCHAR(16) NULL, ' +
          'last_error VARCHAR(1024) NULL, ' +
          'initialized_at DATETIME NULL, ' +
          'PRIMARY KEY (id), ' +
          'UNIQUE INDEX uq_team_teamspeak_team_id (team_id), ' +
          'UNIQUE INDEX uq_team_teamspeak_channel (server_id, channel_id), ' +
          'CONSTRAINT fk_team_teamspeak_team FOREIGN KEY (team_id) REFERENCES team (id) ON DELETE CASCADE, ' +
          'CONSTRAINT fk_team_teamspeak_server FOREIGN KEY (server_id) REFERENCES teamspeak_server (id) ON DELETE SET NULL' +
          ')'
      )
    );
};

exports.down = function (db) {
  return db.dropTable('team_teamspeak').then(() => db.dropTable('teamspeak_server'));
};

exports._meta = {
  version: 38
};