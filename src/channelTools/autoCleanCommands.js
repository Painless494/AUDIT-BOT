// autoCleanCommands.js
//
// The command logic for Auto-Clean, shared by BOTH the slash command
// (/autoclean ...) and the prefix command (?autoclean ...), so they always
// behave identically. Each function returns a list of "reply specs"
// ({ title, description, color }) that the two front ends turn into embeds.
//
// Who may use it is decided by the front ends (administrators only).

const { PermissionFlagsBits } = require("discord.js");
const engine = require("./autoClean");
const { parseDuration, formatDuration, UserInputError, MIN_SECONDS, MAX_SECONDS } = require("./duration");

const GREEN = 0x2ecc71;
const RED = 0xe74c3c;
const BLUE = 0x3498db;
const ORANGE = 0xe67e22;
const MAX_EXEMPTIONS = 25;
const LIST_CHUNK_CHARS = 3500;

function fail(description) {
  return [{ title: "❌ Can't do that", description, color: RED }];
}

// --- checking the channel and the bot's permissions ---------------------------

function requireSupportedChannel(guild, channel) {
  if (!channel) throw new UserInputError("I couldn't find that channel. Mention it like #bot-commands.");
  if (channel.guildId !== guild.id) throw new UserInputError("That channel isn't in this server.");
  const textBased = channel.isTextBased && channel.isTextBased();
  const thread = channel.isThread && channel.isThread();
  if (!textBased || thread) {
    throw new UserInputError("Auto-Clean works in normal text channels (including announcement and voice-chat channels), not threads.");
  }
}

function inspectPermissions(channel) {
  const me = channel.guild && channel.guild.members && channel.guild.members.me;
  const perms = me && channel.permissionsFor ? channel.permissionsFor(me) : null;
  if (!perms) return { known: false, canView: true, canReadHistory: true, canManage: true };
  return {
    known: true,
    canView: perms.has(PermissionFlagsBits.ViewChannel),
    canReadHistory: perms.has(PermissionFlagsBits.ReadMessageHistory),
    canManage: perms.has(PermissionFlagsBits.ManageMessages)
  };
}

function permissionWarnings(perms) {
  const warnings = [];
  if (!perms.canManage) {
    warnings.push("⚠️ I don't have **Manage Messages** here, so I can only delete **my own** messages. Give me that permission to clean up everyone's.");
  }
  if (!perms.canReadHistory) {
    warnings.push("⚠️ I don't have **Read Message History** here, so I can't catch up on messages posted while I'm offline.");
  }
  return warnings;
}

// --- text helpers ---------------------------------------------------------------

function yesNo(value) {
  return value ? "✅ Yes" : "❌ No";
}

function mentionList(ids, mention) {
  return ids.length > 0 ? ids.map(mention).join(", ") : "None";
}

function describe(channelId, cfg, status) {
  const lines = [
    `**Channel:** <#${channelId}>`,
    `**Status:** ${cfg.enabled ? "🟢 Enabled" : "🔴 Disabled"}`,
    `**Delete after:** ${formatDuration(cfg.delaySeconds)}`,
    `**Keep pinned messages:** ${yesNo(cfg.ignorePinned)}`,
    `**Exempt users:** ${mentionList(cfg.exemptUsers, (id) => `<@${id}>`)}`,
    `**Exempt roles:** ${mentionList(cfg.exemptRoles, (id) => `<@&${id}>`)}`
  ];
  if (cfg.enabled) {
    lines.push(`**Waiting to be deleted:** ${status.pending} message${status.pending === 1 ? "" : "s"}`);
    if (status.nextDueMs) lines.push(`**Next deletion:** <t:${Math.floor(status.nextDueMs / 1000)}:R>`);
    if (status.retrying > 0) lines.push(`**Retrying:** ${status.retrying} message${status.retrying === 1 ? "" : "s"}`);
    lines.push(`**Counting messages since:** <t:${Math.floor(cfg.activeSinceMs / 1000)}:f>`);
  }
  if (cfg.lastError) {
    lines.push(`**Last problem:** ${cfg.lastError.message} (<t:${Math.floor(cfg.lastError.at / 1000)}:R>)`);
  }
  return lines;
}

// --- the commands ---------------------------------------------------------------

// Turns Auto-Clean on for a channel (or re-enables it), optionally changing the time / pinned rule.
function enable(ctx, { channel, duration, ignorePinned }) {
  requireSupportedChannel(ctx.guild, channel);
  const existing = engine.getChannelConfig(ctx.guild.id, channel.id);
  const seconds = duration != null && duration !== "" ? parseDuration(duration) : null;
  if (!existing && seconds == null) {
    throw new UserInputError(`Tell me how long to wait before deleting messages. ${`Examples: \`30s\`, \`5m\`, \`2h\`, \`1d\`.`}`);
  }

  const perms = inspectPermissions(channel);
  if (!perms.canView) throw new UserInputError(`I can't see <#${channel.id}>. Give me **View Channel** there first.`);

  const unchanged =
    existing && existing.enabled &&
    (seconds == null || seconds === existing.delaySeconds) &&
    (ignorePinned == null || ignorePinned === existing.ignorePinned);
  if (unchanged) {
    return [{ title: "ℹ️ Already enabled", description: `<#${channel.id}> already deletes messages after **${formatDuration(existing.delaySeconds)}**. Use \`modify\` to change it.`, color: BLUE }];
  }

  const wasEnabled = !!(existing && existing.enabled);
  const { cfg } = engine.setChannel(
    ctx.guild.id,
    channel.id,
    { enabled: true, delaySeconds: seconds != null ? seconds : existing.delaySeconds, ignorePinned },
    ctx.userId
  );

  const lines = [
    `Messages in <#${channel.id}> will be deleted **${formatDuration(cfg.delaySeconds)}** after they are posted, each on its own timer.`,
    cfg.ignorePinned ? "📌 Pinned messages are kept." : "📌 Pinned messages will be deleted too.",
    wasEnabled ? "" : "Only messages posted **from now on** are affected; older messages are left alone.",
    ...permissionWarnings(perms)
  ].filter(Boolean);
  return [{ title: wasEnabled ? "🧹 Auto-Clean updated" : "🧹 Auto-Clean enabled", description: lines.join("\n\n"), color: GREEN }];
}

// Changes the time and/or pinned rule of a channel that is already set up.
function modify(ctx, { channel, duration, ignorePinned }) {
  requireSupportedChannel(ctx.guild, channel);
  const existing = engine.getChannelConfig(ctx.guild.id, channel.id);
  if (!existing) throw new UserInputError(`<#${channel.id}> doesn't use Auto-Clean yet. Use \`enable\` first.`);
  const seconds = duration != null && duration !== "" ? parseDuration(duration) : null;
  if (seconds == null && ignorePinned == null) throw new UserInputError("Tell me what to change: a new time, or the pinned-message rule.");

  const { cfg, overdueNow } = engine.setChannel(ctx.guild.id, channel.id, { delaySeconds: seconds, ignorePinned }, ctx.userId);
  const lines = [
    `**Delete after:** ${formatDuration(cfg.delaySeconds)}`,
    `**Keep pinned messages:** ${yesNo(cfg.ignorePinned)}`
  ];
  if (!cfg.enabled) lines.push("\n⚠️ Auto-Clean is currently **disabled** here. Use `enable` to switch it back on.");
  else if (seconds != null) {
    lines.push("\nMessages already waiting now follow the new time (each still counted from when it was posted).");
    if (overdueNow > 0) lines.push(`🗑️ ${overdueNow} message${overdueNow === 1 ? " is" : "s are"} already older than that and will be deleted right away.`);
  }
  return [{ title: "🧹 Auto-Clean updated", description: lines.join("\n"), color: GREEN }];
}

function disable(ctx, { channel }) {
  requireSupportedChannel(ctx.guild, channel);
  const result = engine.disableChannel(ctx.guild.id, channel.id, ctx.userId);
  if (!result) throw new UserInputError(`<#${channel.id}> doesn't use Auto-Clean.`);
  return [{
    title: "🔴 Auto-Clean disabled",
    description: `Messages in <#${channel.id}> are no longer deleted. Your settings are kept, so \`enable\` switches it back on.\n${result.dropped > 0 ? `\n${result.dropped} message${result.dropped === 1 ? "" : "s"} that were waiting will now stay.` : ""}`,
    color: ORANGE
  }];
}

function remove(ctx, { channel }) {
  requireSupportedChannel(ctx.guild, channel);
  const result = engine.removeChannel(ctx.guild.id, channel.id);
  if (!result) throw new UserInputError(`<#${channel.id}> doesn't use Auto-Clean.`);
  return [{ title: "🗑️ Auto-Clean removed", description: `All Auto-Clean settings for <#${channel.id}> were deleted.`, color: ORANGE }];
}

function view(ctx, { channel }) {
  requireSupportedChannel(ctx.guild, channel);
  const cfg = engine.getChannelConfig(ctx.guild.id, channel.id);
  if (!cfg) {
    return [{ title: "🧹 Auto-Clean", description: `<#${channel.id}> doesn't use Auto-Clean.\nSet it up with \`enable\`.`, color: BLUE }];
  }
  const lines = describe(channel.id, cfg, engine.getChannelStatus(ctx.guild.id, channel.id));
  const warnings = permissionWarnings(inspectPermissions(channel));
  return [{ title: "🧹 Auto-Clean Settings", description: [...lines, ...(warnings.length ? ["", ...warnings] : [])].join("\n"), color: cfg.enabled ? GREEN : ORANGE }];
}

function list(ctx) {
  const entries = engine.listChannelConfigs(ctx.guild.id);
  if (entries.length === 0) {
    return [{ title: "🧹 Auto-Clean Channels", description: "No channels use Auto-Clean yet.\nSet one up with `enable`.", color: BLUE }];
  }
  entries.sort(([a], [b]) => {
    const nameA = (ctx.guild.channels.cache.get(a) || {}).name || a;
    const nameB = (ctx.guild.channels.cache.get(b) || {}).name || b;
    return String(nameA).localeCompare(String(nameB));
  });

  const rows = entries.map(([channelId, cfg]) => {
    const status = engine.getChannelStatus(ctx.guild.id, channelId);
    const bits = [
      `**${formatDuration(cfg.delaySeconds)}**`,
      cfg.enabled ? `${status.pending} waiting` : "disabled",
      cfg.ignorePinned ? "📌 keeps pins" : "📌 deletes pins"
    ];
    if (cfg.exemptUsers.length) bits.push(`👤 ${cfg.exemptUsers.length}`);
    if (cfg.exemptRoles.length) bits.push(`🎭 ${cfg.exemptRoles.length}`);
    if (cfg.lastError) bits.push("⚠️ problem");
    return `${cfg.enabled ? "🟢" : "🔴"} <#${channelId}> — ${bits.join(" · ")}`;
  });

  const pages = [];
  let current = "";
  for (const row of rows) {
    if (current && current.length + row.length + 1 > LIST_CHUNK_CHARS) {
      pages.push(current);
      current = "";
    }
    current += `${current ? "\n" : ""}${row}`;
  }
  pages.push(current);
  return pages.map((description, i) => ({
    title: i === 0 ? `🧹 Auto-Clean Channels (${entries.length})` : "🧹 Auto-Clean Channels (continued)",
    description: i === 0 ? `${description}\n\n🟢 on · 🔴 off · 👤 exempt users · 🎭 exempt roles` : description,
    color: BLUE
  }));
}

// type: "user" | "role"; target: { id, label } already validated by the front end
function exempt(ctx, { channel, type, target, add }) {
  requireSupportedChannel(ctx.guild, channel);
  const cfg = engine.getChannelConfig(ctx.guild.id, channel.id);
  if (!cfg) throw new UserInputError(`<#${channel.id}> doesn't use Auto-Clean. Use \`enable\` first.`);
  if (type === "role" && target.id === ctx.guild.id) {
    throw new UserInputError("`@everyone` can't be exempted - that would switch Auto-Clean off for everybody. Use `disable` instead.");
  }
  const list = type === "user" ? cfg.exemptUsers : cfg.exemptRoles;
  if (add && !list.includes(target.id) && list.length >= MAX_EXEMPTIONS) {
    throw new UserInputError(`A channel can have at most ${MAX_EXEMPTIONS} exempt ${type}s.`);
  }
  const result = engine.changeExemption(ctx.guild.id, channel.id, type, target.id, add, ctx.userId);
  const mention = type === "user" ? `<@${target.id}>` : `<@&${target.id}>`;
  if (!result.changed) {
    return [{ title: "ℹ️ No change", description: add ? `${mention} is already exempt in <#${channel.id}>.` : `${mention} wasn't exempt in <#${channel.id}>.`, color: BLUE }];
  }
  return [{
    title: add ? "🛡️ Exemption added" : "🛡️ Exemption removed",
    description: add
      ? `${mention} is now exempt from Auto-Clean in <#${channel.id}>.\nThis applies to messages ${type === "user" ? "they post" : "members with that role post"} **from now on**.`
      : `${mention} is no longer exempt in <#${channel.id}>. Messages they post from now on will be deleted.`,
    color: GREEN
  }];
}

const ACTIONS = { enable, modify, disable, remove, view, list, exempt };

// Runs an action; mistakes by the person come back as a ❌ reply, real bugs are thrown.
function run(ctx, action, args) {
  try {
    return ACTIONS[action](ctx, args || {});
  } catch (error) {
    if (error instanceof UserInputError) return fail(error.message);
    throw error;
  }
}

function helpSpec(prefix) {
  return [{
    title: "🧹 Auto-Clean — help",
    color: BLUE,
    description:
      `Automatically delete messages in a channel a set time after they're posted. Each message has its own countdown.\n` +
      `Administrators only. Works with \`/autoclean\` and \`${prefix}autoclean\`.\n\n` +
      `**Set up**\n` +
      `\`${prefix}autoclean enable #channel 5m\` — start (time: \`30s\` \`5m\` \`2h\` \`1d\` \`1h30m\`; ${MIN_SECONDS}s to 30 days)\n` +
      `\`${prefix}autoclean modify #channel 10m\` — change the time\n` +
      `\`${prefix}autoclean modify #channel delete-pins\` — also delete pinned messages (\`keep-pins\` to protect them again)\n` +
      `\`${prefix}autoclean disable #channel\` — pause (keeps settings)\n` +
      `\`${prefix}autoclean remove #channel\` — delete the settings\n\n` +
      `**Exemptions**\n` +
      `\`${prefix}autoclean exempt user #channel @person\` · add \`remove\` at the end to undo\n` +
      `\`${prefix}autoclean exempt role #channel @role\` · add \`remove\` at the end to undo\n\n` +
      `**See what's set**\n` +
      `\`${prefix}autoclean list\` — every channel using Auto-Clean\n` +
      `\`${prefix}autoclean view #channel\` — one channel's details\n\n` +
      `📌 Pinned messages are kept by default. Only messages posted after you enable it are affected.`
  }];
}

module.exports = { run, helpSpec, inspectPermissions, UserInputError, MIN_SECONDS, MAX_SECONDS };
