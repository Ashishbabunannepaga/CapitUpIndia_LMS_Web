import { revalidatePath } from "next/cache";

import { getSession } from "@/lib/auth";
import { isSameOriginRequest } from "@/lib/same-origin";
import { MAX_POLICY_UPLOAD_BYTES, MAX_POLICY_UPLOAD_LABEL } from "@/lib/upload-limits";

import { policyValuesFrom, uploadPolicyFile, type PolicyReviewResult } from "../../../policy-upload";

// Uploads a lead's policy (step 1 of closing with the policy). Server actions
// take at most 4.4 MB, so the browser compresses the file (src/lib/compress)
// and posts its bytes here as the request body:
//   POST /leads/<id>/policy/upload?premium=...&policy_number=...
//   X-File-Name: <encodeURIComponent(name)>
// The proxy (src/proxy.ts) skips this path so the body isn't buffered twice.
// Answers with the same JSON as the review actions (PolicyReviewResult).

function reply(result: PolicyReviewResult, status = 200) {
  return Response.json(result, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

function fileName(headers: Headers): string {
  const raw = headers.get("x-file-name") ?? "";
  try {
    return decodeURIComponent(raw).slice(0, 300);
  } catch {
    return "";
  }
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!isSameOriginRequest(request.headers, request.url, process.env.BETTER_AUTH_URL)) {
    return reply(
      {
        ok: false,
        error: "This upload was refused. Reload the page and try again.",
      },
      403,
    );
  }
  const session = await getSession();
  if (!session) return reply({ ok: false, error: "Your session has ended. Sign in again." }, 401);
  const leadId = Number((await params).id);
  if (!Number.isInteger(leadId) || leadId <= 0) return reply({ ok: false, error: "That lead no longer exists or isn't yours." }, 404);

  const tooBig = {
    ok: false as const,
    error: `The policy file is larger than ${MAX_POLICY_UPLOAD_LABEL}, even after compression.`,
  };
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_POLICY_UPLOAD_BYTES) return reply(tooBig, 413);
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.byteLength > MAX_POLICY_UPLOAD_BYTES) return reply(tooBig, 413);
  if (bytes.byteLength === 0) return reply({ ok: false, error: "Choose the policy file (PDF or photo)." }, 400);

  const query = new URL(request.url).searchParams;
  const values = policyValuesFrom((name) => query.get(name) ?? undefined);
  const result = await uploadPolicyFile(session, leadId, { bytes, name: fileName(request.headers) }, values);
  if (result.ok) revalidatePath("/", "layout");
  return reply(result);
}
