// Add lead > Policy document, in the browser: compresses the policy
// (compression lite, src/lib/compress) and posts the bytes to /intake/policy,
// which reads it with AI and answers with the lead form's values. Client only.

import type { PolicyIntakeResult } from "@/app/(app)/intake/policy-intake";
import { MAX_POLICY_AI_READ_BYTES, MAX_POLICY_PICK_BYTES } from "@/lib/upload-limits";

export type IntakeStage = "compressing" | "reading";

const MB = 1024 * 1024;
const LIMIT_MB = Math.round(MAX_POLICY_AI_READ_BYTES / MB);

const failed = (error: string): PolicyIntakeResult => ({ ok: false, error });

/** Whether a picked file looks like a policy the panel can read (PDF or photo). */
export function isPolicyFileType(file: { type: string; name: string }): boolean {
  if (file.type === "application/pdf" || /^image\/(jpeg|png|webp)$/.test(file.type)) return true;
  // Some phones and Windows setups send no type: go by the extension.
  return !file.type && /\.(pdf|jpe?g|png|webp)$/i.test(file.name);
}

export async function readPolicyDocument(file: File, onStage?: (stage: IntakeStage) => void): Promise<PolicyIntakeResult> {
  if (file.size === 0) return failed("Choose the policy file (PDF or photo).");
  if (!isPolicyFileType(file)) return failed("Use a PDF or a JPEG, PNG or WebP photo of the policy.");
  if (file.size > MAX_POLICY_PICK_BYTES) return failed(`The file is larger than ${Math.round(MAX_POLICY_PICK_BYTES / MB)} MB. Upload only the schedule pages.`);

  let bytes: Uint8Array = new Uint8Array(await file.arrayBuffer());
  onStage?.("compressing");
  try {
    // Loaded only when needed: pdf-lib is a few hundred KB.
    const [{ compressPolicyBytes }, { browserCodec }] = await Promise.all([import("@/lib/compress/policy-file"), import("@/lib/compress/browser-codec")]);
    bytes = (await compressPolicyBytes(bytes, file.type, browserCodec)).bytes;
  } catch (error) {
    // Compression only makes the upload smaller; send the original.
    console.warn("Policy compression failed", error);
  }
  if (bytes.byteLength > MAX_POLICY_AI_READ_BYTES) {
    return failed(`This policy is too large to read automatically (over ${LIMIT_MB} MB even after compression). Upload only the schedule pages, or add the lead manually.`);
  }

  onStage?.("reading");
  try {
    const response = await fetch("/intake/policy", {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream", "X-File-Name": encodeURIComponent(file.name) },
      body: bytes as BodyInit,
      credentials: "same-origin",
    });
    if (!(response.headers.get("content-type") ?? "").includes("application/json")) {
      return failed(response.status === 413 ? `This policy is larger than ${LIMIT_MB} MB.` : "The upload didn't go through. Try again.");
    }
    return (await response.json()) as PolicyIntakeResult;
  } catch {
    return failed("The upload didn't go through. Check the connection and try again.");
  }
}
