import sharp from "sharp";

// Longest side of the output, tried in order until the GIF fits. GIF
// compresses photos badly, so full-size phone pictures would blow straight
// past Discord's upload limit.
const SIZES = [1024, 768, 512, 320];

// Decompression-bomb guard. Counts every frame of an animated input.
const MAX_INPUT_PIXELS = 100_000_000;

// Convert an image buffer to a GIF no larger than maxBytes. Animated WebP
// stays animated. Returns null if even the smallest size doesn't fit;
// throws if the input isn't an image sharp can read.
export async function imageToGif(input, maxBytes) {
  const opts = { animated: true, limitInputPixels: MAX_INPUT_PIXELS };
  const { pages = 1 } = await sharp(input, opts).metadata();

  for (const size of SIZES) {
    let img = sharp(input, opts).timeout({ seconds: 20 });
    // Apply EXIF orientation so phone photos aren't sideways. libvips can't
    // rotate multi-frame images, so stills only.
    if (pages === 1) img = img.rotate();
    const out = await img
      .resize({ width: size, height: size, fit: "inside", withoutEnlargement: true })
      .gif({ effort: 3 }) // default 7 is ~10x slower for the same size
      .toBuffer();
    if (out.length <= maxBytes) return out;
  }
  return null;
}
