/** Disk-backed adapters: OPFS/IndexedDB in Chromium, filesystem/SQLite in Node. */
export interface BundleDisk {
  write(path: string, data: AsyncIterable<Uint8Array>, signal?: AbortSignal): Promise<void>;
  read(path: string, offset?: number, length?: number, signal?: AbortSignal): AsyncIterable<Uint8Array>;
  size(path: string, signal?: AbortSignal): Promise<number>;
  remove(path: string, signal?: AbortSignal): Promise<void>;
  put(table: string, key: string, value: unknown): Promise<void>;
  get(table: string, key: string): Promise<unknown>;
  scan(table: string, prefix?: string): AsyncIterable<{ key: string; value: unknown }>;
  clear?(table: string, prefix?: string): Promise<void>;
}

/** Stop between disk operations, including individual chunks supplied to a streaming writer. */
export function cancellableDisk(disk: BundleDisk, signal?: AbortSignal): BundleDisk {
  if (!signal) return disk;
  const combined = (inner?: AbortSignal) => inner && inner !== signal ? AbortSignal.any([signal, inner]) : signal;
  async function run<T>(operation: () => Promise<T>, active: AbortSignal): Promise<T> {
    active.throwIfAborted();
    const result = await operation();
    active.throwIfAborted();
    return result;
  }
  async function* iterate<T>(open: () => AsyncIterable<T>, active: AbortSignal): AsyncIterable<T> {
    active.throwIfAborted();
    for await (const item of open()) {
      active.throwIfAborted();
      yield item;
      // The consumer may have awaited a write. Stop before resuming the producer.
      active.throwIfAborted();
    }
    active.throwIfAborted(); // The last request may have returned an empty page.
  }
  return {
    get: (...args) => run(() => disk.get(...args), signal),
    put: (...args) => run(() => disk.put(...args), signal),
    size(path, inner) {
      const active = combined(inner);
      return run(() => disk.size(path, active), active);
    },
    remove(path, inner) {
      const active = combined(inner);
      return run(() => disk.remove(path, active), active);
    },
    read(path, offset, length, inner) {
      const active = combined(inner);
      return iterate(() => disk.read(path, offset, length, active), active);
    },
    scan: (...args) => iterate(() => disk.scan(...args), signal),
    write(path, data, inner) {
      const active = combined(inner);
      return run(() => disk.write(path, iterate(() => data, active), active), active);
    },
    clear: disk.clear ? (...args) => run(() => disk.clear!(...args), signal) : undefined,
  };
}

export const encoder = new TextEncoder();
export const jsonBytes = (value: unknown): Uint8Array => encoder.encode(JSON.stringify(value) + "\n");
export async function* one(value: Uint8Array): AsyncIterable<Uint8Array> { yield value; }
export function safePath(path: string): string {
  if (!/^[a-zA-Z0-9_./-]+$/.test(path) || path.startsWith("/") || path.split("/").some(p => !p || p === "." || p === "..")) throw new Error("INVALID_BUNDLE_PATH");
  return path;
}
export function safeRelativeHref(value: unknown): string {
  const str = String(value ?? "");
  try { return safePath(str); }
  catch { return "#"; }
}
export function escapeHtml(value: unknown, fallback = ""): string {
  return String(value ?? fallback).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[c]!);
}
export async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new Uint8Array(bytes));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}
export async function identity(value: string): Promise<string> { return sha256(encoder.encode(value)); }
export async function readBytes(disk: BundleDisk, path: string, offset?: number, length?: number): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []; let size = 0;
  for await (const chunk of disk.read(safePath(path), offset, length)) { chunks.push(chunk); size += chunk.length; }
  const result = new Uint8Array(size); let at = 0;
  for (const chunk of chunks) { result.set(chunk, at); at += chunk.length; }
  return result;
}
export async function readJson(disk: BundleDisk, path: string): Promise<unknown> {
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await readBytes(disk, path))) as unknown;
}
export async function* lines(disk: BundleDisk, path: string): AsyncIterable<{ offset: number; bytes: Uint8Array }> {
  let fragments: Uint8Array[] = [], length = 0, offset = 0;
  for await (const chunk of disk.read(safePath(path))) {
    let start = 0;
    for (let i = 0; i < chunk.length; i++) if (chunk[i] === 10) {
      const tail = chunk.subarray(start, i + 1), bytes = new Uint8Array(length + tail.length);
      let at = 0; for (const fragment of fragments) { bytes.set(fragment, at); at += fragment.length; }
      bytes.set(tail, at); yield { offset, bytes }; offset += bytes.length;
      fragments = []; length = 0; start = i + 1;
    }
    if (start < chunk.length) { const tail = chunk.slice(start); fragments.push(tail); length += tail.length; }
  }
  if (length) throw new Error("UNCONFIRMED_TRAILING_LINE");
}
