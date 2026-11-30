// projectBuyAlerts.js
//
// The logic for "tell us the moment a member builds a project":
//   - fetchAllianceProjectState  one full snapshot of every member's projects
//   - detectNewProjects          compares a nation now vs. what we remembered
//   - postProjectBuyAlert        sends the Discord message
//
// How it works with the live feed (see projectBuyWatcher.js): the game pushes
// a "nation updated" event the instant a nation changes. If that nation now
// has a project it didn't have before, we post straight away. A slower
// periodic snapshot runs as a safety net in case the live connection dropped.
//
// Settings live in settings.projectBuyAlerts: { enabled, channelId, roleId }.
// Channel and role fall back to the /cooldown_alerts ones when left unset, so
// these alerts land in the same place the cooldown alerts already do.

const { EmbedBuilder } = require("discord.js");
const { queryPNW } = require("../pnw");
const { PROJECTS, projectByKey } = require("./projectCatalog");
const { getPlanEntries, queryWithFieldHealing } = require("./projectPlan");

const COOLDOWN_HOURS = 120 * 2; // project cooldown: 120 turns x 2h = 10 days
const FRESH_TURNS = 12; // a project older than this (24h) is never announced as "new"

function ensureConfig(settings) {
  const merged = { enabled: false, channelId: null, roleId: null, ...(settings.projectBuyAlerts || {}) };
  settings.projectBuyAlerts = merged;
  return merged;
}

// Where alerts go: this feature's own setting first, then the cooldown alerts'.
function resolveTarget(settings) {
  const config = ensureConfig(settings);
  return {
    channelId: config.channelId || settings.cooldownAlerts?.channelId || null,
    roleId: config.roleId || settings.cooldownAlerts?.roleId || null
  };
}

// The game's field name for each project key. Starts as "same as the key";
// corrected automatically if the game spells one differently (see
// queryWithFieldHealing). Shared by the snapshot query and live events.
const fieldFor = Object.fromEntries(PROJECTS.map((p) => [p.key, p.key]));

// Which projects does this nation object say are built? Returns a Set of
// project keys, or null if the object carries no project info at all (e.g. a
// live event that only included a few fields).
function builtKeys(nation) {
  const keys = new Set();
  let sawAny = false;
  for (const [key, field] of Object.entries(fieldFor)) {
    if (nation[field] === true) {
      keys.add(key);
      sawAny = true;
    } else if (nation[field] === false) {
      sawAny = true;
    }
  }
  return sawAny ? keys : null;
}

function rememberedEntry(nation, keys) {
  return {
    name: nation.nation_name,
    keys: [...keys].sort(),
    turns: nation.turns_since_last_project == null ? null : Number(nation.turns_since_last_project)
  };
}

// ---------------------------------------------------------------------------
// Snapshot of the whole alliance (used for the baseline and the safety net)
// ---------------------------------------------------------------------------

async function fetchAllianceProjectState(allianceId) {
  const build = (fields) => `
    query AllianceProjects($alliance: [Int], $page: Int) {
      nations(alliance_id: $alliance, first: 50, page: $page) {
        paginatorInfo { hasMorePages }
        data { id nation_name num_cities alliance_id alliance_position vacation_mode_turns turns_since_last_project projects ${fields.join(" ")} }
      }
    }`;

  const all = [];
  const first = await queryWithFieldHealing(build, PROJECTS.map((p) => p.key), { alliance: [Number(allianceId)], page: 1 });
  // Remember any field-name corrections the game told us about.
  for (const key of Object.keys(fieldFor)) {
    if (first.fieldFor[key]) fieldFor[key] = first.fieldFor[key];
  }
  const knownFields = Object.values(first.fieldFor);
  let result = first.data?.nations;
  let page = 1;
  while (result) {
    all.push(...result.data);
    if (!result.paginatorInfo?.hasMorePages) break;
    page += 1;
    const data = await queryPNW(build(knownFields), { alliance: [Number(allianceId)], page });
    result = data?.nations;
  }
  return all.filter((n) => (n.alliance_position || "").toUpperCase() !== "APPLICANT");
}

// One nation, fresh from the API (used when a live event didn't include project info).
async function fetchOneNation(nationId) {
  const build = (fields) => `query OneNation($id: [Int]) { nations(id: $id, first: 1) { data { id nation_name num_cities alliance_id turns_since_last_project projects ${fields.join(" ")} } } }`;
  const { data, fieldFor: used } = await queryWithFieldHealing(build, PROJECTS.map((p) => p.key), { id: [Number(nationId)] });
  for (const key of Object.keys(fieldFor)) if (used[key]) fieldFor[key] = used[key];
  return data?.nations?.data?.[0] || null;
}

// ---------------------------------------------------------------------------
// Spotting a new project
// ---------------------------------------------------------------------------

// state: the guild's remembered { nations }. Returns
//   { status: "new",       projects: [keys], keys }   - built something new
//   { status: "unchanged", keys }                      - nothing new
//   { status: "unknown" }                              - this object has no project info
//   { status: "first" }                                - we weren't tracking this nation yet
// It does NOT change the state; the caller does that after deciding.
function detectNewProjects(state, nation) {
  const keys = builtKeys(nation);
  if (!keys) return { status: "unknown" };
  const before = state.nations[String(nation.id)];
  if (!before) return { status: "first", keys };
  const had = new Set(before.keys);
  const added = [...keys].filter((key) => !had.has(key));
  return added.length > 0 ? { status: "new", projects: added, keys } : { status: "unchanged", keys };
}

// ---------------------------------------------------------------------------
// The Discord message
// ---------------------------------------------------------------------------

function nationUrl(id) {
  return `https://politicsandwar.com/nation/id=${id}`;
}

async function postProjectBuyAlert(client, guildId, settings, nation, projectKeys, { live }) {
  const guild = client.guilds.cache.get(guildId);
  if (!guild) return false;
  const { channelId, roleId } = resolveTarget(settings);
  if (!channelId) return false;
  const channel = guild.channels.cache.get(channelId);
  if (!channel) return false;

  const plan = new Set(getPlanEntries(settings).map((entry) => entry.key));
  const names = projectKeys.map((key) => {
    const name = projectByKey(key)?.name ?? key;
    return `**${name}** ${plan.has(key) ? "✅ on plan" : "➕ not on plan"}`;
  });

  const readyAt = Math.floor((Date.now() + COOLDOWN_HOURS * 3600000) / 1000);
  const total = Number(nation.projects);
  const lines = [
    `[${nation.nation_name}](${nationUrl(nation.id)}) · C${nation.num_cities ?? "?"} just built:`,
    ...names.map((n) => `• ${n}`)
  ];
  if (Number.isFinite(total) && total > 0) lines.push("", `**Total projects:** ${total}`);
  lines.push(`**Next project available:** <t:${readyAt}:R>`);

  const embed = new EmbedBuilder()
    .setTitle("🏗️ New project built")
    .setColor(0x3498db)
    .setDescription(lines.join("\n"))
    .setTimestamp()
    .setFooter({ text: live ? "Live alert · manage with /project_buy_alerts" : "Caught by the periodic check (not live) · /project_buy_alerts" });

  try {
    await channel.send(
      roleId
        ? { content: `<@&${roleId}>`, embeds: [embed], allowedMentions: { roles: [roleId] } }
        : { embeds: [embed] }
    );
    return true;
  } catch (error) {
    console.error(`[projectBuy] Couldn't post in channel ${channelId}:`, error.message);
    return false;
  }
}

module.exports = {
  FRESH_TURNS,
  ensureConfig,
  resolveTarget,
  builtKeys,
  rememberedEntry,
  fetchAllianceProjectState,
  fetchOneNation,
  detectNewProjects,
  postProjectBuyAlert
};
