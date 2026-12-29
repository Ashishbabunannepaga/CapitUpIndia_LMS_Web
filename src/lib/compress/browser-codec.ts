import type { EncodedJpeg, ImageCodec, ImageSource } from "./types";

// Re-encodes pictures with the browser's own decoder and a canvas: no extra
// download, and the browser applies a photo's EXIF rotation. Client only.

async function bitmapOf(source: ImageSource): Promise<ImageBitmap> {
  if (source.kind === "encoded") {
    return createImageBitmap(new Blob([source.bytes as BlobPart], { type: source.mime }), { imageOrientation: "from-image" });
  }
  return createImageBitmap(new ImageData(source.data as Uint8ClampedArray<ArrayBuffer>, source.width, source.height));
}

function canvasOf(width: number, height: number) {
  if (typeof OffscreenCanvas !== "undefined") {
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext("2d");
    if (!context) throw new Error("No 2D canvas");
    return {
      context: context as OffscreenCanvasRenderingContext2D,
      toJpeg: (quality: number) => canvas.convertToBlob({ type: "image/jpeg", quality }),
    };
  }
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("No 2D canvas");
  return {
    context,
    toJpeg: (quality: number) =>
      new Promise<Blob>((resolve, reject) =>
        canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("JPEG encoding failed"))), "image/jpeg", quality),
      ),
  };
}

export const browserCodec: ImageCodec = {
  async toJpeg(source: ImageSource, maxSide: number, quality: number): Promise<EncodedJpeg> {
    const bitmap = await bitmapOf(source);
    try {
      const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
      const width = Math.max(1, Math.round(bitmap.width * scale));
      const height = Math.max(1, Math.round(bitmap.height * scale));
      const { context, toJpeg } = canvasOf(width, height);
      // JPEG has no transparency: a white page behind see-through parts.
      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, width, height);
      context.imageSmoothingEnabled = true;
      context.imageSmoothingQuality = "high";
      context.drawImage(bitmap, 0, 0, width, height);
      const blob = await toJpeg(quality);
      return { bytes: new Uint8Array(await blob.arrayBuffer()), width, height };
    } finally {
      bitmap.close();
    }
  },
};
