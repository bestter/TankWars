import { safePath, type BundleDisk } from "./io";

const CLEANUP_TIMEOUT_MS = 5000;

async function cleanExport(tasks: Record<string, () => Promise<void>>, startedAt = performance.now()): Promise<void> {
  const pending = new Set(Object.keys(tasks));
  const failures: Error[] = [];
  let expired = false;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>(resolve => {
    timeout = setTimeout(() => {
      expired = true;
      resolve();
    }, Math.max(0, Math.ceil(CLEANUP_TIMEOUT_MS - (performance.now() - startedAt))));
  });
  const deletions = Object.entries(tasks).map(async ([resource, remove]) => {
    try {
      await remove();
    } catch (error) {
      if (!expired) failures.push(new Error(resource, { cause: error }));
    } finally {
      if (!expired) pending.delete(resource);
    }
  });
  // Neither browser API accepts an abort signal. Keep observing late settlements
  // while returning a fixed result to the caller at the shared deadline.
  try {
    await Promise.race([Promise.all(deletions), deadline]);
    for (const resource of pending) failures.push(new Error(`${resource}: cleanup timed out after ${CLEANUP_TIMEOUT_MS} ms`));
    if (failures.length) throw new AggregateError(failures, "Temporary export cleanup incomplete");
  } finally {
    clearTimeout(timeout);
  }
}

async function removeDirectory(root: FileSystemDirectoryHandle, id: string): Promise<void> {
  try {
    await root.removeEntry(id, { recursive: true });
  } catch (error) {
    if (!(error instanceof DOMException && error.name === "NotFoundError")) throw error;
  }
}

/** Temporary export files and indexes are separate from the game's archive database. */
export class BrowserDisk implements BundleDisk {
  private readonly root: FileSystemDirectoryHandle;
  private readonly directory: FileSystemDirectoryHandle;
  private readonly db: IDBDatabase;
  private readonly id: string;
  private readonly writerAborts = new Map<Promise<void>, number>();
  private writerFailure: Error | undefined;
  private disposal: Promise<void> | undefined;

  private constructor(root: FileSystemDirectoryHandle, directory: FileSystemDirectoryHandle, db: IDBDatabase, id: string) {
    this.root = root;
    this.directory = directory;
    this.db = db;
    this.id = id;
  }

  static async create(id: string, onRollbackFailure?: () => void, onRollbackStart?: () => void, signal?: AbortSignal): Promise<BrowserDisk> {
    signal?.throwIfAborted();
    const root = await navigator.storage.getDirectory();
    signal?.throwIfAborted();
    const directory = await root.getDirectoryHandle(id, { create: true });
    // Cancellation after directory creation also needs the OPFS rollback.
    try {
      signal?.throwIfAborted();
      // react-doctor-disable-next-line react-doctor/server-sequential-independent-await
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(`tankwars-export-${id}`, 1);
        request.onupgradeneeded = () => request.result.createObjectStore("rows", { keyPath: ["table", "key"] });
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error ?? new Error("EXPORT_INDEX_OPEN_FAILED"));
        request.onblocked = () => {
          // Rejecting the promise does not cancel an IndexedDB request.
          request.onupgradeneeded = () => request.transaction?.abort();
          request.onsuccess = () => request.result.close();
          reject(new Error("EXPORT_INDEX_BLOCKED"));
        };
      });
      db.onversionchange = () => db.close();
      return new BrowserDisk(root, directory, db, id);
    } catch (error) {
      // The opening error is final even if removing the directory takes several seconds.
      onRollbackStart?.();
      try {
        await cleanExport({ [`OPFS ${id}`]: () => removeDirectory(root, id) });
      } catch (cleanup) {
        console.error("[Endurance] Export rollback failed", cleanup);
        onRollbackFailure?.();
      }
      throw error;
    }
  }
  private async file(path: string, create = false, signal?: AbortSignal): Promise<FileSystemFileHandle> {
    const parts = safePath(path).split("/"); let dir = this.directory;
    signal?.throwIfAborted();
    for (const part of parts.slice(0, -1)) {
      dir = await dir.getDirectoryHandle(part, { create });
      signal?.throwIfAborted();
    }
    return dir.getFileHandle(parts[parts.length - 1], { create });
  }
  private abortWriter(path: string, writable: FileSystemWritableFileStream): void {
    // Report the original failure immediately. A derived view may be recoverable,
    // so only the owner decides when to dispose of the whole disk.
    const pending = Promise.resolve().then(() => writable.abort()).catch(cause => {
      const error = new Error(`OPFS ${this.id}/${path}`, { cause });
      this.writerFailure ??= error;
      console.warn("[Endurance] Temporary writer abort failed", error);
    });
    this.writerAborts.set(pending, performance.now());
    void pending.then(() => this.writerAborts.delete(pending));
  }
  async write(path: string, data: AsyncIterable<Uint8Array>, signal?: AbortSignal): Promise<void> {
    const file = await this.file(path, true, signal);
    signal?.throwIfAborted();
    const writable = await file.createWritable();
    try {
      signal?.throwIfAborted();
      for await (const chunk of data) {
        signal?.throwIfAborted();
        await writable.write(new Uint8Array(chunk));
        signal?.throwIfAborted();
      }
      signal?.throwIfAborted();
    } catch (error) {
      this.abortWriter(path, writable);
      throw error;
    }
    await writable.close();
    signal?.throwIfAborted();
    await this.put("files", path, { path });
  }
  async *read(path: string, offset = 0, length?: number, signal?: AbortSignal): AsyncIterable<Uint8Array> {
    const handle = await this.file(path, false, signal);
    signal?.throwIfAborted();
    const file = await handle.getFile();
    signal?.throwIfAborted();
    const reader = file.slice(offset, length === undefined ? undefined : offset + length).stream().getReader();
    let done = false;
    try {
      while (!done) {
        signal?.throwIfAborted();
        let next: ReadableStreamReadResult<Uint8Array>;
        try {
          next = await reader.read();
        } catch (error) {
          // Cancelling an errored stream would reject with the same error.
          done = true;
          throw error;
        }
        done = next.done;
        signal?.throwIfAborted();
        if (!next.done) yield next.value;
      }
    } finally {
      // Don't let a slow reader delay the ZIP writer's abort or mask its error.
      if (!done) void reader.cancel?.().catch(error => console.warn("[Endurance] Temporary reader cancellation failed", error));
      reader.releaseLock();
    }
  }
  async size(path: string, signal?: AbortSignal): Promise<number> {
    const handle = await this.file(path, false, signal);
    signal?.throwIfAborted();
    return (await handle.getFile()).size;
  }
  private writeIndex<T>(change: (rows: IDBObjectStore) => IDBRequest<T>): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const tx = this.db.transaction("rows", "readwrite");
      const request = change(tx.objectStore("rows"));
      tx.oncomplete = () => resolve();
      // A request error can bubble to the transaction before tx.error is set.
      tx.onerror = tx.onabort = () => reject(tx.error ?? request.error ?? new Error("EXPORT_INDEX_WRITE_FAILED"));
    });
  }
  async remove(path: string, signal?: AbortSignal): Promise<void> {
    const parts = safePath(path).split("/"); let directory = this.directory;
    signal?.throwIfAborted();
    for (const part of parts.slice(0, -1)) {
      directory = await directory.getDirectoryHandle(part);
      signal?.throwIfAborted();
    }
    await directory.removeEntry(parts[parts.length - 1]);
    signal?.throwIfAborted();
    // Release may have closed the index while OPFS was removing the temporary ZIP.
    if (this.disposal) return;
    await this.writeIndex(rows => rows.delete(["files", path]));
  }
  put(table: string, key: string, value: unknown): Promise<void> {
    return this.writeIndex(rows => rows.put({ table, key, value }));
  }
  async get(table: string, key: string): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const request = this.db.transaction("rows").objectStore("rows").get([table, key]);
      request.onsuccess = () => resolve((request.result as { value: unknown } | undefined)?.value);
      request.onerror = () => reject(request.error ?? new Error("EXPORT_INDEX_READ_FAILED"));
    });
  }
  async *scan(table: string, prefix = ""): AsyncIterable<{ key: string; value: unknown }> {
    let after: string | undefined;
    for (;;) {
      const page = await new Promise<Array<{ key: string; value: unknown }>>((resolve, reject) => {
        const tx = this.db.transaction("rows");
        const request = tx.objectStore("rows").getAll(IDBKeyRange.bound([table, after ?? prefix], [table, prefix + "\uffff"], after !== undefined), 128);
        request.onsuccess = () => resolve(request.result as Array<{ key: string; value: unknown }>);
        request.onerror = () => reject(request.error ?? new Error("EXPORT_INDEX_READ_FAILED"));
      });
      if (!page.length) return;
      for (const row of page) yield row;
      after = page[page.length - 1].key;
    }
  }
  clear(table: string, prefix = ""): Promise<void> {
    return this.writeIndex(rows => rows.delete(IDBKeyRange.bound([table, prefix], [table, prefix + "\uffff"])));
  }
  async download(path: string, name: string): Promise<void> {
    const url = URL.createObjectURL(await (await this.file(path)).getFile());
    try {
      const anchor = document.createElement("a"); anchor.href = url; anchor.download = name; anchor.click();
      // Keep the backing file alive while Chromium hands the file to its download manager.
      await new Promise(resolve => setTimeout(resolve, 1000));
    } finally { URL.revokeObjectURL(url); }
  }
  dispose(): Promise<void> {
    if (this.disposal) return this.disposal;
    // The oldest outstanding abort and both deletions share a single budget.
    const startedAt = this.writerAborts.values().next().value;
    const released = Promise.all(this.writerAborts.keys());
    this.disposal = cleanExport({
      [`IndexedDB tankwars-export-${this.id}`]: () => new Promise<void>((resolve, reject) => {
        this.db.close();
        const request = indexedDB.deleteDatabase(`tankwars-export-${this.id}`);
        // A blocked request stays pending and can still succeed before the deadline.
        request.onsuccess = () => resolve();
        request.onerror = () => reject(request.error ?? new Error("EXPORT_INDEX_DELETE_FAILED"));
      }),
      [`OPFS writer ${this.id}`]: async () => {
        await released;
        if (this.writerFailure) throw this.writerFailure;
      },
      [`OPFS ${this.id}`]: async () => {
        try { await removeDirectory(this.root, this.id); }
        catch (error) {
          // An open writer can temporarily lock the directory. Retry on release,
          // even if the shared deadline has already returned control to the UI.
          if (startedAt === undefined || !(error instanceof DOMException && error.name === "NoModificationAllowedError")) throw error;
          await released;
          await removeDirectory(this.root, this.id);
        }
      },
    }, startedAt);
    return this.disposal;
  }
}
