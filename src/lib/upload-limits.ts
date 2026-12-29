// next.config.ts caps server action bodies at 4.4 MB. Files are kept under
// 4 MB so the form overhead still fits. Shared by the client (early, friendly message) and
// the server actions (the real check).
export const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;
export const MAX_UPLOAD_LABEL = "4 MB";

// Policy documents are bigger (scanned multi-page PDFs, phone photos), so they
// skip server actions: the browser compresses them (src/lib/compress) and posts
// the bytes straight to /leads/<id>/policy/upload, which stores them in R2.

/** The largest policy file stored, after compression. */
export const MAX_POLICY_UPLOAD_BYTES = 50 * 1024 * 1024;
export const MAX_POLICY_UPLOAD_LABEL = "50 MB";

/**
 * The largest file the browser will try to compress. A file bigger than
 * MAX_POLICY_UPLOAD_BYTES is accepted only if compression brings it under.
 */
export const MAX_POLICY_PICK_BYTES = 150 * 1024 * 1024;

/**
 * Files up to this size are sent to the AI policy read as they are. Bigger
 * ones are stored but checked by hand: the read sends the whole file (as
 * base64) in one request, and the Worker has 128 MB of memory.
 */
export const MAX_POLICY_AI_READ_BYTES = 12 * 1024 * 1024;
