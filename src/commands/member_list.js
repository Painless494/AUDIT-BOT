const {
  SlashCommandBuilder,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuBuilder,
  ComponentType,
  MessageFlags
} = require("discord.js");
const { getAllianceNations, getAllianceName, resolveAllianceId } = require("../pnw");
const { resolveGuildMember } = require("../audit/resolveDiscordUser");
const { getSettings } = require("../db");

// ---------------------------------------------------------------------------
// Layout: one clearly separated block per nation, a few per page, with page
// buttons and a "sort by" menu underneath.
//
//   01  Nation Name  🏖️
//   👤 Leader  ·  💬 @DiscordUser
//   🏙️ 24 cities  ·  🎂 112d old  ·  🌍 Europe
//   🕒 Active 3 hours ago  ·  🤝 In alliance 40d
//
// ---------------------------------------------------------------------------

const PER_PAGE = 6;
const SESSION_MINUTES = 30;
const MAX_SESSIONS = 60;
const PREFIX = "memberlist:";
const COLOR = 0x3498db;
const DAY_MS = 86400000;

const CONTINENT_NAMES = {
  na: "North America",
  sa: "South America",
  as: "Asia",
  an: "Antarctica",
  eu: "Europe",
  af: "Africa",
  au: "Australia"
};

const SORTS = {
  name: { label: "Name (A → Z)", emoji: "🔤", sort: (a, b) => a.nation.nation_name.localeCompare(b.nation.nation_name) },
  cities: { label: "Cities (most first)", emoji: "🏙️", sort: (a, b) => b.nation.num_cities - a.nation.num_cities },
  newest: { label: "Newest nations first", emoji: "🌱", sort: (a, b) => a.ageDays - b.ageDays },
  oldest: { label: "Oldest nations first", emoji: "🏛️", sort: (a, b) => b.ageDays - a.ageDays },
  joined: { label: "Recently joined alliance", emoji: "🤝", sort: (a, b) => (a.nation.alliance_seniority ?? 1e9) - (b.nation.alliance_seniority ?? 1e9) },
  inactive: { label: "Longest inactive first", emoji: "💤", sort: (a, b) => (a.lastActiveMs ?? 0) - (b.lastActiveMs ?? 0) }
};

function continentName(code) {
  return CONTINENT_NAMES[(code || "").toLowerCase()] || code || "Unknown";
}

function ageInDays(dateString) {
  const founded = new Date(dateString).getTime();
  return Number.isNaN(founded) ? 0 : Math.floor((Date.now() - founded) / DAY_MS);
}

// Stops names/leaders from accidentally turning into bold, links, etc.
function escapeMd(text) {
  return String(text ?? "").replace(/[\\*_`~|\[\]()<>]/g, (c) => `\\${c}`);
}

function plural(n, one, many) {
  return `${n} ${n === 1 ? one : many}`;
}

// ---------------------------------------------------------------------------
// Building the text
// ---------------------------------------------------------------------------

// "link" is how to show the Discord account:
//   { mention: "<@id>" }            found in this server
//   { name: "username", missing }   typed on PnW but not found in this server
//   {}                              nothing set on PnW
function discordText(link) {
  if (link.mention) return `💬 ${link.mention}`;
  if (link.name) return `💬 \`${link.name}\` *(not in server)*`;
  return "💬 *No Discord linked*";
}

function buildEntry(item, number, inactivityDays) {
  const { nation, link, ageDays, lastActiveMs } = item;
  const onVm = Number(nation.vacation_mode_turns) > 0;
  const idle = lastActiveMs != null && (Date.now() - lastActiveMs) / DAY_MS > inactivityDays;
  const badge = onVm ? "  🏖️ **VM**" : idle ? "  💤" : "";

  const active = lastActiveMs != null ? `🕒 Active <t:${Math.floor(lastActiveMs / 1000)}:R>` : "🕒 Activity unknown";
  const seniority = nation.alliance_seniority != null ? `🤝 In alliance **${nation.alliance_seniority}d**` : "🤝 —";

  return [
    `**\`${String(number).padStart(2, "0")}\`** [**${escapeMd(nation.nation_name)}**](https://politicsandwar.com/nation/id=${nation.id})${badge}`,
    `👤 ${escapeMd(nation.leader_name)}  ·  ${discordText(link)}`,
    `🏙️ **${plural(nation.num_cities, "city", "cities")}**  ·  🎂 **${ageDays}d** old  ·  🌍 ${continentName(nation.continent)}`,
    `${active}  ·  ${seniority}`
  ].join("\n");
}

function buildEmbed(session, page) {
  const total = session.items.length;
  const pages = Math.max(1, Math.ceil(total / PER_PAGE));
  const start = page * PER_PAGE;
  const slice = session.items.slice(start, start + PER_PAGE);

  const summary =
    `**${total}** members` +
    `  ·  🏖️ **${session.vmCount}** on VM` +
    `  ·  💤 **${session.idleCount}** inactive` +
    (session.homeAlliance ? `  ·  ⚠️ **${session.noDiscordCount}** without Discord` : "");

  const entries = slice.map((item, i) => buildEntry(item, start + i + 1, session.inactivityDays)).join("\n\n");

  return new EmbedBuilder()
    .setTitle(`👥 Member List — ${session.allianceName}`)
    .setColor(COLOR)
    .setDescription(`${summary}\n**Sorted by:** ${SORTS[session.sort].emoji} ${SORTS[session.sort].label}\n\n${entries}`)
    .setFooter({ text: `Page ${page + 1} of ${pages}  ·  Members ${start + 1}–${Math.min(start + PER_PAGE, total)} of ${total}  ·  💤 = inactive ${session.inactivityDays}+ days` });
}

function buildComponents(session, page) {
  const pages = Math.max(1, Math.ceil(session.items.length / PER_PAGE));
  const id = (action) => `${PREFIX}${session.id}:${action}`;

  const sortMenu = new ActionRowBuilder().addComponents(
    new StringSelectMenuBuilder()
      .setCustomId(id("sort"))
      .setPlaceholder("Sort members by...")
      .addOptions(
        Object.entries(SORTS).map(([key, def]) => ({
          label: def.label,
          value: key,
          emoji: def.emoji,
          default: key === session.sort
        }))
      )
  );

  const nav = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(id("first")).setEmoji("⏮️").setStyle(ButtonStyle.Secondary).setDisabled(page === 0),
    new ButtonBuilder().setCustomId(id("prev")).setLabel("Back").setEmoji("◀️").setStyle(ButtonStyle.Primary).setDisabled(page === 0),
    new ButtonBuilder().setCustomId(id("page")).setLabel(`${page + 1} / ${pages}`).setStyle(ButtonStyle.Secondary).setDisabled(true),
    new ButtonBuilder().setCustomId(id("next")).setLabel("Next").setEmoji("▶️").setStyle(ButtonStyle.Primary).setDisabled(page >= pages - 1),
    new ButtonBuilder().setCustomId(id("last")).setEmoji("⏭️").setStyle(ButtonStyle.Secondary).setDisabled(page >= pages - 1)
  );

  return [sortMenu, nav];
}

// ---------------------------------------------------------------------------
// Remembering each list while people flip through it (in memory, 30 minutes)
// ---------------------------------------------------------------------------

const sessions = new Map();

function newSession(data) {
  const now = Date.now();
  for (const [key, s] of sessions) if (s.expires < now) sessions.delete(key);
  while (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value); // drop the oldest

  const id = `${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const session = { id, expires: now + SESSION_MINUTES * 60000, sort: "name", page: 0, ...data };
  applySort(session, "name");
  sessions.set(id, session);
  return session;
}

function applySort(session, sortKey) {
  session.sort = sortKey;
  session.items.sort((a, b) => SORTS[sortKey].sort(a, b) || a.nation.nation_name.localeCompare(b.nation.nation_name));
  session.page = 0;
}

// Runs `worker` over `list` a few at a time (so we don't flood Discord).
async function mapWithLimit(list, limit, worker) {
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, list.length) }, async () => {
    while (next < list.length) {
      const index = next++;
      await worker(list[index], index);
    }
  });
  await Promise.all(runners);
}

async function findDiscordLink(guild, nation, lookUp) {
  const typedName = nation.discord ? String(nation.discord) : null;
  if (!lookUp) return typedName ? { name: typedName } : {};
  try {
    const member = await resolveGuildMember(guild, nation);
    if (member) return { mention: `<@${member.id}>` };
  } catch (error) {
    // treated as "not found" below
  }
  if (typedName || nation.discord_id) return { name: typedName || `ID ${nation.discord_id}` };
  return {};
}

// ---------------------------------------------------------------------------
// The command
// ---------------------------------------------------------------------------

module.exports = {
  minTier: "mentor",
  buttonPrefix: PREFIX,
  data: new SlashCommandBuilder()
    .setName("member_list")
    .setDescription("List every alliance member with leader, Discord, cities, age, continent and activity.")
    .addStringOption((opt) =>
      opt.setName("alliance").setDescription("List a different alliance by ID, name, or link. Leave blank to use your home alliance.")
    ),

  async execute(interaction) {
    await interaction.deferReply();

    const settings = getSettings(interaction.guildId);
    const allianceInput = interaction.options.getString("alliance");
    let targetAllianceId;
    if (allianceInput) {
      try {
        targetAllianceId = await resolveAllianceId(allianceInput);
      } catch (error) {
        await interaction.editReply(`❌ ${error.message}`);
        return;
      }
    } else {
      targetAllianceId = settings.alliance.id;
    }
    if (!targetAllianceId) {
      await interaction.editReply("❌ No alliance registered yet — run /set_alliance first, or provide an alliance.");
      return;
    }
    const homeAlliance = String(targetAllianceId) === String(settings.alliance.id);
    const allianceName = homeAlliance
      ? settings.alliance.name || `Alliance ${targetAllianceId}`
      : await getAllianceName(targetAllianceId);

    await interaction.editReply("⏳ Fetching the member list...");

    let members;
    try {
      const result = await getAllianceNations(targetAllianceId);
      members = result.members;
    } catch (error) {
      await interaction.editReply(`❌ Couldn't fetch alliance nations: ${error.message}`);
      return;
    }
    if (members.length === 0) {
      await interaction.editReply("That alliance has no members.");
      return;
    }

    // Match each nation to its Discord account (only for your own alliance,
    // since other alliances' players are rarely in this server).
    const items = members.map((nation) => {
      const lastActive = new Date(nation.last_active).getTime();
      return { nation, link: {}, ageDays: ageInDays(nation.date), lastActiveMs: Number.isNaN(lastActive) ? null : lastActive };
    });

    let done = 0;
    await mapWithLimit(items, 6, async (item) => {
      item.link = await findDiscordLink(interaction.guild, item.nation, homeAlliance);
      done += 1;
      if (homeAlliance && done % 25 === 0) {
        interaction.editReply(`⏳ Matching Discord accounts... ${done}/${items.length}`).catch(() => {});
      }
    });

    const inactivityDays = settings.iaAlerts?.inactivityDays ?? 8;
    const session = newSession({
      userId: interaction.user.id,
      allianceName,
      homeAlliance,
      inactivityDays,
      items,
      vmCount: items.filter((i) => Number(i.nation.vacation_mode_turns) > 0).length,
      idleCount: items.filter(
        (i) => !(Number(i.nation.vacation_mode_turns) > 0) && i.lastActiveMs != null && (Date.now() - i.lastActiveMs) / DAY_MS > inactivityDays
      ).length,
      noDiscordCount: items.filter((i) => !i.link.mention).length
    });

    const message = await interaction.editReply({ content: "", embeds: [buildEmbed(session, 0)], components: buildComponents(session, 0) });

    // The sort menu listens on this message itself, so it works without any
    // special handling elsewhere in the bot. (Page buttons are handled by
    // handleButton below, through the bot's normal button routing.)
    try {
      const collector = message.createMessageComponentCollector({
        componentType: ComponentType.StringSelect,
        idle: SESSION_MINUTES * 60000,
        filter: (i) => i.customId.startsWith(`${PREFIX}${session.id}:`)
      });
      collector.on("collect", async (i) => {
        try {
          await changeSort(i, session.id);
        } catch (error) {
          console.error("[member_list] Sort menu error:", error);
          if (!i.replied && !i.deferred) {
            await i.reply({ content: "⚠️ Something went wrong. Please try again.", flags: MessageFlags.Ephemeral }).catch(() => {});
          }
        }
      });
    } catch (error) {
      console.error("[member_list] Couldn't start the sort menu listener:", error.message);
    }
  },

  // Page buttons: PREFIX + sessionId + ":" + first|prev|next|last
  async handleButton(interaction) {
    const [sessionId, action] = interaction.customId.slice(PREFIX.length).split(":");
    const session = await checkSession(interaction, sessionId);
    if (!session) return;

    const pages = Math.max(1, Math.ceil(session.items.length / PER_PAGE));
    if (action === "first") session.page = 0;
    else if (action === "prev") session.page = Math.max(0, session.page - 1);
    else if (action === "next") session.page = Math.min(pages - 1, session.page + 1);
    else if (action === "last") session.page = pages - 1;

    session.expires = Date.now() + SESSION_MINUTES * 60000;
    await interaction.update({ embeds: [buildEmbed(session, session.page)], components: buildComponents(session, session.page) });
  }
};

// The "Sort members by..." menu
async function changeSort(interaction, sessionId) {
  const session = await checkSession(interaction, sessionId);
  if (!session) return;

  const choice = interaction.values?.[0];
  if (SORTS[choice]) applySort(session, choice);
  session.expires = Date.now() + SESSION_MINUTES * 60000;
  await interaction.update({ embeds: [buildEmbed(session, session.page)], components: buildComponents(session, session.page) });
}

// Makes sure the list still exists and that the person clicking is the one who asked for it.
async function checkSession(interaction, sessionId) {
  const session = sessions.get(sessionId);
  if (!session || session.expires < Date.now()) {
    await interaction.reply({
      content: "⌛ This member list has expired. Run `/member_list` again to get a fresh one.",
      flags: MessageFlags.Ephemeral
    });
    return null;
  }
  if (interaction.user.id !== session.userId) {
    await interaction.reply({
      content: "🔒 Only the person who ran this command can change pages. Run `/member_list` to get your own copy.",
      flags: MessageFlags.Ephemeral
    });
    return null;
  }
  return session;
}

module.exports._test = { buildEmbed, buildComponents, newSession, applySort, buildEntry, SORTS, PER_PAGE };
