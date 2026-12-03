// textForms.js
//
// "@Bot !grand_audit" with nothing after it -> a form to fill in.
//
// Discord only allows a pop-up form as the answer to a click (a button, a menu,
// or a slash command) - never straight from a typed message. So the flow is:
//
//   1. the person types   @Bot !grand_audit
//   2. the bot replies with a  [📝 Fill in form]  button
//        (for a command with sub-commands, a menu to pick the action comes first)
//   3. they click it -> a pop-up with one field per option -> they submit
//   4. the command runs, answering their original message
//
// If a value is wrong, the form message turns into the error plus a
// [📝 Try again] button; the pop-up comes back with what they typed already filled in.
//
// Notes:
//  - Only the person who typed the command can use the form.
//  - A pop-up holds at most 5 fields. A command with more options gets 4 fields plus
//    a "More options" box where the rest are typed as name:value.
//  - File options can't go in a form: attach the file to the message instead.
//  - Everything here lives on the form message itself (no changes to index.js), and is
//    forgotten after 10 idle minutes or a restart.

const {
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuBuilder,
  EmbedBuilder,
  MessageFlags
} = require("discord.js");
const { TYPE, tokenize, listLeaves, fieldDefs } = require("./textOptions");

const FORM_MINUTES = 10;
const MAX_INPUTS = 5; // Discord's limit per pop-up
const MORE_FIELD = "__more";

function pretty(name) {
  const text = String(name).replace(/_/g, " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

// A short hint shown inside an empty field.
function placeholderFor(option) {
  const description = option.description || "";
  let hint = "";
  if (option.choices && option.choices.length > 0) hint = `One of: ${option.choices.map((c) => c.name).join(", ")}`;
  else if (option.type === TYPE.BOOLEAN) hint = "yes or no";
  else if (option.type === TYPE.INTEGER) hint = "a whole number";
  else if (option.type === TYPE.NUMBER) hint = "a number";
  else if (option.type === TYPE.USER) hint = "a name or user ID";
  else if (option.type === TYPE.ROLE) hint = "a role name or ID";
  else if (option.type === TYPE.CHANNEL) hint = "a channel name or ID";
  else if (option.type === TYPE.MENTIONABLE) hint = "a user or role name / ID";
  const text = hint && description ? `${hint} — ${description}` : hint || description;
  return text.slice(0, 100);
}

function inputFor(option, prefill) {
  const long = option.type === TYPE.STRING && (option.max_length || 0) > 200;
  const input = new TextInputBuilder()
    .setCustomId(option.name)
    .setLabel(`${pretty(option.name)}${option.required ? "" : " (optional)"}`.slice(0, 45))
    .setStyle(long ? TextInputStyle.Paragraph : TextInputStyle.Short)
    .setRequired(!!option.required);
  const placeholder = placeholderFor(option);
  if (placeholder) input.setPlaceholder(placeholder);
  if (option.max_length) input.setMaxLength(Math.min(option.max_length, 4000));
  if (option.min_length) input.setMinLength(option.min_length);
  if (prefill) input.setValue(String(prefill).slice(0, 4000));
  return new ActionRowBuilder().addComponents(input);
}

function buildModal(customId, title, leaf, prefill) {
  const defs = fieldDefs(leaf);
  const overflow = defs.length > MAX_INPUTS;
  const direct = overflow ? defs.slice(0, MAX_INPUTS - 1) : defs;
  const rest = overflow ? defs.slice(MAX_INPUTS - 1) : [];

  const rows = direct.map((option) => inputFor(option, prefill[option.name]));
  if (rest.length > 0) {
    const more = new TextInputBuilder()
      .setCustomId(MORE_FIELD)
      .setLabel("More options".slice(0, 45))
      .setStyle(TextInputStyle.Paragraph)
      .setRequired(rest.some((o) => o.required))
      .setPlaceholder(`Type as name:value - ${rest.map((o) => o.name).join(", ")}`.slice(0, 100));
    if (prefill[MORE_FIELD]) more.setValue(String(prefill[MORE_FIELD]).slice(0, 4000));
    rows.push(new ActionRowBuilder().addComponents(more));
  }
  return new ModalBuilder().setCustomId(customId).setTitle(String(title).slice(0, 45)).addComponents(...rows);
}

// What was typed in the pop-up -> command words ("name:value") + the raw text (to pre-fill a retry).
function readSubmit(submit, leaf) {
  const defs = fieldDefs(leaf);
  const overflow = defs.length > MAX_INPUTS;
  const direct = overflow ? defs.slice(0, MAX_INPUTS - 1) : defs;
  const read = (id) => {
    try {
      return String(submit.fields.getTextInputValue(id) || "").trim();
    } catch (error) {
      return "";
    }
  };
  const tokens = [];
  const typed = {};
  for (const option of direct) {
    const value = read(option.name);
    if (value === "") continue;
    typed[option.name] = value;
    tokens.push(`${option.name}:${value}`); // one word, even if the value has spaces
  }
  if (overflow) {
    const more = read(MORE_FIELD);
    if (more !== "") {
      typed[MORE_FIELD] = more;
      tokens.push(...tokenize(more));
    }
  }
  return { tokens, typed };
}

function fieldList(leaf) {
  return fieldDefs(leaf)
    .map((o) => `• **${pretty(o.name)}** (${o.required ? "required" : "optional"}) — ${o.description || ""}`.slice(0, 200))
    .join("\n");
}

// Posts a message as a reply to the person's command.
async function send(message, payload) {
  const body = { ...payload, allowedMentions: { repliedUser: false, parse: [] } };
  try {
    return await message.reply({ ...body, failIfNotExists: false });
  } catch (error) {
    return message.channel.send(body);
  }
}

// error: a UsageError with code "missing" (needs a form) or "needs_sub" (needs a choice first).
// run(tokens) -> { ok: true } | { ok: false, error }   (runs the command)
// describeError(error) -> an embed explaining a mistake
async function startForm({ message, name, error, run, describeError }) {
  const owner = message.author.id;
  const sessionId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const idOf = (action) => `textform:${sessionId}:${action}`;
  const state = { leaf: error.leaf, path: error.path, typed: error.partial || {} };
  const choosing = error.code === "needs_sub";
  const leaves = choosing ? listLeaves(error.leaf, error.path).slice(0, 25) : [];
  const label = () => `!${[name, ...state.path].join(" ")}`;

  const cancelButton = () => new ButtonBuilder().setCustomId(idOf("cancel")).setLabel("Cancel").setStyle(ButtonStyle.Secondary);
  const formButtons = (text) => [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(idOf("open")).setLabel(text).setEmoji("📝").setStyle(ButtonStyle.Primary),
      cancelButton()
    )
  ];

  const chooseView = () => ({
    embeds: [
      new EmbedBuilder()
        .setTitle(`📝 !${name}`)
        .setColor(0x3498db)
        .setDescription(
          `${error.leaf.description || ""}\n\n**What would you like to do?**\n` +
            leaves.map((l) => `• **${l.path.join(" ")}** — ${l.leaf.description || ""}`.slice(0, 200)).join("\n")
        )
    ],
    components: [
      new ActionRowBuilder().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(idOf("pick"))
          .setPlaceholder("Choose an action...")
          .addOptions(
            leaves.map((l, i) => {
              const entry = { label: l.path.join(" ").slice(0, 100), value: String(i) };
              const description = (l.leaf.description || "").slice(0, 100);
              if (description) entry.description = description;
              return entry;
            })
          )
      ),
      new ActionRowBuilder().addComponents(cancelButton())
    ]
  });

  const formView = () => ({
    embeds: [
      new EmbedBuilder()
        .setTitle(`📝 ${label()}`)
        .setColor(0x3498db)
        .setDescription(`${state.leaf.description || ""}\n\nClick **Fill in form** and enter:\n${fieldList(state.leaf)}`)
    ],
    components: formButtons("Fill in form")
  });

  const form = await send(message, choosing ? chooseView() : formView());
  const collector = form.createMessageComponentCollector({ idle: FORM_MINUTES * 60 * 1000 });
  let busy = false;
  let finished = false;

  // Runs the command; on a mistake, turns the form message into the error + a retry button.
  async function execute(tokens) {
    busy = true;
    try {
      await form.edit({ content: "", embeds: [new EmbedBuilder().setDescription(`⏳ Running **${label()}**...`).setColor(0xf1c40f)], components: [] }).catch(() => {});
      const outcome = await run(tokens);
      if (outcome.ok) {
        finished = true;
        collector.stop("done");
        await form.delete().catch(() => {});
        return;
      }
      await form
        .edit({ content: "📝 Something needs fixing. Click **Try again** to correct it:", embeds: [describeError(outcome.error)], components: formButtons("Try again") })
        .catch(() => {});
    } catch (problem) {
      console.error("[textForms] Error running a form command:", problem);
      await form.edit({ content: "⚠️ Something went wrong. Please type the command again.", embeds: [], components: [] }).catch(() => {});
      finished = true;
      collector.stop("error");
    } finally {
      busy = false;
    }
  }

  // Shows the pop-up for the current (sub)command and waits for it to be submitted.
  async function openModal(click) {
    const modalId = idOf(`modal${Date.now().toString(36)}`);
    await click.showModal(buildModal(modalId, label(), state.leaf, state.typed));
    let submit;
    try {
      submit = await click.awaitModalSubmit({
        time: FORM_MINUTES * 60 * 1000,
        filter: (m) => m.customId === modalId && m.user.id === owner
      });
    } catch (timeout) {
      return; // closed without submitting; the button is still there to try again
    }
    if (busy || finished) {
      await submit.deferUpdate().catch(() => {});
      return;
    }
    await submit.deferUpdate().catch(() => {});
    const { tokens, typed } = readSubmit(submit, state.leaf);
    state.typed = typed;
    await execute([...state.path, ...tokens]);
  }

  collector.on("collect", async (click) => {
    try {
      if (click.user.id !== owner) {
        await click.reply({ content: `🔒 Only <@${owner}> can use this form. Type the command yourself to get your own.`, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
        return;
      }
      const action = click.customId.split(":")[2];
      if (action === "cancel") {
        finished = true;
        collector.stop("cancel");
        await click.deferUpdate().catch(() => {});
        await form.delete().catch(() => {});
        return;
      }
      if (busy) {
        await click.deferUpdate().catch(() => {});
        return;
      }
      if (action === "pick") {
        const chosen = leaves[Number(click.values && click.values[0])];
        if (!chosen) {
          await click.deferUpdate().catch(() => {});
          return;
        }
        state.leaf = chosen.leaf;
        state.path = chosen.path;
        state.typed = {};
        if (fieldDefs(chosen.leaf).length === 0) {
          await click.deferUpdate().catch(() => {});
          await execute([...chosen.path]); // nothing to fill in
          return;
        }
        await openModal(click);
        return;
      }
      if (action === "open") await openModal(click);
    } catch (problem) {
      console.error("[textForms] Error handling a form click:", problem);
      busy = false;
    }
  });

  collector.on("end", (collected, reason) => {
    if (finished || reason === "done" || reason === "cancel" || reason === "error") return;
    form.edit({ content: "⌛ This form expired. Type the command again.", embeds: [], components: [] }).catch(() => {});
  });

  return form;
}

module.exports = { startForm, buildModal, readSubmit };
