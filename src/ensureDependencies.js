// ensureDependencies.js
//
// Runs first thing at startup. If any package listed in package.json isn't
// installed yet (e.g. after an update added a new one), it runs `npm install`
// automatically, so you never have to do it by hand.
//
// It never stops the bot from starting because of a failed install by itself:
// index.js only exits if discord.js (the one package the bot can't run
// without) is still missing afterwards.

const fs = require("fs");
const path = require("path");
const { execSync } = require("child_process");

const ROOT = path.join(__dirname, "..");

function isInstalled(name) {
  try {
    require.resolve(`${name}/package.json`, { paths: [ROOT] });
    return true;
  } catch (error) {
    // Some packages don't expose package.json; fall back to the folder itself.
    return fs.existsSync(path.join(ROOT, "node_modules", name));
  }
}

function missingDependencies() {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  return Object.keys(pkg.dependencies || {}).filter((name) => !isInstalled(name));
}

function ensureDependencies() {
  let missing;
  try {
    missing = missingDependencies();
  } catch (error) {
    console.warn("[deps] Couldn't check installed packages:", error.message);
    return;
  }
  if (missing.length === 0) return;

  console.log(`[deps] Missing packages: ${missing.join(", ")} - running npm install...`);
  try {
    execSync("npm install --omit=dev --no-audit --no-fund", { cwd: ROOT, stdio: "inherit" });
  } catch (error) {
    console.error("[deps] ❌ npm install failed:", error.message);
    return;
  }

  const stillMissing = missingDependencies();
  if (stillMissing.length > 0) console.error(`[deps] ⚠️ Still missing after install: ${stillMissing.join(", ")}`);
  else console.log("[deps] ✅ All packages installed.");
}

module.exports = { ensureDependencies };
