// textOptions.js
//
// Turns what someone typed after "@Bot !command" into the same option values a
// slash command would receive. It reads each slash command's OWN option list
// (the one Discord shows in its menu), so every command - including ones added
// later - works in text form automatically, with the same names, types,
// required/optional rules, choices and limits.
//
// How people can write options:
//   @Bot !grand_audit Jinx                    in the order the slash menu lists them
//   @Bot !grand_audit nation:Jinx             by name (name:value or name=value)
//   @Bot !grand_audit "Some Nation" true      quotes keep words together
//   @Bot !cooldown_alerts setup channel:#chat enabled:yes   (commands with sub-commands: name it first)

// Discord's option type numbers.
const TYPE = { SUB: 1, GROUP: 2, STRING: 3, INTEGER: 4, BOOLEAN: 5, USER: 6, CHANNEL: 7, ROLE: 8, MENTIONABLE: 9, NUMBER: 10, ATTACHMENT: 11 };

const TYPE_NAME = {
  [TYPE.STRING]: "text",
  [TYPE.INTEGER]: "whole number",
  [TYPE.BOOLEAN]: "yes/no",
  [TYPE.USER]: "user",
  [TYPE.CHANNEL]: "channel",
  [TYPE.ROLE]: "role",
  [TYPE.MENTIONABLE]: "user or role",
  [TYPE.NUMBER]: "number",
  [TYPE.ATTACHMENT]: "file"
};

// A mistake in what the person typed. `leaf` is the (sub)command it was for,
// so the reply can show how to write it correctly.
//   extra.code: "missing" (required values not given - the bot offers a form),
//               "needs_sub" (a sub-command wasn't chosen - the bot offers a menu),
//               "attach" (a file must be attached), or undefined (just an error).
class UsageError extends Error {
  constructor(message, leaf, path, extra = {}) {
    super(message);
    this.leaf = leaf || null;
    this.path = path || [];
    this.code = extra.code || null;
    this.missing = extra.missing || [];
    this.partial = extra.partial || {}; // what was already typed, as text, to pre-fill a form
  }
}

function normalizeName(text) {
  return String(text || "").toLowerCase().replace(/-/g, "_");
}

function getJson(command) {
  const data = command.data;
  return typeof data.toJSON === "function" ? data.toJSON() : data;
}

// --- reading what was typed ------------------------------------------------------

const OPEN_QUOTES = new Set(['"', "\u201c", "\u201e"]);
const CLOSE_QUOTES = { '"': '"', "\u201c": "\u201d", "\u201e": "\u201c" };

// Splits on spaces, keeping "quoted phrases" (and name:"quoted value") together.
function tokenize(text) {
  const tokens = [];
  const s = String(text || "");
  let i = 0;
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i])) i += 1;
    if (i >= s.length) break;
    let token = "";
    while (i < s.length && !/\s/.test(s[i])) {
      const atStart = token === "" || /[:=]$/.test(token);
      if (atStart && OPEN_QUOTES.has(s[i])) {
        const closer = CLOSE_QUOTES[s[i]];
        const end = s.indexOf(closer, i + 1);
        if (end !== -1) {
          token += s.slice(i + 1, end);
          i = end + 1;
          continue;
        }
      }
      token += s[i];
      i += 1;
    }
    tokens.push(token);
  }
  return tokens;
}

// --- converting one typed value to the right kind ------------------------------------

const YES = new Set(["true", "yes", "y", "on", "1", "enable", "enabled"]);
const NO = new Set(["false", "no", "n", "off", "0", "disable", "disabled"]);

function matchChoice(option, raw) {
  const wanted = String(raw).trim().toLowerCase();
  const found = option.choices.find((c) => String(c.name).toLowerCase() === wanted || String(c.value).toLowerCase() === wanted);
  if (!found) {
    const list = option.choices.map((c) => `\`${c.name}\``).join(", ");
    return { ok: false, soft: true, error: `**${option.name}** must be one of: ${list}.` };
  }
  return { ok: true, value: found.value };
}

function checkRange(option, value) {
  if (option.min_value != null && value < option.min_value) return `**${option.name}** must be at least ${option.min_value}.`;
  if (option.max_value != null && value > option.max_value) return `**${option.name}** must be at most ${option.max_value}.`;
  return null;
}

function idFrom(raw, kind) {
  const text = String(raw).trim();
  const patterns = {
    user: [/^<@!?(\d+)>$/, /^(\d{15,22})$/],
    role: [/^<@&(\d+)>$/, /^(\d{15,22})$/],
    channel: [/^<#(\d+)>$/, /^(\d{15,22})$/]
  }[kind];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match) return match[1];
  }
  return null;
}

// Looks a person up by name among this server's members (used when no ID/mention was given).
async function findMemberByName(raw, env) {
  const name = String(raw).trim().replace(/^@/, "");
  if (!name || !env.guild.members.search) return null;
  try {
    const found = await env.guild.members.search({ query: name, limit: 10 });
    const list = [...found.values()];
    const lower = name.toLowerCase();
    const exact = list.filter((m) =>
      [m.user && m.user.username, m.displayName, m.nickname, m.user && m.user.globalName].some((n) => n && String(n).toLowerCase() === lower)
    );
    const pick = exact.length === 1 ? exact[0] : list.length === 1 ? list[0] : null;
    return pick ? { user: pick.user, member: pick } : null;
  } catch (error) {
    return null;
  }
}

async function findUser(raw, env) {
  const id = idFrom(raw, "user");
  if (!id) return findMemberByName(raw, env);
  try {
    const user = await env.client.users.fetch(id);
    let member = null;
    try { member = await env.guild.members.fetch(id); } catch (error) { /* not in this server */ }
    return { user, member };
  } catch (error) {
    return null;
  }
}

function findRole(raw, env) {
  const id = idFrom(raw, "role");
  let role = id ? env.guild.roles.cache.get(id) : null;
  if (!role) {
    const name = String(raw).trim().replace(/^@/, "").toLowerCase();
    role = env.guild.roles.cache.find((r) => r.name.toLowerCase().replace(/^@/, "") === name) || null;
  }
  return role || null;
}

function findChannel(raw, option, env) {
  const id = idFrom(raw, "channel");
  let channel = id ? env.guild.channels.cache.get(id) : null;
  if (!channel) {
    const name = String(raw).trim().replace(/^#/, "").toLowerCase();
    channel = env.guild.channels.cache.find((c) => String(c.name || "").toLowerCase() === name) || null;
  }
  if (channel && option.channel_types && option.channel_types.length > 0 && !option.channel_types.includes(channel.type)) return null;
  return channel || null;
}

// Returns { ok: true, value, extra } or { ok: false, error, soft? } (soft = "doesn't look like this type at all").
async function convertValue(option, raw, env) {
  switch (option.type) {
    case TYPE.STRING: {
      if (option.choices && option.choices.length > 0) return matchChoice(option, raw);
      return { ok: true, value: String(raw) };
    }
    case TYPE.INTEGER:
    case TYPE.NUMBER: {
      const cleaned = String(raw).trim().replace(/[,_]/g, "");
      const pattern = option.type === TYPE.INTEGER ? /^-?\d+$/ : /^-?\d+(\.\d+)?$/;
      if (!pattern.test(cleaned)) {
        return { ok: false, soft: true, error: `**${option.name}** must be a ${option.type === TYPE.INTEGER ? "whole number" : "number"}, but I got "${raw}".` };
      }
      const value = Number(cleaned);
      const rangeError = checkRange(option, value);
      if (rangeError) return { ok: false, error: rangeError };
      if (option.choices && option.choices.length > 0) return matchChoice(option, raw);
      return { ok: true, value };
    }
    case TYPE.BOOLEAN: {
      const word = String(raw).trim().toLowerCase();
      if (YES.has(word)) return { ok: true, value: true };
      if (NO.has(word)) return { ok: true, value: false };
      return { ok: false, soft: true, error: `**${option.name}** must be yes or no, but I got "${raw}".` };
    }
    case TYPE.USER: {
      const found = await findUser(raw, env);
      return found ? { ok: true, value: found.user, extra: { member: found.member } } : { ok: false, error: `I couldn't find the user for **${option.name}**. Mention them like @name.` };
    }
    case TYPE.ROLE: {
      const role = findRole(raw, env);
      return role ? { ok: true, value: role } : { ok: false, error: `I couldn't find the role for **${option.name}**. Mention it like @role.` };
    }
    case TYPE.CHANNEL: {
      const channel = findChannel(raw, option, env);
      return channel ? { ok: true, value: channel } : { ok: false, error: `I couldn't find a suitable channel for **${option.name}**. Mention it like #channel.` };
    }
    case TYPE.MENTIONABLE: {
      const asUser = await findUser(raw, env);
      if (asUser) return { ok: true, value: asUser.user, extra: { member: asUser.member } };
      const role = findRole(raw, env);
      if (role) return { ok: true, value: role };
      return { ok: false, error: `I couldn't find the user or role for **${option.name}**.` };
    }
    default:
      return { ok: false, error: `**${option.name}** can't be given in a text command.` };
  }
}

function validateString(option, value) {
  if (option.min_length != null && value.length < option.min_length) return `**${option.name}** must be at least ${option.min_length} characters.`;
  if (option.max_length != null && value.length > option.max_length) return `**${option.name}** must be at most ${option.max_length} characters.`;
  return null;
}

// --- working out which (sub)command and its options -------------------------------------

// Returns { leaf, group, sub, rest } where leaf is the node whose options apply.
function resolveLeaf(json, tokens) {
  const top = json.options || [];
  const hasSubs = top.some((o) => o.type === TYPE.SUB || o.type === TYPE.GROUP);
  if (!hasSubs) return { leaf: json, group: null, sub: null, rest: tokens, path: [] };

  const names = (list) => list.filter((o) => o.type === TYPE.SUB || o.type === TYPE.GROUP).map((o) => `\`${o.name}\``).join(", ");
  const first = tokens[0];
  if (!first) throw new UsageError(`Which part? Choose one of: ${names(top)}.`, json, [], { code: "needs_sub" });
  const node = top.find((o) => (o.type === TYPE.SUB || o.type === TYPE.GROUP) && normalizeName(o.name) === normalizeName(first));
  if (!node) throw new UsageError(`I don't know "${first}" here. Choose one of: ${names(top)}.`, json, []);

  if (node.type === TYPE.SUB) return { leaf: node, group: null, sub: node.name, rest: tokens.slice(1), path: [node.name] };

  const second = tokens[1];
  const inner = node.options || [];
  if (!second) throw new UsageError(`Which part of **${node.name}**? Choose one of: ${names(inner)}.`, node, [node.name], { code: "needs_sub" });
  const subNode = inner.find((o) => normalizeName(o.name) === normalizeName(second));
  if (!subNode) throw new UsageError(`I don't know "${second}" under **${node.name}**. Choose one of: ${names(inner)}.`, node, [node.name]);
  return { leaf: subNode, group: node.name, sub: subNode.name, rest: tokens.slice(2), path: [node.name, subNode.name] };
}

// Reads the words after the command name. Returns the option values + which sub-command was chosen.
// env: { guild, client, message }
async function parseOptions(json, tokens, env) {
  const { leaf, group, sub, rest, path } = resolveLeaf(json, tokens);
  const defs = (leaf.options || []).filter((o) => o.type >= TYPE.STRING);
  const byName = new Map(defs.map((o) => [normalizeName(o.name), o]));
  const fail = (message) => new UsageError(message, leaf, path);

  // 1) pick out name:value pieces
  const named = new Map();
  const positional = [];
  for (let i = 0; i < rest.length; i += 1) {
    const match = /^([A-Za-z_][A-Za-z0-9_-]*)[:=]([\s\S]*)$/.exec(rest[i]);
    const key = match ? normalizeName(match[1]) : null;
    if (match && byName.has(key)) {
      let value = match[2];
      if (value === "" && i + 1 < rest.length) {
        i += 1;
        value = rest[i];
      }
      if (value === "") throw fail(`Give a value for **${byName.get(key).name}**.`);
      named.set(key, value);
    } else {
      positional.push(rest[i]);
    }
  }

  // 2) the rest fill the remaining options in the order the slash menu lists them
  const values = new Map(); // option name -> { type, value, extra }
  const free = defs.filter((o) => !named.has(normalizeName(o.name)) && o.type !== TYPE.ATTACHMENT);
  let nextFree = 0;
  let lastString = null; // the last text option filled by position (it can take extra words)
  for (const token of positional) {
    const option = free[nextFree];
    if (!option) {
      if (lastString) {
        const entry = values.get(lastString.name);
        entry.value = `${entry.value} ${token}`;
        entry.raw = entry.value;
        continue;
      }
      throw fail(`Too many values - I didn't know what to do with "${token}".`);
    }
    const result = await convertValue(option, token, env);
    if (!result.ok) {
      // A word that isn't a number / yes-no at all (e.g. the second word of a nation
      // name) belongs to the text before it. Out-of-range numbers are real errors.
      if (result.soft && lastString) {
        const entry = values.get(lastString.name);
        entry.value = `${entry.value} ${token}`;
        entry.raw = entry.value;
        continue;
      }
      throw fail(result.error);
    }
    values.set(option.name, { type: option.type, value: result.value, extra: result.extra, raw: token });
    nextFree += 1;
    if (option.type === TYPE.STRING && !(option.choices && option.choices.length)) lastString = option;
    else lastString = null;
  }

  // 3) the ones given by name
  for (const [key, raw] of named) {
    const option = byName.get(key);
    const result = await convertValue(option, raw, env);
    if (!result.ok) throw fail(result.error);
    values.set(option.name, { type: option.type, value: result.value, extra: result.extra, raw });
  }

  // 4) a file attached to the message
  for (const option of defs.filter((o) => o.type === TYPE.ATTACHMENT)) {
    const file = env.message.attachments && env.message.attachments.first ? env.message.attachments.first() : null;
    if (file) values.set(option.name, { type: TYPE.ATTACHMENT, value: file });
  }

  // 5) text limits, then required options
  const missing = [];
  for (const option of defs) {
    const entry = values.get(option.name);
    if (entry && option.type === TYPE.STRING) {
      const lengthError = validateString(option, entry.value);
      if (lengthError) throw fail(lengthError);
    }
    if (!entry && option.required) {
      if (option.type === TYPE.ATTACHMENT) {
        throw new UsageError(`Attach the file to your message (**${option.name}**).`, leaf, path, { code: "attach" });
      }
      missing.push(option.name);
    }
  }
  if (missing.length > 0) {
    const partial = {};
    for (const [name, entry] of values) {
      if (entry.type !== TYPE.ATTACHMENT) partial[name] = entry.raw != null ? String(entry.raw) : String(entry.value);
    }
    throw new UsageError(
      `Missing ${missing.map((n) => `**${n}**`).join(", ")}.`,
      leaf, path, { code: "missing", missing, partial }
    );
  }

  return { values, group, sub, leaf, path };
}

// --- showing how to write a command -------------------------------------------------

// Every runnable (sub)command under a node, with its full path: [{ path, leaf }].
function listLeaves(node, base = []) {
  const found = [];
  for (const child of node.options || []) {
    if (child.type === TYPE.SUB) found.push({ path: [...base, child.name], leaf: child });
    else if (child.type === TYPE.GROUP) found.push(...listLeaves(child, [...base, child.name]));
  }
  return found;
}

// The options a person fills in for a (sub)command, in order (files can't go in a form).
function fieldDefs(leaf) {
  return (leaf.options || []).filter((o) => o.type >= TYPE.STRING && o.type !== TYPE.ATTACHMENT);
}

function usageLine(json, leaf, path, botName) {
  const defs = (leaf.options || []).filter((o) => o.type >= TYPE.STRING);
  const pieces = defs.map((o) => (o.required ? `<${o.name}>` : `[${o.name}]`));
  return `@${botName} !${[json.name, ...path].join(" ")}${pieces.length ? ` ${pieces.join(" ")}` : ""}`;
}

function optionLines(leaf) {
  return (leaf.options || [])
    .filter((o) => o.type >= TYPE.STRING)
    .map((o) => {
      let extra = "";
      if (o.choices && o.choices.length) extra = ` Choices: ${o.choices.map((c) => `\`${c.name}\``).join(", ")}.`;
      return `• **${o.name}** (${TYPE_NAME[o.type] || "value"}, ${o.required ? "required" : "optional"}) — ${o.description || ""}${extra}`;
    });
}

module.exports = { TYPE, TYPE_NAME, UsageError, tokenize, parseOptions, getJson, normalizeName, usageLine, optionLines, resolveLeaf, listLeaves, fieldDefs };
