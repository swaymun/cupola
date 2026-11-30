/**
 * The `image` crate operations the launcher uses: read a PNG, resize it exactly with the
 * triangle filter (`imageops::resize`, `FilterType::Triangle`), write a PNG. Pixels are RGBA, 8
 * bits a channel; the Rust host keeps the source's color type, so the bytes differ while the size
 * and content agree.
 */
import { PNG } from "pngjs";

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** `image::Limits::default().max_alloc`: a picture whose pixels need more is refused. */
const MAX_ALLOC = 512 * 1024 * 1024;

export interface Rgba {
  readonly width: number;
  readonly height: number;
  /** Row-major RGBA. */
  readonly data: Uint8Array;
}

/** `image::load_from_memory_with_format(bytes, ImageFormat::Png)`: undefined for anything it refuses. */
export function decodePng(bytes: Uint8Array): Rgba | undefined {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buffer.length < 24 || !buffer.subarray(0, 8).equals(SIGNATURE)) return undefined;
  if (buffer.subarray(12, 16).toString("latin1") !== "IHDR") return undefined;
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  if (width * height * 4 > MAX_ALLOC) return undefined;
  try {
    const image = PNG.sync.read(buffer);
    return { width: image.width, height: image.height, data: image.data };
  } catch {
    return undefined;
  }
}

/** `DynamicImage::write_to(…, ImageFormat::Png)` */
export function encodePng(image: Rgba): Uint8Array {
  const png = new PNG({ width: image.width, height: image.height });
  png.data = Buffer.from(image.data.buffer, image.data.byteOffset, image.data.byteLength);
  return PNG.sync.write(png, { colorType: 6 });
}

const triangle = (x: number): number => (Math.abs(x) < 1 ? 1 - Math.abs(x) : 0);

/**
 * One pass of `image::imageops::sample` (`vertical_sample` / `horizontal_sample`): `count` source
 * positions to `size` outputs, each a normalised triangle-weighted sum.
 */
function weights(count: number, size: number): Array<{ readonly left: number; readonly weights: Float64Array }> {
  const ratio = count / size;
  const scale = Math.max(ratio, 1);
  const support = scale;
  const out: Array<{ left: number; weights: Float64Array }> = [];
  for (let at = 0; at < size; at += 1) {
    const center = (at + 0.5) * ratio;
    const left = Math.min(Math.max(Math.floor(center - support), 0), count - 1);
    const right = Math.min(Math.max(Math.ceil(center + support), left + 1), count);
    const input = center - 0.5;
    const taken = new Float64Array(right - left);
    let sum = 0;
    for (let index = left; index < right; index += 1) {
      const weight = triangle((index - input) / scale);
      taken[index - left] = weight;
      sum += weight;
    }
    for (let index = 0; index < taken.length; index += 1) taken[index]! /= sum;
    out.push({ left, weights: taken });
  }
  return out;
}

/** `image::imageops::resize(image, width, height, FilterType::Triangle)`: vertical, then horizontal. */
export function resizeExact(image: Rgba, width: number, height: number): Rgba {
  if (image.width === width && image.height === height) return { width, height, data: Uint8Array.from(image.data) };
  const rows = weights(image.height, height);
  const columns = weights(image.width, width);
  const middle = new Float64Array(image.width * height * 4);
  for (let y = 0; y < height; y += 1) {
    const { left, weights: taken } = rows[y]!;
    for (let x = 0; x < image.width; x += 1) {
      for (let channel = 0; channel < 4; channel += 1) {
        let total = 0;
        for (let index = 0; index < taken.length; index += 1) {
          total += image.data[((left + index) * image.width + x) * 4 + channel]! * taken[index]!;
        }
        middle[(y * image.width + x) * 4 + channel] = total;
      }
    }
  }
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const { left, weights: taken } = columns[x]!;
      for (let channel = 0; channel < 4; channel += 1) {
        let total = 0;
        for (let index = 0; index < taken.length; index += 1) {
          total += middle[(y * image.width + left + index) * 4 + channel]! * taken[index]!;
        }
        data[(y * width + x) * 4 + channel] = Math.round(Math.min(Math.max(total, 0), 255));
      }
    }
  }
  return { width, height, data };
}
