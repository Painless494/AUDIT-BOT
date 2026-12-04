// projectBuyAlerts.js
//
// The logic for "tell us the moment a member builds a project":
//   - fetchAllianceProjectState  one full snapshot of every member's projects
//   - detectChanges              compares a nation now vs. what we remembered
//                                (new projects and/or a new city)
//   - postProjectBuyAlert        sends the "new project" Discord message
//   - postCityBuyAlert           sends the "new city" Discord message
//
// How it works with the live feed (see projectBuyWatcher.js): the game pushes
// a "nation updated" event the instant a nation changes. If that nation now
// has a project it didn't have before, we post straight away. A slower
// periodic snapshot runs as a safety net in case the live connection dropped.
//
// Settings live in settings.projectBuyAlerts:
//   { enabled, projectEnabled, cityEnabled, channelId, roleId, noPing }
//   enabled = master switch; projectEnabled / cityEnabled pick which alerts.
// Channel and role fall back to the /cooldown_alerts ones when left unset, so
// these alerts land in the same place the cooldown alerts already do.

const { EmbedBuilder } = require("discord.js");
const { queryPNW } = require("../pnw");
const { PROJECTS, projectByKey } = require("./projectCatalog");
const { getPlanEntries, queryWithFieldHealing } = require("./projectPlan");

const COOLDOWN_HOURS = 120 * 2; // project cooldown: 120 turns x 2h = 10 days
const FRESH_TURNS = 12; // a project older than this (24h) is never announced as "new"

function ensureConfig(settings) {
  const merged = { enabled: false, projectEnabled: true, cityEnabled: true, channelId: null, roleId: null, noPing: false, ...(settings.projectBuyAlerts || {}) };
  settings.projectBuyAlerts = merged;
  return merged;
}

// Where alerts go: this feature's own setting first, then the cooldown alerts'.
function resolveTarget(settings) {
  const config = ensureConfig(settings);
  const cooldown = settings.cooldownAlerts || {};

  // Explicit "no ping" (here, or on the cooldown alerts when we have no role
  // of our own) means nobody is pinged.
  let roleId;
  if (config.noPing) roleId = null;
  else if (config.roleId) roleId = config.roleId;
  else if (cooldown.noPing) roleId = null;
  else roleId = cooldown.roleId || null;

  return { channelId: config.channelId || cooldown.channelId || null, roleId };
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

// What we remember about a nation. Anything the latest data didn't include
// is carried over from what we knew before (so a partial live event can't
// wipe the picture).
function rememberedEntry(nation, keys, before = null) {
  const num = (value, fallback) => (value == null || value === "" || !Number.isFinite(Number(value)) ? (fallback ?? null) : Number(value));
  return {
    name: nation.nation_name || before?.name,
    keys: keys ? [...keys].sort() : before?.keys || [],
    turns: num(nation.turns_since_last_project, before?.turns),
    cities: num(nation.num_cities, before?.cities),
    turnsCity: num(nation.turns_since_last_city, before?.turnsCity)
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
        data { id nation_name leader_name discord discord_id num_cities alliance_id alliance_position vacation_mode_turns turns_since_last_project turns_since_last_city projects ${fields.join(" ")} }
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
  const build = (fields) => `query OneNation($id: [Int]) { nations(id: $id, first: 1) { data { id nation_name num_cities alliance_id turns_since_last_project turns_since_last_city projects ${fields.join(" ")} } } }`;
  const { data, fieldFor: used } = await queryWithFieldHealing(build, PROJECTS.map((p) => p.key), { id: [Number(nationId)] });
  for (const key of Object.keys(fieldFor)) if (used[key]) fieldFor[key] = used[key];
  return data?.nations?.data?.[0] || null;
}

// ---------------------------------------------------------------------------
// Spotting a new project
// ---------------------------------------------------------------------------

// state: the guild's remembered { nations }. Returns
//   { status: "first" }      we weren't tracking this nation yet
//   { status: "unknown" }    this object has neither project nor city info
//   { status: "unchanged" }  nothing new
//   { status: "new", projects: [keys], city: { from, to } | null }
// Always includes keys (Set or null) and cities (number or null) as seen now.
// It does NOT change the state; the caller does that after deciding.
function detectChanges(state, nation) {
  const keys = builtKeys(nation);
  const cities = nation.num_cities == null ? null : Number(nation.num_cities);
  const before = state.nations[String(nation.id)];
  if (!keys && cities == null) return { status: "unknown", keys, cities };
  if (!before) return { status: "first", keys, cities };

  const had = new Set(before.keys);
  const projects = keys ? [...keys].filter((key) => !had.has(key)) : [];
  const city = cities != null && before.cities != null && cities > before.cities ? { from: before.cities, to: cities } : null;
  return projects.length > 0 || city
    ? { status: "new", projects, city, keys, cities }
    : { status: "unchanged", projects: [], city: null, keys, cities };
}

// ---------------------------------------------------------------------------
// The Discord message
// ---------------------------------------------------------------------------

function nationUrl(id) {
  return `https://politicsandwar.com/nation/id=${id}`;
}

// Sends one embed to the alert channel (pinging the role if one is set).
async function sendAlert(client, guildId, settings, embed) {
  const guild = client.guilds.cache.get(guildId);
  if (!guild) return false;
  const { channelId, roleId } = resolveTarget(settings);
  if (!channelId) return false;
  const channel = guild.channels.cache.get(channelId);
  if (!channel) return false;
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

function footer(live) {
  return live ? "Live alert · manage with /project_buy_alerts" : "Caught by the periodic check (not live) · /project_buy_alerts";
}

async function postProjectBuyAlert(client, guildId, settings, nation, projectKeys, { live }) {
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
    .setFooter({ text: footer(live) });
  return sendAlert(client, guildId, settings, embed);
}

async function postCityBuyAlert(client, guildId, settings, nation, city, { live }) {
  const readyAt = Math.floor((Date.now() + COOLDOWN_HOURS * 3600000) / 1000);
  const gained = city.to - city.from;
  const lines = [
    `[${nation.nation_name}](${nationUrl(nation.id)}) just ${gained > 1 ? `built ${gained} cities` : "built a city"}:`,
    `• **C${city.from} → C${city.to}**`,
    "",
    `**Next city available:** <t:${readyAt}:R>`
  ];

  const embed = new EmbedBuilder()
    .setTitle("🏙️ New city built")
    .setColor(0x9b59b6)
    .setDescription(lines.join("\n"))
    .setTimestamp()
    .setFooter({ text: footer(live) });
  return sendAlert(client, guildId, settings, embed);
}

module.exports = {
  FRESH_TURNS,
  ensureConfig,
  resolveTarget,
  builtKeys,
  projectField: (key) => fieldFor[key],
  rememberedEntry,
  fetchAllianceProjectState,
  fetchOneNation,
  detectChanges,
  postProjectBuyAlert,
  postCityBuyAlert
};
