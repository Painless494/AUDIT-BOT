// projectBuyStore.js
//
// Remembers which projects every alliance member had the last time we looked,
// so a newly built project can be spotted by comparing "before" and "after".
// Kept in its OWN file (data/<serverId>.projectbuys.json) rather than the main
// settings file, because it is written constantly and other background jobs
// save the whole settings file (which could overwrite it).
//
// Shape: { syncedAt, nations: { "<nationId>": { name, keys: ["iron_works", ...], turns } } }

const fs = require("fs");
const path = require("path");

const DATA_DIR = path.join(__dirname, "..", "..", "data");

function fileFor(guildId) {
  return path.join(DATA_DIR, `${guildId}.projectbuys.json`);
}

function loadProjectBuyState(guildId) {
  const file = fileFor(guildId);
  if (!fs.existsSync(file)) return { syncedAt: null, nations: {}, existed: false };
  try {
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    return { syncedAt: saved.syncedAt || null, nations: saved.nations || {}, existed: true };
  } catch (error) {
    // A broken file is treated as "no baseline yet" (silent re-sync), never a crash.
    console.error(`[projectBuy] Couldn't read ${file}, starting fresh:`, error.message);
    return { syncedAt: null, nations: {}, existed: false };
  }
}

function saveProjectBuyState(guildId, state) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const file = fileFor(guildId);
  const temp = `${file}.tmp`;
  fs.writeFileSync(temp, JSON.stringify({ syncedAt: state.syncedAt, nations: state.nations }));
  fs.renameSync(temp, file); // replace in one step so a crash can't leave half a file
}

module.exports = { loadProjectBuyState, saveProjectBuyState };
