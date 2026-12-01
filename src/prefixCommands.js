// prefixCommands.js
//
// Text commands that start with a prefix (default "?"), alongside the slash
// commands. Each one is registered below with the permission tier it needs.
// To add another prefix command later: write its "run(message, args)" and
// call registerPrefixCommand() for it.
//
// NOTE: reading message text needs Discord's "Message Content Intent" to be
// switched on in the Developer Portal (Bot -> Privileged Gateway Intents).
// index.js falls back to slash-commands-only if it isn't - see there.

const { EmbedBuilder } = require("discord.js");
const { getSettings } = require("./db");
const { getMemberTier, meetsTier } = require("./permissions");
const autoCleanPrefix = require("./channelTools/autoCleanPrefix");

const PREFIX = (process.env.COMMAND_PREFIX || "?").trim() || "?";
const MAX_EMBED_CHARS_PER_MESSAGE = 5500;

const registry = new Map(); // name or alias -> definition

// definition: { name, aliases?, minTier, run(message, args, prefix) -> reply specs }
function registerPrefixCommand(definition) {
  registry.set(definition.name, definition);
  for (const alias of definition.aliases || []) registry.set(alias, definition);
}

registerPrefixCommand({
  name: "autoclean",
  aliases: ["ac"],
  minTier: "administrator",
  run: (message, args, prefix) => autoCleanPrefix.run(message, args, prefix)
});

async function sendSpecs(message, specs) {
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

  for (let i = 0; i < groups.length; i += 1) {
    const payload = { embeds: groups[i], allowedMentions: { parse: [], repliedUser: false } };
    try {
      if (i === 0) await message.reply({ ...payload, failIfNotExists: false });
      else await message.channel.send(payload);
    } catch (error) {
      // Replying failed (e.g. the original message was deleted): try a plain post.
      try {
        await message.channel.send(payload);
      } catch (sendError) {
        console.error(`[prefix] Couldn't reply in ${message.channelId}:`, sendError.message);
        return;
      }
    }
  }
}

// Called for every message. Quietly ignores anything that isn't a command.
async function handlePrefixMessage(message) {
  if (!message.guild || !message.member || !message.author || message.author.bot) return;
  const content = message.content;
  if (!content || !content.startsWith(PREFIX)) return;

  const parts = content.slice(PREFIX.length).trim().split(/\s+/);
  const name = (parts.shift() || "").toLowerCase();
  const command = registry.get(name);
  if (!command) return;

  const tier = getMemberTier(message.member, getSettings(message.guild.id));
  if (!meetsTier(tier, command.minTier)) {
    await sendSpecs(message, [{
      title: "🚫 Not allowed",
      description: `You need **${command.minTier}** permission or higher to use \`${PREFIX}${command.name}\`.`,
      color: 0xe74c3c
    }]);
    return;
  }

  const specs = await command.run(message, parts, PREFIX);
  await sendSpecs(message, specs);
}

module.exports = { handlePrefixMessage, registerPrefixCommand, PREFIX };
