const {
  SlashCommandBuilder,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags
} = require("discord.js");
const { getSettings } = require("../db");
const { findProject } = require("../audit/projectCatalog");
const { checkProject, suggestProjects } = require("../audit/projectCheck");
const { resolveGuildMember } = require("../audit/resolveDiscordUser");

// /project_check — which members have a project, and which don't.
//
//   ✅ Have (62)   ❌ Missing (41)   🔄 Refresh        <- switch lists
//   ⏮️  ◀️ Back   2 / 5   Next ▶️  ⏭️                  <- pages
//
// Everything works on the reply message itself (no routing elsewhere), and only
// the person who ran the command can use the buttons.

const PER_PAGE = 15;
const IDLE_MINUTES = 10;
const PREFIX = "pcheck:";
const COLORS = { have: 0x2ecc71, missing: 0xe74c3c };

function escapeMd(text) {
  return String(text ?? "").replace(/[\\*_`~|\[\]()<>]/g, (c) => `\\${c}`);
}

function discordText(link) {
  if (link.mention) return link.mention;
  if (link.name) return `\`${link.name}\` *(not in server)*`;
  return "*no Discord*";
}

// Works out who in this list has a Discord account in the server (a page at a time, a few at once).
async function resolveLinks(guild, nations, links) {
  const todo = nations.filter((n) => !links.has(n.id));
  let next = 0;
  const workers = Array.from({ length: Math.min(5, todo.length) }, async () => {
    while (next < todo.length) {
      const nation = todo[next++];
      let link = {};
      try {
        const member = await resolveGuildMember(guild, nation);
        if (member) link = { mention: `<@${member.id}>` };
      } catch (error) {
        // treated as "not found"
      }
      if (!link.mention && (nation.discord || nation.discord_id)) link = { name: nation.discord || `ID ${nation.discord_id}` };
      links.set(nation.id, link);
    }
  });
  await Promise.all(workers);
}

function lineFor(nation, rank, link, project, view) {
  const vm = Number(nation.vacation_mode_turns) > 0 ? " 🏖️" : "";
  const notUseful = view === "missing" && project.maxCities && Number(nation.num_cities) > project.maxCities ? "  ⏭️" : "";
  return (
    `\`${String(rank).padStart(2, "0")}\` [**${escapeMd(nation.nation_name)}**](https://politicsandwar.com/nation/id=${nation.id})` +
    `${vm} · C${nation.num_cities}${notUseful} · ${discordText(link)}`
  );
}

function buildEmbed(state) {
  const { project, result, view, page, links } = state;
  const list = view === "have" ? result.have : result.missing;
  const pages = Math.max(1, Math.ceil(list.length / PER_PAGE));
  const start = page * PER_PAGE;
  const slice = list.slice(start, start + PER_PAGE);

  const header =
    `✅ **${result.have.length}** have it  ·  ❌ **${result.missing.length}** don't  ·  👥 **${result.total}** members\n` +
    `**Showing:** ${view === "have" ? "✅ members who **have** it" : "❌ members who **don't** have it"}`;
  const body =
    slice.length > 0
      ? slice.map((n, i) => lineFor(n, start + i + 1, links.get(n.id) || {}, project, view)).join("\n")
      : view === "have"
        ? "*Nobody in the alliance has this project yet.*"
        : "*Everybody has this project.* 🎉";

  const notes = [];
  if (view === "missing" && project.maxCities) notes.push(`⏭️ = not useful above ${project.maxCities} cities`);
  if (result.unknown > 0) notes.push(`${result.unknown} member${result.unknown === 1 ? "" : "s"} couldn't be checked`);
  const age = Math.round((Date.now() - result.at) / 1000);
  notes.push(age < 5 ? "Checked just now" : age < 90 ? `Checked ${age}s ago` : `Checked ${Math.round(age / 60)}m ago`);

  return new EmbedBuilder()
    .setTitle(`🛡️ ${project.name}`)
    .setColor(COLORS[view])
    .setDescription(`${header}\n\n${body}`)
    .setFooter({ text: `Page ${page + 1} of ${pages}  ·  ${list.length ? `${start + 1}–${Math.min(start + PER_PAGE, list.length)} of ${list.length}  ·  ` : ""}${notes.join("  ·  ")}` });
}

function buildComponents(state, sessionId, disabled = false) {
  const { result, view, page } = state;
  const list = view === "have" ? result.have : result.missing;
  const pages = Math.max(1, Math.ceil(list.length / PER_PAGE));
  const id = (action) => `${PREFIX}${sessionId}:${action}`;

  const tabs = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(id("have")).setLabel(`Have (${result.have.length})`).setEmoji("✅").setStyle(view === "have" ? ButtonStyle.Success : ButtonStyle.Secondary).setDisabled(disabled || view === "have"),
    new ButtonBuilder().setCustomId(id("missing")).setLabel(`Missing (${result.missing.length})`).setEmoji("❌").setStyle(view === "missing" ? ButtonStyle.Danger : ButtonStyle.Secondary).setDisabled(disabled || view === "missing"),
    new ButtonBuilder().setCustomId(id("refresh")).setLabel("Refresh").setEmoji("🔄").setStyle(ButtonStyle.Secondary).setDisabled(disabled)
  );
  if (pages <= 1) return [tabs];

  const nav = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(id("first")).setEmoji("⏮️").setStyle(ButtonStyle.Secondary).setDisabled(disabled || page === 0),
    new ButtonBuilder().setCustomId(id("prev")).setLabel("Back").setEmoji("◀️").setStyle(ButtonStyle.Primary).setDisabled(disabled || page === 0),
    new ButtonBuilder().setCustomId(id("page")).setLabel(`${page + 1} / ${pages}`).setStyle(ButtonStyle.Secondary).setDisabled(true),
    new ButtonBuilder().setCustomId(id("next")).setLabel("Next").setEmoji("▶️").setStyle(ButtonStyle.Primary).setDisabled(disabled || page >= pages - 1),
    new ButtonBuilder().setCustomId(id("last")).setEmoji("⏭️").setStyle(ButtonStyle.Secondary).setDisabled(disabled || page >= pages - 1)
  );
  return [tabs, nav];
}

module.exports = {
  minTier: "mentor",
  data: new SlashCommandBuilder()
    .setName("project_check")
    .setDescription("List alliance members who have a project, and those who don't (e.g. Iron Dome).")
    .addStringOption((opt) =>
      opt.setName("project").setDescription("The project, e.g. Iron Dome").setRequired(true).setAutocomplete(true)
    )
    .addStringOption((opt) =>
      opt
        .setName("show")
        .setDescription("Which list to open first (you can switch with the buttons)")
        .addChoices({ name: "Members who have it", value: "have" }, { name: "Members who don't", value: "missing" })
    ),

  // Type-ahead suggestions while typing the project name.
  async autocomplete(interaction) {
    const typed = interaction.options.getFocused();
    await interaction.respond(suggestProjects(typed));
  },

  async execute(interaction) {
    await interaction.deferReply();

    const settings = getSettings(interaction.guildId);
    if (!settings.alliance || !settings.alliance.id) {
      await interaction.editReply("❌ No alliance registered yet — run /set_alliance first.");
      return;
    }

    const typed = interaction.options.getString("project", true);
    const found = findProject(typed);
    if (!found.project) {
      const maybe = found.suggestions && found.suggestions.length ? ` Did you mean: ${found.suggestions.map((n) => `**${n}**`).join(", ")}?` : "";
      await interaction.editReply(`❌ I couldn't find a project called "${typed}".${maybe}`);
      return;
    }
    const project = found.project;

    let result;
    try {
      result = await checkProject(settings.alliance.id, project.key);
    } catch (error) {
      await interaction.editReply(`❌ Couldn't fetch the alliance's projects: ${error.message}`);
      return;
    }
    if (result.total === 0) {
      await interaction.editReply("That alliance has no members to check.");
      return;
    }
    if (!result.fieldKnown) {
      await interaction.editReply(
        `⚠️ The game data doesn't report **${project.name}** under the name the bot expects, so I can't check it reliably. ` +
          "Tell the developer so the project's field name can be corrected."
      );
      return;
    }

    const sessionId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
    const state = {
      project,
      result,
      view: interaction.options.getString("show") === "missing" ? "missing" : "have",
      page: 0,
      links: new Map()
    };
    const pageItems = () => {
      const list = state.view === "have" ? state.result.have : state.result.missing;
      return list.slice(state.page * PER_PAGE, state.page * PER_PAGE + PER_PAGE);
    };

    await resolveLinks(interaction.guild, pageItems(), state.links);
    const message = await interaction.editReply({
      content: "",
      embeds: [buildEmbed(state)],
      components: buildComponents(state, sessionId)
    });

    // The buttons are handled right on this message.
    const owner = interaction.user.id;
    let collector;
    try {
      collector = message.createMessageComponentCollector({
        idle: IDLE_MINUTES * 60 * 1000,
        filter: (click) => click.customId.startsWith(`${PREFIX}${sessionId}:`)
      });
    } catch (error) {
      console.error("[project_check] Couldn't start the button listener:", error.message);
      return;
    }

    collector.on("collect", async (click) => {
      try {
        if (click.user.id !== owner) {
          await click
            .reply({ content: "🔒 Only the person who ran this command can use its buttons. Run `/project_check` for your own.", flags: MessageFlags.Ephemeral })
            .catch(() => {});
          return;
        }
        const action = click.customId.split(":")[2]; // pcheck:<session>:<action>
        const pages = Math.max(1, Math.ceil((state.view === "have" ? state.result.have : state.result.missing).length / PER_PAGE));

        if (action === "refresh") {
          await click.deferUpdate();
          try {
            state.result = await checkProject(settings.alliance.id, project.key, { fresh: true });
            state.links = new Map();
            state.page = 0;
          } catch (error) {
            await click.followUp({ content: `❌ Couldn't refresh: ${error.message}`, flags: MessageFlags.Ephemeral }).catch(() => {});
          }
          await resolveLinks(interaction.guild, pageItems(), state.links);
          await click.editReply({ embeds: [buildEmbed(state)], components: buildComponents(state, sessionId) });
          return;
        }

        if (action === "have" || action === "missing") {
          state.view = action;
          state.page = 0;
        } else if (action === "first") state.page = 0;
        else if (action === "prev") state.page = Math.max(0, state.page - 1);
        else if (action === "next") state.page = Math.min(pages - 1, state.page + 1);
        else if (action === "last") state.page = pages - 1;

        await click.deferUpdate();
        await resolveLinks(interaction.guild, pageItems(), state.links);
        await click.editReply({ embeds: [buildEmbed(state)], components: buildComponents(state, sessionId) });
      } catch (error) {
        console.error("[project_check] Button error:", error.message);
      }
    });

    collector.on("end", () => {
      message.edit({ components: buildComponents(state, sessionId, true) }).catch(() => {});
    });
  }
};
