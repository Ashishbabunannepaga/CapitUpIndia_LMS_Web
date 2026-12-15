// Sends a policy file from the browser: compresses it first (compression
// lite, src/lib/compress) unless the agent turned that off, then posts the
// bytes to /leads/<id>/policy/upload. Client only.

import type { PolicyReviewResult } from "@/app/(app)/leads/policy-actions";
import type { CompressionResult } from "@/lib/compress/types";
import { MAX_POLICY_PICK_BYTES, MAX_POLICY_UPLOAD_BYTES, MAX_POLICY_UPLOAD_LABEL } from "@/lib/upload-limits";

export type UploadStage = { step: "compressing"; done: number; total: number } | { step: "uploading"; bytes: number };

export type PolicyUploadOutcome = {
  result: PolicyReviewResult;
  compression: CompressionResult | null;
};

const failed = (error: string): PolicyUploadOutcome => ({
  result: { ok: false, error },
  compression: null,
});

export async function uploadPolicyDocument(
  leadId: number,
  file: File,
  values: Record<string, string>,
  options: { compress: boolean; onStage?: (stage: UploadStage) => void },
): Promise<PolicyUploadOutcome> {
  if (file.size === 0) return failed("Choose the policy file (PDF or photo).");
  if (file.size > MAX_POLICY_PICK_BYTES || (!options.compress && file.size > MAX_POLICY_UPLOAD_BYTES)) {
    return failed(`The policy file is larger than ${MAX_POLICY_UPLOAD_LABEL}.`);
  }

  let bytes: Uint8Array = new Uint8Array(await file.arrayBuffer());
  let name = file.name;
  let compression: CompressionResult | null = null;
  if (options.compress) {
    options.onStage?.({ step: "compressing", done: 0, total: 0 });
    try {
      // Loaded only when needed: pdf-lib is a few hundred KB.
      const [{ compressPolicyBytes, compressedName, policyKind }, { browserCodec }] = await Promise.all([
        import("@/lib/compress/policy-file"),
        import("@/lib/compress/browser-codec"),
      ]);
      compression = await compressPolicyBytes(bytes, file.type, browserCodec, (done, total) =>
        options.onStage?.({ step: "compressing", done, total }),
      );
      name = compressedName(name, compression, policyKind(bytes.subarray(0, 16)));
      bytes = compression.bytes;
    } catch (error) {
      // Compression is a saving, never a blocker: upload the original.
      console.warn("Policy compression failed", error);
      compression = null;
    }
  }
  if (bytes.byteLength > MAX_POLICY_UPLOAD_BYTES) {
    return {
      result: {
        ok: false,
        error: `The policy file is larger than ${MAX_POLICY_UPLOAD_LABEL}, even after compression. Split it or scan it at a lower resolution.`,
      },
      compression,
    };
  }

  options.onStage?.({ step: "uploading", bytes: bytes.byteLength });
  const query = new URLSearchParams(Object.entries(values).filter(([, v]) => v !== ""));
  try {
    const response = await fetch(`/leads/${leadId}/policy/upload${query.size ? `?${query}` : ""}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/octet-stream",
        "X-File-Name": encodeURIComponent(name),
      },
      body: bytes as BodyInit,
      credentials: "same-origin",
    });
    const type = response.headers.get("content-type") ?? "";
    if (!type.includes("application/json")) {
      return {
        result: {
          ok: false,
          error:
            response.status === 413
              ? `The policy file is larger than ${MAX_POLICY_UPLOAD_LABEL}.`
              : "The upload didn't go through. Try again.",
        },
        compression,
      };
    }
    return {
      result: (await response.json()) as PolicyReviewResult,
      compression,
    };
  } catch {
    return {
      result: {
        ok: false,
        error: "The upload didn't go through. Check the connection and try again.",
      },
      compression,
    };
  }
}
