// /giveaway: start, end, reroll and cancel giveaways people enter with a
// button. Everything is stored through the cynth API, so a restart or deploy
// in the middle of one loses nothing: on boot the bot reads back whatever is
// still running and carries on.
import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, DiscordAPIError, EmbedBuilder, MessageFlags,
  PermissionFlagsBits, SlashCommandBuilder, escapeMarkdown,
} from "discord.js";
import { randomInt } from "node:crypto";

const UNITS = { s: 1, m: 60, h: 3600, d: 86400, w: 604800 };
const MAX_SECONDS = 60 * UNITS.d;
const PART = /(\d+(?:\.\d+)?)\s*(weeks?|w|days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])/g;

/** "2d 12h", "90 min", "1h30m" -> seconds, or null if any of it isn't a time. */
export function parseDuration(text) {
  let total = 0;
  // Letters straight after a unit are only fine when a new number starts.
  const rest = text.toLowerCase().trim().replace(PART, (_, n, unit) => { total += Number(n) * UNITS[unit[0]]; return ""; });
  return /^(?:[\s,]|and)*$/.test(rest) && total > 0 ? Math.round(total) : null;
}

/** Up to n people from `pool` who pass `ok`, each equally likely. */
export async function draw(pool, n, ok) {
  const left = [...pool], out = [];
  while (left.length && out.length < n) {
    const [id] = left.splice(randomInt(left.length), 1);
    if (await ok(id)) out.push(id);
  }
  return out;
}

const pick = (opt) => opt.setName("giveaway").setDescription("Which giveaway").setRequired(true).setAutocomplete(true);
export const giveawayCommand = new SlashCommandBuilder()
  .setName("giveaway")
  .setDescription("Run a giveaway")
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
  .addSubcommand((s) => s.setName("start").setDescription("Start a giveaway in this channel")
    .addStringOption((o) => o.setName("prize").setDescription("What they win").setRequired(true).setMaxLength(200))
    .addStringOption((o) => o.setName("length").setDescription("How long it runs, like 30m, 12h or 3d").setRequired(true).setMaxLength(50))
    .addIntegerOption((o) => o.setName("winners").setDescription("How many people win (default 1)").setMinValue(1).setMaxValue(20)))
  .addSubcommand((s) => s.setName("end").setDescription("End a giveaway now and draw the winners").addStringOption(pick))
  .addSubcommand((s) => s.setName("reroll").setDescription("Draw a new winner for a finished giveaway").addStringOption(pick)
    .addUserOption((o) => o.setName("replace").setDescription("Only replace this winner (default: redraw all of them)")))
  .addSubcommand((s) => s.setName("cancel").setDescription("Cancel a running giveaway without a winner").addStringOption(pick))
  .toJSON();

const tags = (ids) => ids.map((id) => `<@${id}>`).join(", ");
const stamp = (at, style) => `<t:${Math.floor(Date.parse(at) / 1000)}:${style}>`;
const people = (n) => `${n} ${n === 1 ? "person" : "people"}`;
const gone = (e) => e instanceof DiscordAPIError && (e.code === 10003 || e.code === 10008);

function render(g, state) {
  const embed = new EmbedBuilder().setTitle(g.prize).setColor(state === "running" ? 0x5865f2 : 0x4e5058);
  const lines = {
    running: () => [`Ends ${stamp(g.endsAt, "R")} (${stamp(g.endsAt, "f")})`, `Winners: ${g.winnerCount}`],
    ended: () => [`Ended ${stamp(g.endsAt, "f")}`, `Won by: ${g.winners.length ? tags(g.winners) : "nobody"}`, `Entries: ${g.entries}`],
    cancelled: () => ["Cancelled"],
  }[state]();
  embed.setDescription([...lines, `Hosted by <@${g.hostId}>`].join("\n"));
  const button = new ButtonBuilder().setCustomId("giveaway:enter").setStyle(ButtonStyle.Primary)
    .setLabel(g.entries ? `Enter (${g.entries})` : "Enter");
  return {
    embeds: [embed],
    components: state === "running" ? [new ActionRowBuilder().addComponents(button)] : [],
    allowedMentions: { parse: [] },
  };
}

export function createGiveaways({ client, guildId, apiUrl, secret, canManage, log, countDelayMs = 3_000 }) {
  const pending = new Map(); // message id -> giveaway that isn't announced yet
  const finishing = new Set();
  const countTimers = new Map();
  let loaded = false, nextLoad = 0;

  async function api(method, path = "", body) {
    if (!apiUrl) throw new Error("API_INTERNAL_URL isn't set");
    const r = await fetch(`${apiUrl}/api/discord/giveaways${path}`, {
      method,
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(5_000),
    });
    const json = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(`giveaway api ${method} ${path} -> ${r.status}`), { status: r.status });
    return json;
  }

  const messageOf = async (g) => (await client.channels.fetch(g.channelId)).messages.fetch(g.messageId);
  const forget = (id) => { pending.delete(id); clearTimeout(countTimers.get(id)); countTimers.delete(id); };

  // The number on the button, updated at most once every few seconds.
  function refreshCount(id) {
    if (countTimers.has(id)) return;
    countTimers.set(id, setTimeout(async () => {
      countTimers.delete(id);
      const g = pending.get(id);
      if (!g || finishing.has(id)) return;
      try { await (await messageOf(g)).edit(render(g, "running")); }
      catch (e) { log("info", "giveaway count failed:", e?.message ?? e); }
    }, countDelayMs));
  }

  async function stillHere(userId) {
    const guild = await client.guilds.fetch(guildId);
    try { await guild.members.fetch({ user: userId, force: true }); return true; }
    catch (e) { if (e instanceof DiscordAPIError && (e.code === 10007 || e.code === 10013)) return false; throw e; }
  }

  /** Close, draw, post. Each step is saved, so it can be run again after a
   * crash or an error without changing who won. */
  async function finish(id) {
    if (finishing.has(id)) return "busy";
    finishing.add(id);
    try {
      const { giveaway: g, entrants } = await api("POST", `/${id}/close`);
      let message;
      try { message = await messageOf(g); } catch (e) {
        if (!gone(e)) throw e;
        await api("DELETE", `/${id}`); // someone deleted it: nothing left to end
        forget(id);
        return "gone";
      }
      if (!g.winners) {
        const winners = await draw(entrants, g.winnerCount, stillHere);
        g.winners = (await api("PUT", `/${id}/winners`, { winners, was: null })).winners;
      }
      await message.edit(render(g, "ended"));
      await announce(message, g.winners, g.winners.length
        ? `${tags(g.winners)} won **${escapeMarkdown(g.prize)}**`
        : `nobody entered the giveaway for **${escapeMarkdown(g.prize)}**`);
      await api("POST", `/${id}/announced`);
      forget(id);
      return "done";
    } finally { finishing.delete(id); }
  }

  const announce = (message, winners, content) => message.channel.send({
    content, allowedMentions: { parse: [], users: winners },
    reply: { messageReference: message.id, failIfNotExists: false },
  });

  async function start(ix) {
    const seconds = parseDuration(ix.options.getString("length", true));
    const prize = ix.options.getString("prize", true).trim();
    if (!prize) return "it needs a prize";
    if (!seconds) return "I didn't get that length. try something like `30m`, `12h` or `3d`";
    if (seconds < 10 || seconds > MAX_SECONDS) return "the length has to be between 10 seconds and 60 days";
    const g = {
      channelId: ix.channelId, hostId: ix.user.id, prize, winnerCount: ix.options.getInteger("winners") ?? 1,
      endsAt: new Date(Date.now() + seconds * 1000).toISOString(), entries: 0,
    };
    let message;
    try { message = await (await client.channels.fetch(ix.channelId)).send(render(g, "running")); }
    catch (e) {
      log("info", "giveaway post failed:", e?.message ?? e);
      return "I couldn't post here. check that I can view this channel, send messages and embed links";
    }
    g.messageId = message.id;
    try {
      const { entries, ...row } = g;
      await api("POST", "", row);
    } catch (e) {
      await message.delete().catch(() => {});
      throw e;
    }
    pending.set(g.messageId, g);
    return `started. it ends ${stamp(g.endsAt, "R")}`;
  }

  async function reroll(id, replace) {
    const g = (await api("GET", "?state=recent")).giveaways.find((x) => x.messageId === id);
    if (!g) return "pick a finished giveaway from the list";
    if (replace && !g.winners.includes(replace.id)) return "they didn't win that one";
    const { entrants } = await api("POST", `/${id}/close`);
    const keep = replace ? g.winners.filter((w) => w !== replace.id) : [];
    // Nobody who already won it once can be drawn again.
    const fresh = await draw(entrants.filter((e) => !g.drawn.includes(e)), replace ? 1 : g.winnerCount, stillHere);
    if (!fresh.length) return "there's nobody left to draw";
    const winners = [...keep, ...fresh];
    const saved = await api("PUT", `/${id}/winners`, { winners, was: g.winners });
    if (!saved.saved) return "someone else just rerolled that one";
    const message = await messageOf(g).catch((e) => { if (gone(e)) return null; throw e; });
    if (!message) return `the giveaway message is gone, so I didn't post it. new: ${tags(fresh)}`;
    await message.edit(render({ ...g, winners }, "ended"));
    await announce(message, fresh, `reroll: ${tags(fresh)} won **${escapeMarkdown(g.prize)}**`);
    return `rerolled: ${tags(fresh)}`;
  }

  async function cancel(id) {
    const g = pending.get(id);
    if (!g || finishing.has(id)) return "pick a running giveaway from the list";
    await api("DELETE", `/${id}`);
    forget(id);
    try { await (await messageOf(g)).edit(render(g, "cancelled")); } catch (e) { if (!gone(e)) throw e; }
    return "cancelled";
  }

  async function command(ix) {
    if (!canManage(ix)) { await ix.reply({ content: "only the ceo role can use that", flags: MessageFlags.Ephemeral }); return; }
    await ix.deferReply({ flags: MessageFlags.Ephemeral });
    const sub = ix.options.getSubcommand();
    let text;
    try {
      const id = sub === "start" ? null : ix.options.getString("giveaway", true);
      if (sub === "start") text = await start(ix);
      else if (sub === "cancel") text = await cancel(id);
      else if (sub === "reroll") text = await reroll(id, ix.options.getUser("replace"));
      else if (!pending.has(id)) text = "pick a running giveaway from the list";
      else text = { done: "ended", gone: "its message was deleted, so I removed it", busy: "it's already ending" }[await finish(id)];
    } catch (e) {
      log("info", `giveaway ${sub} failed:`, e?.message ?? e);
      text = "that didn't work, try again in a minute";
    }
    await ix.editReply({ content: text, allowedMentions: { parse: [] } });
  }

  async function suggest(ix) {
    let list = [];
    if (canManage(ix)) {
      list = ix.options.getSubcommand() === "reroll" ? (await api("GET", "?state=recent")).giveaways : [...pending.values()];
    }
    const typed = String(ix.options.getFocused()).toLowerCase();
    await ix.respond(list.filter((g) => g.prize.toLowerCase().includes(typed)).slice(0, 25)
      .map((g) => ({ name: `${g.prize.slice(0, 70)} (${people(g.entries)})`, value: g.messageId })));
  }

  // Enter button on the giveaway, Leave button on the private reply.
  async function button(ix) {
    const [, action, leaveId] = ix.customId.split(":");
    const enter = action === "enter";
    const id = enter ? ix.message.id : leaveId;
    if (enter) await ix.deferReply({ flags: MessageFlags.Ephemeral }); else await ix.deferUpdate();
    let content, components = [];
    try {
      const r = await api(enter ? "PUT" : "DELETE", `/${id}/entries/${ix.user.id}`);
      const g = pending.get(id);
      if (g && r.changed) { g.entries = r.entries; refreshCount(id); }
      content = !enter ? "you left the giveaway" : r.changed ? "you're in, good luck" : "you're already in";
      if (enter) {
        components = [new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId(`giveaway:leave:${id}`).setLabel("Leave").setStyle(ButtonStyle.Secondary))];
      }
    } catch (e) {
      if (e.status === 409 || e.status === 404) content = "this giveaway is over";
      else { log("info", "giveaway entry failed:", e?.message ?? e); content = "that didn't work, try again in a minute"; }
    }
    await ix.editReply({ content, components });
  }

  /** True if the interaction was a giveaway one. Never throws. */
  async function handle(ix) {
    const run = ix.isButton() && ix.customId.startsWith("giveaway:") ? button
      : ix.commandName !== "giveaway" ? null
      : ix.isAutocomplete() ? suggest
      : ix.isChatInputCommand() ? command : null;
    if (!run) return false;
    try { await run(ix); } catch (e) { log("info", "giveaway failed:", e?.message ?? e); }
    return true;
  }

  /** Runs every second: ends whatever is due. */
  async function tick(now = Date.now()) {
    if (!apiUrl) return;
    if (!loaded) {
      if (now < nextLoad) return;
      nextLoad = now + 30_000;
      try {
        for (const g of (await api("GET")).giveaways) if (!pending.has(g.messageId)) {
          pending.set(g.messageId, g);
          if (Date.parse(g.endsAt) > now) refreshCount(g.messageId);
        }
        loaded = true;
        log("info", `giveaways running: ${pending.size}`);
      } catch (e) { log("info", "giveaways not loaded, trying again in 30s:", e?.message ?? e); return; }
    }
    await Promise.all([...pending.values()].map(async (g) => {
      if (Date.parse(g.endsAt) > now || now < (g.retryAt ?? 0) || finishing.has(g.messageId)) return;
      try { await finish(g.messageId); } catch (e) {
        // Only our API saying so: Discord has 404s of its own.
        if (!(e instanceof DiscordAPIError) && e.status === 404) { forget(g.messageId); return; }
        g.retryAt = now + 60_000;
        log("info", "giveaway didn't finish, trying again in 60s:", e?.message ?? e);
      }
    }));
  }

  return { handle, tick };
}
