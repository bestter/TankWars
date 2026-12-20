// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useLayoutEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BundleExport } from "../BundleExport";
import { downloadEnduranceBundle } from "../journalBridge";
import { buildBundle, type BundleSource } from "../../../game/endurance/bundle/build";
import type { BundleManifest } from "../../../game/endurance/bundle/format";
import { MemoryDisk } from "../../../game/endurance/__tests__/bundleMemory";
import { fixture } from "../../../game/endurance/__tests__/helpers";

let createdDisk: MemoryDisk | null = null;
let language = "fr";
const create = vi.fn<(id: string, onRollbackFailure?: () => void) => Promise<TestDisk>>();

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ i18n: { language }, t: (k: string) => k }),
}));

vi.mock("../../../game/endurance/bundle/browserDisk", () => ({
  BrowserDisk: { create: (id: string, onRollbackFailure?: () => void) => create(id, onRollbackFailure) },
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
});

const exportButton = () => screen.getByRole<HTMLButtonElement>("button", { name: /Exporter le rapport ZIP|Export ZIP report/ });
const cancelButton = () => screen.getByRole<HTMLButtonElement>("button", { name: /Annuler l’export|Cancel export/ });
const status = () => screen.getByRole("status").textContent;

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
      prepare.mockResolvedValueOnce({ ...await buildBundle(fakeSource(), new MemoryDisk()), reportComplete: false, reportError });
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
    const manifest = await buildBundle(fakeSource(), new MemoryDisk());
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
    const manifest = await buildBundle(fakeSource(), new MemoryDisk());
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
    await waitFor(() => expect(write).toHaveBeenCalledWith("bundle.zip", expect.anything()));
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
