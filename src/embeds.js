// Downloads the media from Twitter/X and Instagram posts so it can be
// uploaded as plain attachments. Media functions return an array of
// { data, ext }, or null when there's nothing that can be uploaded; callers
// then post the matching *Link() instead.

const MAX_FILES = 10; // Discord's per-message attachment cap

// ---- link parsing (only the post id is kept, so tracking params go) ----

function parseUrl(input) {
  const raw = input.match(/https?:\/\/[^\s<>]+/)?.[0] ?? `https://${input.trim()}`;
  try { return new URL(raw); } catch { return null; }
}

export function parseTweet(input) {
  const u = parseUrl(input);
  if (!u || !/^(www\.|m\.|mobile\.)?(twitter|x)\.com$/.test(u.hostname)) return null;
  const m = u.pathname.match(/^\/(?:i\/web|(\w{1,20}))\/status\/(\d+)/);
  return m ? { user: m[1] ?? "i", id: m[2] } : null;
}

export function instagramPath(input) {
  const u = parseUrl(input);
  if (!u || !/^(www\.|m\.)?instagram\.com$/.test(u.hostname)) return null;
  const m = u.pathname.match(/^\/(?:(?!share\/)[\w.]+\/)?(p|reels?|tv)\/([\w-]+)\/?$/);
  return m ? `/${m[1] === "reels" ? "reel" : m[1]}/${m[2]}/` : null;
}

export const tweetLink = ({ user, id }) => `https://fixupx.com/${user}/status/${id}`;
export const instagramLink = (path, hosts) => `https://${hosts[0]}${path}`;

// ---- downloading ----

// The media URLs come from third parties and this bot shares a network with
// the API and database, so every hop must be https to a real domain name.
async function safeFetch(url, headers, timeoutMs) {
  const signal = AbortSignal.timeout(timeoutMs);
  let next = new URL(url);
  for (let hop = 0; hop < 6; hop++) {
    if (next.protocol !== "https:" || next.port || !/\.[a-z][a-z0-9-]+$/i.test(next.hostname)) {
      throw new Error(`refusing to fetch ${next.origin}`);
    }
    const r = await fetch(next, { headers, signal, redirect: "manual" });
    const loc = r.status >= 300 && r.status < 400 && r.headers.get("location");
    if (!loc) return { r, url: next };
    await r.body?.cancel();
    next = new URL(loc, next);
  }
  throw new Error("too many redirects");
}

// Read a body, giving up (null) as soon as it passes maxBytes.
async function readCapped(r, maxBytes) {
  if (Number(r.headers.get("content-length") ?? 0) > maxBytes) { await r.body?.cancel(); return null; }
  const chunks = [];
  let total = 0;
  for await (const c of r.body ?? []) {
    total += c.length;
    if (total > maxBytes) return null;
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

// Go by the bytes, not the content-type: CDNs often send octet-stream.
function sniffExt(b) {
  if (b.toString("latin1", 4, 8) === "ftyp") return /^(avif|heic|mif1)/.test(b.toString("latin1", 8, 12)) ? null : "mp4";
  if (b[0] === 0xff && b[1] === 0xd8) return "jpg";
  if (b.toString("latin1", 1, 4) === "PNG") return "png";
  if (b.toString("latin1", 0, 4) === "GIF8") return "gif";
  if (b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") return "webp";
  return null;
}

async function toFile(r, maxBytes) {
  if (!r.ok) { await r.body?.cancel(); return null; }
  const data = await readCapped(r, maxBytes);
  const ext = data && sniffExt(data);
  return ext ? { data, ext } : null;
}

// Each item is a list of URLs for the same media, best first. All items must
// fit within maxBytes together, or the whole thing is null.
async function downloadAll(items, headers, maxBytes) {
  const files = [];
  let left = maxBytes;
  for (const urls of items.slice(0, MAX_FILES)) {
    let file = null;
    for (const url of urls) {
      try { file = await toFile((await safeFetch(url, headers, 60_000)).r, left); } catch {}
      if (file) break;
    }
    if (!file) return null;
    files.push(file);
    left -= file.data.length;
  }
  return files.length ? files : null;
}

// ---- Twitter/X ----

// FxTwitter's API asks callers to identify themselves.
const API_HEADERS = { "user-agent": "cynth-discord-bot/0.1 (+https://cynth.lol)" };

export async function tweetMedia({ id }, maxBytes) {
  const r = await fetch(`https://api.fxtwitter.com/2/status/${id}`, {
    headers: API_HEADERS, signal: AbortSignal.timeout(10_000),
  });
  if (!r.ok) { await r.body?.cancel(); return null; }
  const j = await r.json();
  const media = (j.status ?? j.tweet)?.media?.all ?? [];
  const items = media
    .filter((m) => m.type !== "mosaic_photo" && m.url)
    .map((m) => {
      // Videos come in several qualities; try highest first so a long clip
      // drops to one that fits instead of failing.
      const mp4s = (m.formats ?? [])
        .filter((f) => f.container === "mp4" && (!f.codec || f.codec === "h264"))
        .sort((a, b) => (b.bitrate ?? 0) - (a.bitrate ?? 0))
        .map((f) => f.url);
      return mp4s.length ? mp4s : [m.url];
    });
  return downloadAll(items, API_HEADERS, maxBytes);
}

// ---- Instagram ----

// These hosts only serve media to link-preview crawlers; everyone else gets
// bounced to instagram.com.
const PREVIEW_HEADERS = { "user-agent": "Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)" };

function metaContent(html, names) {
  for (const name of names) {
    for (const [tag] of html.matchAll(/<meta\b[^>]*>/gi)) {
      if (!new RegExp(`(?:property|name)=["']${name}["']`, "i").test(tag)) continue;
      const v = tag.match(/content=(?:"([^"]*)"|'([^']*)')/i);
      const url = (v?.[1] ?? v?.[2])?.replace(/&amp;/g, "&");
      if (url) return url;
    }
  }
  return null;
}

async function instagramFromHost(host, path, maxBytes) {
  const { r, url } = await safeFetch(`https://${host}${path}`, PREVIEW_HEADERS, 30_000);
  if (/(^|\.)instagram\.com$/.test(url.hostname)) { await r.body?.cancel(); return null; }
  // Some hosts redirect straight to the file, others serve a preview page.
  const isPage = /^text\/html/.test(r.headers.get("content-type") ?? "");
  let file;
  if (!isPage) {
    file = await toFile(r, maxBytes);
  } else {
    if (!r.ok) { await r.body?.cancel(); return null; }
    const html = (await readCapped(r, 2 * 1024 * 1024))?.toString("utf8") ?? "";
    const src =
      metaContent(html, ["og:video:secure_url", "og:video", "twitter:player:stream"]) ??
      metaContent(html, ["og:image", "twitter:image"]);
    if (!src) return null;
    file = (await downloadAll([[new URL(src, url).href]], PREVIEW_HEADERS, maxBytes))?.[0];
  }
  // A reel that comes back as an image is just its thumbnail.
  if (!file || (path.startsWith("/reel/") && file.ext !== "mp4")) return null;
  return [file];
}

// These public hosts go down a lot, so work down the list until one delivers.
export async function instagramMedia(path, hosts, maxBytes) {
  for (const host of hosts) {
    try {
      const files = await instagramFromHost(host, path, maxBytes);
      if (files) return files;
    } catch {}
  }
  return null;
}
