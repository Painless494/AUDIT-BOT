const { SlashCommandBuilder, EmbedBuilder, ChannelType } = require("discord.js");
const autoCleanCommands = require("../channelTools/autoCleanCommands");

// /autoclean — automatically delete messages in a channel after a set time.
// The logic lives in channelTools/autoCleanCommands.js and is shared with the
// "?autoclean" prefix command (see prefixCommands.js).

const CHANNEL_TYPES = [ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildVoice];
const DURATION_HELP = "How long after posting, e.g. 30s, 5m, 2h, 1d, 1h30m (5 seconds to 30 days)";

function channelOption(opt, description = "The channel") {
  return opt.setName("channel").setDescription(description).addChannelTypes(...CHANNEL_TYPES).setRequired(true);
}

const MAX_EMBED_CHARS_PER_MESSAGE = 5500;

module.exports = {
  minTier: "administrator",
  data: new SlashCommandBuilder()
    .setName("autoclean")
    .setDescription("Automatically delete messages in a channel after a set time.")
    .addSubcommand((sub) =>
      sub
        .setName("enable")
        .setDescription("Turn on Auto-Clean for a channel.")
        .addChannelOption((opt) => channelOption(opt))
        .addStringOption((opt) => opt.setName("duration").setDescription(DURATION_HELP))
        .addBooleanOption((opt) => opt.setName("keep_pinned").setDescription("Keep pinned messages (default: yes)"))
    )
    .addSubcommand((sub) =>
      sub
        .setName("modify")
        .setDescription("Change the time or pinned-message rule for a channel.")
        .addChannelOption((opt) => channelOption(opt))
        .addStringOption((opt) => opt.setName("duration").setDescription(DURATION_HELP))
        .addBooleanOption((opt) => opt.setName("keep_pinned").setDescription("Keep pinned messages"))
    )
    .addSubcommand((sub) =>
      sub.setName("disable").setDescription("Pause Auto-Clean for a channel (keeps its settings).").addChannelOption((opt) => channelOption(opt))
    )
    .addSubcommand((sub) =>
      sub.setName("remove").setDescription("Delete a channel's Auto-Clean settings.").addChannelOption((opt) => channelOption(opt))
    )
    .addSubcommand((sub) =>
      sub.setName("view").setDescription("Show one channel's Auto-Clean settings.").addChannelOption((opt) => channelOption(opt))
    )
    .addSubcommand((sub) => sub.setName("list").setDescription("List every channel that uses Auto-Clean."))
    .addSubcommand((sub) =>
      sub
        .setName("exempt_user")
        .setDescription("Never delete a person's messages in a channel.")
        .addChannelOption((opt) => channelOption(opt))
        .addUserOption((opt) => opt.setName("user").setDescription("The person").setRequired(true))
        .addBooleanOption((opt) => opt.setName("remove").setDescription("Remove the exemption instead of adding it"))
    )
    .addSubcommand((sub) =>
      sub
        .setName("exempt_role")
        .setDescription("Never delete messages from members with a role in a channel.")
        .addChannelOption((opt) => channelOption(opt))
        .addRoleOption((opt) => opt.setName("role").setDescription("The role").setRequired(true))
        .addBooleanOption((opt) => opt.setName("remove").setDescription("Remove the exemption instead of adding it"))
    ),

  async execute(interaction) {
    await interaction.deferReply();
    const sub = interaction.options.getSubcommand();
    const ctx = { guild: interaction.guild, userId: interaction.user.id };
    const channel = sub === "list" ? null : interaction.options.getChannel("channel");

    let specs;
    if (sub === "enable" || sub === "modify") {
      specs = autoCleanCommands.run(ctx, sub, {
        channel,
        duration: interaction.options.getString("duration"),
        ignorePinned: interaction.options.getBoolean("keep_pinned")
      });
    } else if (sub === "exempt_user") {
      const user = interaction.options.getUser("user");
      specs = autoCleanCommands.run(ctx, "exempt", {
        channel,
        type: "user",
        target: { id: user.id },
        add: interaction.options.getBoolean("remove") !== true
      });
    } else if (sub === "exempt_role") {
      const role = interaction.options.getRole("role");
      specs = autoCleanCommands.run(ctx, "exempt", {
        channel,
        type: "role",
        target: { id: role.id },
        add: interaction.options.getBoolean("remove") !== true
      });
    } else {
      specs = autoCleanCommands.run(ctx, sub, { channel });
    }

    // Keep each Discord message under its total embed size limit.
    const groups = [];
    let group = [];
    let size = 0;
    for (const spec of specs) {
      const length = spec.title.length + spec.description.length;
      if (group.length > 0 && size + length > MAX_EMBED_CHARS_PER_MESSAGE) {
        groups.push(group);
        group = [];
        size = 0;
      }
      group.push(new EmbedBuilder().setTitle(spec.title).setDescription(spec.description).setColor(spec.color));
      size += length;
    }
    if (group.length > 0) groups.push(group);

    await interaction.editReply({ embeds: groups[0], allowedMentions: { parse: [] } });
    for (const extra of groups.slice(1)) await interaction.followUp({ embeds: extra, allowedMentions: { parse: [] } });
  }
};
