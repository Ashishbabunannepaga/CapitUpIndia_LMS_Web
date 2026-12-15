import { readFileSync } from "node:fs";
import { join } from "node:path";

import { PDFDocument, StandardFonts } from "pdf-lib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// POST /intake/policy (Add lead > Policy document) with the session, the
// OpenAI HTTP API (fetch) and the usage log mocked: who may call it, which
// files it takes, what it sends to the model and what the form gets back.
// The documents are made up and built here.

const fetchMock = vi.fn();
const usage: { feature: string; model: string }[] = [];
let session: unknown = { ctx: {}, actor: { id: "agent-1", full_name: "Priya", role: "agent" } };

vi.mock("server-only", () => ({}));
vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: () => {
    throw new Error("no context");
  },
}));
vi.mock("next/server", () => ({
  after: () => {
    throw new Error("after() called outside a request scope");
  },
}));
vi.mock("@/server/data/ai", () => ({
  aiCallsThisHour: async () => ({ used: 0, limit: 200 }),
  logAiUsage: async (_ctx: unknown, _u: unknown, call: { feature: string; model: string }) => {
    usage.push({ feature: call.feature, model: call.model });
  },
}));
vi.mock("@/lib/auth", () => ({ getSession: async () => session }));
vi.mock("@/server/data/transactions", async () => {
  // Only the file sniffing is used; the real module needs the database.
  const { sniffImage } = await import("@/lib/visiting-cards");
  return {
    sniffPolicyDoc: (bytes: Uint8Array) =>
      bytes.length >= 5 && String.fromCharCode(...bytes.subarray(0, 5)) === "%PDF-" ? { mime: "application/pdf", ext: "pdf" } : sniffImage(bytes),
  };
});

/** The JSON reply, loosely typed for assertions. */
type Reply = { ok: boolean; error?: string; fileName?: string; lead: Record<string, string> };

const BASE = "https://lms.test";
const fixture = (name: string) => readFileSync(join(__dirname, "fixtures", "policies", `${name}.json`), "utf8");
const answer = (content: string) =>
  new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason: "stop" }], usage: { prompt_tokens: 3000, completion_tokens: 300 } }), {
    status: 200,
  });

/** A made-up three-page policy schedule. */
async function policyPdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const text of ["POLICY SCHEDULE - Group Mediclaim", "Insured: M/S. RENEE SYSTEMS INDIA PVT LTD", "Premium: Rs 4,52,300"]) {
    doc.addPage([595, 842]).drawText(text, { x: 50, y: 780, size: 14, font });
  }
  return doc.save();
}

// The smallest valid PNG header bytes the sniffer accepts.
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);

function post(body: Uint8Array, headers: Record<string, string> = {}) {
  return new Request(`${BASE}/intake/policy`, {
    method: "POST",
    headers: { origin: BASE, "content-type": "application/octet-stream", "x-file-name": encodeURIComponent("Renee GMC 2026 schedule.pdf"), ...headers },
    body: body as BodyInit,
  });
}

async function route() {
  vi.resetModules();
  return import("@/app/(app)/intake/policy/route");
}

beforeEach(() => {
  fetchMock.mockReset();
  usage.length = 0;
  session = { ctx: {}, actor: { id: "agent-1", full_name: "Priya", role: "agent" } };
  vi.stubEnv("OPENAI_API_KEY", "test-key");
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("POST /intake/policy", () => {
  it("reads a multi-page PDF and returns the filled lead form", async () => {
    fetchMock.mockResolvedValueOnce(answer(fixture("corporate-gmc")));
    const { POST } = await route();
    const res = await POST(post(await policyPdf()));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as Reply;
    expect(body).toMatchObject({
      ok: true,
      fileName: "Renee GMC 2026 schedule.pdf",
      lead: { client_name: "Renee Systems India Pvt Ltd", policy_product: "Health", sub_product_name: "GMC", renewal_date: "2027-03-31" },
      extra: { premium_inr: "452300", policy_number: "EGI/GMC/2026/004512" },
      missing: [],
    });

    // What went to the model: the whole PDF as a file part, the strict lead schema, the vision chain.
    const request = JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body));
    expect(request.model).toBe("gpt-5.6-luna");
    expect(request.response_format.json_schema).toMatchObject({ name: "policy_lead", strict: true });
    const parts = request.messages[1].content as { type: string; file?: { file_data: string } }[];
    expect(parts.map((p) => p.type)).toEqual(["text", "file"]);
    expect(parts[1].file!.file_data).toMatch(/^data:application\/pdf;base64,JVBERi0/);
    expect(request.messages[0].content).toContain("Indian documents write dates day first");
    expect(usage).toEqual([{ feature: "policy_ocr", model: "gpt-5.6-luna" }]);
  });

  it("sends a photo of a policy as an image", async () => {
    fetchMock.mockResolvedValueOnce(answer(fixture("motor")));
    const { POST } = await route();
    const res = await POST(post(PNG, { "x-file-name": "photo.png" }));
    const body = (await res.json()) as Reply;
    expect(body.ok).toBe(true);
    const parts = JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body)).messages[1].content;
    expect(parts[1]).toMatchObject({ type: "image_url" });
    expect(parts[1].image_url.url).toMatch(/^data:image\/png;base64,/);
  });

  it("tries the next model when the first answers with something unusable", async () => {
    fetchMock.mockResolvedValueOnce(answer("Sorry, I can't read that.")).mockResolvedValueOnce(answer(fixture("travel")));
    const { POST } = await route();
    const body = (await (await POST(post(await policyPdf()))).json()) as Reply;
    expect(body).toMatchObject({ ok: true, lead: { client_name: "Kiran Rao", policy_product: "Travel", renewal_date: "" } });
    expect(usage.map((u) => u.model)).toEqual(["gpt-5.6-luna", "gpt-5.6-terra"]);
  });

  it("says so when the document isn't a policy", async () => {
    const empty = JSON.stringify({ ...JSON.parse(fixture("sparse")), insured_name: "", insurer: "", policy_number: "" });
    fetchMock.mockResolvedValueOnce(answer(empty));
    const { POST } = await route();
    const body = (await (await POST(post(await policyPdf()))).json()) as Reply;
    expect(body).toEqual({ ok: false, error: expect.stringMatching(/doesn't look like an insurance policy/) });
  });

  it("refuses files that are neither PDF nor photo, before calling the model", async () => {
    const { POST } = await route();
    const res = await POST(post(new TextEncoder().encode("PK\u0003\u0004 a zip or Word file")));
    expect(await res.json()).toEqual({ ok: false, error: "Use a PDF or a JPEG, PNG or WebP photo of the policy." });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses an empty body and a file over the AI read limit", async () => {
    const { POST } = await route();
    expect((await POST(post(new Uint8Array()))).status).toBe(400);
    const big = new Uint8Array(12 * 1024 * 1024 + 1);
    big.set(new TextEncoder().encode("%PDF-1.7"));
    const res = await POST(post(big));
    expect(res.status).toBe(413);
    expect(((await res.json()) as Reply).error).toMatch(/too large to read automatically/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("needs a signed-in user", async () => {
    session = null;
    const { POST } = await route();
    const res = await POST(post(await policyPdf()));
    expect(res.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses a request from another site", async () => {
    const { POST } = await route();
    expect((await POST(post(await policyPdf(), { origin: "https://evil.test" }))).status).toBe(403);
    expect((await POST(post(await policyPdf(), { origin: "" }))).status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("explains when AI is off and points to adding the lead manually", async () => {
    vi.stubEnv("OPENAI_API_KEY", "");
    const { POST } = await route();
    const body = (await (await POST(post(await policyPdf()))).json()) as Reply;
    expect(body).toEqual({ ok: false, error: expect.stringMatching(/AI is not configured.*add the lead manually/) });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps folders and odd characters out of the file name", async () => {
    fetchMock.mockResolvedValueOnce(answer(fixture("motor")));
    const { POST } = await route();
    const body = (await (await POST(post(await policyPdf(), { "x-file-name": encodeURIComponent("C:\\Users\\x\\<script>policy.pdf") }))).json()) as Reply;
    expect(body.fileName).toBe("scriptpolicy.pdf");
    expect(body.lead.notes).toContain('From policy document "scriptpolicy.pdf":');
  });
});
