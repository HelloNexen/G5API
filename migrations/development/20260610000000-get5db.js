'use strict';

var dbm;
var type;
var seed;

exports.setup = function (options, seedLink) {
  dbm = options.dbmigrate;
  type = dbm.dataType;
  seed = seedLink;
};

// Pterodactyl panels, set up by the super admins (Pterodactyl management): URL and client API key (encrypted like the
// RCON passwords). A game server managed by Pterodactyl now refers to one of them, with the identifier of its server on
// the panel (one game server per panel server). The panel URL and API key stored on each game server until now are moved
// to panels by G5API when it starts (the keys have to be decrypted to group them), then cleared.
exports.up = function (db) {
  return db
    .runSql(
      'CREATE TABLE IF NOT EXISTS pterodactyl_panel (' +
        'id INT NOT NULL AUTO_INCREMENT, ' +
        'name VARCHAR(100) NOT NULL, ' +
        'url VARCHAR(255) NOT NULL, ' +
        'api_key VARCHAR(512) NOT NULL, ' +
        'last_error VARCHAR(1024) NULL, ' +
        'checked_at DATETIME NULL, ' +
        'PRIMARY KEY (id)' +
        ')'
    )
    .then(() => db.runSql('ALTER TABLE game_server ADD COLUMN pterodactyl_panel_id INT NULL AFTER pterodactyl_api_key;'))
    .then(() =>
      db.runSql(
        'ALTER TABLE game_server ' +
          'ADD CONSTRAINT fk_game_server_pterodactyl_panel FOREIGN KEY (pterodactyl_panel_id) ' +
          'REFERENCES pterodactyl_panel (id) ON DELETE SET NULL, ' +
          'ADD UNIQUE INDEX uq_game_server_pterodactyl (pterodactyl_panel_id, pterodactyl_server_id)'
      )
    );
};

exports.down = function (db) {
  return db
    .runSql(
      'ALTER TABLE game_server DROP FOREIGN KEY fk_game_server_pterodactyl_panel, DROP INDEX uq_game_server_pterodactyl'
    )
    .then(() => db.removeColumn('game_server', 'pterodactyl_panel_id'))
    .then(() => db.dropTable('pterodactyl_panel'));
};

exports._meta = {
  version: 39
};