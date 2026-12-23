(async () => {
const who = process.argv[2], G = process.env.DISCORD_GUILD_ID;
const get = async (p) => { const r = await fetch((process.env.TEST_API || "https://discord.com/api/v10") + p, { headers: { authorization: "Bot " + process.env.DISCORD_TOKEN } }); if (!r.ok) { if (r.status === 404) return null; throw new Error(p + " -> " + r.status); } return r.json(); };
const g = await get("/guilds/" + G), me = await get("/users/@me"), app = `/applications/${me.id}/guilds/${G}/commands`;
console.log("Server:", g.name);
let m = /^\d{15,}$/.test(who) ? await get(`/guilds/${G}/members/${who}`) : null;
if (!m) { const l = await get(`/guilds/${G}/members/search?limit=20&query=${encodeURIComponent(who)}`) || []; m = l.find((x) => x.user.username === who.toLowerCase()) || (l.length === 1 ? l[0] : null); if (!m) return console.log("PROBLEM: not found in this server.", l.length ? "Did you mean: " + l.map((x) => x.user.username).join(", ") : "Check the username."); }
console.log("Friend:", m.user.username);
const cmds = await get(app), perms = await get(app + "/permissions") || [], chans = await get(`/guilds/${G}/channels`);
console.log("Commands registered:", cmds.map((c) => c.name).join(", "));
const names = Object.fromEntries(g.roles.map((r) => [r.id, r.id === G ? "@everyone" : "role " + r.name]));
const mine = [G, ...m.roles], B = (x) => BigInt(x), base = g.roles.filter((r) => mine.includes(r.id)).reduce((a, r) => a | B(r.permissions), 0n);
let bad = 0; const no = (s) => { bad++; console.log("PROBLEM:", s); };
if (!cmds.some((c) => c.name === "tiktok")) no("/tiktok isn't registered in this server");
if (m.pending) no("they haven't accepted the server rules yet");
if (Date.parse(m.communication_disabled_until || 0) > Date.now()) no("they are timed out until " + m.communication_disabled_until);
if (m.flags & (128 | 1024)) no("Discord AutoMod has quarantined their name or profile");
const boss = g.owner_id === m.user.id || (base & 8n);
if (boss) console.log("They are an admin or the owner, so permissions can't block them.");
else {
  const USE = 1n << 31n, VIEW = 1n << 10n, SEND = 1n << 11n;
  if (!(base & USE)) no("none of their roles has Use Application Commands: " + mine.map((r) => names[r]).join(", "));
  const cut = { "Use Application Commands": [USE, []], "Send Messages": [SEND, []] };
  let seen = 0;
  for (const c of chans.filter((c) => [0, 5].includes(c.type))) {
    let p = base; const o = c.permission_overwrites || [], ev = o.find((x) => x.id === G), rs = o.filter((x) => x.id !== G && m.roles.includes(x.id)), u = o.find((x) => x.id === m.user.id);
    if (ev) p = (p & ~B(ev.deny)) | B(ev.allow);
    p = (p & ~rs.reduce((a, x) => a | B(x.deny), 0n)) | rs.reduce((a, x) => a | B(x.allow), 0n);
    if (u) p = (p & ~B(u.deny)) | B(u.allow);
    if (!(p & VIEW)) continue; seen++;
    for (const k in cut) if (!(p & cut[k][0])) cut[k][1].push("#" + c.name);
  }
  console.log("Text channels they can see:", seen);
  for (const k in cut) if (cut[k][1].length) no(`no ${k} in: ${cut[k][1].join(", ")}`);
  const chan = Object.fromEntries(chans.map((c) => [c.id, "#" + c.name])); chan[String(B(G) - 1n)] = "all channels";
  for (const e of perms) {
    const what = e.id === me.id ? "the whole bot" : "/" + (cmds.find((c) => c.id === e.id)?.name || e.id);
    if (!["/tiktok", "/twitter", "/instagram", "the whole bot"].includes(what)) continue;
    for (const x of e.permissions) {
      const t = x.type === 3 ? chan[x.id] || "a channel" : x.type === 2 ? (x.id === m.user.id ? "your friend" : null) : mine.includes(x.id) ? names[x.id] : null;
      if (!t) continue;
      if (x.permission) console.log(`Integrations: ${what} allowed for ${t}`); else no(`Integrations blocks ${what} for ${t}`);
    }
  }
}
console.log(bad ? `Found ${bad} problem(s).` : "Nothing in the server is blocking them.");
})().catch((e) => console.log("Check failed:", e.message));
