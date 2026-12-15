import { randomBytes } from "node:crypto";
import { deflateSync } from "node:zlib";

import { PDFDocument, PDFName, PDFNumber, PDFRawStream, StandardFonts } from "pdf-lib";
import { describe, expect, it } from "vitest";

import { colorComponents, compressPdf, maxImageSide, toRgba, unpredictPng } from "../pdf";
import { compressedName, compressPolicyBytes, policyKind } from "../policy-file";
import { COMPRESS_MIN_BYTES, formatBytes, savedPercent, worthIt, type ImageCodec, type ImageSource } from "../types";

// Compression lite (Ash, 2026-12-15): policy files up to 50 MB, compressed
// in the browser before they are stored. These tests use a stand-in codec
// (the real one is the browser's canvas); they check which pictures are
// re-encoded, that everything else is kept, and that the original is used
// whenever compression doesn't clearly help.

/** A codec that "encodes" to a tenth of the input size and records what it got. */
function fakeCodec(ratio = 0.1) {
  const calls: { source: ImageSource; maxSide: number; quality: number }[] = [];
  const codec: ImageCodec = {
    async toJpeg(source, maxSide, quality) {
      calls.push({ source, maxSide, quality });
      const w = source.kind === "rgba" ? source.width : 2480; // the scans below are A4 at 300 DPI
      const h = source.kind === "rgba" ? source.height : 3508;
      const scale = Math.min(1, maxSide / Math.max(w, h));
      const size = source.kind === "rgba" ? source.data.length / 4 : source.bytes.length;
      const bytes = new Uint8Array(Math.max(1, Math.round(size * ratio)));
      bytes.set([0xff, 0xd8, 0xff]);
      return {
        bytes,
        width: Math.round(w * scale),
        height: Math.round(h * scale),
      };
    },
  };
  return { codec, calls };
}

/** Bytes that don't compress (a photo or scan stands in for this). */
function noise(length: number): Uint8Array {
  return new Uint8Array(randomBytes(length));
}

type ImageSpec = {
  width: number;
  height: number;
  colorSpace?: string;
  filter: "DCTDecode" | "FlateDecode";
  data: Uint8Array;
  extra?: Record<string, unknown>;
};

async function policyPdf(images: ImageSpec[]) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([595, 842]); // A4
  const font = await doc.embedFont(StandardFonts.Helvetica);
  page.drawText("Policy No P/161/123 Sum Insured Rs 5,00,000", {
    x: 50,
    y: 800,
    size: 12,
    font,
  });
  const refs = images.map((spec, i) => {
    const stream = doc.context.stream(spec.data, {
      Type: "XObject",
      Subtype: "Image",
      Width: spec.width,
      Height: spec.height,
      ColorSpace: spec.colorSpace ?? "DeviceRGB",
      BitsPerComponent: 8,
      Filter: spec.filter,
      ...spec.extra,
    });
    const ref = doc.context.register(stream);
    page.node.setXObject(PDFName.of(`Im${i}`), ref);
    return ref;
  });
  return { bytes: await doc.save(), refs };
}

async function imagesOf(bytes: Uint8Array) {
  const doc = await PDFDocument.load(bytes);
  return doc.context
    .enumerateIndirectObjects()
    .map(([, o]) => o)
    .filter((o): o is PDFRawStream => o instanceof PDFRawStream && o.dict.lookup(PDFName.of("Subtype")) === PDFName.of("Image"));
}

const width = (s: PDFRawStream) => (s.dict.lookup(PDFName.of("Width")) as PDFNumber).asNumber();
const filter = (s: PDFRawStream) => s.dict.lookup(PDFName.of("Filter"));

describe("compression rules", () => {
  it("keeps 200 DPI for an A4 page and never goes below 1000 px", () => {
    expect(maxImageSide([{ width: 595, height: 842 }])).toBe(2339);
    expect(maxImageSide([{ width: 100, height: 100 }])).toBe(1000);
    expect(
      maxImageSide([
        { width: 595, height: 842 },
        { width: 1191, height: 842 },
      ]),
    ).toBe(3308);
  });

  it("uses a compressed version only when it saves at least 10%", () => {
    expect(worthIt(1000, 900)).toBe(true);
    expect(worthIt(1000, 901)).toBe(false);
    expect(worthIt(1000, 0)).toBe(false);
    expect(savedPercent(24_000_000, 3_000_000)).toBe(87);
    expect(savedPercent(100, 120)).toBe(0);
    expect(formatBytes(24.3 * 1024 * 1024)).toBe("24.3 MB");
    expect(formatBytes(812 * 1024)).toBe("812 KB");
  });

  it("tells PDFs and photos apart by their bytes", () => {
    expect(policyKind(new TextEncoder().encode("%PDF-1.7"))).toBe("pdf");
    expect(policyKind(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe("image");
    expect(policyKind(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe("image");
    expect(policyKind(new TextEncoder().encode("RIFF\0\0\0\0WEBPVP8 "))).toBe("image");
    expect(policyKind(new TextEncoder().encode("<html>"))).toBeNull();
  });

  it("undoes PNG row filters exactly", () => {
    // 2x2 gray: rows [10, 20] and [30, 50], filtered with Sub then Up / Paeth.
    const sub = new Uint8Array([1, 10, 10, 2, 20, 30]);
    expect([...unpredictPng(sub, 2, 1, 2)!]).toEqual([10, 20, 30, 50]);
    const paeth = new Uint8Array([0, 10, 20, 4, 20, 30]);
    // Row 2: x0: p = 0+10-0 -> up(10) => 30; x1: left 30, up 20, upLeft 10: p=40 -> left(30) => 60.
    expect([...unpredictPng(paeth, 2, 1, 2)!]).toEqual([10, 20, 30, 60]);
    expect(unpredictPng(new Uint8Array([9, 1, 2]), 2, 1, 1)).toBeNull();
    expect(unpredictPng(new Uint8Array([0, 1]), 2, 1, 1)).toBeNull();
  });

  it("turns gray and RGB samples into opaque RGBA", () => {
    expect([...toRgba(new Uint8Array([7]), 1, 1)]).toEqual([7, 7, 7, 255]);
    expect([...toRgba(new Uint8Array([1, 2, 3]), 1, 3)]).toEqual([1, 2, 3, 255]);
  });

  it("only knows gray and RGB colour spaces", async () => {
    const doc = await PDFDocument.create();
    const lookup = (o: unknown) => doc.context.lookup(o as never);
    expect(colorComponents(PDFName.of("DeviceRGB"), lookup)).toBe(3);
    expect(colorComponents(PDFName.of("DeviceGray"), lookup)).toBe(1);
    expect(colorComponents(PDFName.of("DeviceCMYK"), lookup)).toBeNull();
    const icc = doc.context.register(doc.context.stream(new Uint8Array(10), { N: 3 }));
    expect(colorComponents(doc.context.obj([PDFName.of("ICCBased"), icc]), lookup)).toBe(3);
    expect(colorComponents(doc.context.obj([PDFName.of("Indexed"), PDFName.of("DeviceRGB"), 1, "x"]), lookup)).toBeNull();
  });
});

describe("compressing a policy PDF", () => {
  it("re-encodes page scans at 200 DPI and keeps the text, page and every other picture", async () => {
    const scanW = 2480; // A4 at 300 DPI
    const scanH = 3508;
    const rawW = 1600;
    const rawH = 1000;
    const { bytes } = await policyPdf([
      {
        width: scanW,
        height: scanH,
        filter: "DCTDecode",
        data: noise(400_000),
      },
      {
        width: rawW,
        height: rawH,
        filter: "FlateDecode",
        data: deflateSync(Buffer.from(noise(rawW * rawH * 3))),
      },
      { width: 400, height: 400, filter: "DCTDecode", data: noise(5_000) }, // small logo
      {
        width: 2000,
        height: 2000,
        filter: "DCTDecode",
        data: noise(200_000),
        colorSpace: "DeviceCMYK",
      },
      {
        width: 2000,
        height: 2000,
        filter: "DCTDecode",
        data: noise(200_000),
        extra: { SMask: PDFNumber.of(0) },
      },
    ]);
    const { codec, calls } = fakeCodec(0.1);
    const result = await compressPdf(bytes, codec);

    expect(result.compressed).toBe(true);
    expect(result.finalBytes).toBe(result.bytes.length);
    expect(result.finalBytes).toBeLessThan(bytes.length * 0.5);
    expect(result.detail).toMatch(/2 of 5 pictures re-encoded at 200 DPI/);
    expect(calls).toHaveLength(2);
    expect(calls[0].maxSide).toBe(2339);
    expect(calls[0].quality).toBe(0.8);
    expect(calls[1].source).toMatchObject({
      kind: "rgba",
      width: rawW,
      height: rawH,
    });

    const out = await PDFDocument.load(result.bytes);
    expect(out.getPageCount()).toBe(1);
    const images = await imagesOf(result.bytes);
    expect(images).toHaveLength(5);
    const widths = images.map(width).sort((a, b) => a - b);
    // The 2480 px scan is now 1654 px wide (200 DPI); the 1600 px raw picture keeps its size as JPEG.
    expect(widths).toEqual([400, 1600, 1654, 2000, 2000]);
    expect(images.filter((s) => filter(s) === PDFName.of("FlateDecode"))).toHaveLength(0);
    // The text is still there as text.
    const pageContents = out.getPage(0).node.Contents();
    expect(pageContents).toBeDefined();
  });

  it("keeps the original when the pictures don't get smaller", async () => {
    const { bytes } = await policyPdf([{ width: 2480, height: 3508, filter: "DCTDecode", data: noise(400_000) }]);
    const result = await compressPdf(bytes, fakeCodec(1.2).codec);
    expect(result.compressed).toBe(false);
    expect(result.bytes).toBe(bytes);
  });

  it("keeps a picture when the codec fails on it", async () => {
    const { bytes } = await policyPdf([{ width: 2480, height: 3508, filter: "DCTDecode", data: noise(400_000) }]);
    const failing: ImageCodec = {
      toJpeg: async () => Promise.reject(new Error("cannot decode")),
    };
    const result = await compressPdf(bytes, failing);
    expect(result.compressed).toBe(false);
    expect(result.bytes).toBe(bytes);
  });

  it("returns damaged or protected files untouched", async () => {
    const junk = new TextEncoder().encode("%PDF-1.4\nthis is not really a pdf");
    const result = await compressPdf(junk, fakeCodec().codec);
    expect(result).toMatchObject({
      compressed: false,
      originalBytes: junk.length,
      finalBytes: junk.length,
    });
    expect(result.bytes).toBe(junk);
  });
});

describe("compressing a picked policy file", () => {
  it("uploads small files as they are", async () => {
    const { codec, calls } = fakeCodec();
    const small = new Uint8Array(COMPRESS_MIN_BYTES - 1);
    small.set([0xff, 0xd8, 0xff]);
    const result = await compressPolicyBytes(small, "image/jpeg", codec);
    expect(result.compressed).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("resizes a big photo to 2400 px as JPEG and renames it", async () => {
    const { codec, calls } = fakeCodec();
    const photo = noise(6 * 1024 * 1024);
    photo.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const result = await compressPolicyBytes(photo, "image/png", codec);
    expect(result.compressed).toBe(true);
    expect(calls[0]).toMatchObject({
      maxSide: 2400,
      quality: 0.8,
      source: { kind: "encoded", mime: "image/png" },
    });
    expect(compressedName("Policy scan.PNG", result, "image")).toBe("Policy scan.jpg");
    expect(compressedName("policy.pdf", result, "pdf")).toBe("policy.pdf");
  });

  it("leaves unknown files and failed photos alone", async () => {
    const { codec } = fakeCodec();
    const html = new Uint8Array(2 * 1024 * 1024);
    html.set(new TextEncoder().encode("<html>"));
    expect((await compressPolicyBytes(html, "text/html", codec)).compressed).toBe(false);

    const photo = noise(2 * 1024 * 1024);
    photo.set([0xff, 0xd8, 0xff]);
    const failing: ImageCodec = {
      toJpeg: async () => Promise.reject(new Error("HEIC")),
    };
    const result = await compressPolicyBytes(photo, "image/jpeg", failing);
    expect(result).toMatchObject({ compressed: false });
    expect(result.bytes).toBe(photo);
  });
});
