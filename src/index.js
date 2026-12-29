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
//   DISCORD_RELEASE_CHANNEL_ID  where release posts go. Required for the
//                         /announce endpoint; /release falls back to the
//                         channel it's used in
//   DISCORD_RELEASE_ROLE_ID  the only role that can use /release and /giveaway
//                         (defaults to the ceo role)
//   INSTAGRAM_EMBED_HOSTS comma-separated embed hosts for /instagram, best first

import {
  Client, GatewayIntentBits, DiscordAPIError,
  REST, Routes, SlashCommandBuilder, AttachmentBuilder, MessageFlags,
  ActionRowBuilder, ChannelType, EmbedBuilder, ModalBuilder, PermissionFlagsBits,
  TextInputBuilder, TextInputStyle,
} from "discord.js";
import http from "node:http";
import { timingSafeEqual } from "node:crypto";
import { imageToGif } from "./togif.js";
import { captionImage } from "./caption.js";
import { createGiveaways, giveawayCommand } from "./giveaway.js";
import { changeSpeed, deepfry } from "./effects.js";
import { parseTweet, tweetMedia, tweetLink, instagramPath, instagramMedia, instagramLink } from "./embeds.js";

const {
  DISCORD_TOKEN,
  DISCORD_GUILD_ID,
  DISCORD_USER_ROLE_ID,
  // Optional: role granted on top of User when the linked account's
  // effectiveTier is "beta". If unset, beta users just get the User role.
  DISCORD_BETA_ROLE_ID,
  BOT_SHARED_SECRET,
  BOT_PORT = "4000",
  BOT_LOG_LEVEL = "info",
  // Bot -> API callbacks: /userinfo looks up the cynth profile, and
  // /giveaway keeps its giveaways there. Both optional; if either is unset,
  // /userinfo quietly omits the profile line. /giveaway needs API_INTERNAL_URL.
  API_INTERNAL_URL,
  PANEL_URL,
  DISCORD_RELEASE_CHANNEL_ID,
  DISCORD_RELEASE_ROLE_ID,
  INSTAGRAM_EMBED_HOSTS = "kkinstagram.com,kirkstagram.com,vxinstagram.com",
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

// One-line fortunes for ,fortune. Dry and a bit too specific. No emoji, no
// attribution, one line each.
const FORTUNES = [
  "You will win an argument tonight, three hours after it ended, in the shower",
  "Someone is typing. They will stop. You will never know",
  "The bug is in the part you were sure about",
  "You will say \"one more game\" and mean it four separate times",
  "Your sleep schedule has filed a missing persons report",
  "A great opportunity is coming. It is in your spam folder",
  "The person you are avoiding is also avoiding you. Enjoy the peace",
  "You will soon be right about something and nobody will care",
  "Your package is out for delivery. It has been out for delivery for years",
  "He who says \"quick question\" does not have a quick question",
  "You will open the fridge again. Nothing will have changed",
  "Today you will be perceived. Prepare accordingly",
  "Your future is bright. Turn the brightness down, it's 4am",
  "Somebody screenshotted that",
  "You already know the answer. You are just asking around for a better one",
  "The group chat without you in it is doing fine",
  "Your ping is not the problem",
  "A stranger will wave at you today. They will be waving at the person behind you",
  "It works on your machine. Your machine is lying",
  "You will find what you lost right after you buy a new one",
  "Big changes are coming. Restart to apply them",
  "Wealth is on its way to you. It has stopped for food",
  "You will hit every green light on the day you are early",
  "Your main character arc begins shortly after this nap",
  "The fortune you wanted was the one before this",
  "Do not send that message. You know the one",
  "An old friend will reach out soon. It is a crypto thing",
  "You will be asked to say something about yourself. You will forget everything about yourself",
  "Temporary fixes live longest",
  "The cat knows what you did",
  "You are one good night's sleep away from having no excuses",
  "Confidence is knowing the way. Wisdom is quietly checking the map",
  "Your next haircut will be a learning experience",
  "Check the oven",
  "You will trip slightly in public and turn it into a jog",
  "The mute button will betray you exactly once. Choose your words",
  "Luck is on your side, but it is on its phone",
  "Tomorrow you will do everything you put off today, says you, every day",
  "Your aura is fine. It's the profile picture",
  "A door will close. You will pull it when it says push",
  "Someone out there thinks you are cool. They have not seen your search history",
  "Good things come to those who wait. Better things went to whoever got there first",
  "Your lucky numbers are 404, 502 and 503",
  "The loading bar is made up. So is most of this",
  "You will peak at a very inconvenient time",
  "Trust your gut, except about that leftover rice",
  "You will be remembered for something small and embarrassing",
  "Nobody noticed. You can stop thinking about it now",
  "You have three unread messages and one of them matters",
  "This fortune is unavailable in your region",
];

// GIF links for ",gif". Mix of Discord CDN, Tenor, Klipy, and twitter
// video-to-gif converters. Note: Discord CDN URLs carry signed expiry
// query params (ex/is/hm) and die after a few weeks -- those will need
// refreshing periodically or the message will show a broken link.
const GIFS = [
  "https://klipy.com/gifs/lebron-lebron-james-118",
  "https://cdn.discordapp.com/attachments/1427442600549552189/1522755459247898654/togif.gif?ex=6b2a67c8&is=6b291648&hm=70a0673ad81fc50152fe9790e39ea2547f40892637f6048e0f4d4b06ea280f9f&",
  "https://tenor.com/view/gdfactoryclips-gdfactory-gdfactory-mj-michael-jordan-face-palm-gdfactoryedits-mj-gif-9927990067014087676",
  "https://klipy.com/gifs/dr-donut-smoking",
  "https://gifconvert.vxtwitter.com/convert.avif?url=https://video.twimg.com/tweet_video/HP-QQblWcAA6I-J.mp4",
  "https://cdn.discordapp.com/attachments/1369215514563313746/1448168441684033647/attachment.gif?ex=6b2aa436&is=6b2952b6&hm=61e3ee77fe05b8db643e239015f80e0ccb50f97ea86fe32026df6ad1df2dac51&",
  "https://cdn.discordapp.com/attachments/1113022192783982633/1579948831989039276/attachment.gif?ex=6b2a2c43&is=6b28dac3&hm=55c13e97c1f6a7f49c4d6d3f3dcba5326e941fbe9b6aa3882b20c0ccab0f6f5b&",
];

// Templates for ,kill @user. {killer} and {victim} get substituted.
const KILL_METHODS = [
  "{killer} punched {victim} to death",
  "{killer} shot {victim}",
  "{killer} shot {victim} in the back and called it a fair fight",
  "{killer} headshot {victim} from 400 meters away",
  "{killer} no-scoped {victim} off a rooftop",
  "{killer} emptied a full mag into {victim} and only hit once. it was enough",
  "{killer} stabbed {victim} in the back",
  "{killer} brought a knife to {victim}'s gunfight and still won",
  "{killer} beat {victim} to death with a frying pan",
  "{killer} beat {victim} to death with their own shoe",
  "{killer} took {victim} out with a crowbar",
  "{killer} cut {victim} in half with a katana",
  "{killer} put an axe through {victim}",
  "{killer} shot {victim} full of arrows",
  "{killer} ran {victim} over, then reversed to make sure",
  "{killer} hit {victim} with a bus. nobody knows where the bus came from",
  "{killer} pushed {victim} off a cliff",
  "{killer} kicked {victim} into a volcano",
  "{killer} threw {victim} into a woodchipper",
  "{killer} threw {victim} out of a plane and kept the parachute",
  "{killer} blew {victim} up. they're still finding pieces",
  "{killer} left a grenade in {victim}'s pocket",
  "{killer} called an airstrike on {victim}",
  "{killer} set {victim} on fire and roasted marshmallows",
  "{killer} electrocuted {victim}",
  "{killer} poisoned {victim}'s drink",
  "{killer} fed {victim} to a shark",
  "{killer} let the bears have {victim}",
  "{killer} dropped a piano on {victim}",
  "{killer} buried {victim} alive",
  "{killer} snapped {victim}'s neck",
  "{killer} launched {victim} into the sun",
  "{killer} hired a hitman for {victim}. it cost $4",
  "{killer} finished {victim} off and took their loot",
];

// For ,kill with nobody (or yourself) mentioned. Only silly accidents: the
// ones above would read as suicide with the same name twice.
const OWN_DEATHS = [
  "{victim} slipped on a banana peel and died",
  "{victim} got flattened by a falling piano",
  "{victim} was eaten by a shark. in a swimming pool",
  "{victim} got hit by a bus while looking at their phone",
  "{victim} tried to pet a bear",
  "{victim} fell down the stairs and hit every single one",
  "{victim} was struck by lightning. twice",
  "{victim} got crushed by a vending machine that owed them a snack",
  "{victim} was trampled by a flock of geese",
  "{victim} got hit by a meteor. what are the odds",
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
    } else if (cmd === "banner") {
      // Banners aren't in the cached user object, so force a fresh fetch.
      const target = msg.mentions.users.first() ?? msg.author;
      try {
        const user = await client.users.fetch(target.id, { force: true });
        await msg.channel.send(user.bannerURL({ size: 1024 }) ?? "no banner set");
      } catch (e) { log("info", "banner failed:", e?.message ?? e); }
    } else if (cmd === "help") {
      // Single multi-line text block, backticks around each command for
      // monospace rendering. Kept in sync by hand -- if a command is
      // added below, add its line here too. /release and /giveaway are left
      // out on purpose.
      const lines = [
        "**prefix commands**",
        "`,roll` — rolls a d6 (snake eyes on back-to-back 1s)",
        "`,8ball [question]` — magic 8-ball",
        "`,fortune` — random fortune",
        "`,avatar [@user]` — avatar link (self if no user)",
        "`,banner [@user]` — profile banner (self if no user)",
        "`,gif` — random gif from the pool",
        "`,kill [@user]` — silly rp kill",
        "`,help` — this list",
        "",
        "**slash commands**",
        "`/tiktok <url>` — fetch a TikTok video as an attachment",
        "`/twitter <url>` — fetch a tweet's video or images as attachments",
        "`/instagram <url>` — fetch an Instagram post or reel as an attachment",
        "`/togif <image>` — convert an image to a gif",
        "`/caption <image> <text>` — add a caption above an image or gif",
        "`/deepfry <image>` — deep fry an image or gif",
        "`/speed <gif> <speed> [reverse]` — speed up, slow down or reverse a gif",
        "`/userinfo [user]` — user info, includes cynth profile if linked",
      ];
      try { await msg.channel.send({ content: lines.join("\n"), allowedMentions: { parse: [] } }); }
      catch (e) { log("info", "help send failed:", e?.message ?? e); }
    } else if (cmd === "gif") {
      const url = GIFS[Math.floor(Math.random() * GIFS.length)];
      try { await msg.channel.send(url); } catch (e) { log("info", "gif send failed:", e?.message ?? e); }
    } else if (cmd === "kill") {
      // ",kill @user"  -> kill the mentioned member
      // ",kill"        -> no target means the killer has an accident
      const victim = msg.mentions.members?.first() ?? msg.member;
      const killerName = msg.member?.displayName ?? msg.author.username;
      const victimName = victim?.displayName ?? victim?.user?.username ?? killerName;
      const own = !victim || (victim.user?.id ?? victim.id) === msg.author.id;
      const lines = own ? OWN_DEATHS : KILL_METHODS;
      const template = lines[Math.floor(Math.random() * lines.length)];
      const line = template.replaceAll("{killer}", () => killerName).replaceAll("{victim}", () => victimName);
      try { await msg.channel.send({ content: line, allowedMentions: { parse: [] } }); } catch (e) { log("info", "kill send failed:", e?.message ?? e); }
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

// ---- slash commands ----
// Registered on the configured guild only, so changes land instantly (vs
// up to an hour for globals). A re-register on every boot is idempotent
// -- Discord upserts by name.
const SLASH_COMMANDS = [
  giveawayCommand,
  new SlashCommandBuilder()
    .setName("tiktok")
    .setDescription("Fetch a TikTok video and post it as a file")
    .addStringOption((opt) =>
      opt.setName("url").setDescription("TikTok URL (full or short link)").setRequired(true),
    )
    .toJSON(),
  new SlashCommandBuilder()
    .setName("togif")
    .setDescription("Convert an image to a GIF")
    .addAttachmentOption((opt) =>
      opt.setName("image").setDescription("Image to convert (PNG, JPG, WebP...)").setRequired(true),
    )
    .toJSON(),
  new SlashCommandBuilder()
    .setName("caption")
    .setDescription("Add a caption above an image or GIF")
    .addAttachmentOption((opt) =>
      opt.setName("image").setDescription("Image or GIF to caption").setRequired(true),
    )
    .addStringOption((opt) =>
      opt.setName("text").setDescription("Caption text").setRequired(true).setMaxLength(200),
    )
    .toJSON(),
  new SlashCommandBuilder()
    .setName("twitter")
    .setDescription("Fetch a tweet's video or images and post them as files")
    .addStringOption((opt) =>
      opt.setName("url").setDescription("Link to the tweet").setRequired(true),
    )
    .toJSON(),
  new SlashCommandBuilder()
    .setName("instagram")
    .setDescription("Fetch an Instagram post or reel and post it as a file")
    .addStringOption((opt) =>
      opt.setName("url").setDescription("Link to the post or reel").setRequired(true),
    )
    .toJSON(),
  new SlashCommandBuilder()
    .setName("release")
    .setDescription("Post a release announcement")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addChannelOption((opt) =>
      opt.setName("channel").setDescription("Where to post (defaults to the release channel)")
        .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement),
    )
    .addRoleOption((opt) => opt.setName("ping").setDescription("Role to ping"))
    .toJSON(),
  new SlashCommandBuilder()
    .setName("deepfry")
    .setDescription("Deep fry an image or GIF")
    .addAttachmentOption((opt) =>
      opt.setName("image").setDescription("Image or GIF to fry").setRequired(true),
    )
    .toJSON(),
  new SlashCommandBuilder()
    .setName("speed")
    .setDescription("Speed up, slow down or reverse a GIF")
    .addAttachmentOption((opt) =>
      opt.setName("gif").setDescription("GIF to change").setRequired(true),
    )
    .addNumberOption((opt) =>
      opt.setName("speed").setDescription("2 is twice as fast, 0.5 is half speed").setRequired(true)
        .setMinValue(0.1).setMaxValue(10),
    )
    .addBooleanOption((opt) => opt.setName("reverse").setDescription("Play it backwards"))
    .toJSON(),
  new SlashCommandBuilder()
    .setName("userinfo")
    .setDescription("Show info about a user, with their cynth profile if linked")
    .addUserOption((opt) =>
      opt.setName("user").setDescription("User to look up (defaults to you)").setRequired(false),
    )
    .toJSON(),
];

// Ask the cynth API whether a Discord user id is linked to a panel
// account. Returns {username, seq} if linked, null otherwise. Non-fatal
// for /userinfo -- a failed lookup just means we skip the cynth line.
async function apiLookupByDiscord(discordId) {
  if (!API_INTERNAL_URL) return null;
  try {
    const r = await fetch(`${API_INTERNAL_URL}/api/discord/lookup/${discordId}`, {
      headers: { authorization: `Bearer ${BOT_SHARED_SECRET}` },
      signal: AbortSignal.timeout(5_000),
    });
    if (r.status === 404) return null;
    if (!r.ok) {
      log("info", `discord lookup ${discordId} -> ${r.status}`);
      return null;
    }
    const j = await r.json();
    return { username: String(j.username), seq: Number(j.seq) };
  } catch (e) {
    log("info", "discord lookup failed:", e?.message ?? e);
    return null;
  }
}

// cynth profile URL format: https://cynth.cc/<username>.<seq>
function cynthProfileUrl(username, seq) {
  const base = PANEL_URL?.replace(/\/+$/, "") ?? "https://cynth.cc";
  return `${base}/${encodeURIComponent(username)}.${seq}`;
}

client.once("clientReady", async () => {
  log("info", `bot online as ${client.user.tag} (${client.user.id})`);
  try {
    const rest = new REST({ version: "10" }).setToken(DISCORD_TOKEN);
    await rest.put(
      Routes.applicationGuildCommands(client.user.id, DISCORD_GUILD_ID),
      { body: SLASH_COMMANDS },
    );
    log("info", `registered ${SLASH_COMMANDS.length} slash command(s) to guild ${DISCORD_GUILD_ID}`);
  } catch (e) {
    log("info", "slash command register failed:", e?.message ?? e);
  }
});

// Discord's attachment limit for unboosted servers is 10 MiB. Boosted
// servers get more, and Discord reports the real limit on each interaction,
// so prefer that and only fall back to this.
const DEFAULT_MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const maxAttachmentBytes = (ix) => ix.attachmentSizeLimit ?? DEFAULT_MAX_ATTACHMENT_BYTES;

// Largest image /togif and /caption will download.
const MAX_IMAGE_INPUT_BYTES = 25 * 1024 * 1024;

// Download an interaction's image attachment. Returns { buf, base } or
// { error } with a message to show the user.
async function fetchImage(file) {
  if (!file.contentType?.startsWith("image/")) return { error: "that's not an image" };
  if (file.size > MAX_IMAGE_INPUT_BYTES) return { error: "that image is too big (25 MB max)" };
  const resp = await fetch(file.url, { signal: AbortSignal.timeout(30_000) });
  if (!resp.ok) return { error: "download failed" };
  const base = (file.name ?? "image").replace(/\.[^.]*$/, "") || "image";
  return { buf: Buffer.from(await resp.arrayBuffer()), base };
}

async function resolveTiktokVideo(input) {
  // Pull the first URL out of whatever the user typed. tikwm handles
  // vm./vt./www./m. flavours and short links transparently.
  const match = input.match(/https?:\/\/\S+/);
  const url = match ? match[0] : input.trim();
  const api = `https://www.tikwm.com/api/?url=${encodeURIComponent(url)}&hd=1`;
  const r = await fetch(api, { signal: AbortSignal.timeout(10_000) });
  if (!r.ok) return null;
  const j = await r.json();
  if (j?.code !== 0 || !j?.data?.play) return null;
  return { playUrl: String(j.data.play), title: String(j.data.title ?? "") };
}

// ---- release posts ----
// Two ways in: the ceo role runs /release (which opens a form, since slash options
// can't hold line breaks), or the API POSTs to /announce.

// Post a release embed. `ping` is a role id, "everyone" or null. Throws
// "bad_channel" if the channel isn't a text channel in our guild.
async function postRelease({ channelId, title, body, url, ping }) {
  const channel = await client.channels.fetch(channelId);
  if (channel?.guildId !== DISCORD_GUILD_ID || !channel.isTextBased()) throw new Error("bad_channel");
  const embed = new EmbedBuilder().setTitle(title).setDescription(body).setColor(0x5865f2).setTimestamp();
  if (url) embed.setURL(url);
  return channel.send({
    content: ping ? (ping === "everyone" ? "@everyone" : `<@&${ping}>`) : undefined,
    embeds: [embed],
    // Only the requested ping goes out, whatever the text contains.
    allowedMentions: ping === "everyone" ? { parse: ["everyone"] } : { parse: [], roles: ping ? [ping] : [] },
  });
}

function httpUrlOrNull(s) {
  try { const u = new URL(s); return /^https?:$/.test(u.protocol) ? u.href : null; } catch { return null; }
}

// Strictly the release role: no bypass for admins or the server owner.
const RELEASE_ROLE_ID = DISCORD_RELEASE_ROLE_ID || "1560882076499189852"; // ceo
const canRelease = (ix) => ix.member?.roles?.cache?.has(RELEASE_ROLE_ID) ?? false;

const giveaways = createGiveaways({
  client, guildId: DISCORD_GUILD_ID, apiUrl: API_INTERNAL_URL, secret: BOT_SHARED_SECRET, canManage: canRelease, log,
});
client.once("clientReady", () => {
  if (!API_INTERNAL_URL) log("info", "API_INTERNAL_URL isn't set, so /giveaway won't work");
  setInterval(() => giveaways.tick(), 1_000);
});

async function openReleaseForm(ix) {
  const no = (content) => ix.reply({ content, flags: MessageFlags.Ephemeral });
  // Discord can only hide commands by permission, not role, so staff with
  // Manage Server still see this one. The role check is what blocks them.
  if (!canRelease(ix)) return no("only the ceo role can use that");
  const role = ix.options.getRole("ping");
  const everyone = role?.id === ix.guildId;
  if (everyone && !ix.memberPermissions?.has(PermissionFlagsBits.MentionEveryone)) return no("you can't ping everyone");
  const channelId = ix.options.getChannel("channel")?.id ?? (DISCORD_RELEASE_CHANNEL_ID || ix.channelId);
  const input = (id, label, style, max, required, placeholder) =>
    new ActionRowBuilder().addComponents(
      new TextInputBuilder().setCustomId(id).setLabel(label).setStyle(style)
        .setMaxLength(max).setRequired(required).setPlaceholder(placeholder),
    );
  // The choices ride along in the form's id, so nothing is kept in memory.
  await ix.showModal(
    new ModalBuilder()
      .setCustomId(`release:${channelId}:${everyone ? "everyone" : role?.id ?? ""}`)
      .setTitle("New release")
      .addComponents(
        input("title", "Title", TextInputStyle.Short, 200, true, "v1.4.0"),
        input("body", "What's new", TextInputStyle.Paragraph, 4000, true, "- added ...\n- fixed ..."),
        input("url", "Link (optional)", TextInputStyle.Short, 500, false, "https://"),
      ),
  );
}

async function submitReleaseForm(ix) {
  await ix.deferReply({ flags: MessageFlags.Ephemeral });
  if (!canRelease(ix)) { await ix.editReply("only the ceo role can use that"); return; }
  const [, channelId, ping] = ix.customId.split(":");
  const rawUrl = ix.fields.getTextInputValue("url").trim();
  const url = httpUrlOrNull(rawUrl);
  const title = ix.fields.getTextInputValue("title").trim();
  const body = ix.fields.getTextInputValue("body").trim();
  const problem = !title || !body ? "it needs a title and some text" : rawUrl && !url ? "that link isn't valid" : null;
  // The form is gone by now, so hand the text back rather than lose it.
  if (problem) {
    await ix.editReply({ content: `not posted: ${problem}. your text:`, files: [new AttachmentBuilder(Buffer.from(`${title}\n\n${body}\n\n${rawUrl}\n`), { name: "release.txt" })] });
    return;
  }
  try {
    const msg = await postRelease({ channelId, title, body, url, ping: ping || null });
    await ix.editReply(`posted: ${msg.url}`);
  } catch (e) {
    log("info", "release post failed:", e?.message ?? e);
    await ix.editReply({
      content: `couldn't post in <#${channelId}>. check that I can view it, send messages and embed links there. your text:`,
      files: [new AttachmentBuilder(Buffer.from(`${title}\n\n${body}\n\n${rawUrl}\n`), { name: "release.txt" })],
    });
  }
}

// Shared by /twitter and /instagram: upload the post's media, or post an
// embed link if there's none or it won't fit. `post` is null for a bad link.
async function replyWithMedia(ix, name, post, badLinkMessage) {
  try {
    if (!post) { await ix.reply({ content: badLinkMessage, flags: MessageFlags.Ephemeral }); return; }
    await ix.deferReply();
    const files = await post.media().catch((e) => { log("info", `${name} media failed:`, e?.message ?? e); return null; });
    if (!files) { log("info", `${name}: nothing to upload, posting link`); await ix.editReply(post.link); return; }
    await ix.editReply({
      files: files.map((f, i) => new AttachmentBuilder(f.data, { name: `${name}${files.length > 1 ? `-${i + 1}` : ""}.${f.ext}` })),
    });
  } catch (e) {
    log("info", `${name} failed:`, e?.message ?? e);
    try { await ix.editReply(`${name} fetch failed`); } catch {}
  }
}

client.on("interactionCreate", async (ix) => {
  if (await giveaways.handle(ix)) return;
  if (ix.isModalSubmit() && ix.customId.startsWith("release:")) {
    try { await submitReleaseForm(ix); } catch (e) { log("info", "release form failed:", e?.message ?? e); }
    return;
  }
  if (!ix.isChatInputCommand()) return;

  if (ix.commandName === "release") {
    try { await openReleaseForm(ix); } catch (e) { log("info", "release failed:", e?.message ?? e); }
    return;
  }

  if (ix.commandName === "userinfo") {
    await ix.deferReply();
    try {
      const target = ix.options.getUser("user") ?? ix.user;
      // Guild fetch may fail if the target isn't a member -- still show
      // their basic account info, just omit the member-only lines.
      const member = ix.guild ? await ix.guild.members.fetch(target.id).catch(() => null) : null;

      const createdTs = Math.floor(target.createdTimestamp / 1000);
      const joinedTs = member?.joinedTimestamp ? Math.floor(member.joinedTimestamp / 1000) : null;

      // Order roles by Discord's own hierarchy (highest first), skip
      // @everyone. Up to 10 shown; "+N more" afterwards keeps the line
      // from spilling into a monster embed.
      const roleList = member
        ? [...member.roles.cache.values()]
            .filter((r) => r.id !== ix.guild.id)
            .sort((a, b) => b.position - a.position)
        : [];
      const roleShown = roleList.slice(0, 10).map((r) => `<@&${r.id}>`).join(", ");
      const roleTail = roleList.length > 10 ? `, +${roleList.length - 10} more` : "";
      const rolesLine = roleList.length ? `roles: ${roleShown}${roleTail}` : "roles: none";

      const cynth = await apiLookupByDiscord(target.id);
      const cynthLine = cynth
        ? `cynth: [${cynth.username}.${cynth.seq}](${cynthProfileUrl(cynth.username, cynth.seq)})`
        : null;

      const lines = [
        `**${target.tag}** (<@${target.id}>)`,
        `id: ${target.id}`,
        `account created: <t:${createdTs}:R>`,
        joinedTs ? `joined server: <t:${joinedTs}:R>` : null,
        rolesLine,
        cynthLine,
      ].filter(Boolean);

      await ix.editReply({
        content: lines.join("\n"),
        // Don't ping the target or any of their roles just because we
        // rendered them -- allowed_mentions: [] suppresses all pings
        // while still rendering the mention tokens as names.
        allowedMentions: { parse: [] },
      });
    } catch (e) {
      log("info", "userinfo failed:", e?.message ?? e);
      try { await ix.editReply("userinfo failed"); } catch {}
    }
    return;
  }

  if (ix.commandName === "togif") {
    await ix.deferReply();
    try {
      const file = ix.options.getAttachment("image", true);
      if (file.contentType?.startsWith("image/gif")) { await ix.editReply("that's already a gif"); return; }
      const { buf, base, error } = await fetchImage(file);
      if (error) { await ix.editReply(error); return; }
      const gif = await imageToGif(buf, maxAttachmentBytes(ix));
      if (!gif) { await ix.editReply("the gif came out too big to upload"); return; }

      await ix.editReply({ files: [new AttachmentBuilder(gif, { name: `${base}.gif` })] });
    } catch (e) {
      log("info", "togif failed:", e?.message ?? e);
      try { await ix.editReply("couldn't convert that image"); } catch {}
    }
    return;
  }

  if (ix.commandName === "caption") {
    await ix.deferReply();
    try {
      const { buf, base, error } = await fetchImage(ix.options.getAttachment("image", true));
      if (error) { await ix.editReply(error); return; }
      const out = await captionImage(buf, ix.options.getString("text", true), maxAttachmentBytes(ix));
      if (!out) { await ix.editReply("the result came out too big to upload"); return; }
      await ix.editReply({ files: [new AttachmentBuilder(out.data, { name: `${base}-caption.${out.ext}` })] });
    } catch (e) {
      log("info", "caption failed:", e?.message ?? e);
      try { await ix.editReply("couldn't caption that image"); } catch {}
    }
    return;
  }

  if (ix.commandName === "deepfry") {
    await ix.deferReply();
    try {
      const { buf, base, error } = await fetchImage(ix.options.getAttachment("image", true));
      if (error) { await ix.editReply(error); return; }
      const out = await deepfry(buf, maxAttachmentBytes(ix));
      if (!out) { await ix.editReply("the result came out too big to upload"); return; }
      await ix.editReply({ files: [new AttachmentBuilder(out.data, { name: `${base}-fried.${out.ext}` })] });
    } catch (e) {
      log("info", "deepfry failed:", e?.message ?? e);
      try { await ix.editReply("couldn't fry that image"); } catch {}
    }
    return;
  }

  if (ix.commandName === "speed") {
    await ix.deferReply();
    try {
      const { buf, base, error } = await fetchImage(ix.options.getAttachment("gif", true));
      if (error) { await ix.editReply(error); return; }
      const out = await changeSpeed(
        buf, ix.options.getNumber("speed", true), ix.options.getBoolean("reverse") ?? false, maxAttachmentBytes(ix),
      );
      if (out === "still") { await ix.editReply("that's not animated"); return; }
      if (!out) { await ix.editReply("the result came out too big to upload"); return; }
      await ix.editReply({ files: [new AttachmentBuilder(out, { name: `${base}-speed.gif` })] });
    } catch (e) {
      log("info", "speed failed:", e?.message ?? e);
      try { await ix.editReply("couldn't change that gif"); } catch {}
    }
    return;
  }

  if (ix.commandName === "twitter") {
    const tweet = parseTweet(ix.options.getString("url", true));
    await replyWithMedia(ix, "twitter", tweet && {
      media: () => tweetMedia(tweet, maxAttachmentBytes(ix)),
      link: tweetLink(tweet),
    }, "that's not a tweet link");
    return;
  }

  if (ix.commandName === "instagram") {
    const path = instagramPath(ix.options.getString("url", true));
    const hosts = INSTAGRAM_EMBED_HOSTS.split(",").map((h) => h.trim()).filter(Boolean);
    await replyWithMedia(ix, "instagram", path && {
      media: () => instagramMedia(path, hosts, maxAttachmentBytes(ix)),
      link: instagramLink(path, hosts),
    }, "that's not an Instagram post or reel link");
    return;
  }

  if (ix.commandName !== "tiktok") return;

  // Downloading the video takes a couple of seconds; defer so Discord
  // doesn't time out the interaction after 3s.
  await ix.deferReply();
  try {
    const raw = ix.options.getString("url", true);
    const resolved = await resolveTiktokVideo(raw);
    if (!resolved) { await ix.editReply("couldn't resolve that TikTok"); return; }

    const maxBytes = maxAttachmentBytes(ix);
    // Pull the MP4. If the server reports content-length and it's over
    // the attachment cap, skip the download and just paste the URL.
    const head = await fetch(resolved.playUrl, { method: "HEAD", signal: AbortSignal.timeout(10_000) }).catch(() => null);
    const headLen = Number(head?.headers.get("content-length") ?? 0);
    if (headLen && headLen > maxBytes) {
      await ix.editReply(resolved.playUrl);
      return;
    }

    const resp = await fetch(resolved.playUrl, { signal: AbortSignal.timeout(30_000) });
    if (!resp.ok) { await ix.editReply("download failed"); return; }
    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.length > maxBytes) {
      await ix.editReply(resolved.playUrl);
      return;
    }

    await ix.editReply({
      files: [new AttachmentBuilder(buf, { name: "tiktok.mp4" })],
    });
  } catch (e) {
    log("info", "tiktok slash failed:", e?.message ?? e);
    try { await ix.editReply("tiktok fetch failed"); } catch {}
  }
});

/**
 * Adds someone to the server with the permission they gave while linking
 * (Discord's guilds.join). The bot needs Create Invite there. Null when it
 * can't be done: banned, in too many servers, or a missing permission.
 * Only the code and message are logged: the error itself holds their token.
 */
async function join(guild, discordId, accessToken) {
  try {
    await guild.members.add(discordId, { accessToken, force: true, fetchWhenExisting: false });
    const member = await guild.members.fetch({ user: discordId, force: true });
    log("info", `${discordId} joined by linking`);
    return member;
  } catch (e) {
    log("info", `couldn't add ${discordId} to the server: ${e?.code ?? e?.status ?? ""} ${e?.message ?? "unknown"}`);
    return null;
  }
}

// Resolve the panel tier string into the set of role IDs the member
// should hold on top of the base User role. "beta" gets the Beta role
// if one is configured; anything else gets nothing extra.
function tierRoles(tier) {
  const out = [];
  if (tier === "beta" && DISCORD_BETA_ROLE_ID) out.push(DISCORD_BETA_ROLE_ID);
  return out;
}

// The set of cynth-managed roles for a given tier. Used on revoke/sync
// to know which roles are OURS to take away -- everything else the
// member has stays untouched.
function managedRoles() {
  return [DISCORD_USER_ROLE_ID, ...(DISCORD_BETA_ROLE_ID ? [DISCORD_BETA_ROLE_ID] : [])];
}

async function assign(discordId, nickname, accessToken, tier) {
  const guild = await client.guilds.fetch(DISCORD_GUILD_ID);
  // force always hits the API -- intentional; a stale cached member can be
  // gone from the guild, and then we want to add them, or a clean 404.
  let member;
  try {
    member = await guild.members.fetch({ user: discordId, force: true });
  } catch (e) {
    if (!(e instanceof DiscordAPIError && e.code === 10007) || !accessToken) throw e;
    member = await join(guild, discordId, accessToken);
    if (!member) throw e;
  }

  // Add the role first, then set the nickname. If the nickname set fails
  // (user's top role higher than the bot's, or the bot lacks Manage
  // Nicknames), the role was still granted -- that's the important part.
  if (!member.roles.cache.has(DISCORD_USER_ROLE_ID)) {
    await member.roles.add(DISCORD_USER_ROLE_ID, "cynth link");
  }
  // Grant any tier-specific role that goes on top of User (currently
  // just Beta). Missing config = quietly skip.
  for (const roleId of tierRoles(tier)) {
    if (!member.roles.cache.has(roleId)) {
      await member.roles.add(roleId, `cynth link (tier=${tier})`);
    }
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
  for (const roleId of managedRoles()) {
    if (member.roles.cache.has(roleId)) {
      await member.roles.remove(roleId, "cynth unlink");
    }
  }
  // Leaving the nickname alone on unlink is deliberate (see the project
  // design: "Just remove the role, leave them in server").
}

// Reconcile a linked member's roles with their current tier. Called by
// the API when a tier mutates (admin change, order credit, subscription
// expiry) without the user re-linking. Adds roles that should be there,
// removes managed roles that no longer should.
async function syncRoles(discordId, tier) {
  const guild = await client.guilds.fetch(DISCORD_GUILD_ID);
  const member = await guild.members.fetch(discordId).catch(() => null);
  if (!member) return; // not in the guild -- no-op, the link survives
  // Base: always keep the User role for a linked user.
  if (!member.roles.cache.has(DISCORD_USER_ROLE_ID)) {
    await member.roles.add(DISCORD_USER_ROLE_ID, `cynth sync (tier=${tier})`);
  }
  const want = new Set(tierRoles(tier));
  for (const roleId of managedRoles()) {
    if (roleId === DISCORD_USER_ROLE_ID) continue; // handled above
    const has = member.roles.cache.has(roleId);
    if (want.has(roleId) && !has) {
      await member.roles.add(roleId, `cynth sync (tier=${tier})`);
    } else if (!want.has(roleId) && has) {
      await member.roles.remove(roleId, `cynth sync (tier=${tier})`);
    }
  }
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
  // same-length buffers only. Lengths are compared in bytes, not characters:
  // timingSafeEqual throws on a byte-length mismatch, which a non-ASCII
  // header would otherwise trigger.
  const auth = req.headers.authorization ?? "";
  const got = Buffer.from(auth.startsWith("Bearer ") ? auth.slice(7) : "");
  const want = Buffer.from(BOT_SHARED_SECRET);
  if (got.length !== want.length || !timingSafeEqual(got, want)) {
    return send(res, 401, { error: "unauthorized" });
  }

  if (!client.isReady()) return send(res, 503, { error: "not_ready" });

  // { discord_id, content } -- DM a user who linked their account (the API
  // sends these for profile comments).
  if (req.method === "POST" && req.url === "/notify") {
    let b;
    try { b = await readJson(req); }
    catch (e) { return send(res, 400, { error: e.message }); }
    const discordId = String(b?.discord_id ?? "");
    if (!/^\d{5,25}$/.test(discordId)) return send(res, 400, { error: "bad_discord_id" });
    const content = typeof b.content === "string" ? b.content.trim() : "";
    if (!content || content.length > 2000) return send(res, 400, { error: "bad_content" });
    try {
      const user = await client.users.fetch(discordId);
      await user.send({ content, allowedMentions: { parse: [] } });
      return send(res, 200, { ok: true });
    } catch (e) {
      if (e instanceof DiscordAPIError) {
        // 50007: they don't accept DMs from the server. Normal, nothing to fix.
        if (e.code === 50007) return send(res, 409, { error: "dms_closed" });
        log("info", `/notify discord error ${e.code}: ${e.message}`);
        return send(res, 502, { error: "discord_error", code: e.code });
      }
      log("info", "/notify unexpected:", e);
      return send(res, 500, { error: "server_error" });
    }
  }

  // { title, body, url?, ping? } -- ping is a role id or "everyone".
  if (req.method === "POST" && req.url === "/announce") {
    if (!DISCORD_RELEASE_CHANNEL_ID) return send(res, 503, { error: "no_release_channel" });
    let b;
    try { b = await readJson(req); }
    catch (e) { return send(res, 400, { error: e.message }); }
    const title = typeof b?.title === "string" ? b.title.trim() : "";
    const body = typeof b?.body === "string" ? b.body.trim() : "";
    if (!title || title.length > 256) return send(res, 400, { error: "bad_title" });
    if (!body || body.length > 4096) return send(res, 400, { error: "bad_body" });
    const url = b.url ? httpUrlOrNull(b.url) : null;
    if (b.url && !url) return send(res, 400, { error: "bad_url" });
    const ping = b.ping ? String(b.ping) : null;
    if (ping && !/^(everyone|\d{5,25})$/.test(ping)) return send(res, 400, { error: "bad_ping" });
    try {
      const msg = await postRelease({ channelId: DISCORD_RELEASE_CHANNEL_ID, title, body, url, ping });
      return send(res, 200, { ok: true, message_id: msg.id });
    } catch (e) {
      log("info", "/announce failed:", e?.message ?? e);
      if (e instanceof DiscordAPIError) return send(res, 502, { error: "discord_error", code: e.code });
      if (e.message === "bad_channel") return send(res, 500, { error: "bad_channel" });
      return send(res, 500, { error: "server_error" });
    }
  }

  if (req.method === "POST" && (req.url === "/assign" || req.url === "/revoke" || req.url === "/sync-roles")) {
    let body;
    try { body = await readJson(req); }
    catch (e) { return send(res, 400, { error: e.message }); }

    const discordId = String(body.discord_id ?? "");
    if (!/^\d{5,25}$/.test(discordId)) return send(res, 400, { error: "bad_discord_id" });
    // Accepted tier strings mirror the panel's enum. Unknown values are
    // treated as "no_access" so a typo doesn't accidentally grant a role.
    const tier = typeof body.tier === "string" ? body.tier : "no_access";

    try {
      if (req.url === "/assign") {
        const nickname = body.nickname ? String(body.nickname).slice(0, 32) : null;
        // Only sent while linking, for someone who isn't in the server yet.
        const accessToken = typeof body.access_token === "string" && body.access_token ? body.access_token : null;
        await assign(discordId, nickname, accessToken, tier);
      } else if (req.url === "/revoke") {
        await revoke(discordId);
      } else {
        await syncRoles(discordId, tier);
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
