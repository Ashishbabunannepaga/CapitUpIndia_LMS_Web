# Policy uploads and compression lite

Policy documents (PDF, JPEG, PNG, WebP) can be up to **50 MB** each. They go
from the browser straight to `POST /leads/<id>/policy/upload`
(`src/app/(app)/leads/[id]/policy/upload/route.ts`), not through a server
action, because server actions take at most 4.4 MB (`next.config.ts`). The
proxy (`src/proxy.ts`) skips that path so it doesn't buffer (and cut) the body.
The route checks the Origin, the session and the size; the data layer
(`src/server/data/transactions.ts`) checks the type from the bytes and stores
the file in R2 under `policies/<lead id>/<uuid>.<ext>`.

## Compression lite (`src/lib/compress`)

Before uploading, the browser compresses the file unless the agent unticks
"Compress before upload":

- **PDF**: every page scan or photo inside is re-encoded as JPEG (quality 0.8)
  at no less than 200 DPI on the largest page. Text, fonts, vector drawings and
  form fields are copied unchanged, so typed policies stay text. Pictures with
  masks or transparency, CMYK/indexed colours, not 8-bit, or unusual encodings
  are left alone. Encrypted (protected) PDFs, which many insurers send, are
  uploaded as they are. The result must open again with the same page count.
- **Photo**: resized to 2400 px on the longest side (about 200 DPI for an A4
  page) and saved as JPEG.
- Files under 1 MB, and anything that doesn't get at least 10% smaller, go up
  untouched. A file over 50 MB is accepted only if compression brings it under.

Measured in Chromium (2026-12-15): an 8-page 300 DPI scanned policy 29.3 MB ->
4.2 MB (86% smaller, 1.3 s); a 4-page lossless scan 27.5 MB -> 2.1 MB (92%);
a 5 MB phone photo -> 0.56 MB (89%). Small print stayed readable.

## AI policy read

The AI read (`policy_ocr`) gets the stored (compressed) file when it is at most
12 MB (`MAX_POLICY_AI_READ_BYTES`). Bigger files are stored but marked
"checked by hand": the whole file goes to the model as base64 in one request
and the Worker has 128 MB of memory.
