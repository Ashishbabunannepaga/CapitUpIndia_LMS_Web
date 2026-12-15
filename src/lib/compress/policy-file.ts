import { compressPdf, type PdfProgress } from "./pdf";
import { COMPRESS_MIN_BYTES, JPEG_QUALITY, PHOTO_MAX_SIDE, worthIt, type CompressionResult, type ImageCodec } from "./types";

// Compression lite for a policy file picked in the browser: a PDF has its
// pictures re-encoded (pdf.ts), a photo is resized to PHOTO_MAX_SIDE and
// saved as JPEG. Small files, unknown types and anything that doesn't get
// clearly smaller go up untouched. The server still checks type and size.

export type PolicyKind = "pdf" | "image" | null;

/** What a file is, from its first bytes (the same signatures the server checks). */
export function policyKind(head: Uint8Array): PolicyKind {
  const b = head;
  if (b.length >= 5 && b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46 && b[4] === 0x2d) return "pdf";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image";
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image";
  if (
    b.length >= 12 &&
    b[0] === 0x52 &&
    b[1] === 0x49 &&
    b[2] === 0x46 &&
    b[3] === 0x46 &&
    b[8] === 0x57 &&
    b[9] === 0x45 &&
    b[10] === 0x42 &&
    b[11] === 0x50
  )
    return "image";
  return null;
}

const MIME: Record<string, string> = {
  "image/png": "image/png",
  "image/webp": "image/webp",
};

/** Compresses the bytes of a policy file. `mime` is the browser's guess, used only to open a photo. */
export async function compressPolicyBytes(
  bytes: Uint8Array,
  mime: string,
  codec: ImageCodec,
  onProgress?: PdfProgress,
): Promise<CompressionResult> {
  const original = {
    bytes,
    originalBytes: bytes.length,
    finalBytes: bytes.length,
    compressed: false,
  };
  if (bytes.length < COMPRESS_MIN_BYTES) return { ...original, detail: "Small file, uploaded as it is." };
  const kind = policyKind(bytes.subarray(0, 16));
  if (kind === "pdf") return compressPdf(bytes, codec, onProgress);
  if (kind !== "image") return { ...original, detail: "Uploaded as it is." };
  try {
    const jpeg = await codec.toJpeg({ kind: "encoded", bytes, mime: MIME[mime] ?? "image/jpeg" }, PHOTO_MAX_SIDE, JPEG_QUALITY);
    if (!worthIt(bytes.length, jpeg.bytes.length))
      return {
        ...original,
        detail: "Already compact, so it was kept as it is.",
      };
    return {
      bytes: jpeg.bytes,
      originalBytes: bytes.length,
      finalBytes: jpeg.bytes.length,
      compressed: true,
      detail: `Photo saved as JPEG, ${jpeg.width}×${jpeg.height} px.`,
    };
  } catch {
    return {
      ...original,
      detail: "This photo couldn't be compressed, so it was kept as it is.",
    };
  }
}

/** The file to upload: same name, with ".jpg" when a photo became a JPEG. */
export function compressedName(name: string, result: CompressionResult, kind: PolicyKind): string {
  if (!result.compressed || kind !== "image") return name;
  const base = name.replace(/\.(png|webp|jpe?g|heic)$/i, "");
  return `${base || "policy"}.jpg`;
}
