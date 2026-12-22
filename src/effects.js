import sharp from "sharp";

const MAX_INPUT_PIXELS = 100_000_000;
// Browsers and Discord play any frame shorter than this at 100ms instead.
const MIN_DELAY_MS = 20;

// Decode to raw RGBA frames, scaled so the longest side is at most `max` and
// all frames together stay under `budget` pixels (raw frames live in memory).
async function decodeFrames(input, max, budget = 30_000_000) {
  const opts = { animated: true, limitInputPixels: MAX_INPUT_PIXELS };
  const meta = await sharp(input, opts).metadata();
  const pages = meta.pages ?? 1;
  const swap = pages === 1 && (meta.orientation ?? 1) >= 5;
  const h = meta.pageHeight ?? meta.height;
  const [srcW, srcH] = swap ? [h, meta.width] : [meta.width, h];
  const scale = Math.min(1, max / Math.max(srcW, srcH), Math.sqrt(budget / (srcW * srcH * pages)));
  const width = Math.max(1, Math.round(srcW * scale));
  const height = Math.max(1, Math.round(srcH * scale));

  let img = sharp(input, opts).timeout({ seconds: 30 });
  if (pages === 1) img = img.rotate(); // EXIF orientation, stills only
  const raw = await img.resize({ width, height, fit: "fill" }).toColourspace("srgb").ensureAlpha().raw().toBuffer();
  const size = width * height * 4;
  const frames = Array.from({ length: pages }, (_, i) => raw.subarray(i * size, (i + 1) * size));
  const delays = frames.map((_, i) => {
    const d = meta.delay?.[i] ?? 100;
    return d < MIN_DELAY_MS ? 100 : d;
  });
  return { frames, delays, width, height, loop: meta.loop ?? 0 };
}

function encodeGif({ frames, delays, width, height, loop = 0 }) {
  return sharp(Buffer.concat(frames), {
    raw: { width, height: height * frames.length, channels: 4, pageHeight: height },
    limitInputPixels: MAX_INPUT_PIXELS,
  }).timeout({ seconds: 60 }).gif({ delay: delays, loop, effort: 3 }).toBuffer();
}

// Would a result scaled from `from` to `to` pixels a side plausibly fit?
// Saves a slow encode at sizes that have no chance.
const mightFit = (last, to, maxBytes) => !last || last.bytes * (to / last.max) ** 2 <= maxBytes * 1.3;

// ---- speed ----

// Divide the delays by `factor`. GIF timing is in 10ms steps with a 20ms
// floor, so past that point frames get dropped to keep the overall speed right.
export function retime(delays, factor) {
  const keep = [];
  const out = [];
  let t = 0;      // exact position in the sped-up timeline
  let start = 0;  // where the frame being held started, in 10ms steps
  delays.forEach((d, i) => {
    if (keep.length === out.length) keep.push(i);
    t += d / factor;
    const end = Math.round(t / 10) * 10;
    if (end - start >= MIN_DELAY_MS) { out.push(end - start); start = end; }
  });
  if (out.length < keep.length) out.push(MIN_DELAY_MS);
  return { keep, delays: out };
}

// Returns a GIF buffer, "still" if the input isn't animated, or null if it
// can't be made to fit in maxBytes.
export async function changeSpeed(input, factor, reverse, maxBytes) {
  let last = null;
  for (const max of [640, 480, 360, 240]) {
    if (max !== 240 && !mightFit(last, max, maxBytes)) continue;
    const src = await decodeFrames(input, max);
    if (src.frames.length < 2) return "still";
    if (reverse) { src.frames.reverse(); src.delays.reverse(); }
    const { keep, delays } = retime(src.delays, factor);
    const gif = await encodeGif({ ...src, frames: keep.map((i) => src.frames[i]), delays });
    if (gif.length <= maxBytes) return gif;
    last = { max: Math.max(src.width, src.height), bytes: gif.length };
  }
  return null;
}

// ---- deepfry ----

async function fryFrame(data, width, height) {
  const raw = { width, height, channels: 4 };
  // Blow out the colours, then save as a terrible JPEG twice at different
  // sizes so the compression blocks don't line up.
  const once = await sharp(data, { raw })
    .flatten({ background: "white" })
    .modulate({ saturation: 3, brightness: 1.05 })
    .linear([2.1, 1.7, 1.4], [-95, -85, -80])
    .sharpen({ sigma: 2, m1: 8, m2: 12 })
    .resize({ width: Math.max(1, Math.round(width * 0.6)) })
    .jpeg({ quality: 8 })
    .toBuffer();
  return sharp(once).resize({ width, height, fit: "fill" }).sharpen({ sigma: 1.5, m1: 4, m2: 6 }).jpeg({ quality: 12 }).toBuffer();
}

// Stills come back as JPEG, animations as GIF. { data, ext } or null.
export async function deepfry(input, maxBytes) {
  let last = null;
  for (const max of [800, 480, 320, 200]) {
    if (max !== 200 && !mightFit(last, max, maxBytes)) continue;
    const src = await decodeFrames(input, max, 10_000_000);
    const fried = [];
    for (const f of src.frames) fried.push(await fryFrame(f, src.width, src.height));
    if (fried.length === 1) return fried[0].length <= maxBytes ? { data: fried[0], ext: "jpg" } : null;
    const frames = [];
    for (const f of fried) frames.push(await sharp(f).ensureAlpha().raw().toBuffer());
    const gif = await encodeGif({ ...src, frames });
    if (gif.length <= maxBytes) return { data: gif, ext: "gif" };
    last = { max: Math.max(src.width, src.height), bytes: gif.length };
  }
  return null;
}
