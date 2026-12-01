// duration.js
//
// Turns text like "30s", "5m", "2 hours", "1d 12h" into seconds, and back
// into friendly text. Used by both the /autoclean slash command and the
// "?autoclean" prefix command, so they accept exactly the same input.

const MIN_SECONDS = 5; // anything shorter would hammer Discord's rate limits
const MAX_SECONDS = 30 * 86400; // 30 days

// A mistake the person made (as opposed to a bug): safe to show to them as-is.
class UserInputError extends Error {}

const UNITS = {
  s: 1, sec: 1, secs: 1, second: 1, seconds: 1,
  m: 60, min: 60, mins: 60, minute: 60, minutes: 60,
  h: 3600, hr: 3600, hrs: 3600, hour: 3600, hours: 3600,
  d: 86400, day: 86400, days: 86400
};

const EXAMPLES = "Examples: `30s`, `5m`, `2h`, `1d`, `1h30m`.";

function parseDuration(input) {
  const text = String(input ?? "").trim().toLowerCase().replace(/\band\b/g, " ");
  if (!text) throw new UserInputError(`Please give a time. ${EXAMPLES}`);

  let total = 0;
  let matched = false;
  const leftover = text.replace(/(\d+(?:\.\d+)?)\s*([a-z]+)/g, (whole, amount, unit) => {
    const factor = UNITS[unit];
    if (!factor) throw new UserInputError(`I don't understand the time unit "${unit}". Use seconds, minutes, hours or days. ${EXAMPLES}`);
    total += parseFloat(amount) * factor;
    matched = true;
    return " ";
  });
  if (!matched || leftover.replace(/[\s,]/g, "") !== "") {
    throw new UserInputError(`I couldn't read "${input}" as a time. Include a unit (s, m, h or d). ${EXAMPLES}`);
  }

  const seconds = Math.round(total);
  if (seconds < MIN_SECONDS) throw new UserInputError(`The shortest allowed time is ${MIN_SECONDS} seconds.`);
  if (seconds > MAX_SECONDS) throw new UserInputError("The longest allowed time is 30 days.");
  return seconds;
}

function formatDuration(totalSeconds) {
  let remaining = Math.max(0, Math.round(totalSeconds));
  const parts = [];
  for (const [label, size] of [["day", 86400], ["hour", 3600], ["minute", 60], ["second", 1]]) {
    const count = Math.floor(remaining / size);
    remaining -= count * size;
    if (count > 0) parts.push(`${count} ${label}${count === 1 ? "" : "s"}`);
  }
  return parts.length > 0 ? parts.join(" ") : "0 seconds";
}

module.exports = { parseDuration, formatDuration, UserInputError, MIN_SECONDS, MAX_SECONDS };
