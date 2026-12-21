import { IDBKeyRange } from "fake-indexeddb";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BrowserDisk } from "../bundle/browserDisk";
import { cancellableDisk, one } from "../bundle/io";

function request<T>(result: T) {
  return {
    result,
    error: null as DOMException | null,
    onsuccess: null as (() => void) | null,
    onerror: null as (() => void) | null,
    onblocked: null as (() => void) | null,
  };
}

function mockStorage() {
  const connection = { close: vi.fn(), transaction: vi.fn(), onversionchange: null as (() => void) | null };
  const opening = request(connection);
  const deleting = request(undefined);
  const getDirectoryHandle = vi.fn(async () => ({}));
  const removeEntry = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const open = vi.fn(() => opening);
  const deleteDatabase = vi.fn(() => deleting);
  vi.stubGlobal("indexedDB", { open, deleteDatabase });
  vi.stubGlobal("navigator", { storage: { getDirectory: async () => ({ getDirectoryHandle, removeEntry }) } });
  async function create(id = "endurance-export-one") {
    const result = BrowserDisk.create(id);
    await Promise.resolve();
    await Promise.resolve();
    opening.onsuccess?.();
    return result;
  }
  return { connection, opening, deleting, getDirectoryHandle, removeEntry, open, deleteDatabase, create };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("BrowserDisk temporary storage", () => {
  it.each(["release", "timeout", "reject"])("shares the cleanup deadline with a locked OPFS writer (%s)", async outcome => {
    vi.useFakeTimers();
    const storage = mockStorage(), failure = new Error("source unavailable");
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    let release!: () => void, reject!: (reason: Error) => void;
    const aborting = new Promise<void>((done, fail) => { release = done; reject = fail; });
    const writer = { write: vi.fn().mockRejectedValue(failure), abort: vi.fn(() => aborting) };
    storage.getDirectoryHandle.mockResolvedValueOnce({
      getFileHandle: async () => ({ createWritable: async () => writer }),
    });
    storage.removeEntry.mockRejectedValueOnce(new DOMException("file open", "NoModificationAllowedError"));
    const disk = await storage.create();
    const failed = vi.fn();
    void disk.write("bundle.zip", one(new Uint8Array([1]))).catch(failed);
    await vi.advanceTimersByTimeAsync(0);
    expect(failed).toHaveBeenCalledExactlyOnceWith(failure);
    expect(writer.abort).toHaveBeenCalledTimes(1);
    // Time spent propagating the failure to the owner is already part of cleanup.
    await vi.advanceTimersByTimeAsync(1000);
    const cleanup = disk.dispose(), settled = vi.fn();
    void cleanup.then(settled, settled);
    expect(storage.connection.close).toHaveBeenCalledTimes(1);
    storage.deleting.onsuccess?.();
    await vi.advanceTimersByTimeAsync(3000);
    expect(storage.removeEntry).toHaveBeenCalledTimes(1);
    expect(settled).not.toHaveBeenCalled();
    if (outcome === "timeout") {
      await vi.advanceTimersByTimeAsync(1000);
      expect(settled).toHaveBeenCalledWith(expect.any(AggregateError));
      reject(new Error("late abort"));
    } else if (outcome === "reject") {
      reject(new Error("abort failed"));
    } else release();
    await vi.advanceTimersByTimeAsync(0);
    expect(storage.removeEntry).toHaveBeenCalledTimes(2);
    expect(settled).toHaveBeenCalledTimes(1);
    expect(disk.dispose()).toBe(cleanup);
    if (outcome === "release") {
      await expect(cleanup).resolves.toBeUndefined();
      expect(warning).not.toHaveBeenCalled();
    } else {
      await expect(cleanup).rejects.toMatchObject({
        errors: expect.arrayContaining([expect.objectContaining({ message: expect.stringContaining("OPFS") })]),
      });
      expect(warning).toHaveBeenCalledTimes(1);
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it("preserves the write error if abort throws and keeps a recoverable report disk usable", async () => {
    const storage = mockStorage(), failure = new Error("report failed"), abortError = new Error("abort failed");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const writer = { write: vi.fn().mockRejectedValueOnce(failure).mockResolvedValue(undefined),
      abort: vi.fn(() => { throw abortError; }), close: vi.fn() };
    storage.getDirectoryHandle.mockResolvedValueOnce({
      getFileHandle: async () => ({ createWritable: async () => writer }),
    });
    const disk = await storage.create();
    vi.spyOn(disk, "put").mockResolvedValue(undefined);
    await expect(disk.write("index.html", one(new Uint8Array([1])))).rejects.toBe(failure);
    await disk.write("index.html", one(new Uint8Array([2])));
    expect(warn).toHaveBeenCalledWith("[Endurance] Temporary writer abort failed", expect.objectContaining({ cause: abortError }));
    expect(storage.deleteDatabase).not.toHaveBeenCalled();
    expect(writer.close).toHaveBeenCalledTimes(1);
    const cleanup = disk.dispose();
    storage.deleting.onsuccess?.();
    await expect(cleanup).rejects.toMatchObject({ errors: [expect.objectContaining({ message: expect.stringContaining("OPFS") })] });
    expect(storage.removeEntry).toHaveBeenCalledTimes(1);
  });

  it("aborts an open OPFS writer without requesting another ZIP block", async () => {
    const storage = mockStorage(), controller = new AbortController();
    const writer = { write: vi.fn(async () => controller.abort()), close: vi.fn(), abort: vi.fn(async () => {}) };
    storage.getDirectoryHandle.mockResolvedValueOnce({
      getFileHandle: async () => ({ createWritable: async () => writer }),
    });
    const disk = await storage.create();
    const nextBlock = vi.fn(), put = vi.spyOn(disk, "put").mockResolvedValue(undefined);
    async function* blocks() {
      yield new Uint8Array([1]);
      nextBlock();
      yield new Uint8Array([2]);
    }
    await expect(disk.write("bundle.zip", blocks(), controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(nextBlock).not.toHaveBeenCalled();
    expect(writer.abort).toHaveBeenCalledTimes(1);
    expect(writer.close).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  it("preserves a failed close without aborting the writer again or failing disposal", async () => {
    const storage = mockStorage(), failure = new Error("close failed");
    const writer = { write: vi.fn(), close: vi.fn().mockRejectedValue(failure),
      abort: vi.fn().mockRejectedValue(new Error("already closing")) };
    storage.getDirectoryHandle.mockResolvedValueOnce({
      getFileHandle: async () => ({ createWritable: async () => writer }),
    });
    const disk = await storage.create(), put = vi.spyOn(disk, "put");
    await expect(disk.write("bundle.zip", one(new Uint8Array([1])))).rejects.toBe(failure);
    expect(writer.abort).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
    const cleanup = disk.dispose();
    storage.deleting.onsuccess?.();
    await expect(cleanup).resolves.toBeUndefined();
  });

  it("does not index a file when cancelled while closing its OPFS writer", async () => {
    const storage = mockStorage(), controller = new AbortController();
    const writer = { write: vi.fn(), close: vi.fn(async () => controller.abort()), abort: vi.fn() };
    storage.getDirectoryHandle.mockResolvedValueOnce({
      getFileHandle: async () => ({ createWritable: async () => writer }),
    });
    const disk = await storage.create();
    const put = vi.spyOn(disk, "put").mockResolvedValue(undefined);
    await expect(disk.write("bundle.zip", one(new Uint8Array([1])), controller.signal))
      .rejects.toMatchObject({ name: "AbortError" });
    expect(writer.close).toHaveBeenCalledTimes(1);
    expect(writer.abort).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  it("does not open a byte stream after cancellation during getFile", async () => {
    const storage = mockStorage(), controller = new AbortController();
    const slice = vi.fn(() => new Blob());
    storage.getDirectoryHandle.mockResolvedValueOnce({
      getFileHandle: async () => ({ getFile: async () => { controller.abort(); return { slice }; } }),
    });
    const disk = await storage.create();
    const chunks = disk.read("index.html", 0, undefined, controller.signal);
    await expect(chunks[Symbol.asyncIterator]().next()).rejects.toMatchObject({ name: "AbortError" });
    expect(slice).not.toHaveBeenCalled();
  });

  it.each(["break", "abort", "end"])("cancels only unfinished readers and releases the lock (%s)", async outcome => {
    const storage = mockStorage(), controller = new AbortController();
    const failure = new Error("cancel failed");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const cancel = vi.fn(async () => {
      if (outcome === "abort") throw failure;
      if (outcome === "break") return new Promise<void>(() => {});
    });
    const stream = new ReadableStream<Uint8Array>({
      start(source) {
        source.enqueue(new Uint8Array([1]));
        if (outcome === "end") source.close();
      },
      cancel,
    });
    const file = { slice: () => ({ stream: () => stream }) };
    storage.getDirectoryHandle.mockResolvedValueOnce({ getFileHandle: async () => ({ getFile: async () => file }) });
    const disk = await storage.create();
    const reader = disk.read("index.html", 0, undefined, controller.signal)[Symbol.asyncIterator]();
    expect((await reader.next()).done).toBe(false);
    if (outcome === "abort") {
      controller.abort();
      await expect(reader.next()).rejects.toBe(controller.signal.reason);
      await vi.waitFor(() => expect(warn).toHaveBeenCalledWith("[Endurance] Temporary reader cancellation failed", failure));
    } else if (outcome === "break") await reader.return!();
    else expect((await reader.next()).done).toBe(true);
    expect(cancel).toHaveBeenCalledTimes(outcome === "end" ? 0 : 1);
    expect(stream.locked).toBe(false);
  });

  it("releases an errored stream without cancelling it or warning about the same failure", async () => {
    const storage = mockStorage(), failure = new DOMException("read failed", "NotReadableError");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const stream = new ReadableStream<Uint8Array>({ start(source) { source.error(failure); } });
    const reader = stream.getReader(), cancel = vi.spyOn(reader, "cancel");
    const file = { slice: () => ({ stream: () => ({ getReader: () => reader }) }) };
    storage.getDirectoryHandle.mockResolvedValueOnce({ getFileHandle: async () => ({ getFile: async () => file }) });
    const disk = await storage.create();
    await expect(disk.read("index.html")[Symbol.asyncIterator]().next()).rejects.toBe(failure);
    expect(stream.locked).toBe(false);
    expect(cancel).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it.each(["directory", "file"])("stops an old generation removal cancelled during the %s operation", async step => {
    const storage = mockStorage(), controller = new AbortController();
    const removeEntry = vi.fn(async () => controller.abort());
    const getDirectoryHandle = vi.fn(async () => {
      if (step === "directory") controller.abort();
      return { removeEntry };
    });
    storage.getDirectoryHandle.mockResolvedValueOnce({ getDirectoryHandle });
    const disk = cancellableDisk(await storage.create(), controller.signal);
    await expect(disk.remove("derived/old.html")).rejects.toMatchObject({ name: "AbortError" });
    expect(getDirectoryHandle).toHaveBeenCalledExactlyOnceWith("derived");
    expect(removeEntry).toHaveBeenCalledTimes(step === "directory" ? 0 : 1);
    expect(storage.connection.transaction).not.toHaveBeenCalled();
  });

  it("does not reopen an index transaction when ZIP removal settles after disposal", async () => {
    const storage = mockStorage();
    let removed!: () => void;
    const removal = new Promise<void>(resolve => { removed = resolve; });
    const removeEntry = vi.fn(() => removal);
    storage.getDirectoryHandle.mockResolvedValueOnce({ removeEntry });
    const disk = await storage.create();
    const removing = disk.remove("bundle.zip");
    expect(removeEntry).toHaveBeenCalledWith("bundle.zip");
    const cleanup = disk.dispose();
    storage.deleting.onsuccess?.();
    await cleanup;
    removed();
    await expect(removing).resolves.toBeUndefined();
    expect(storage.connection.transaction).not.toHaveBeenCalled();
  });

  it.each(["put", "remove", "clear"])("keeps the request error and diagnoses an unexplained index abort on %s", async operation => {
    const storage = mockStorage(), failure = new DOMException("no space", "QuotaExceededError");
    const aborted = new DOMException("commit failed", "UnknownError");
    vi.stubGlobal("IDBKeyRange", IDBKeyRange);
    storage.getDirectoryHandle.mockResolvedValueOnce({ removeEntry: async () => {} });
    const disk = await storage.create();
    const write = () => {
      if (operation === "put") return disk.put("files", "a", {});
      if (operation === "remove") return disk.remove("a");
      return disk.clear("files");
    };
    function failedTransaction(requestError: DOMException | null, transactionError: DOMException | null) {
      const pending = request(undefined);
      const tx = {
        error: transactionError, objectStore: () => ({ put: () => pending, delete: () => pending }),
        onerror: null as (() => void) | null, onabort: null as (() => void) | null,
      };
      queueMicrotask(() => {
        // A request error bubbles before the transaction has its own error.
        if (requestError) {
          pending.error = requestError;
          pending.onerror?.();
          tx.onerror?.();
        }
        tx.onabort?.();
      });
      return tx;
    }
    storage.connection.transaction
      .mockImplementationOnce(() => failedTransaction(failure, null))
      .mockImplementationOnce(() => failedTransaction(null, aborted))
      .mockImplementationOnce(() => failedTransaction(null, null));
    await expect(write()).rejects.toBe(failure);
    await expect(write()).rejects.toBe(aborted);
    await expect(write()).rejects.toEqual(new Error("EXPORT_INDEX_WRITE_FAILED"));
  });

  it.each(["get", "scan"])("diagnoses a failed or aborted index %s", async operation => {
    const storage = mockStorage(), pending = request(undefined);
    const tx = { objectStore: () => ({ get: () => pending, getAll: () => pending }),
      error: null as DOMException | null, onabort: null as (() => void) | null };
    vi.stubGlobal("IDBKeyRange", IDBKeyRange);
    storage.connection.transaction.mockReturnValue(tx);
    const disk = await storage.create();
    const read = () => operation === "get" ? disk.get("files", "a") : disk.scan("files")[Symbol.asyncIterator]().next();
    const failed = read();
    pending.onerror?.();
    await expect(failed).rejects.toEqual(new Error("EXPORT_INDEX_READ_FAILED"));
    const aborted = read();
    tx.error = new DOMException("index aborted", "AbortError");
    tx.onabort?.();
    await expect(aborted).rejects.toBe(tx.error);
    const unexplained = read();
    tx.error = null;
    tx.onabort?.();
    await expect(unexplained).rejects.toEqual(new Error("EXPORT_INDEX_READ_FAILED"));
  });

  it("waits for a blocked deletion to succeed and removes the directory independently", async () => {
    vi.useFakeTimers();
    const storage = mockStorage();
    const disk = await storage.create();
    const result = disk.dispose();
    expect(disk.dispose()).toBe(result);
    storage.deleting.onblocked?.();
    expect(storage.connection.close).toHaveBeenCalledTimes(1);
    expect(storage.deleteDatabase).toHaveBeenCalledExactlyOnceWith("tankwars-export-endurance-export-one");
    expect(storage.removeEntry).toHaveBeenCalledExactlyOnceWith("endurance-export-one", { recursive: true });
    await vi.advanceTimersByTimeAsync(4999);
    storage.deleting.onsuccess?.();
    await expect(result).resolves.toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["success", "error"] as const)("bounds both deletions to one deadline with late IndexedDB %s", async event => {
    vi.useFakeTimers();
    const storage = mockStorage();
    let rejectDirectory!: (error: Error) => void;
    const directoryRemoval = new Promise<void>((_, reject) => { rejectDirectory = reject; });
    storage.removeEntry.mockReturnValueOnce(directoryRemoval);
    const disk = await storage.create();
    const result = disk.dispose();
    const timeout = expect(result).rejects.toMatchObject({ errors: [
      { message: "IndexedDB tankwars-export-endurance-export-one: cleanup timed out after 5000 ms" },
      { message: "OPFS endurance-export-one: cleanup timed out after 5000 ms" },
    ] });
    storage.deleting.onblocked?.();
    expect(storage.removeEntry).toHaveBeenCalledTimes(1);
    const settled = vi.fn();
    void result.then(settled, settled);
    await vi.advanceTimersByTimeAsync(4999);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await timeout;

    const nextRequest = request(undefined);
    storage.deleteDatabase.mockReturnValueOnce(nextRequest);
    const next = await storage.create("endurance-export-two");
    const retry = next.dispose();
    storage.deleting.error = new DOMException("late index error", "UnknownError");
    storage.deleting[`on${event}`]?.();
    rejectDirectory(new Error("late directory error"));
    nextRequest.onsuccess?.();
    await expect(retry).resolves.toBeUndefined();
    expect(storage.deleteDatabase).toHaveBeenLastCalledWith("tankwars-export-endurance-export-two");
    expect(storage.removeEntry).toHaveBeenLastCalledWith("endurance-export-two", { recursive: true });
  });

  it("reports an IndexedDB deletion error after trying OPFS", async () => {
    const storage = mockStorage();
    const disk = await storage.create();
    const result = disk.dispose();
    const cause = new DOMException("index deletion failed", "UnknownError");
    storage.deleting.error = cause;
    storage.deleting.onerror?.();
    await expect(result).rejects.toMatchObject({ errors: [{ message: "IndexedDB tankwars-export-endurance-export-one", cause }] });
    expect(storage.removeEntry).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])("attempts IndexedDB deletion when OPFS rejects (already absent: %s)", async absent => {
    const storage = mockStorage();
    const cause = new DOMException("directory deletion failed", absent ? "NotFoundError" : "NotAllowedError");
    storage.removeEntry.mockRejectedValueOnce(cause);
    const disk = await storage.create();
    const result = disk.dispose();
    storage.deleting.onsuccess?.();
    if (absent) await expect(result).resolves.toBeUndefined();
    else await expect(result).rejects.toMatchObject({ errors: [{ message: "OPFS endurance-export-one", cause }] });
    expect(storage.deleteDatabase).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])("rolls back OPFS and preserves an opening error (rollback fails: %s)", async incomplete => {
    const storage = mockStorage();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const notify = vi.fn();
    if (incomplete) storage.removeEntry.mockRejectedValueOnce(new Error("denied"));
    const result = BrowserDisk.create("endurance-export-one", notify);
    const cause = new DOMException("cannot open index", "UnknownError");
    await Promise.resolve();
    await Promise.resolve();
    storage.opening.error = cause;
    storage.opening.onerror?.();
    await vi.waitFor(() => expect(storage.deleteDatabase).toHaveBeenCalledExactlyOnceWith("tankwars-export-endurance-export-one"));
    storage.deleting.onsuccess?.();
    await expect(result).rejects.toBe(cause);
    expect(storage.getDirectoryHandle).toHaveBeenCalledWith("endurance-export-one", { create: true });
    expect(storage.removeEntry).toHaveBeenCalledWith("endurance-export-one", { recursive: true });
    expect(log).toHaveBeenCalledTimes(Number(incomplete));
    expect(notify).toHaveBeenCalledTimes(Number(incomplete));
  });

  it.each([
    { failure: "blocked", event: "upgrade" },
    { failure: "blocked", event: "success" },
    { failure: "abort", event: "upgrade" },
    { failure: "abort", event: "success" },
  ])("rolls back a $failure opening and handles late $event", async ({ failure, event }) => {
    const storage = mockStorage();
    const controller = new AbortController(), abort = vi.fn(), rollback = vi.fn();
    const removeListener = vi.spyOn(controller.signal, "removeEventListener");
    const request = Object.assign(storage.opening, { transaction: { abort }, onupgradeneeded: null as (() => void) | null });
    const opening = BrowserDisk.create("opening", undefined, rollback, controller.signal);
    const reason = new Error("cancelled during opening");
    const rejected = failure === "blocked" ? expect(opening).rejects.toThrow("EXPORT_INDEX_BLOCKED") : expect(opening).rejects.toBe(reason);
    await vi.waitFor(() => expect(storage.open).toHaveBeenCalledTimes(1));
    if (failure === "blocked") request.onblocked?.();
    else controller.abort(reason);
    await vi.waitFor(() => expect(storage.deleteDatabase).toHaveBeenCalledExactlyOnceWith("tankwars-export-opening"));
    expect(rollback).toHaveBeenCalledTimes(1);
    expect(removeListener).toHaveBeenCalledExactlyOnceWith("abort", expect.any(Function));
    expect(storage.removeEntry).toHaveBeenCalledExactlyOnceWith("opening", { recursive: true });
    if (event === "upgrade") request.onupgradeneeded?.();
    else request.onsuccess?.();
    storage.deleting.onsuccess?.();
    await rejected;
    expect(abort).toHaveBeenCalledTimes(Number(event === "upgrade"));
    expect(storage.connection.close).toHaveBeenCalledTimes(Number(event === "success"));
  });

  it("closes the connection if cancelled between open success and return", async () => {
    const storage = mockStorage(), controller = new AbortController();
    const opening = BrowserDisk.create("ready", undefined, undefined, controller.signal);
    const rejected = expect(opening).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => expect(storage.open).toHaveBeenCalledTimes(1));
    storage.opening.onsuccess?.();
    controller.abort();
    await vi.waitFor(() => expect(storage.deleteDatabase).toHaveBeenCalledExactlyOnceWith("tankwars-export-ready"));
    expect(storage.connection.close).toHaveBeenCalledTimes(1);
    storage.deleting.onsuccess?.();
    await rejected;
  });

  it.each(["", "../archive", "one/two", "one\\two", "trailing\n"])("refuses invalid export id %j before storage access", async id => {
    const storage = mockStorage();
    const directory = vi.spyOn(navigator.storage, "getDirectory");
    await expect(BrowserDisk.create(id)).rejects.toThrow("INVALID_EXPORT_ID");
    expect(directory).not.toHaveBeenCalled();
    expect(storage.open).not.toHaveBeenCalled();
    expect(storage.deleteDatabase).not.toHaveBeenCalled();
  });

  it("identifies missing IndexedDB errors on open and delete", async () => {
    const storage = mockStorage();
    const opening = BrowserDisk.create("failed");
    await vi.waitFor(() => expect(storage.open).toHaveBeenCalledTimes(1));
    storage.opening.onerror?.();
    await vi.waitFor(() => expect(storage.deleteDatabase).toHaveBeenCalledTimes(1));
    storage.deleting.onsuccess?.();
    await expect(opening).rejects.toThrow("EXPORT_INDEX_OPEN_FAILED");
    const disk = await storage.create();
    const cleanup = disk.dispose();
    storage.deleting.onerror?.();
    await expect(cleanup).rejects.toMatchObject({ errors: [{ cause: new Error("EXPORT_INDEX_DELETE_FAILED") }] });
  });

  it("closes its connection on versionchange", async () => {
    const storage = mockStorage();
    await storage.create();
    storage.connection.onversionchange?.();
    expect(storage.connection.close).toHaveBeenCalledTimes(1);
  });
});
