// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useLayoutEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BundleExport } from "../BundleExport";
import { downloadEnduranceBundle } from "../journalBridge";
import * as bundle from "../../../game/endurance/bundle/build";
import * as zip from "../../../game/endurance/bundle/zip";
import type { BundleSource } from "../../../game/endurance/bundle/build";
import type { BundleManifest } from "../../../game/endurance/bundle/format";
import { one } from "../../../game/endurance/bundle/io";
import { MemoryDisk, PagedDisk } from "../../../game/endurance/__tests__/bundleMemory";
import { fixture } from "../../../game/endurance/__tests__/helpers";

let createdDisk: MemoryDisk | null = null;
let language = "fr";
type CreateArgs = Parameters<typeof import("../../../game/endurance/bundle/browserDisk").BrowserDisk.create>;
const create = vi.fn<(...args: CreateArgs) => Promise<TestDisk>>();

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ i18n: { language }, t: (k: string) => k }),
}));

vi.mock("../../../game/endurance/bundle/browserDisk", () => ({
  BrowserDisk: { create: (...args: CreateArgs) => create(...args) },
}));

class TestDisk extends MemoryDisk {
  dispose = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  download = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  createdDisk = null;
  language = "fr";
  create.mockReset().mockImplementation(async () => {
    const disk = new TestDisk();
    createdDisk = disk;
    return disk;
  });
  vi.stubGlobal("window", globalThis);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete window.__tankwarsEnduranceBundle;
  vi.unstubAllGlobals();
});

function fakeSource(): BundleSource {
  const f = fixture();
  return {
    session: f.run.session,
    status: {
      schemaVersion: 1,
      sessionId: f.run.session.id,
      persisted: 0,
      emitted: 0,
      complete: true,
      error: null,
    },
    journal: async () => [],
    terrain: async () => { throw new Error("no terrain"); },
    collection: async () => [],
  };
}

describe("BundleExport concurrency and zip cleanup", () => {
  it("allows an export as soon as the recovered controls are committed", async () => {
    let download: Promise<void> | undefined;
    function RecoveredControls() {
      useLayoutEffect(() => {
        download = downloadEnduranceBundle();
        // Attach a handler before React flushes passive effects.
        void download.catch(() => {});
      }, []);
      return <BundleExport source={async () => fakeSource()} />;
    }
    render(<RecoveredControls />);
    expect(download).toBeDefined();
    await expect(download).resolves.toBeUndefined();
    expect(createdDisk).not.toBeNull();
  });

  it("rejects concurrent leased prepare calls with EXPORT_BUSY", async () => {
    render(<BundleExport source={async () => fakeSource()} />);
    const bridge = window.__tankwarsEnduranceBundle!;
    expect(bridge).toBeDefined();

    const p1 = bridge.prepare(undefined, true);
    await expect(bridge.prepare(undefined, true)).rejects.toThrow("EXPORT_BUSY");
    await p1;
    bridge.unlock();
  });

  it("rejects explicit options during a lease without changing the queued refresh", async () => {
    render(<BundleExport source={async () => fakeSource()} />);
    const bridge = window.__tankwarsEnduranceBundle!;
    await bridge.prepare({ partSizeMiB: 1 }, true);
    const refresh = bridge.prepare();
    const explicit = bridge.prepare({ partSizeMiB: 2 }, false);
    bridge.unlock();
    await expect(explicit).rejects.toThrow("EXPORT_BUSY");
    await expect(refresh).resolves.toMatchObject({ options: { partSizeMiB: 1 } });
    await expect(bridge.prepare({ partSizeMiB: 2 })).resolves.toMatchObject({ options: { partSizeMiB: 2 } });
  });

  it("waits for the bridge ZIP writer on unmount and never starts a late download", async () => {
    const disk = new TestDisk(), writing = deferred<void>();
    create.mockResolvedValueOnce(disk);
    const write = vi.spyOn(zip, "writeZip").mockReturnValueOnce(writing.promise);
    const { unmount } = render(<BundleExport source={async () => fakeSource()} />);
    const bridge = window.__tankwarsEnduranceBundle!;
    const download = bridge.download();
    await waitFor(() => expect(write).toHaveBeenCalledTimes(1));
    const refresh = bridge.prepare();
    unmount();
    await expect(refresh).rejects.toMatchObject({ name: "AbortError" });
    expect(write.mock.calls[0][1]?.aborted).toBe(true);
    expect(disk.dispose).not.toHaveBeenCalled();
    writing.resolve();
    await expect(download).rejects.toMatchObject({ name: "AbortError" });
    expect(disk.download).not.toHaveBeenCalled();
    await waitFor(() => expect(disk.dispose).toHaveBeenCalledTimes(1));
  });

  it("keeps the bridge ZIP alive through browser handoff and rejects new calls after unmount", async () => {
    const disk = new TestDisk(), handoff = deferred<void>();
    create.mockResolvedValueOnce(disk);
    disk.download.mockReturnValueOnce(handoff.promise);
    const { unmount } = render(<BundleExport source={async () => fakeSource()} />);
    const bridge = window.__tankwarsEnduranceBundle!;
    const download = bridge.download();
    await waitFor(() => expect(disk.download).toHaveBeenCalledTimes(1));
    unmount();
    const late = bridge.download();
    const rejected = expect(late).rejects.toMatchObject({ name: "AbortError" });
    expect(disk.dispose).not.toHaveBeenCalled();
    expect(disk.files.has("bundle.zip")).toBe(true);
    handoff.resolve();
    await rejected;
    await expect(download).resolves.toBeUndefined();
    await waitFor(() => expect(disk.dispose).toHaveBeenCalledTimes(1));
  });

  it("shares a pending disk release and its failure with concurrent callers and unmount", async () => {
    const disk = new TestDisk(), disposal = deferred<void>();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    disk.dispose.mockReturnValueOnce(disposal.promise);
    create.mockResolvedValueOnce(disk);
    const { unmount } = render(<BundleExport source={async () => fakeSource()} />);
    const bridge = window.__tankwarsEnduranceBundle!;
    await bridge.prepare();
    const first = bridge.release(), second = bridge.release();
    await waitFor(() => expect(disk.dispose).toHaveBeenCalledTimes(1));
    unmount();
    const failure = new Error("cleanup timeout");
    disposal.reject(failure);
    await expect(first).rejects.toBe(failure);
    await expect(second).rejects.toBe(failure);
    expect(log).toHaveBeenCalledExactlyOnceWith("[Endurance] Export cleanup failed", failure);
    expect(disk.dispose).toHaveBeenCalledTimes(1);
  });

  it.each(["resolve", "reject", "abort"])("releases the disk while ZIP removal is still pending (late %s)", async outcome => {
    const disk = new TestDisk(), removal = deferred<void>();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    create.mockResolvedValueOnce(disk);
    let removalSignal: AbortSignal | undefined;
    const remove = vi.spyOn(disk, "remove").mockImplementationOnce((_path: string, signal?: AbortSignal) => {
      removalSignal = signal;
      return removal.promise;
    });
    const { unmount } = render(<BundleExport source={async () => fakeSource()} />);
    const bridge = window.__tankwarsEnduranceBundle!;
    const download = bridge.download();
    await waitFor(() => expect(remove).toHaveBeenCalledTimes(1));
    expect(disk.download).toHaveBeenCalledTimes(1);
    const refresh = bridge.prepare();
    await expect(bridge.prepare({}, true)).rejects.toThrow("EXPORT_BUSY");
    expect(disk.dispose).not.toHaveBeenCalled();
    vi.useFakeTimers();
    unmount();
    expect(removalSignal?.aborted).toBe(true);
    const released = vi.fn();
    const closing = bridge.release().then(released);
    await expect(refresh).rejects.toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(0);
    expect.soft(disk.dispose).toHaveBeenCalledTimes(1);
    expect.soft(released).toHaveBeenCalledTimes(1);
    if (outcome === "resolve") removal.resolve();
    else if (outcome === "abort") removal.reject(removalSignal!.reason);
    else removal.reject(new DOMException("directory removed", "NotFoundError"));
    await Promise.all([closing, download]);
    expect(warn).not.toHaveBeenCalled();
    expect(disk.dispose).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it.each(["dispose", "create"])("keeps the prior options for an automatic refresh after %s fails", async stage => {
    const disk = new TestDisk(), failure = new Error("disk unavailable");
    create.mockResolvedValueOnce(disk);
    render(<BundleExport source={async () => fakeSource()} />);
    const bridge = window.__tankwarsEnduranceBundle!;
    await bridge.prepare({ partSizeMiB: 1 });
    if (stage === "dispose") disk.dispose.mockRejectedValueOnce(failure);
    else create.mockRejectedValueOnce(failure);
    const change = bridge.prepare({ partSizeMiB: 2 }), automatic = bridge.prepare();
    await expect(change).rejects.toBe(failure);
    await expect(automatic).resolves.toMatchObject({ options: { partSizeMiB: 1 } });
    expect(disk.dispose).toHaveBeenCalledTimes(1);
  });

  it("reports an options cleanup failure to the download and to release after unmount", async () => {
    const disk = new TestDisk(), disposal = deferred<void>();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    create.mockResolvedValueOnce(disk);
    disk.dispose.mockReturnValueOnce(disposal.promise);
    const { unmount } = render(<BundleExport source={async () => fakeSource()} />);
    const bridge = window.__tankwarsEnduranceBundle!;
    await bridge.prepare();
    const download = bridge.download({ partSizeMiB: 1 });
    await waitFor(() => expect(disk.dispose).toHaveBeenCalledTimes(1));
    unmount();
    const first = bridge.release(), second = bridge.release();
    const failure = new Error("old index blocked");
    disposal.reject(failure);
    await expect(download).rejects.toBe(failure);
    await expect(first).rejects.toBe(failure);
    await expect(second).rejects.toBe(failure);
    expect(log).toHaveBeenCalledExactlyOnceWith("[Endurance] Export cleanup failed", failure);
    expect(disk.dispose).toHaveBeenCalledTimes(1);
    expect(disk.download).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("keeps the source error separate from a concurrent release failure", async () => {
    const disk = new TestDisk(), source = deferred<BundleSource>();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const failure = new Error("source unavailable"), cleanupFailure = new Error("cleanup timeout");
    create.mockResolvedValueOnce(disk);
    disk.dispose.mockRejectedValueOnce(cleanupFailure);
    const read = vi.fn(() => source.promise);
    const { unmount } = render(<BundleExport source={read} />);
    const bridge = window.__tankwarsEnduranceBundle!;
    const preparation = bridge.prepare();
    await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    unmount();
    source.reject(failure);
    await expect(preparation).rejects.toBe(failure);
    await expect(bridge.release()).rejects.toBe(cleanupFailure);
    expect(log).toHaveBeenCalledExactlyOnceWith("[Endurance] Export cleanup failed", cleanupFailure);
    expect(disk.dispose).toHaveBeenCalledTimes(1);
  });

  it.each(["released", "timeout"])("isolates a failed bridge ZIP while its writer still locks the file (%s)", async outcome => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { disk, writer, writing, aborting, removeEntry } = await mockOpfsWrite();
    const locked = new DOMException("writer open", "NoModificationAllowedError");
    const removeFile = vi.spyOn(disk, "remove").mockRejectedValueOnce(locked);
    removeEntry.mockRejectedValueOnce(locked);
    render(<BundleExport source={async () => fakeSource()} />);
    const bridge = window.__tankwarsEnduranceBundle!;
    const failed = vi.fn(), failure = new Error("ZIP write failed");
    const download = bridge.download().catch(failed);
    await waitFor(() => expect(writer.write).toHaveBeenCalledTimes(1));
    const oldId = create.mock.calls[0][0];
    vi.useFakeTimers();
    writing.reject(failure);
    await vi.advanceTimersByTimeAsync(0);
    expect(writer.abort).toHaveBeenCalledTimes(1);
    expect(removeFile).not.toHaveBeenCalled();
    expect(removeEntry).toHaveBeenCalledExactlyOnceWith(oldId, { recursive: true });
    await expect(bridge.prepare({}, true)).rejects.toThrow("EXPORT_BUSY");
    await vi.advanceTimersByTimeAsync(4999);
    expect(failed).not.toHaveBeenCalled();
    if (outcome === "released") aborting.resolve();
    await vi.advanceTimersByTimeAsync(1);
    await download;
    expect(failed).toHaveBeenCalledExactlyOnceWith(failure);
    expect(disk.download).not.toHaveBeenCalled();
    if (outcome === "timeout") expect(log).toHaveBeenCalledExactlyOnceWith("[Endurance] Export cleanup failed", expect.any(AggregateError));
    else expect(log).not.toHaveBeenCalled();

    vi.useRealTimers();
    const retry = new TestDisk(), handoff = deferred<void>();
    retry.download.mockReturnValueOnce(handoff.promise);
    create.mockResolvedValueOnce(retry);
    const second = bridge.download();
    await waitFor(() => expect(retry.download).toHaveBeenCalledTimes(1));
    expect(create.mock.calls[1][0]).not.toBe(oldId);
    if (outcome === "timeout") aborting.resolve();
    await waitFor(() => expect(removeEntry).toHaveBeenCalledTimes(2));
    expect(removeEntry).toHaveBeenLastCalledWith(oldId, { recursive: true });
    expect(retry.files.has("bundle.zip")).toBe(true);
    handoff.resolve();
    await second;
    expect(retry.files.has("bundle.zip")).toBe(false);
    await expect(bridge.release()).resolves.toBeUndefined();
  });

  it("preserves the ZIP failure when release joins a failed disk cleanup", async () => {
    const disk = new TestDisk(), cleanup = deferred<void>();
    const failure = new Error("ZIP source unavailable"), locked = new Error("OPFS locked");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    create.mockResolvedValueOnce(disk);
    disk.dispose.mockReturnValueOnce(cleanup.promise);
    vi.spyOn(zip, "writeZip").mockRejectedValueOnce(failure);
    const { unmount } = render(<BundleExport source={async () => fakeSource()} />);
    const bridge = window.__tankwarsEnduranceBundle!;
    const download = expect(bridge.download()).rejects.toBe(failure);
    await waitFor(() => expect(disk.dispose).toHaveBeenCalledTimes(1));
    unmount();
    const released = bridge.release();
    cleanup.reject(locked);
    await download;
    await expect(released).rejects.toBe(locked);
    expect(disk.dispose).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledExactlyOnceWith("[Endurance] Export cleanup failed", locked);
  });

  it("removes bundle.zip on download completion", async () => {
    render(<BundleExport source={async () => fakeSource()} />);
    const bridge = window.__tankwarsEnduranceBundle!;
    expect(bridge).toBeDefined();

    await bridge.download();
    expect(createdDisk).not.toBeNull();
    expect(createdDisk!.files.has("bundle.zip")).toBe(false);
  });

  it("detaches the old bridge disk before a failed options change and creates a fresh disk on retry", async () => {
    const first = new TestDisk();
    create.mockResolvedValueOnce(first);
    render(<BundleExport source={async () => fakeSource()} />);
    const bridge = window.__tankwarsEnduranceBundle!;
    await bridge.prepare({ partSizeMiB: 1 });
    first.dispose.mockRejectedValueOnce(new Error("cleanup timeout"));
    await expect(bridge.prepare({ partSizeMiB: 2 })).rejects.toThrow("cleanup timeout");
    await expect(bridge.files()).rejects.toThrow("EXPORT_NOT_PREPARED");
    await expect(bridge.prepare({ partSizeMiB: 2 })).resolves.toMatchObject({ options: { partSizeMiB: 2 } });
    expect(first.dispose).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("answers a refresh requested during a lease with the refresh run after unlock", async () => {
    render(<BundleExport source={async () => fakeSource()} />);
    const bridge = window.__tankwarsEnduranceBundle!;
    const leased = await bridge.prepare(undefined, true);
    let answer: BundleManifest | undefined;
    const refresh = bridge.prepare().then(manifest => { answer = manifest; return manifest; });
    await new Promise(resolve => setTimeout(resolve, 0));
    // The leased manifest is older than the request: it cannot answer it.
    expect(answer).toBeUndefined();
    // The leaseholder still reads the generation it prepared.
    expect(await createdDisk!.get("export-state", "manifest")).toMatchObject({ generation: leased.generation });
    await expect(bridge.filePage()).resolves.not.toHaveLength(0);
    bridge.unlock();
    const refreshed = await refresh;
    expect(refreshed.generation).not.toBe(leased.generation);
    expect(await createdDisk!.get("export-state", "manifest")).toMatchObject({ generation: refreshed.generation });
  });

  it("runs a deferred refresh when the leased preparation fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const boundary = deferred<BundleSource>();
    const source = vi.fn(async () => fakeSource()).mockReturnValueOnce(boundary.promise);
    render(<BundleExport source={source} />);
    const bridge = window.__tankwarsEnduranceBundle!;
    const leased = bridge.prepare(undefined, true);
    await waitFor(() => expect(source).toHaveBeenCalledTimes(1));
    const refresh = bridge.prepare();
    boundary.reject(new Error("source inaccessible"));
    await expect(leased).rejects.toThrow("source inaccessible");
    await expect(refresh).resolves.toMatchObject({ reportComplete: true, reportError: null });
    expect(source).toHaveBeenCalledTimes(2);
  });

  it("rejects a deferred refresh when the bridge is released during the lease", async () => {
    const { unmount } = render(<BundleExport source={async () => fakeSource()} />);
    const bridge = window.__tankwarsEnduranceBundle!;
    await bridge.prepare(undefined, true);
    const refresh = bridge.prepare();
    unmount();
    await expect(refresh).rejects.toMatchObject({ name: "AbortError" });
  });

  it("keeps a new lease exclusive when the previous preparation fails with a refresh waiting", async () => {
    const boundary = deferred<BundleSource>();
    const source = vi.fn(async () => fakeSource()).mockReturnValueOnce(boundary.promise);
    render(<BundleExport source={source} />);
    const bridge = window.__tankwarsEnduranceBundle!;
    const first = bridge.prepare();
    await waitFor(() => expect(source).toHaveBeenCalledTimes(1));
    const refresh = bridge.prepare();
    const leased = bridge.prepare({ partSizeMiB: 1 }, true);
    boundary.reject(new Error("première lecture"));
    await expect(first).rejects.toThrow("première lecture");
    const manifest = await leased;
    expect(manifest.options.partSizeMiB).toBe(1);
    expect(source).toHaveBeenCalledTimes(2);
    expect(create).toHaveBeenCalledTimes(2);
    await expect(bridge.filePage()).resolves.not.toHaveLength(0);
    bridge.unlock();
    const updated = await refresh;
    expect(updated.generation).not.toBe(manifest.generation);
    expect(updated.options).toEqual(manifest.options);
    expect(source).toHaveBeenCalledTimes(3);
  });

  it("preserves a failed bridge prepare even if cleanup also fails", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const disk = new TestDisk();
    const cleanupFailure = new Error("OPFS cleanup timeout");
    disk.dispose.mockRejectedValueOnce(cleanupFailure);
    create.mockResolvedValueOnce(disk);
    const failure = new Error("source inaccessible");
    render(<BundleExport source={vi.fn<() => Promise<BundleSource>>().mockRejectedValueOnce(failure)} />);
    const bridge = window.__tankwarsEnduranceBundle!;
    await expect(bridge.prepare()).rejects.toBe(failure);
    await expect(bridge.files()).rejects.toThrow("EXPORT_NOT_PREPARED");
    expect(log).toHaveBeenCalledWith("[Endurance] Export cleanup failed", cleanupFailure);
  });

  it.each([false, true])("builds the latest revision after a failed refresh finishes cleanup (new build fails: %s)", async fails => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const first = new TestDisk(), next = new TestDisk();
    vi.spyOn(first, "put").mockRejectedValueOnce(new Error("ancien index"));
    const cleanup = deferred<void>();
    first.dispose.mockReturnValueOnce(cleanup.promise);
    create.mockResolvedValueOnce(first).mockResolvedValueOnce(next);
    const source = vi.fn(async () => fakeSource());
    const { rerender } = render(<BundleExport source={source} revision={1} />);
    await waitFor(() => expect(first.dispose).toHaveBeenCalledTimes(1));
    rerender(<BundleExport source={source} revision={2} />);
    rerender(<BundleExport source={source} revision={3} />);
    expect(create).toHaveBeenCalledTimes(1);
    const final = fakeSource();
    final.session.status = "stopped";
    const failure = new Error("nouvel index");
    if (fails) source.mockRejectedValueOnce(failure);
    else source.mockResolvedValueOnce(final);
    await act(async () => { cleanup.resolve(); });
    expect(source).toHaveBeenCalledTimes(2);
    if (fails) {
      expect((await screen.findByRole("alert")).textContent).toContain("nouvel index");
      expect(warn).toHaveBeenCalledExactlyOnceWith("[Endurance] Report refresh failed", failure);
    } else {
      await waitFor(() => expect(next.tables.get("export-state")?.get("manifest")).toMatchObject({
        session: { status: "stopped" }, reportComplete: true,
      }));
      expect(screen.queryByRole("alert")).toBeNull();
      expect(warn).not.toHaveBeenCalled();
    }
    expect(create).toHaveBeenCalledTimes(2);
  });
});

const exportButton = () => screen.getByRole<HTMLButtonElement>("button", { name: /Exporter le rapport ZIP|Export ZIP report/ });
const cancelButton = () => screen.getByRole<HTMLButtonElement>("button", { name: /Annuler l’export|Cancel export/ });
const status = () => screen.getByRole("status").textContent;
const zipReportError = "rapport incomplet / report incomplete: Error: index indisponible";
const zipAlert = `ZIP JSONL / tirs — ${zipReportError}`;

const actualBrowserDisk = () => vi.importActual<typeof import("../../../game/endurance/bundle/browserDisk")>(
  "../../../game/endurance/bundle/browserDisk",
);

type OpfsWriteOptions = { blockedIndex?: boolean; file?: string; disk?: TestDisk };

/** Stage in memory except for the selected OPFS write and BrowserDisk disposal. */
async function mockOpfsWrite({ blockedIndex = false, file = "bundle.zip", disk = new TestDisk() }: OpfsWriteOptions = {}) {
  const { BrowserDisk } = await actualBrowserDisk();
  const writing = deferred<void>(), aborting = deferred<void>();
  const writer = { write: vi.fn(() => writing.promise), abort: vi.fn(() => aborting.promise), close: vi.fn() };
  const directory = {
    getDirectoryHandle: async () => directory,
    getFileHandle: async () => ({ createWritable: async () => writer }),
  };
  const removeEntry = vi.fn(async () => {});
  const root = { getDirectoryHandle: async () => directory, removeEntry };
  vi.stubGlobal("navigator", { storage: { getDirectory: async () => root } });
  const deleting: { onsuccess?: () => void } = {};
  const deleteDatabase = vi.fn(() => {
    if (!blockedIndex) queueMicrotask(() => deleting.onsuccess?.());
    return deleting;
  });
  const open = () => {
    const request = { result: { close: vi.fn() }, onsuccess: null as (() => void) | null };
    queueMicrotask(() => request.onsuccess?.());
    return request;
  };
  vi.stubGlobal("indexedDB", { open, deleteDatabase });
  create.mockImplementationOnce(async (...args) => {
    const browser = await BrowserDisk.create(...args);
    vi.spyOn(disk, "write").mockImplementation((path, data, signal?: AbortSignal) => path === file
      ? browser.write(path, data, signal) : MemoryDisk.prototype.write.call(disk, path, data));
    disk.dispose.mockImplementation(() => browser.dispose());
    return disk;
  });
  return { disk, writer, writing, aborting, deleteDatabase, deleting, removeEntry };
}

async function startOpfsWrite({ source = fakeSource(), ...options }: OpfsWriteOptions & { source?: BundleSource } = {}) {
  const opfs = await mockOpfsWrite(options);
  render(<BundleExport source={async () => source} />);
  fireEvent.change(screen.getByRole("spinbutton", { name: /Taille des parties/ }), { target: { value: "1" } });
  fireEvent.click(exportButton());
  await waitFor(() => expect(opfs.writer.write).toHaveBeenCalledTimes(1));
  return opfs;
}

/** Marks the next prepared manifests as incomplete while keeping the real staged files. */
function withReports(bridge: NonNullable<typeof window.__tankwarsEnduranceBundle>, reports: Array<string | null>) {
  const original = bridge.prepare.bind(bridge);
  const prepare = vi.spyOn(bridge, "prepare");
  for (const report of reports) {
    prepare.mockImplementationOnce(async (options, lease) => {
      const manifest = await original(options, lease);
      return report ? { ...manifest, reportComplete: false, reportError: report } : manifest;
    });
  }
}

describe("manual ZIP export", () => {
  it.each([
    { failure: "reportError", cancel: false },
    { failure: "reportError", cancel: true },
    { failure: "rejection", cancel: false },
    { failure: "rejection", cancel: true },
  ])("shows the final refresh $failure after manual export (cancel=$cancel)", async ({ failure, cancel }) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const opening = deferred<TestDisk>();
    create.mockReturnValueOnce(opening.promise);
    const source = async () => fakeSource();
    const { rerender } = render(<BundleExport source={source} />);
    const prepare = vi.spyOn(window.__tankwarsEnduranceBundle!, "prepare");
    const cause = new Error("index indisponible");
    const reportError = `rapport incomplet / report incomplete: ${String(cause)}`;
    if (failure === "reportError") {
      prepare.mockResolvedValueOnce({ ...await bundle.buildBundle(fakeSource(), new MemoryDisk()), reportComplete: false, reportError });
    } else {
      prepare.mockRejectedValueOnce(cause);
    }

    fireEvent.click(exportButton());
    // Stopping the session triggers one last revision while the manual disk is opening.
    await act(async () => { rerender(<BundleExport source={source} revision={2} />); });
    expect(prepare).toHaveBeenCalledTimes(1);
    if (failure === "rejection") expect(warn).toHaveBeenCalledWith("[Endurance] Report refresh failed", cause);
    expect(screen.queryByRole("alert")).toBeNull();
    if (cancel) fireEvent.click(cancelButton());
    await act(async () => { opening.resolve(new TestDisk()); });
    await waitFor(() => expect(status()).toBe(cancel ? "Export annulé" : "Export terminé"));
    expect(screen.getByRole("alert").textContent).toContain(`Rapport automatique — ${reportError}`);
    expect(prepare).toHaveBeenCalledTimes(1);
  });

  it("keeps the manual error when a newer refresh supersedes a failed report", async () => {
    language = "en";
    vi.spyOn(console, "error").mockImplementation(() => {});
    const opening = deferred<TestDisk>();
    create.mockReturnValueOnce(opening.promise);
    const source = async () => fakeSource();
    const { rerender } = render(<BundleExport source={source} />);
    const manifest = await bundle.buildBundle(fakeSource(), new MemoryDisk());
    const next = deferred<BundleManifest>();
    vi.spyOn(window.__tankwarsEnduranceBundle!, "prepare")
      .mockResolvedValueOnce({ ...manifest, reportComplete: false, reportError: "incomplete index" })
      .mockReturnValueOnce(next.promise);
    fireEvent.click(exportButton());
    await act(async () => { rerender(<BundleExport source={source} revision={1} />); });
    await act(async () => { opening.reject(new Error("disk full")); });
    expect(screen.getByRole("alert").textContent).toContain("disk full");
    expect(screen.getByRole("alert").textContent).toContain("Automatic report — incomplete index");
    rerender(<BundleExport source={source} revision={2} />);
    expect(screen.getByRole("alert").textContent).toBe("Error: disk full");
    await act(async () => { next.resolve(manifest); });
    expect(screen.getByRole("alert").textContent).toBe("Error: disk full");
  });

  it.each(["reportError", "rejection"])("ignores a stale %s arriving after a newer alert", async failure => {
    const source = async () => fakeSource();
    const { rerender } = render(<BundleExport source={source} />);
    const pending = deferred<BundleManifest>();
    const manifest = await bundle.buildBundle(fakeSource(), new MemoryDisk());
    vi.spyOn(window.__tankwarsEnduranceBundle!, "prepare")
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ ...manifest, reportComplete: false, reportError: "rapport final" });
    rerender(<BundleExport source={source} revision={1} />);
    rerender(<BundleExport source={source} revision={2} />);
    expect((await screen.findByRole("alert")).textContent).toContain("rapport final");
    await act(async () => {
      if (failure === "reportError") pending.resolve({ ...manifest, reportComplete: false, reportError: "ancien rapport" });
      else pending.reject(new Error("trop tard"));
    });
    expect(screen.getByRole("alert").textContent).toBe("Rapport automatique — rapport final");
  });

  it.each(["reportError", "rejection"] as const)("shows the final refresh %s deferred by a JSONL or shots ZIP", async failure => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const handoff = deferred<void>();
    const disk = new TestDisk();
    disk.download.mockReturnValueOnce(handoff.promise);
    create.mockResolvedValueOnce(disk);
    const source = vi.fn(async () => fakeSource());
    const { rerender } = render(<BundleExport source={source} />);
    const bridge = window.__tankwarsEnduranceBundle!;
    const prepare = vi.spyOn(bridge, "prepare");
    let zip!: Promise<void>;
    act(() => { zip = bridge.download(); });
    // The JSONL or shots ZIP holds the lease while the browser receives it.
    await waitFor(() => expect(disk.download).toHaveBeenCalledTimes(1));
    const cause = new Error("index indisponible");
    if (failure === "reportError") {
      vi.spyOn(disk, "write").mockImplementation(async (path, data) => {
        if (path.startsWith("derived/")) throw cause;
        await MemoryDisk.prototype.write.call(disk, path, data);
      });
    } else {
      source.mockRejectedValueOnce(cause);
    }
    // Stopping the session requests the final report for the current revision.
    await act(async () => { rerender(<BundleExport source={source} revision={1} />); });
    expect(prepare).toHaveBeenCalledTimes(2);
    let answered = false;
    void (prepare.mock.results[1].value as Promise<BundleManifest>).then(() => { answered = true; }, () => { answered = true; });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(answered).toBe(false);
    expect(screen.queryByRole("alert")).toBeNull();
    await act(async () => {
      handoff.resolve();
      await zip;
    });
    expect(disk.files.has("bundle.zip")).toBe(false);
    const message = `rapport incomplet / report incomplete: ${String(cause)}`;
    await waitFor(() => expect(screen.queryByRole("alert")?.textContent).toBe(`Rapport automatique — ${message}`));
    expect(answered).toBe(true);
    if (failure === "rejection") expect(warn).toHaveBeenCalledWith("[Endurance] Report refresh failed", cause);
  });

  it.each(["complete", "cancelled", "failed"] as const)("shows the report alert of a JSONL or shots ZIP downloaded during a %s manual export", async outcome => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const opening = deferred<TestDisk>();
    create.mockReturnValueOnce(opening.promise);
    render(<BundleExport source={async () => fakeSource()} />);
    const bridge = window.__tankwarsEnduranceBundle!;
    withReports(bridge, [zipReportError]);
    fireEvent.click(exportButton());
    await act(async () => { await bridge.download(); });
    // The ZIP has reached the browser: its alert does not wait for the manual export.
    expect(screen.getByRole("alert").textContent).toBe(zipAlert);
    if (outcome === "cancelled") fireEvent.click(cancelButton());
    await act(async () => {
      if (outcome === "failed") opening.reject(new Error("disque plein"));
      else opening.resolve(new TestDisk());
    });
    await waitFor(() => expect(exportButton().disabled).toBe(false));
    expect(status()).toBe({ complete: "Export terminé", cancelled: "Export annulé", failed: "" }[outcome]);
    expect(screen.getByRole("alert").textContent).toBe(outcome === "failed" ? `Error: disque plein ${zipAlert}` : zipAlert);
    // A new manual export makes the previous alert obsolete.
    fireEvent.click(exportButton());
    expect(screen.queryByRole("alert")).toBeNull();
    await waitFor(() => expect(status()).toBe("Export terminé"));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the alert of a JSONL or shots ZIP delivered after a manual export starts", async () => {
    const handoff = deferred<void>();
    const bridgeDisk = new TestDisk();
    bridgeDisk.download.mockReturnValueOnce(handoff.promise);
    const opening = deferred<TestDisk>();
    create.mockResolvedValueOnce(bridgeDisk).mockReturnValueOnce(opening.promise);
    render(<BundleExport source={async () => fakeSource()} />);
    const bridge = window.__tankwarsEnduranceBundle!;
    withReports(bridge, [zipReportError]);
    let zip!: Promise<void>;
    act(() => { zip = bridge.download(); });
    await waitFor(() => expect(bridgeDisk.download).toHaveBeenCalledTimes(1));
    fireEvent.click(exportButton());
    await act(async () => {
      handoff.resolve();
      await zip;
    });
    expect(screen.getByRole("alert").textContent).toBe(zipAlert);
    await act(async () => { opening.resolve(new TestDisk()); });
    await waitFor(() => expect(status()).toBe("Export terminé"));
    expect(screen.getByRole("alert").textContent).toBe(zipAlert);
  });

  it("drops a JSONL or shots ZIP alert superseded by a newer complete ZIP", async () => {
    language = "en";
    const opening = deferred<TestDisk>();
    create.mockReturnValueOnce(opening.promise);
    render(<BundleExport source={async () => fakeSource()} />);
    const bridge = window.__tankwarsEnduranceBundle!;
    withReports(bridge, [zipReportError, null]);
    fireEvent.click(exportButton());
    await act(async () => { await bridge.download(); });
    expect(screen.getByRole("alert").textContent).toBe(`JSONL / shots ZIP — ${zipReportError}`);
    await act(async () => { await bridge.download(); });
    expect(screen.queryByRole("alert")).toBeNull();
    await act(async () => { opening.resolve(new TestDisk()); });
    await waitFor(() => expect(status()).toBe("Export complete"));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each([
    { lang: "fr", stage: "create", waiting: "Annulation en cours…", cancelled: "Export annulé", complete: "Export terminé" },
    { lang: "en", stage: "source", waiting: "Cancelling…", cancelled: "Export cancelled", complete: "Export complete" },
  ])("cancels during $stage and retries in $lang", async ({ lang, stage, waiting, cancelled, complete }) => {
    language = lang;
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const disk = new TestDisk();
    const nextDisk = new TestDisk();
    const opening = deferred<TestDisk>();
    const reading = deferred<BundleSource>();
    const source = vi.fn(async () => fakeSource());
    create.mockReturnValueOnce(opening.promise).mockResolvedValueOnce(nextDisk);
    if (stage === "source") source.mockReturnValueOnce(reading.promise);
    render(<BundleExport source={source} />);
    fireEvent.click(exportButton());
    expect(status()).toBe("");
    if (stage === "source") {
      await act(async () => { opening.resolve(disk); });
      expect(source).toHaveBeenCalledTimes(1);
    }
    fireEvent.click(cancelButton());
    expect(cancelButton().disabled).toBe(true);
    expect(status()).toBe(waiting);
    expect(exportButton().disabled).toBe(true);
    await act(async () => {
      opening.resolve(disk);
      reading.resolve(fakeSource());
    });
    if (stage === "create") expect(source).not.toHaveBeenCalled();
    expect(disk.tables.size).toBe(0);
    expect(disk.download).not.toHaveBeenCalled();
    expect(disk.dispose).toHaveBeenCalledTimes(1);
    expect(status()).toBe(cancelled);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(log).not.toHaveBeenCalled();
    expect(exportButton().disabled).toBe(false);
    fireEvent.click(exportButton());
    expect(status()).toBe("");
    await waitFor(() => expect(status()).toBe(complete));
    expect(nextDisk.download).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0]).not.toBe(create.mock.calls[1][0]);
  });

  it.each(["final scan", "catalogue write"])("requests no further page after cancellation during the %s and retries", async stage => {
    const disk = Object.assign(new PagedDisk(), {
      dispose: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
      download: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    });
    const retry = new TestDisk(), snapshot = fakeSource();
    create.mockResolvedValueOnce(disk).mockResolvedValueOnce(retry);
    const build = vi.spyOn(bundle, "buildBundle");
    const warn = vi.spyOn(console, "warn");
    const pending = deferred<void>();
    const started = vi.fn(() => pending.promise);
    if (stage === "final scan") {
      for (let i = 0; i < 9 * PagedDisk.pageSize; i++) await disk.put("files", `journal/staged-${i}`, {});
      disk.onRequest = after => {
        // Only the final scan runs after the manifest is committed.
        if (after === undefined && disk.tables.get("export-state")?.has("manifest")) return started();
      };
    } else {
      vi.spyOn(disk, "write").mockImplementation(async (path, data) => {
        if (path.startsWith("catalog-reports/")) await started();
        await MemoryDisk.prototype.write.call(disk, path, data);
        if (path !== "index.html") return;
        // Make index.html report file 257 (triggering add's flush) and the last key of page 3.
        const derived = [...disk.files.keys()].filter(key => key.startsWith("derived/"));
        const prefix = derived[0].split("/").slice(0, 2).join("/");
        for (let i = derived.length; i < 256; i++) await disk.write(`${prefix}/extra-${i}`, one(new Uint8Array()));
        const through = [...disk.tables.get("files")!.keys()].filter(key => key <= "index.html").length;
        for (let i = through; i < 3 * PagedDisk.pageSize; i++) await disk.put("files", `captures/staged-${i}`, {});
      });
    }
    render(<BundleExport source={async () => snapshot} />);
    fireEvent.click(exportButton());
    await waitFor(() => expect(started).toHaveBeenCalledTimes(1));
    const requests = disk.requests.length;
    if (stage === "final scan") expect(disk.requests.at(-1)).toBeUndefined();
    else expect(requests).toBe(3);
    fireEvent.click(cancelButton());
    expect(disk.dispose).not.toHaveBeenCalled();
    await act(async () => { pending.resolve(); });
    await waitFor(() => expect(status()).toBe("Export annulé"));
    expect(disk.requests).toHaveLength(requests);
    await expect(build.mock.results[0].value).rejects.toBe(build.mock.calls[0][3]!.reason);
    expect(warn).not.toHaveBeenCalled();
    expect(disk.dispose).toHaveBeenCalledTimes(1);
    expect(disk.download).not.toHaveBeenCalled();
    fireEvent.click(exportButton());
    await waitFor(() => expect(status()).toBe("Export terminé"));
    expect(retry.download).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])("goes straight to disposal when a legacy incident part fails (cancelled first: %s)", async cancelled => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const source = fakeSource();
    source.status.complete = false;
    source.session.incidents = 2;
    // No ordinal. Appending the tied record forces a part rotation during the scan.
    source.collection = async (name, after) => name === "incidents" && after === undefined
      ? ["a", "b"].map(key => ({ key, capturedAtSequence: 1, value: { id: key, reason: "x".repeat(520 * 1024) } })) : [];
    const disk = new TestDisk(), held = deferred<void>();
    const clear = vi.spyOn(disk, "clear").mockReturnValue(held.promise);
    const { writer, writing, aborting } = await startOpfsWrite({ source, disk, file: "session/incidents/part-000001.jsonl" });
    expect(disk.tables.get("legacy-incident-ties")?.size).toBe(1);
    const failure = new Error("quota incidents");
    vi.useFakeTimers();
    try {
      if (cancelled) fireEvent.click(cancelButton());
      await act(async () => { if (cancelled) writing.resolve(); else writing.reject(failure); });
      expect(writer.abort).toHaveBeenCalledTimes(1);
      expect.soft(clear).not.toHaveBeenCalled();
      expect.soft(disk.dispose).toHaveBeenCalledTimes(1);
      expect.soft(cancelButton().disabled).toBe(true);
      fireEvent.click(cancelButton());
      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
      expect(exportButton().disabled).toBe(false);
      expect(status()).toBe(cancelled ? "Export annulé" : "");
      const alert = screen.getByRole("alert").textContent;
      expect(alert).toContain("ressources temporaires");
      if (!cancelled) {
        expect(alert).toContain(failure.message);
        expect(log).toHaveBeenCalledWith("[Endurance] Bundle export failed", failure);
      }
      expect(disk.download).not.toHaveBeenCalled();
    } finally {
      await act(async () => { held.resolve(); aborting.resolve(); });
    }
  });

  it("shares five seconds between ZIP writer abort and blocked index cleanup, then retries", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { disk, writer, writing, aborting, deleteDatabase, deleting, removeEntry } = await startOpfsWrite({ blockedIndex: true });
    vi.useFakeTimers();
    fireEvent.click(cancelButton());
    // The in-flight write may finish. Cleanup starts when the writer is aborted.
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); writing.resolve(); });
    expect(writer.abort).toHaveBeenCalledTimes(1);
    const id = create.mock.calls[0][0];
    expect.soft(deleteDatabase).toHaveBeenCalledExactlyOnceWith(`tankwars-export-${id}`);
    expect.soft(removeEntry).toHaveBeenCalledExactlyOnceWith(id, { recursive: true });
    await act(async () => { await vi.advanceTimersByTimeAsync(4999); });
    expect(exportButton().disabled).toBe(true);
    expect(status()).toBe("Annulation en cours…");
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(exportButton().disabled).toBe(false);
    expect(status()).toBe("Export annulé");
    expect(screen.getByRole("alert").textContent).toContain("ressources temporaires");
    expect(log).toHaveBeenCalledExactlyOnceWith("[Endurance] Export cleanup failed", expect.any(AggregateError));
    expect(disk.download).not.toHaveBeenCalled();

    vi.useRealTimers();
    const retry = new TestDisk(), opening = deferred<TestDisk>();
    create.mockReturnValueOnce(opening.promise);
    fireEvent.click(exportButton());
    await act(async () => { aborting.resolve(); deleting.onsuccess?.(); });
    expect(cancelButton().disabled).toBe(false);
    expect(screen.queryByRole("alert")).toBeNull();
    await act(async () => { opening.resolve(retry); });
    await waitFor(() => expect(status()).toBe("Export terminé"));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(retry.download).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("locks cancellation while aborting a failed ZIP writer (cancelled first: %s)", async cancelled => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { disk, writer, writing, aborting } = await startOpfsWrite();
    const failure = new Error("écriture ZIP refusée");
    if (cancelled) fireEvent.click(cancelButton());
    await act(async () => { writing.reject(failure); });
    expect(writer.abort).toHaveBeenCalledTimes(1);
    expect.soft(cancelButton().disabled).toBe(true);
    expect(exportButton().disabled).toBe(true);
    fireEvent.click(cancelButton());
    await act(async () => { aborting.resolve(); });
    expect(disk.download).not.toHaveBeenCalled();
    expect(status()).toBe(cancelled ? "Export annulé" : "");
    if (cancelled) {
      expect(screen.queryByRole("alert")).toBeNull();
      expect(log).not.toHaveBeenCalled();
    } else {
      expect(screen.getByRole("alert").textContent).toContain(failure.message);
      expect(log).toHaveBeenCalledExactlyOnceWith("[Endurance] Bundle export failed", failure);
    }
  });

  it("stops before download when cancelled as ZIP writing finishes and locks cancellation at handoff", async () => {
    const disk = new TestDisk(), nextDisk = new TestDisk();
    const zip = deferred<void>(), browser = deferred<void>();
    const write = vi.spyOn(disk, "write").mockImplementation(async (path, data) => {
      await MemoryDisk.prototype.write.call(disk, path, data);
      if (path === "bundle.zip") await zip.promise;
    });
    nextDisk.download.mockReturnValueOnce(browser.promise);
    create.mockResolvedValueOnce(disk).mockResolvedValueOnce(nextDisk);
    render(<BundleExport source={async () => fakeSource()} />);
    fireEvent.click(exportButton());
    await waitFor(() => expect(write).toHaveBeenCalledWith("bundle.zip", expect.anything(), expect.any(AbortSignal)));
    fireEvent.click(cancelButton());
    await act(async () => { zip.resolve(); });
    expect(disk.download).not.toHaveBeenCalled();
    expect(status()).toBe("Export annulé");

    fireEvent.click(exportButton());
    await waitFor(() => expect(nextDisk.download).toHaveBeenCalledTimes(1));
    expect(cancelButton().disabled).toBe(true);
    fireEvent.click(cancelButton());
    await act(async () => { browser.resolve(); });
    expect(status()).toBe("Export terminé");
  });

  it("stops the initial bundle build before it reads a generation or publishes progress", async () => {
    const disk = new TestDisk();
    const firstRead = deferred<unknown>();
    const read = vi.spyOn(disk, "get").mockReturnValueOnce(firstRead.promise);
    create.mockResolvedValueOnce(disk);
    render(<BundleExport source={async () => fakeSource()} />);
    fireEvent.click(exportButton());
    await waitFor(() => expect(read).toHaveBeenCalledWith("export-state", "manifest"));
    expect(status()).toBe("");
    fireEvent.click(cancelButton());
    await act(async () => { firstRead.resolve(undefined); });
    expect(read).toHaveBeenCalledTimes(1);
    expect(disk.tables.size).toBe(0);
    expect(disk.download).not.toHaveBeenCalled();
    expect(status()).toBe("Export annulé");
  });

  it.each(["cancelled", "failed", "downloaded"] as const)("keeps the %s result if cleanup fails, then retries", async outcome => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const disk = new TestDisk(), nextDisk = new TestDisk();
    const cleanupResult = deferred<void>();
    disk.dispose.mockReturnValueOnce(cleanupResult.promise);
    create.mockResolvedValueOnce(disk).mockResolvedValueOnce(nextDisk);
    const source = vi.fn(async () => fakeSource());
    const boundary = deferred<BundleSource>();
    if (outcome === "cancelled") source.mockReturnValueOnce(boundary.promise);
    const failure = new Error("archive illisible");
    if (outcome === "failed") source.mockRejectedValueOnce(failure);
    render(<BundleExport source={source} />);
    fireEvent.click(exportButton());
    if (outcome === "cancelled") {
      await waitFor(() => expect(source).toHaveBeenCalledTimes(1));
      fireEvent.click(cancelButton());
      await act(async () => { boundary.resolve(fakeSource()); });
    }
    await waitFor(() => expect(disk.dispose).toHaveBeenCalledTimes(1));
    expect(cancelButton().disabled).toBe(true);
    expect(exportButton().disabled).toBe(true);
    const cleanupFailure = new Error("IndexedDB cleanup timed out");
    await act(async () => { cleanupResult.reject(cleanupFailure); });
    expect(status()).toBe({ cancelled: "Export annulé", failed: "", downloaded: "Export terminé" }[outcome]);
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("Des ressources temporaires de l’export peuvent subsister.");
    expect(log).toHaveBeenCalledWith("[Endurance] Export cleanup failed", cleanupFailure);
    if (outcome === "failed") {
      expect(alert.textContent).toContain("archive illisible");
      expect(log).toHaveBeenCalledWith("[Endurance] Bundle export failed", failure);
    } else {
      expect(log).toHaveBeenCalledTimes(1);
    }
    fireEvent.click(exportButton());
    expect(screen.queryByRole("alert")).toBeNull();
    await waitFor(() => expect(status()).toBe("Export terminé"));
    expect(nextDisk.download).toHaveBeenCalledTimes(1);
  });

  it.each(["manual", "bridge"])("does not create a directory after cancellation during OPFS root lookup (%s)", async owner => {
    const { BrowserDisk } = await actualBrowserDisk();
    const root = { getDirectoryHandle: vi.fn(), removeEntry: vi.fn() };
    const lookup = deferred<typeof root>(), getDirectory = vi.fn(() => lookup.promise);
    const open = vi.fn(() => { throw new Error("unexpected index opening"); });
    vi.stubGlobal("navigator", { storage: { getDirectory } });
    vi.stubGlobal("indexedDB", { open });
    create.mockImplementationOnce(async (...args) => {
      await BrowserDisk.create(...args);
      throw new Error("expected cancellation");
    });
    const source = vi.fn(async () => fakeSource());
    const { unmount } = render(<BundleExport source={source} />);
    const bridge = window.__tankwarsEnduranceBundle!;
    if (owner === "manual") {
      fireEvent.click(exportButton());
      expect(getDirectory).toHaveBeenCalledTimes(1);
      fireEvent.click(cancelButton());
      await act(async () => { lookup.resolve(root); });
      await waitFor(() => expect(status()).toBe("Export annulé"));
      expect(exportButton().disabled).toBe(false);
      expect(screen.queryByRole("alert")).toBeNull();
    } else {
      const preparation = bridge.prepare();
      await waitFor(() => expect(getDirectory).toHaveBeenCalledTimes(1));
      unmount();
      lookup.resolve(root);
      await expect(preparation).rejects.toMatchObject({ name: "AbortError" });
      await bridge.release();
    }
    expect(root.getDirectoryHandle).not.toHaveBeenCalled();
    expect(root.removeEntry).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(source).not.toHaveBeenCalled();
  });

  it.each(["success", "failure", "early cancel"])("locks cancellation during an index opening rollback (%s)", async outcome => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { BrowserDisk } = await actualBrowserDisk();
    const opening = deferred<void>(), rollback = deferred<void>();
    const removeEntry = vi.fn(() => rollback.promise);
    const root = { getDirectoryHandle: vi.fn(() => opening.promise), removeEntry };
    vi.stubGlobal("navigator", { storage: { getDirectory: async () => root } });
    const failure = new DOMException("index inaccessible", "UnknownError");
    const open = vi.fn(() => { throw failure; });
    vi.stubGlobal("indexedDB", { open });
    create.mockImplementationOnce(async (...args) => {
      await BrowserDisk.create(...args);
      throw new Error("expected opening failure");
    });
    render(<BundleExport source={async () => fakeSource()} />);
    fireEvent.click(exportButton());
    await waitFor(() => expect(root.getDirectoryHandle).toHaveBeenCalledTimes(1));
    if (outcome === "early cancel") fireEvent.click(cancelButton());
    await act(async () => { opening.resolve(); });
    expect(open).toHaveBeenCalledTimes(outcome === "early cancel" ? 0 : 1);
    expect(removeEntry).toHaveBeenCalledTimes(1);
    expect(cancelButton().disabled).toBe(true);
    expect(exportButton().disabled).toBe(true);
    fireEvent.click(cancelButton());
    await act(async () => {
      if (outcome === "failure") rollback.reject(new Error("OPFS indisponible"));
      else rollback.resolve();
    });
    if (outcome === "early cancel") {
      expect(status()).toBe("Export annulé");
      expect(screen.queryByRole("alert")).toBeNull();
      expect(log).not.toHaveBeenCalled();
    } else {
      expect(status()).toBe("");
      expect(screen.getByRole("alert").textContent).toContain("index inaccessible");
      expect(log).toHaveBeenCalledWith("[Endurance] Bundle export failed", failure);
      if (outcome === "failure") {
        expect(screen.getByRole("alert").textContent).toContain("ressources temporaires");
        expect(log).toHaveBeenCalledWith("[Endurance] Export rollback failed", expect.any(AggregateError));
      } else expect(log).toHaveBeenCalledTimes(1);
    }
    fireEvent.click(exportButton());
    await waitFor(() => expect(status()).toBe("Export terminé"));
  });

  it("disposes a manual disk that opens after unmount without reading the source", async () => {
    const opening = deferred<TestDisk>();
    const disk = new TestDisk();
    const source = vi.fn(async () => fakeSource());
    create.mockReturnValueOnce(opening.promise);
    const { unmount } = render(<BundleExport source={source} />);
    fireEvent.click(exportButton());
    unmount();
    await act(async () => { opening.resolve(disk); });
    expect(disk.dispose).toHaveBeenCalledTimes(1);
    expect(source).not.toHaveBeenCalled();
    expect(disk.download).not.toHaveBeenCalled();
  });
});
