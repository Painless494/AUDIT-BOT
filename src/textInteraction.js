// textInteraction.js
//
// A stand-in for Discord's "slash command interaction", built from a normal
// message. The bot's commands are written against that interaction (they call
// options.getString(...), interaction.reply(...), deferReply(), editReply()...),
// so by providing the same shape here, ANY command runs from "@Bot !command"
// without being rewritten and without any chance of the two versions
// drifting apart.
//
// Differences that text can't avoid, handled here:
//  - Private ("ephemeral") replies: a text channel can't hide a message, so they are
//    simply posted in the channel. (Only /help and /unlink_api_key use them, and
//    neither shows anything secret. Commands that DO handle secrets are refused as
//    text - see BLOCKED in textCommands.js.)
//  - Buttons on a text-command reply only work for the person who asked (see
//    textMessageOwner), so one person can't flip another person's /help page.
//  - Pop-up forms (modals): not possible - the person is told to use the slash command.

const EPHEMERAL_BIT = 64;

// Thrown when a command needs something only a real slash command can do.
class TextModeUnsupported extends Error {}

// Remembers who asked for a reply that has buttons/menus, so index.js can stop
// other people from using them. (In memory only; forgotten on restart.)
const messageOwners = new Map();
const MAX_OWNERS = 500;

function rememberOwner(messageId, userId) {
  if (!messageId) return;
  messageOwners.delete(messageId);
  messageOwners.set(messageId, userId);
  while (messageOwners.size > MAX_OWNERS) messageOwners.delete(messageOwners.keys().next().value);
}

function textMessageOwner(messageId) {
  return messageOwners.get(messageId) || null;
}

function flagsNumber(flags) {
  if (flags == null) return 0;
  const raw = typeof flags === "object" && flags.bitfield !== undefined ? flags.bitfield : flags;
  const n = Number(raw);
  return Number.isFinite(n) ? n : 0;
}

function isEphemeral(payload) {
  if (!payload || typeof payload === "string") return false;
  return payload.ephemeral === true || (flagsNumber(payload.flags) & EPHEMERAL_BIT) === EPHEMERAL_BIT;
}

// A payload Discord will accept for a normal message.
function cleanPayload(payload) {
  const body = typeof payload === "string" ? { content: payload } : { ...(payload || {}) };
  delete body.ephemeral;
  delete body.fetchReply;
  delete body.withResponse;
  if (body.flags != null) {
    const remaining = flagsNumber(body.flags) & ~EPHEMERAL_BIT;
    if (remaining === 0) delete body.flags;
    else body.flags = remaining;
  }
  return body;
}

// The option values a slash command would have received.
class TextOptions {
  constructor(parsed) {
    this._values = parsed.values;
    this._sub = parsed.sub;
    this._group = parsed.group;
  }

  getSubcommand(required = true) {
    if (this._sub == null) {
      if (required) throw new Error("No sub-command was given.");
      return null;
    }
    return this._sub;
  }

  getSubcommandGroup(required = false) {
    if (this._group == null) {
      if (required) throw new Error("No sub-command group was given.");
      return null;
    }
    return this._group;
  }

  _entry(name, required) {
    const entry = this._values.get(name);
    if (!entry && required) throw new Error(`Required option "${name}" is missing.`);
    return entry || null;
  }

  get(name, required = false) {
    const entry = this._entry(name, required);
    return entry ? { name, type: entry.type, value: entry.value } : null;
  }

  getString(name, required = false) {
    const entry = this._entry(name, required);
    return entry ? entry.value : null;
  }

  getInteger(name, required = false) {
    return this.getString(name, required);
  }

  getNumber(name, required = false) {
    return this.getString(name, required);
  }

  getBoolean(name, required = false) {
    return this.getString(name, required);
  }

  getUser(name, required = false) {
    return this.getString(name, required);
  }

  getMember(name, required = false) {
    const entry = this._entry(name, required);
    return entry && entry.extra ? entry.extra.member || null : null;
  }

  getChannel(name, required = false) {
    return this.getString(name, required);
  }

  getRole(name, required = false) {
    return this.getString(name, required);
  }

  getMentionable(name, required = false) {
    return this.getString(name, required);
  }

  getAttachment(name, required = false) {
    return this.getString(name, required);
  }
}

class TextInteraction {
  // message: the message that triggered it; parsed: result of parseOptions;
  constructor(message, commandName, parsed) {
    this.message = message;
    this.commandName = commandName;
    this.options = new TextOptions(parsed);
    this.user = message.author;
    this.member = message.member;
    this.guild = message.guild;
    this.guildId = message.guildId;
    this.channel = message.channel;
    this.channelId = message.channelId;
    this.client = message.client;
    this.id = message.id;
    this.createdTimestamp = message.createdTimestamp;
    this.locale = "en-US";
    this.memberPermissions = message.member ? message.member.permissions : null;
    this.replied = false;
    this.deferred = false;
    this.ephemeral = false;
    this.isTextCommand = true;
    this._main = null; // the message that stands for "the reply"
    this._publicSent = false; // has anything been posted in the channel yet?
  }

  // --- what kind of interaction is this? ---
  isChatInputCommand() { return true; }
  isCommand() { return true; }
  isRepliable() { return true; }
  inGuild() { return true; }
  inCachedGuild() { return true; }
  isButton() { return false; }
  isStringSelectMenu() { return false; }
  isModalSubmit() { return false; }
  isAutocomplete() { return false; }

  // --- replying ---
  async _publicSend(body, asReply) {
    if (asReply) {
      try {
        return await this.message.reply({
          ...body,
          allowedMentions: { repliedUser: false, ...(body.allowedMentions || {}) },
          failIfNotExists: false
        });
      } catch (error) {
        // The original message may be gone; fall through to a plain post.
      }
    }
    return this.channel.send(body);
  }

  // Posts a reply (the first one answers the person's message; later ones are plain posts).
  async _deliver(payload) {
    const body = cleanPayload(payload);
    const sent = await this._publicSend(body, !this._publicSent);
    this._publicSent = true;
    if (body.components && body.components.length > 0) rememberOwner(sent && sent.id, this.user.id);
    return sent;
  }

  async deferReply(options) {
    if (this.replied || this.deferred) throw new Error("The reply to this interaction has already been sent or deferred.");
    this.deferred = true;
    this.ephemeral = isEphemeral(options);
    if (this.channel && typeof this.channel.sendTyping === "function") {
      this.channel.sendTyping().catch(() => {});
    }
    return undefined;
  }

  async reply(payload) {
    if (this.replied || this.deferred) throw new Error("The reply to this interaction has already been sent or deferred.");
    this.replied = true;
    this.ephemeral = isEphemeral(payload);
    this._main = await this._deliver(payload);
    return this._main;
  }

  async editReply(payload) {
    if (!this.replied && !this.deferred) throw new Error("The reply to this interaction has not been sent or deferred.");
    if (this._main && this._main.id) {
      const body = cleanPayload(payload);
      delete body.failIfNotExists;
      this._main = await this._main.edit(body);
      if (body.components && body.components.length > 0) rememberOwner(this._main && this._main.id, this.user.id);
      return this._main;
    }
    this.replied = true;
    this._main = await this._deliver(payload);
    return this._main;
  }

  async followUp(payload) {
    if (!this.replied && !this.deferred) throw new Error("The reply to this interaction has not been sent or deferred.");
    // Right after deferring, the first follow-up becomes the reply itself (as on Discord).
    if (this.deferred && !this._main) {
      this.replied = true;
      this._main = await this._deliver(payload);
      return this._main;
    }
    return this._deliver(payload);
  }

  async deleteReply() {
    if (this._main && this._main.delete) await this._main.delete().catch(() => {});
    this._main = null;
  }

  async fetchReply() {
    return this._main;
  }

  // --- things only real slash commands can do ---
  async showModal() {
    throw new TextModeUnsupported("pop-up forms aren't available in text commands");
  }

  async awaitModalSubmit() {
    throw new TextModeUnsupported("pop-up forms aren't available in text commands");
  }
}

module.exports = { TextInteraction, TextOptions, TextModeUnsupported, isEphemeral, cleanPayload, textMessageOwner };
