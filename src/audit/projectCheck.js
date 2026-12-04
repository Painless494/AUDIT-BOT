// projectCheck.js
//
// Data side of /project_check: who in the alliance has a given project, and who
// doesn't. Uses the same member-project snapshot as the project-buy alerts
// (one paged API query for the whole alliance), kept for a minute so several
// people checking in a row don't each cost API requests.

const { PROJECTS, normalize, projectByKey } = require("./projectCatalog");
const { fetchAllianceProjectState, builtKeys, projectField } = require("./projectBuyAlerts");

const CACHE_MS = 60 * 1000;
const cache = new Map(); // allianceId -> { at, nations }

async function loadMembers(allianceId, { fresh = false } = {}) {
  const key = String(allianceId);
  const cached = cache.get(key);
  if (!fresh && cached && Date.now() - cached.at < CACHE_MS) return cached;
  const nations = await fetchAllianceProjectState(allianceId);
  const entry = { at: Date.now(), nations };
  cache.set(key, entry);
  return entry;
}

// Splits members into those who have the project and those who don't.
// Returns { have, missing, unknown, fieldKnown, at }. Lists are sorted biggest
// nation first, then by name.
async function checkProject(allianceId, projectKey, options = {}) {
  const { at, nations } = await loadMembers(allianceId, options);
  const field = projectField(projectKey);
  // If the game never reported this project's field, "nobody has it" would be a lie.
  const fieldKnown = nations.some((n) => typeof n[field] === "boolean");

  const have = [];
  const missing = [];
  let unknown = 0;
  for (const nation of nations) {
    const keys = builtKeys(nation);
    if (!keys) {
      unknown += 1;
      continue;
    }
    (keys.has(projectKey) ? have : missing).push(nation);
  }
  const bySize = (a, b) => (b.num_cities || 0) - (a.num_cities || 0) || String(a.nation_name).localeCompare(String(b.nation_name));
  have.sort(bySize);
  missing.sort(bySize);
  return { have, missing, unknown, fieldKnown, at, total: nations.length };
}

// Type-ahead suggestions for the project box (Discord shows at most 25).
function suggestProjects(typed) {
  const wanted = normalize(typed);
  const all = PROJECTS.map((p) => ({ project: p, forms: [p.name, p.key, ...(p.aliases || [])].map(normalize) }));
  const matches = wanted ? all.filter((e) => e.forms.some((f) => f.includes(wanted))) : all;
  return matches
    .map((e) => e.project)
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, 25)
    .map((p) => ({ name: p.name, value: p.name }));
}

module.exports = { checkProject, suggestProjects, projectByKey };
