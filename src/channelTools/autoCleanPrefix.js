// autoCleanPrefix.js
//
// The "?autoclean ..." text version of /autoclean. It only reads what the
// person typed and hands it to the same logic the slash command uses
// (autoCleanCommands.js), so both behave identically.
//
//   ?autoclean enable #channel 5m [keep-pins | delete-pins]
//   ?autoclean modify #channel 10m
//   ?autoclean disable #channel
//   ?autoclean remove #channel
//   ?autoclean view [#channel]
//   ?autoclean list
//   ?autoclean exempt user #channel @person [remove]
//   ?autoclean exempt role #channel @role [remove]
//   ?autoclean help

const autoCleanCommands = require("./autoCleanCommands");
const { UserInputError } = require("./duration");

const KEEP_PIN_WORDS = new Set(["keep-pins", "keep-pinned", "keeppins", "keep-pin", "pins-kept"]);
const DELETE_PIN_WORDS = new Set(["delete-pins", "delete-pinned", "deletepins", "no-pins", "delete-pin"]);
const REMOVE_WORDS = new Set(["remove", "delete", "off", "clear", "undo"]);

function fail(text) {
  return [{ title: "❌ Can't do that", description: text, color: 0xe74c3c }];
}

function isUsableChannel(channel) {
  return channel && channel.isTextBased && channel.isTextBased() && !(channel.isThread && channel.isThread());
}

// "<#123>", "123" or "#bot-commands" / "bot-commands" -> a channel in this server
function findChannel(guild, token) {
  if (!token) return null;
  const idMatch = token.match(/^<#(\d+)>$/) || token.match(/^(\d{15,22})$/);
  if (idMatch) return guild.channels.cache.get(idMatch[1]) || null;
  const name = token.replace(/^#/, "").toLowerCase();
  for (const channel of guild.channels.cache.values()) {
    if (isUsableChannel(channel) && String(channel.name || "").toLowerCase() === name) return channel;
  }
  return null;
}

function requireChannel(guild, token) {
  if (!token) throw new UserInputError("Mention the channel, like `#bot-commands`.");
  const channel = findChannel(guild, token);
  if (!channel) throw new UserInputError(`I couldn't find a channel called "${token}". Mention it like \`#bot-commands\`.`);
  return channel;
}

// Splits the words after the channel into: the time ("1h 30m"), and the pinned-message flag.
function readTimeAndFlags(tokens) {
  let ignorePinned = null;
  const timeWords = [];
  for (const token of tokens) {
    const word = token.toLowerCase();
    if (KEEP_PIN_WORDS.has(word)) ignorePinned = true;
    else if (DELETE_PIN_WORDS.has(word)) ignorePinned = false;
    else timeWords.push(token);
  }
  return { duration: timeWords.length > 0 ? timeWords.join(" ") : null, ignorePinned };
}

async function resolveUser(message, token) {
  const mentioned = message.mentions && message.mentions.users && message.mentions.users.first();
  const idMatch = (token || "").match(/^<@!?(\d+)>$/) || (token || "").match(/^(\d{15,22})$/);
  if (!idMatch) throw new UserInputError("Mention the person, like `@name`.");
  if (mentioned && mentioned.id === idMatch[1]) return { id: mentioned.id };
  try {
    const user = await message.client.users.fetch(idMatch[1]);
    return { id: user.id };
  } catch (error) {
    throw new UserInputError("I couldn't find that user.");
  }
}

function resolveRole(guild, token) {
  const idMatch = (token || "").match(/^<@&(\d+)>$/) || (token || "").match(/^(\d{15,22})$/);
  let role = idMatch ? guild.roles.cache.get(idMatch[1]) : null;
  if (!role && token) {
    const name = token.replace(/^@/, "").toLowerCase();
    role = guild.roles.cache.find((r) => r.name.toLowerCase().replace(/^@/, "") === name) || null;
  }
  if (!role) throw new UserInputError("I couldn't find that role. Mention it like `@role`.");
  return { id: role.id };
}

// Returns the reply specs to send back.
async function run(message, args, prefix) {
  const ctx = { guild: message.guild, userId: message.author.id };
  const sub = (args[0] || "help").toLowerCase();
  const rest = args.slice(1);

  try {
    switch (sub) {
      case "help":
      case "?":
        return autoCleanCommands.helpSpec(prefix);

      case "list":
        return autoCleanCommands.run(ctx, "list");

      case "view":
      case "show":
      case "status": {
        const channel = rest[0] ? requireChannel(message.guild, rest[0]) : message.channel;
        return autoCleanCommands.run(ctx, "view", { channel });
      }

      case "enable":
      case "on":
      case "set":
      case "add": {
        const channel = requireChannel(message.guild, rest[0]);
        return autoCleanCommands.run(ctx, "enable", { channel, ...readTimeAndFlags(rest.slice(1)) });
      }

      case "modify":
      case "edit":
      case "change": {
        const channel = requireChannel(message.guild, rest[0]);
        return autoCleanCommands.run(ctx, "modify", { channel, ...readTimeAndFlags(rest.slice(1)) });
      }

      case "disable":
      case "off":
      case "pause":
        return autoCleanCommands.run(ctx, "disable", { channel: requireChannel(message.guild, rest[0]) });

      case "remove":
      case "delete":
      case "clear":
        return autoCleanCommands.run(ctx, "remove", { channel: requireChannel(message.guild, rest[0]) });

      case "exempt":
      case "exemption": {
        const type = (rest[0] || "").toLowerCase().replace(/s$/, "");
        if (type !== "user" && type !== "role") {
          throw new UserInputError(`Use \`${prefix}autoclean exempt user #channel @person\` or \`${prefix}autoclean exempt role #channel @role\`.`);
        }
        const channel = requireChannel(message.guild, rest[1]);
        const target = type === "user" ? await resolveUser(message, rest[2]) : resolveRole(message.guild, rest[2]);
        const add = !(rest[3] && REMOVE_WORDS.has(rest[3].toLowerCase()));
        return autoCleanCommands.run(ctx, "exempt", { channel, type, target, add });
      }

      default:
        return fail(`I don't know "${sub}". Try \`${prefix}autoclean help\`.`);
    }
  } catch (error) {
    if (error instanceof UserInputError) return fail(error.message);
    throw error;
  }
}

module.exports = { run, findChannel, readTimeAndFlags };
