export const MAX_INVITATION_BODY_BYTES = 2048;

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });

type BodyFailure = { ok: false; status: 400 | 413 };

export function parseDeclaredContentLength(
  request: Request,
  maxBytes: number,
): { ok: true; length: number | null } | BodyFailure {
  const header = request.headers.get('content-length');
  if (header === null) return { ok: true, length: null };
  if (!/^\d+$/.test(header)) return { ok: false, status: 400 };
  const length = Number(header);
  if (!Number.isSafeInteger(length) || length > maxBytes) return { ok: false, status: 413 };
  return { ok: true, length };
}

export async function readBoundedJsonBody(
  request: Request,
  declaredLength: number | null,
  {
    maxBytes,
    logPrefix,
    bodyLabel,
    waitUntil,
  }: {
    maxBytes: number;
    logPrefix: string;
    bodyLabel: string;
    waitUntil?: (promise: Promise<unknown>) => void;
  },
): Promise<{ ok: true; data: unknown } | BodyFailure> {
  if (request.bodyUsed) return { ok: false, status: 400 };

  let bytes: Uint8Array | undefined;
  let length = 0;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    reader = request.body?.getReader();
    while (reader) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      if (value.byteLength > maxBytes - length) {
        // Return 413 without waiting for the source to finish cancelling.
        const cancellation = reader.cancel().catch(() => {
          console.warn(`${logPrefix} Failed to cancel oversized ${bodyLabel}`);
        });
        waitUntil?.(cancellation);
        return { ok: false, status: 413 };
      }
      bytes ??= new Uint8Array(maxBytes);
      bytes.set(value, length);
      length += value.byteLength;
    }
  } catch {
    console.warn(`${logPrefix} Failed to read ${bodyLabel}`);
    return { ok: false, status: 400 };
  } finally {
    reader?.releaseLock();
  }

  if (declaredLength !== null && length !== declaredLength) return { ok: false, status: 400 };
  // JSON.parse cannot return undefined, so only a genuinely empty body returns it.
  if (!bytes) return { ok: true, data: undefined };
  try {
    return { ok: true, data: JSON.parse(UTF8_DECODER.decode(bytes.subarray(0, length))) };
  } catch {
    console.warn(`${logPrefix} Invalid UTF-8 or JSON in ${bodyLabel}`);
    return { ok: false, status: 400 };
  }
}
