// "Compression lite" for policy documents: shared types and the quality rules.
//
// Policy copies are legal documents, so compression must keep every word,
// number, stamp and signature readable. The rules:
//
// - Only pictures are re-encoded (photos, and the page scans inside PDFs).
//   Text, fonts and vector drawings in a PDF are copied as they are.
// - Pictures keep at least TARGET_DPI dots per inch at full-page size, which
//   is above the 150-200 DPI that print and OCR need. They are never enlarged.
// - JPEG at JPEG_QUALITY, a level where text edges stay sharp.
// - A picture is replaced only if the new one is clearly smaller
//   (MIN_SAVING), and the whole file only if it got clearly smaller;
//   otherwise the original is uploaded untouched.
// - Files under COMPRESS_MIN_BYTES are uploaded untouched.

/** Pixels per inch kept for a picture that fills a whole page. */
export const TARGET_DPI = 200;
/** The longest side of a policy photo (a phone photo of an A4 page at ~200 DPI). */
export const PHOTO_MAX_SIDE = 2400;
export const JPEG_QUALITY = 0.8;
/** A new version must be at least this much smaller (10%) to be used. */
export const MIN_SAVING = 0.1;
/** Files below this go up as they are. */
export const COMPRESS_MIN_BYTES = 1024 * 1024;
/** PDF pictures smaller than this are left alone (logos, signatures). */
export const MIN_IMAGE_BYTES = 30 * 1024;
/** Pictures larger than this many pixels are left alone (too much memory on a phone). */
export const MAX_IMAGE_PIXELS = 60_000_000;

/** Pixels to re-encode: an encoded picture the browser can open, or raw RGBA. */
export type ImageSource =
  | { kind: "encoded"; bytes: Uint8Array; mime: string }
  | { kind: "rgba"; width: number; height: number; data: Uint8ClampedArray };

export type EncodedJpeg = { bytes: Uint8Array; width: number; height: number };

/**
 * Turns a picture into a JPEG no longer than `maxSide` on its longest side.
 * The browser does it with a canvas (browser-codec.ts); tests pass a stand-in.
 */
export type ImageCodec = {
  toJpeg(source: ImageSource, maxSide: number, quality: number): Promise<EncodedJpeg>;
};

export type CompressionResult = {
  /** The bytes to upload: compressed, or the original when that was not worth it. */
  bytes: Uint8Array;
  originalBytes: number;
  finalBytes: number;
  /** True when `bytes` is the compressed version. */
  compressed: boolean;
  /** What was done, for the screen ("3 of 4 page scans re-encoded"). */
  detail: string;
};

/** True when `after` is enough smaller than `before` to be worth using. */
export function worthIt(before: number, after: number): boolean {
  return after > 0 && after <= before * (1 - MIN_SAVING);
}

/** "24.3 MB", "812 KB". */
export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/** "Saved 87%" style share, rounded down so it never overstates. */
export function savedPercent(before: number, after: number): number {
  if (before <= 0 || after >= before) return 0;
  return Math.floor(((before - after) / before) * 100);
}
