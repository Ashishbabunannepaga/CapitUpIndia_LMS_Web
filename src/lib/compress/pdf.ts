import { PDFArray, PDFBool, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRawStream, type PDFObject } from "pdf-lib";

import {
  JPEG_QUALITY,
  MAX_IMAGE_PIXELS,
  MIN_IMAGE_BYTES,
  TARGET_DPI,
  worthIt,
  type CompressionResult,
  type ImageCodec,
  type ImageSource,
} from "./types";

// Shrinks a policy PDF by re-encoding the pictures inside it (page scans,
// photos) as JPEG at TARGET_DPI. Everything else (text, fonts, vector
// drawings, form fields) is copied unchanged, so a typed policy stays
// selectable text and a scanned one stays as sharp as a 200 DPI scan.
//
// Pictures it leaves alone, because changing them could alter what is shown:
// masks and pictures with transparency, CMYK and indexed colours, anything
// not 8 bits per channel, pictures with a Decode array, and encodings other
// than plain JPEG (DCTDecode) or zlib (FlateDecode). Encrypted or damaged
// PDFs are returned as they are.

const N = {
  Subtype: PDFName.of("Subtype"),
  Image: PDFName.of("Image"),
  Width: PDFName.of("Width"),
  Height: PDFName.of("Height"),
  BitsPerComponent: PDFName.of("BitsPerComponent"),
  ColorSpace: PDFName.of("ColorSpace"),
  Filter: PDFName.of("Filter"),
  DecodeParms: PDFName.of("DecodeParms"),
  Decode: PDFName.of("Decode"),
  ImageMask: PDFName.of("ImageMask"),
  SMask: PDFName.of("SMask"),
  Mask: PDFName.of("Mask"),
  Length: PDFName.of("Length"),
  DCTDecode: PDFName.of("DCTDecode"),
  FlateDecode: PDFName.of("FlateDecode"),
  DeviceRGB: PDFName.of("DeviceRGB"),
  DeviceGray: PDFName.of("DeviceGray"),
  CalRGB: PDFName.of("CalRGB"),
  CalGray: PDFName.of("CalGray"),
  ICCBased: PDFName.of("ICCBased"),
  N: PDFName.of("N"),
  Predictor: PDFName.of("Predictor"),
  Colors: PDFName.of("Colors"),
  Columns: PDFName.of("Columns"),
};

function num(dict: PDFDict, key: PDFName): number | null {
  const value = dict.lookup(key);
  return value instanceof PDFNumber ? value.asNumber() : null;
}

/** The stream's filters as names, or null when they are not plain names. */
function filtersOf(dict: PDFDict): PDFName[] | null {
  const filter = dict.lookup(N.Filter);
  if (filter === undefined) return [];
  if (filter instanceof PDFName) return [filter];
  if (filter instanceof PDFArray) {
    const names: PDFName[] = [];
    for (let i = 0; i < filter.size(); i++) {
      const item = filter.lookup(i);
      if (!(item instanceof PDFName)) return null;
      names.push(item);
    }
    return names;
  }
  return null;
}

/** Colour channels of a gray or RGB colour space; null for anything else. */
export function colorComponents(colorSpace: PDFObject | undefined, lookup: (o: PDFObject) => PDFObject | undefined): 1 | 3 | null {
  if (colorSpace === N.DeviceRGB) return 3;
  if (colorSpace === N.DeviceGray) return 1;
  if (colorSpace instanceof PDFArray && colorSpace.size() >= 1) {
    const family = colorSpace.lookup(0);
    if (family === N.CalRGB) return 3;
    if (family === N.CalGray) return 1;
    if (family === N.ICCBased && colorSpace.size() >= 2) {
      const profile = lookup(colorSpace.get(1));
      const dict = profile instanceof PDFRawStream ? profile.dict : profile instanceof PDFDict ? profile : null;
      const n = dict ? num(dict, N.N) : null;
      return n === 3 ? 3 : n === 1 ? 1 : null;
    }
  }
  return null;
}

async function inflate(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Undoes PNG row filters (Predictor 10-15), 8 bits per channel. Null if the data doesn't fit. */
export function unpredictPng(data: Uint8Array, columns: number, colors: number, rows: number): Uint8Array | null {
  const stride = columns * colors;
  if (data.length < rows * (stride + 1)) return null;
  const out = new Uint8Array(rows * stride);
  for (let y = 0; y < rows; y++) {
    const type = data[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    for (let x = 0; x < stride; x++) {
      const raw = data[src + x];
      const left = x >= colors ? out[dst + x - colors] : 0;
      const up = y > 0 ? out[dst - stride + x] : 0;
      const upLeft = y > 0 && x >= colors ? out[dst - stride + x - colors] : 0;
      let value: number;
      switch (type) {
        case 0:
          value = raw;
          break;
        case 1:
          value = raw + left;
          break;
        case 2:
          value = raw + up;
          break;
        case 3:
          value = raw + ((left + up) >> 1);
          break;
        case 4: {
          const p = left + up - upLeft;
          const pa = Math.abs(p - left);
          const pb = Math.abs(p - up);
          const pc = Math.abs(p - upLeft);
          value = raw + (pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft);
          break;
        }
        default:
          return null;
      }
      out[dst + x] = value & 0xff;
    }
  }
  return out;
}

/** Gray or RGB samples to RGBA for the canvas. */
export function toRgba(samples: Uint8Array, pixels: number, comps: 1 | 3): Uint8ClampedArray {
  const out = new Uint8ClampedArray(pixels * 4);
  for (let i = 0; i < pixels; i++) {
    if (comps === 1) {
      const v = samples[i];
      out[i * 4] = v;
      out[i * 4 + 1] = v;
      out[i * 4 + 2] = v;
    } else {
      out[i * 4] = samples[i * 3];
      out[i * 4 + 1] = samples[i * 3 + 1];
      out[i * 4 + 2] = samples[i * 3 + 2];
    }
    out[i * 4 + 3] = 255;
  }
  return out;
}

/** The pixels of an image stream we know how to re-encode safely, or null to leave it. */
async function imageSource(stream: PDFRawStream, doc: PDFDocument): Promise<{ source: ImageSource; width: number; height: number } | null> {
  const dict = stream.dict;
  if (dict.lookup(N.Subtype) !== N.Image) return null;
  if (stream.contents.length < MIN_IMAGE_BYTES) return null;
  const imageMask = dict.lookup(N.ImageMask);
  if (imageMask instanceof PDFBool && imageMask.asBoolean()) return null;
  if (dict.has(N.SMask) || dict.has(N.Mask) || dict.has(N.Decode)) return null;
  const width = num(dict, N.Width);
  const height = num(dict, N.Height);
  if (!width || !height || width < 1 || height < 1 || width * height > MAX_IMAGE_PIXELS) return null;
  if (num(dict, N.BitsPerComponent) !== 8) return null;
  const comps = colorComponents(dict.lookup(N.ColorSpace), (o) => doc.context.lookup(o));
  if (!comps) return null;

  const filters = filtersOf(dict);
  if (!filters || filters.length !== 1) return null;
  if (filters[0] === N.DCTDecode) {
    return {
      source: { kind: "encoded", bytes: stream.contents, mime: "image/jpeg" },
      width,
      height,
    };
  }
  if (filters[0] !== N.FlateDecode) return null;

  const parms = dict.lookup(N.DecodeParms);
  const predictor = parms instanceof PDFDict ? (num(parms, N.Predictor) ?? 1) : 1;
  if (parms !== undefined && !(parms instanceof PDFDict)) return null;
  let samples: Uint8Array;
  try {
    samples = await inflate(stream.contents);
  } catch {
    return null;
  }
  if (predictor >= 10) {
    const colors = parms instanceof PDFDict ? (num(parms, N.Colors) ?? 1) : 1;
    const columns = parms instanceof PDFDict ? (num(parms, N.Columns) ?? 1) : 1;
    if (colors !== comps || columns !== width) return null;
    const plain = unpredictPng(samples, width, comps, height);
    if (!plain) return null;
    samples = plain;
  } else if (predictor !== 1) {
    return null;
  }
  if (samples.length < width * height * comps) return null;
  return {
    source: {
      kind: "rgba",
      width,
      height,
      data: toRgba(samples, width * height, comps),
    },
    width,
    height,
  };
}

/** The longest side, in pixels, a picture needs to keep TARGET_DPI on the largest page. */
export function maxImageSide(pageSizesPt: { width: number; height: number }[]): number {
  const longest = Math.max(...pageSizesPt.map((p) => Math.max(p.width, p.height)), 0);
  // A4 is 842 pt long: 842 / 72 * 200 = 2339 px.
  return Math.max(1000, Math.round((longest / 72) * TARGET_DPI));
}

export type PdfProgress = (done: number, total: number) => void;

/** Compresses a PDF; returns the original bytes when that does not save at least MIN_SAVING. */
export async function compressPdf(bytes: Uint8Array, codec: ImageCodec, onProgress?: PdfProgress): Promise<CompressionResult> {
  try {
    return await compressLoadedPdf(bytes, codec, onProgress);
  } catch {
    // A PDF pdf-lib can't walk (damaged, unusual structure) goes up as it is.
    return {
      bytes,
      originalBytes: bytes.length,
      finalBytes: bytes.length,
      compressed: false,
      detail: "This PDF could not be compressed, so it was kept as it is.",
    };
  }
}

async function compressLoadedPdf(bytes: Uint8Array, codec: ImageCodec, onProgress?: PdfProgress): Promise<CompressionResult> {
  const original = {
    bytes,
    originalBytes: bytes.length,
    finalBytes: bytes.length,
    compressed: false,
  };
  let doc: PDFDocument;
  try {
    // Encrypted PDFs throw here; rewriting them would break them, so they go up as they are.
    doc = await PDFDocument.load(bytes, { updateMetadata: false });
  } catch {
    return {
      ...original,
      detail: "This PDF is protected or could not be opened, so it was kept as it is.",
    };
  }
  const pageCount = doc.getPageCount();
  if (pageCount === 0) return { ...original, detail: "Kept as it is." };
  const maxSide = maxImageSide(doc.getPages().map((p) => p.getSize()));

  const images = doc.context
    .enumerateIndirectObjects()
    .filter(
      (entry): entry is [(typeof entry)[0], PDFRawStream] =>
        entry[1] instanceof PDFRawStream && entry[1].dict.lookup(N.Subtype) === N.Image,
    );
  let changed = 0;
  for (let i = 0; i < images.length; i++) {
    const [ref, stream] = images[i];
    onProgress?.(i, images.length);
    const found = await imageSource(stream, doc);
    if (!found) continue;
    let jpeg;
    try {
      jpeg = await codec.toJpeg(found.source, maxSide, JPEG_QUALITY);
    } catch {
      continue;
    }
    if (!worthIt(stream.contents.length, jpeg.bytes.length)) continue;
    const dict = doc.context.obj({});
    for (const [key, value] of stream.dict.entries()) {
      if (key === N.Length || key === N.DecodeParms) continue;
      dict.set(key, value);
    }
    dict.set(N.Width, PDFNumber.of(jpeg.width));
    dict.set(N.Height, PDFNumber.of(jpeg.height));
    dict.set(N.BitsPerComponent, PDFNumber.of(8));
    dict.set(N.ColorSpace, N.DeviceRGB);
    dict.set(N.Filter, N.DCTDecode);
    doc.context.assign(ref, PDFRawStream.of(dict, jpeg.bytes));
    changed++;
  }
  onProgress?.(images.length, images.length);

  let out: Uint8Array;
  try {
    out = await doc.save({
      useObjectStreams: true,
      addDefaultPage: false,
      updateFieldAppearances: false,
    });
    // Never upload a PDF that doesn't open again with every page.
    const check = await PDFDocument.load(out, { updateMetadata: false });
    if (check.getPageCount() !== pageCount) throw new Error("Page count changed");
  } catch {
    return {
      ...original,
      detail: "Compression didn't work on this PDF, so it was kept as it is.",
    };
  }
  if (!worthIt(bytes.length, out.length)) {
    return { ...original, detail: "Already compact, so it was kept as it is." };
  }
  const detail =
    images.length === 0
      ? "Rewritten more compactly; no pictures needed changing."
      : `${changed} of ${images.length} picture${images.length === 1 ? "" : "s"} re-encoded at ${TARGET_DPI} DPI; text untouched.`;
  return {
    bytes: out,
    originalBytes: bytes.length,
    finalBytes: out.length,
    compressed: true,
    detail,
  };
}
