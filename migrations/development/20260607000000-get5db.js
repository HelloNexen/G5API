'use strict';

var dbm;
var type;
var seed;

exports.setup = function (options, seedLink) {
  dbm = options.dbmigrate;
  type = dbm.dataType;
  seed = seedLink;
};

// Game servers hosted on a Pterodactyl panel: started / restarted before each match, stopped after it.
exports.up = function (db) {
  return db.runSql('ALTER TABLE game_server ADD COLUMN pterodactyl_panel_url VARCHAR(255) NULL;')
    .then(() => db.runSql('ALTER TABLE game_server ADD COLUMN pterodactyl_server_id VARCHAR(64) NULL;'))
    .then(() => db.runSql('ALTER TABLE game_server ADD COLUMN pterodactyl_api_key VARCHAR(512) NULL;'))
    .then(() => db.runSql('ALTER TABLE game_server ADD COLUMN pterodactyl_shutdown_delay INT NULL;'));
};

exports.down = function (db) {
  return db.removeColumn('game_server', 'pterodactyl_shutdown_delay')
    .then(() => db.removeColumn('game_server', 'pterodactyl_api_key'))
    .then(() => db.removeColumn('game_server', 'pterodactyl_server_id'))
    .then(() => db.removeColumn('game_server', 'pterodactyl_panel_url'));
};

exports._meta = {
  version: 36
};