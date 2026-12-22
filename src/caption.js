import { fileURLToPath } from "node:url";
import sharp from "sharp";

// The Alpine image ships no fonts, so bring our own (SIL OFL, see src/fonts).
const FONT_FILE = fileURLToPath(new URL("./fonts/Anton-Regular.ttf", import.meta.url));

// Longest side to try, in order, until the result fits. Animated output
// starts smaller because GIFs get heavy fast.
const STILL_SIZES = [1280, 1024, 768, 512];
const ANIMATED_SIZES = [640, 480, 320];
const MIN_WIDTH = 320; // tiny images get scaled up so the text is readable
const MAX_INPUT_PIXELS = 100_000_000;

const escapeMarkup = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// Render the caption, shrinking the font until it's no taller than maxHeight
// (or the font bottoms out).
async function renderText(text, width, maxHeight) {
  let size = Math.round(width / 9);
  const min = Math.max(14, Math.round(width / 24));
  for (;;) {
    const out = await sharp({
      text: {
        text: `<span foreground="black">${escapeMarkup(text)}</span>`,
        font: `Anton ${size}`,
        fontfile: FONT_FILE,
        width: Math.round(width * 0.92),
        align: "center",
        wrap: "word-char",
        dpi: 72,
        rgba: true,
      },
    }).png().toBuffer({ resolveWithObject: true });
    if (out.info.height <= maxHeight || size <= min) return out;
    size = Math.max(min, Math.floor(size * 0.85));
  }
}

// Put `text` in a white bar above the image. Animated input gives an
// animated GIF, stills give a PNG. Returns { data, ext }, or null if nothing
// fits in maxBytes. Throws if the input isn't a readable image.
export async function captionImage(input, text, maxBytes) {
  const opts = { animated: true, limitInputPixels: MAX_INPUT_PIXELS };
  const meta = await sharp(input, opts).metadata();
  const animated = (meta.pages ?? 1) > 1;
  // EXIF orientations 5-8 are rotated a quarter turn, so the sides swap.
  const swap = !animated && (meta.orientation ?? 1) >= 5;
  const frameH = meta.pageHeight ?? meta.height;
  const srcW = swap ? frameH : meta.width;
  const srcH = swap ? meta.width : frameH;

  for (const max of animated ? ANIMATED_SIZES : STILL_SIZES) {
    let scale = Math.min(1, max / Math.max(srcW, srcH));
    if (srcW * scale < MIN_WIDTH) scale = Math.max(scale, Math.min(MIN_WIDTH / srcW, (max * 2) / srcH));
    const width = Math.max(1, Math.round(srcW * scale));
    const height = Math.max(1, Math.round(srcH * scale));

    const label = await renderText(text, width, Math.max(height * 0.35, width * 0.2));
    const pad = Math.round(width * 0.04);
    const bar = label.info.height + pad * 2;

    // One full-frame overlay, tiled so every animation frame gets it.
    const overlay = await sharp({
      create: { width, height: height + bar, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
    })
      .composite([{ input: label.data, left: Math.max(0, Math.round((width - label.info.width) / 2)), top: pad }])
      .png()
      .toBuffer();

    let img = sharp(input, opts).timeout({ seconds: 30 });
    if (!animated) img = img.rotate();
    img = img
      .resize({ width, height, fit: "fill" })
      .extend({ top: bar, background: "white" })
      .composite([{ input: overlay, tile: true, top: 0, left: 0 }]);
    const data = await (animated ? img.gif({ effort: 3 }) : img.png()).toBuffer();
    if (data.length <= maxBytes) return { data, ext: animated ? "gif" : "png" };
  }
  return null;
}
