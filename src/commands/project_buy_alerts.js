const { SlashCommandBuilder, EmbedBuilder, ChannelType } = require("discord.js");
const { getMemberTier, meetsTier } = require("../permissions");
const { ensureConfig, resolveTarget } = require("../audit/projectBuyAlerts");
const { refreshProjectBuyWatcher, getProjectBuyStatus } = require("../audit/projectBuyWatcher");
const { getSettings, saveSettings } = require("../db");

function onOff(value) {
  return value ? "🟢 ON" : "🔴 OFF";
}

function settingsLines(settings) {
  const config = ensureConfig(settings);
  const target = resolveTarget(settings);
  const note = (own, fallback) => (own ? "" : fallback ? " *(from cooldown alerts)*" : "");
  return (
    `**Alerts (master switch):** ${onOff(config.enabled)}\n` +
    `**New projects:** ${onOff(config.projectEnabled)}\n` +
    `**New cities:** ${onOff(config.cityEnabled)}\n` +
    `**Alert channel:** ${target.channelId ? `<#${target.channelId}>` : "Not set"}${note(config.channelId, target.channelId)}\n` +
    `**Role to ping:** ${target.roleId ? `<@&${target.roleId}>` : "None"}${note(config.roleId, target.roleId)}`
  );
}

function problems(settings) {
  const config = ensureConfig(settings);
  const list = [];
  if (!config.enabled) list.push("the alerts are OFF");
  else if (!config.projectEnabled && !config.cityEnabled) list.push("both project and city alerts are OFF");
  if (!settings.alliance?.id) list.push("no alliance is set (use `/set_alliance`)");
  if (!resolveTarget(settings).channelId) list.push("no channel is set");
  return list.length > 0 ? `⚠️ Alerts won't be sent yet: ${list.join(", ")}.` : "";
}

function ago(ms) {
  if (!ms) return "never";
  const seconds = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (seconds < 90) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  return minutes < 90 ? `${minutes}m ago` : `${Math.round(minutes / 60)}h ago`;
}

module.exports = {
  minTier: "government",
  data: new SlashCommandBuilder()
    .setName("project_buy_alerts")
    .setDescription("Get an instant alert whenever any alliance member builds a new project or city.")
    .addSubcommand((sub) =>
      sub
        .setName("setup")
        .setDescription("Turn the alerts on or off and choose where they go.")
        .addBooleanOption((opt) => opt.setName("enabled").setDescription("Master switch: turn all these alerts on or off"))
        .addBooleanOption((opt) => opt.setName("project_alerts").setDescription("Alert when a member builds a project"))
        .addBooleanOption((opt) => opt.setName("city_alerts").setDescription("Alert when a member builds a city"))
        .addChannelOption((opt) =>
          opt.setName("channel").setDescription("Where to post (default: the cooldown alerts channel)").addChannelTypes(ChannelType.GuildText)
        )
        .addRoleOption((opt) => opt.setName("role").setDescription("Role to ping (default: the cooldown alerts role)"))
        .addBooleanOption((opt) => opt.setName("no_ping").setDescription("Post without pinging any role"))
    )
    .addSubcommand((sub) => sub.setName("status").setDescription("Show the settings and whether the live connection is working.")),

  async execute(interaction, settings) {
    await interaction.deferReply();
    const sub = interaction.options.getSubcommand();
    const live = getSettings(interaction.guildId);

    if (sub === "setup") {
      if (!meetsTier(getMemberTier(interaction.member, settings), "administrator")) {
        await interaction.editReply("🚫 Only administrators can change the alert settings.");
        return;
      }
      const config = ensureConfig(live);
      const enabled = interaction.options.getBoolean("enabled");
      const channel = interaction.options.getChannel("channel");
      const role = interaction.options.getRole("role");
      const noPing = interaction.options.getBoolean("no_ping");

      const project = interaction.options.getBoolean("project_alerts");
      const city = interaction.options.getBoolean("city_alerts");
      if (enabled !== null) config.enabled = enabled;
      if (project !== null) config.projectEnabled = project;
      if (city !== null) config.cityEnabled = city;
      if (channel) config.channelId = channel.id;
      if (role) {
        config.roleId = role.id;
        config.noPing = false;
      }
      if (noPing === true) {
        config.roleId = null;
        config.noPing = true;
      } else if (noPing === false && !role) {
        config.noPing = false;
      }
      saveSettings(interaction.guildId, live);
      refreshProjectBuyWatcher(); // start/stop right now instead of waiting up to a minute

      const warning = problems(live);
      await interaction.editReply({
        embeds: [
          new EmbedBuilder()
            .setTitle("Project & City Alerts Updated")
            .setColor(config.enabled ? 0x2ecc71 : 0xe74c3c)
            .setDescription(
              `${settingsLines(live)}\n\nWhen any member builds a project or city, the bot posts within a few seconds.` +
                (config.noPing ? "\n\nℹ️ No role will be pinged for these alerts." : "") +
                (warning ? `\n\n${warning}` : "")
            )
        ]
      });
      return;
    }

    const info = getProjectBuyStatus(interaction.guildId);
    const connection = info.live
      ? "🟢 Live feed connected"
      : `🟠 Live feed not connected (${info.state}) — the 3-minute backup check is covering`;
    const lines = [
      settingsLines(live),
      "",
      connection,
      `**Members tracked:** ${info.tracking}`,
      `**Last full check:** ${info.syncedAt ? `<t:${Math.floor(new Date(info.syncedAt).getTime() / 1000)}:R>` : "not yet"}`,
      `**Live events seen (game-wide):** ${info.eventsSeen} · last ${ago(info.lastEventAt)}`,
      `**Alerts sent since restart:** ${info.alertsSent}`
    ];
    if (info.lastError) lines.push(`**Last problem:** ${String(info.lastError).slice(0, 300)}`);
    const warning = problems(live);
    if (warning) lines.push("", warning);

    await interaction.editReply({
      embeds: [new EmbedBuilder().setTitle("🏗️ Project & City Alerts").setColor(0x3498db).setDescription(lines.join("\n"))]
    });
  }
};
