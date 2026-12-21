// cynth discord bot
//
// Logs into Discord as a bot, exposes a tiny HTTP API on BOT_PORT (default
// 4000). The cynth API calls /assign when a user finishes linking their
// Discord account -- the bot grants the configured role and renames the
// member to their panel username. /revoke takes the role away. Nothing in
// here reads user input from Discord itself; this service is purely a
// one-way mutation sink driven by the API.
//
// Required env:
//   DISCORD_TOKEN         bot token from Discord Developer Portal
//   DISCORD_GUILD_ID      the server id the bot manages
//   DISCORD_USER_ROLE_ID  the "User" role to grant/revoke
//   BOT_SHARED_SECRET     same string the API sends as Bearer
//
// Optional:
//   BOT_PORT              default 4000
//   BOT_LOG_LEVEL         "info" (default) or "debug"

import { Client, GatewayIntentBits, DiscordAPIError } from "discord.js";
import http from "node:http";
import { timingSafeEqual } from "node:crypto";

const {
  DISCORD_TOKEN,
  DISCORD_GUILD_ID,
  DISCORD_USER_ROLE_ID,
  BOT_SHARED_SECRET,
  BOT_PORT = "4000",
  BOT_LOG_LEVEL = "info",
} = process.env;

for (const [k, v] of Object.entries({
  DISCORD_TOKEN, DISCORD_GUILD_ID, DISCORD_USER_ROLE_ID, BOT_SHARED_SECRET,
})) {
  if (!v) { console.error(`missing env: ${k}`); process.exit(1); }
}

const log = (lvl, ...args) => {
  if (lvl === "debug" && BOT_LOG_LEVEL !== "debug") return;
  console.log(`[${new Date().toISOString()}] [${lvl}]`, ...args);
};

// Server Members Intent is required to fetch arbitrary members by id (so
// the bot can act on a user who's in the guild but not in its cache yet).
// GuildMessages + MessageContent are required to see prefix commands like
// ",roll" in text channels. All three must ALSO be enabled in the dev
// portal under Bot -> Privileged Intents.
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

// ---- prefix commands ----
// All commands start with this character and run from chat messages.
const PREFIX = ",";
// Per-user last d6 roll. Lets ",roll" detect back-to-back 1s for snake
// eyes. In-memory on purpose: resets on bot restart, no DB involved.
const lastRoll = new Map();

// One-line fortunes for ,fortune. Mix of classic cookie wisdom and
// deadpan silliness. No emoji, no attribution, one line each.
const FORTUNES = [
  "A journey of a thousand miles begins with a single step",
  "Your lucky numbers are 4, 8, 15, 16, 23, 42",
  "You will find happiness in an unexpected place",
  "Trouble sleeps when it has a bed to go back to",
  "The best time to plant a tree was 20 years ago; the second best time is now",
  "A closed mouth gathers no foot",
  "You are not the strange one; everyone else is",
  "Patience is bitter but its fruit is sweet",
  "The early bird gets the worm; the second mouse gets the cheese",
  "Do not fear what you cannot see; fear what is right next to you",
  "You will meet someone new today, and they will owe you money",
  "An opportunity disguised as hard work is still just hard work",
  "A quiet person has a loud mind",
  "Your next idea will be the one that sticks",
  "Not every door is meant to be opened; some are locked for a reason",
  "The shortest distance between two points is through the wall",
  "If it looks too good to be true, it's probably a mimic",
  "You have been chosen; you just don't know by whom",
  "Someone is thinking of you right now, which is unsettling",
  "Trust the process, but verify the paperwork",
  "Eat the frog first; it is only going to get bigger",
  "Fortune favors the bold, but insurance favors the careful",
  "Ask the question; the answer is already yes",
  "You will receive unexpected news from a distant acquaintance",
  "A late reply is still a reply",
  "Today is a good day to touch grass",
  "Beware of the man who gives you free advice",
  "Lost socks always return, but not always to the right drawer",
  "Someday the thing you keep putting off will be easy",
  "The only way out is through",
];

// Templates for ,kill @user. {killer} and {victim} get substituted.
// Silly, no gore, past tense.
const KILL_METHODS = [
  "{killer} dropped a piano on {victim}",
  "{killer} fed {victim} to a shark that was just passing through",
  "{killer} challenged {victim} to a staring contest; {victim} did not win",
  "{killer} yeeted {victim} into the sun",
  "{killer} deleted {victim}'s system32",
  "{killer} replaced {victim}'s coffee with decaf; it did not go well",
  "{killer} explained Kubernetes to {victim} until {victim} evaporated",
  "{killer} unplugged {victim}",
  "{killer} told {victim} a knock-knock joke with no punchline",
  "{killer} buried {victim} under an avalanche of unread emails",
  "{killer} challenged {victim} to a Dark Souls boss and walked away",
  "{killer} handed {victim} a controller with no batteries, then left",
  "{killer} opened {victim}'s laptop camera; {victim} cringed into dust",
  "{killer} let {victim} read the group chat all at once",
  "{killer} invited {victim} to a two-hour meeting with no agenda",
  "{killer} gave {victim} the wifi password from three apartments ago",
  "{killer} rickrolled {victim} one too many times",
  "{killer} finally pushed {victim} off the leaderboard",
  "{killer} fed {victim} to the group project",
  "{killer} told {victim} the ending of the show they're watching",
];

// Classic Magic 8-Ball lines: 10 affirmative, 5 non-committal, 5 negative.
const EIGHT_BALL_ANSWERS = [
  "It is certain",
  "It is decidedly so",
  "Without a doubt",
  "Yes definitely",
  "You may rely on it",
  "As I see it, yes",
  "Most likely",
  "Outlook good",
  "Yes",
  "Signs point to yes",
  "Reply hazy, try again",
  "Ask again later",
  "Better not tell you now",
  "Cannot predict now",
  "Concentrate and ask again",
  "Don't count on it",
  "My reply is no",
  "My sources say no",
  "Outlook not so good",
  "Very doubtful",
];

client.on("messageCreate", async (msg) => {
  if (msg.author.bot) return;

  // Prefix command branch. Open to everyone in the guild for now.
  if (msg.content.startsWith(PREFIX)) {
    if (!msg.inGuild()) return;
    const parts = msg.content.slice(PREFIX.length).trim().split(/\s+/);
    const cmd = (parts[0] ?? "").toLowerCase();

    if (cmd === "roll") {
      const roll = 1 + Math.floor(Math.random() * 6);
      const prev = lastRoll.get(msg.author.id);
      lastRoll.set(msg.author.id, roll);
      // Two 1s in a row from the same user = snake eyes. The spoken form
      // preserves the "1" at the front so the output is still the number
      // first, then the flourish.
      const body = roll === 1 && prev === 1 ? "1... snakeyes" : String(roll);
      try { await msg.channel.send(body); } catch (e) { log("info", "roll send failed:", e?.message ?? e); }
    } else if (cmd === "8ball") {
      // Any text after ",8ball" is the (optional) question; the answer is
      // random regardless. Picking one line, no shake sound, no emoji.
      const answer = EIGHT_BALL_ANSWERS[Math.floor(Math.random() * EIGHT_BALL_ANSWERS.length)];
      try { await msg.channel.send(answer); } catch (e) { log("info", "8ball send failed:", e?.message ?? e); }
    } else if (cmd === "fortune") {
      const line = FORTUNES[Math.floor(Math.random() * FORTUNES.length)];
      try { await msg.channel.send(line); } catch (e) { log("info", "fortune send failed:", e?.message ?? e); }
    } else if (cmd === "avatar") {
      // ",avatar"          -> author's own avatar
      // ",avatar @user"    -> mentioned user's avatar
      // Discord auto-embeds a bare image URL, so plain-text output still
      // renders the picture inline. Extension "png" forces a static image
      // even if the user has an animated avatar, matching the no-emoji feel.
      const target = msg.mentions.users.first() ?? msg.author;
      const url = target.displayAvatarURL({ size: 1024, extension: "png" });
      try { await msg.channel.send(url); } catch (e) { log("info", "avatar send failed:", e?.message ?? e); }
    } else if (cmd === "tiktok" || cmd === "tt") {
      // ",tiktok <url>" -- Discord's built-in TikTok embed doesn't play
      // video inline; swapping the host to vxtiktok.com returns a
      // Discord-friendly embed that plays the video. vxtiktok also
      // resolves short links (vm./vt.) and ignores tracking params, so
      // we normalize to the bare "vxtiktok.com" host and drop the query
      // string. Non-TikTok URLs are silently ignored.
      const rest = parts.slice(1).join(" ").trim();
      const match = rest.match(/https?:\/\/\S+/);
      if (!match) return;
      try {
        const u = new URL(match[0]);
        if (!u.hostname.toLowerCase().endsWith("tiktok.com")) return;
        u.hostname = "vxtiktok.com";
        u.search = "";
        await msg.channel.send(u.toString());
      } catch (e) { log("info", "tiktok send failed:", e?.message ?? e); }
    } else if (cmd === "kill") {
      // ",kill @user"  -> kill the mentioned member
      // ",kill"        -> no target means the killer yeets themselves
      const victim = msg.mentions.members?.first() ?? msg.member;
      const killerName = msg.member?.displayName ?? msg.author.username;
      const victimName = victim?.displayName ?? victim?.user?.username ?? killerName;
      const template = KILL_METHODS[Math.floor(Math.random() * KILL_METHODS.length)];
      const line = template.replaceAll("{killer}", killerName).replaceAll("{victim}", victimName);
      try { await msg.channel.send(line); } catch (e) { log("info", "kill send failed:", e?.message ?? e); }
    }
    return;
  }

  // Explicit @mention branch -- reply "hi". Only trips when the bot's
  // mention token is in the message text, so Discord's Reply-button
  // auto-ping (which doesn't embed the token in content) is ignored
  // and the bot can't end up in a reply loop with itself.
  const me = client.user?.id;
  if (me && (msg.content.includes(`<@${me}>`) || msg.content.includes(`<@!${me}>`))) {
    try { await msg.reply("hi"); } catch (e) { log("info", "mention reply failed:", e?.message ?? e); }
  }
});

client.once("clientReady", () => {
  log("info", `bot online as ${client.user.tag} (${client.user.id})`);
});

async function assign(discordId, nickname) {
  const guild = await client.guilds.fetch(DISCORD_GUILD_ID);
  // .fetch(id) always hits the API -- intentional; a stale cached member
  // can be gone from the guild, and we want a clean 404 in that case.
  const member = await guild.members.fetch(discordId);

  // Add the role first, then set the nickname. If the nickname set fails
  // (user's top role higher than the bot's, or the bot lacks Manage
  // Nicknames), the role was still granted -- that's the important part.
  if (!member.roles.cache.has(DISCORD_USER_ROLE_ID)) {
    await member.roles.add(DISCORD_USER_ROLE_ID, "cynth link");
  }
  if (nickname && member.nickname !== nickname) {
    try {
      await member.setNickname(nickname, "cynth link");
    } catch (e) {
      // 50013 "Missing Permissions" is expected if the target user has a
      // role above the bot's. Log and continue; the role grant still
      // succeeded, which is the primary win.
      if (e instanceof DiscordAPIError && e.code === 50013) {
        log("info", `nickname set skipped for ${discordId}: higher role than bot`);
      } else {
        throw e;
      }
    }
  }
}

async function revoke(discordId) {
  const guild = await client.guilds.fetch(DISCORD_GUILD_ID);
  const member = await guild.members.fetch(discordId).catch(() => null);
  // Already gone from the guild -- treat as success. There's nothing to do.
  if (!member) return;
  if (member.roles.cache.has(DISCORD_USER_ROLE_ID)) {
    await member.roles.remove(DISCORD_USER_ROLE_ID, "cynth unlink");
  }
  // Leaving the nickname alone on unlink is deliberate (see the project
  // design: "Just remove the role, leave them in server").
}

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(body));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => { data += c; if (data.length > 16 * 1024) reject(new Error("too_big")); });
    req.on("end", () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch { reject(new Error("bad_json")); }
    });
    req.on("error", reject);
  });
}

const server = http.createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/health") {
    return send(res, 200, { ok: true, ready: client.isReady() });
  }

  // Everything else requires the shared secret. constant-time compare on
  // same-length strings only (the fast-path length check is also constant
  // as far as an attacker can measure).
  const auth = req.headers.authorization ?? "";
  const got = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  const want = BOT_SHARED_SECRET;
  if (got.length !== want.length || !timingSafeEqual(Buffer.from(got), Buffer.from(want))) {
    return send(res, 401, { error: "unauthorized" });
  }

  if (!client.isReady()) return send(res, 503, { error: "not_ready" });

  if (req.method === "POST" && (req.url === "/assign" || req.url === "/revoke")) {
    let body;
    try { body = await readJson(req); }
    catch (e) { return send(res, 400, { error: e.message }); }

    const discordId = String(body.discord_id ?? "");
    if (!/^\d{5,25}$/.test(discordId)) return send(res, 400, { error: "bad_discord_id" });

    try {
      if (req.url === "/assign") {
        const nickname = body.nickname ? String(body.nickname).slice(0, 32) : null;
        await assign(discordId, nickname);
      } else {
        await revoke(discordId);
      }
      return send(res, 200, { ok: true });
    } catch (e) {
      if (e instanceof DiscordAPIError) {
        log("info", `${req.url} discord error ${e.code}: ${e.message}`);
        // 10007 Unknown Member -- user isn't in the guild.
        if (e.code === 10007) return send(res, 404, { error: "not_in_guild" });
        return send(res, 502, { error: "discord_error", code: e.code });
      }
      log("info", `${req.url} unexpected:`, e);
      return send(res, 500, { error: "server_error" });
    }
  }

  send(res, 404, { error: "not_found" });
});

// Bind to all interfaces inside the compose network. No ports: mapping in
// compose, so this port is never exposed to the public internet.
server.listen(Number(BOT_PORT), () => {
  log("info", `http listening on :${BOT_PORT}`);
});

client.login(DISCORD_TOKEN).catch((e) => {
  console.error("discord login failed:", e);
  process.exit(1);
});

// Graceful shutdown so docker stop doesn't leave sessions hanging.
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, async () => {
    log("info", `shutting down on ${sig}`);
    server.close();
    try { await client.destroy(); } catch {}
    process.exit(0);
  });
}
