'use strict';

var dbm;
var type;
var seed;

exports.setup = function (options, seedLink) {
  dbm = options.dbmigrate;
  type = dbm.dataType;
  seed = seedLink;
};

// Pause state shown on the match pages and in Discord: which team paused, since when, and the tactical timeouts used.
exports.up = function (db) {
  return db.runSql('ALTER TABLE match_pause ADD COLUMN pause_team VARCHAR(5) NULL;')
    .then(() => db.runSql('ALTER TABLE match_pause ADD COLUMN paused_at DATETIME NULL;'))
    .then(() => db.runSql('ALTER TABLE match_pause ADD COLUMN map_number INT NULL;'))
    .then(() => db.runSql('ALTER TABLE match_pause ADD COLUMN team1_tactical_used INT NULL;'))
    .then(() => db.runSql('ALTER TABLE match_pause ADD COLUMN team1_tactical_max INT NULL;'))
    .then(() => db.runSql('ALTER TABLE match_pause ADD COLUMN team2_tactical_used INT NULL;'))
    .then(() => db.runSql('ALTER TABLE match_pause ADD COLUMN team2_tactical_max INT NULL;'))
    .then(() => db.runSql('ALTER TABLE match_pause ADD COLUMN tactical_overtime TINYINT(1) NULL;'));
};

exports.down = function (db) {
  return db.removeColumn('match_pause', 'tactical_overtime')
    .then(() => db.removeColumn('match_pause', 'team2_tactical_max'))
    .then(() => db.removeColumn('match_pause', 'team2_tactical_used'))
    .then(() => db.removeColumn('match_pause', 'team1_tactical_max'))
    .then(() => db.removeColumn('match_pause', 'team1_tactical_used'))
    .then(() => db.removeColumn('match_pause', 'map_number'))
    .then(() => db.removeColumn('match_pause', 'paused_at'))
    .then(() => db.removeColumn('match_pause', 'pause_team'));
};

exports._meta = {
  version: 37
};