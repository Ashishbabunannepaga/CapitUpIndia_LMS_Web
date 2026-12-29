import { getSession } from "@/lib/auth";
import { isSameOriginRequest } from "@/lib/same-origin";
import { MAX_POLICY_AI_READ_BYTES } from "@/lib/upload-limits";

import { MAX_POLICY_INTAKE_MB, readPolicyForLead, type PolicyIntakeResult } from "../policy-intake";

// Add lead > Policy document. The browser compresses the policy
// (src/lib/compress) and posts its bytes here as the request body:
//   POST /intake/policy
//   X-File-Name: <encodeURIComponent(name)>
// Answers with PolicyIntakeResult: the lead form's values for the agent to
// check. Nothing is saved or stored. The proxy (src/proxy.ts) skips this path
// so a large body isn't buffered (and cut short) on the way.

function reply(result: PolicyIntakeResult, status = 200) {
  return Response.json(result, { status, headers: { "Cache-Control": "no-store" } });
}

function fileName(headers: Headers): string {
  try {
    return decodeURIComponent(headers.get("x-file-name") ?? "").slice(0, 300);
  } catch {
    return "";
  }
}

const TOO_BIG = {
  ok: false as const,
  error: `This policy is too large to read automatically (over ${MAX_POLICY_INTAKE_MB} MB even after compression). Upload only the schedule pages, or add the lead manually.`,
};

export async function POST(request: Request) {
  if (!isSameOriginRequest(request.headers, request.url, process.env.BETTER_AUTH_URL)) {
    return reply({ ok: false, error: "This upload was refused. Reload the page and try again." }, 403);
  }
  const session = await getSession();
  if (!session) return reply({ ok: false, error: "Your session has ended. Sign in again." }, 401);

  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_POLICY_AI_READ_BYTES) return reply(TOO_BIG, 413);
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.byteLength > MAX_POLICY_AI_READ_BYTES) return reply(TOO_BIG, 413);
  if (bytes.byteLength === 0) return reply({ ok: false, error: "Choose the policy file (PDF or photo)." }, 400);

  return reply(await readPolicyForLead(session, { bytes, name: fileName(request.headers) }));
}
