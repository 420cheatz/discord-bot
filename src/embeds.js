// Rewrites Twitter/X and Instagram links to hosts whose previews actually
// play in Discord. Only the post id is kept, so tracking params are dropped.

function parseUrl(input) {
  const raw = input.match(/https?:\/\/[^\s<>]+/)?.[0] ?? `https://${input.trim()}`;
  try { return new URL(raw); } catch { return null; }
}

export function twitterEmbedUrl(input) {
  const u = parseUrl(input);
  if (!u || !/^(www\.|m\.|mobile\.)?(twitter|x)\.com$/.test(u.hostname)) return null;
  const m = u.pathname.match(/^\/(?:i\/web|(\w{1,20}))\/status\/(\d+)/);
  return m ? `https://fixupx.com/${m[1] ?? "i"}/status/${m[2]}` : null;
}

export function instagramPath(input) {
  const u = parseUrl(input);
  if (!u || !/^(www\.|m\.)?instagram\.com$/.test(u.hostname)) return null;
  const m = u.pathname.match(/^\/(?:(?!share\/)[\w.]+\/)?(p|reels?|tv)\/([\w-]+)\/?$/);
  return m ? `/${m[1] === "reels" ? "reel" : m[1]}/${m[2]}/` : null;
}

// Would Discord get a preview from this URL? Asks the way Discord's own
// link crawler does, since these hosts send everyone else to instagram.com.
async function hasPreview(url) {
  try {
    const r = await fetch(url, {
      headers: { "user-agent": "Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)" },
      signal: AbortSignal.timeout(6_000),
    });
    const type = r.headers.get("content-type") ?? "";
    const landed = new URL(r.url || url).hostname;
    if (!r.ok || /(^|\.)instagram\.com$/.test(landed)) { await r.body?.cancel(); return false; }
    if (/^(video|image)\//.test(type)) { await r.body?.cancel(); return true; }
    return /(og:video|og:image|twitter:player|twitter:image)/.test(await r.text());
  } catch {
    return false;
  }
}

// These public hosts go down a lot, so check them all at once and take the
// first in list order that works. If none pass, still return the first: our
// server may be blocked where Discord's crawler isn't.
export async function instagramEmbedUrl(path, hosts) {
  const urls = hosts.map((h) => `https://${h}${path}`);
  const ok = await Promise.all(urls.map(hasPreview));
  return urls[Math.max(0, ok.indexOf(true))];
}
