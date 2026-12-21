import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { BrowserDisk } from "../../game/endurance/bundle/browserDisk";
import { buildBundle, type BundleSource } from "../../game/endurance/bundle/build";
import { exportOptions, type BundleManifest, type ExportOptions } from "../../game/endurance/bundle/format";
import { writeZip } from "../../game/endurance/bundle/zip";
import { randomUUID } from "../../utils/randomUUID";

interface BundleBridge {
  summary(): Promise<{ schemaVersion: 2; session: BundleSource["session"]; capturedAtSequence: number }>;
  prepare(options?: Partial<ExportOptions>, lease?: boolean): Promise<BundleManifest>;
  filePage(cursor?: { path: string; offset: number }): Promise<Array<{ path: string; offset: number; base64: string; bytes: number; eof: boolean }>>;
  unlock(): void;
  files(after?: string): Promise<string[]>;
  chunk(path: string, offset: number): Promise<{ base64: string; bytes: number }>;
  release(): Promise<void>;
  download(options?: Partial<ExportOptions>): Promise<void>;
}
declare global { interface Window { __tankwarsEnduranceBundle?: BundleBridge } }

type ExportPhase = "idle" | "preparing" | "cancelling" | "finishing";

/** Keep the lease until the ZIP is removed, unless release takes over the whole directory. */
function removeTemporaryZip(disk: BrowserDisk, signal: AbortSignal): Promise<void> {
  return new Promise<void>(resolve => {
    const onRelease = () => resolve();
    signal.addEventListener("abort", onRelease, { once: true });
    void disk.remove("bundle.zip", signal).catch(error => {
      if (signal.aborted && (error === signal.reason || (error instanceof DOMException && error.name === "NotFoundError"))) return;
      console.warn("[Endurance] Temporary ZIP cleanup failed", error);
    }).finally(() => {
      signal.removeEventListener("abort", onRelease);
      resolve();
    });
  });
}

/** One alert region keeps each export's message apart: manual export, JSONL or shots ZIP, then automatic report. */
function exportAlert(french: boolean, manual: string | null, zipReport: string | null, automaticReport: string | null): string {
  return [
    manual,
    zipReport && `${french ? "ZIP JSONL / tirs" : "JSONL / shots ZIP"} — ${zipReport}`,
    automaticReport && `${french ? "Rapport automatique" : "Automatic report"} — ${automaticReport}`,
  ].filter(Boolean).join(" ");
}

export function BundleExport({ source, revision = 0 }: { source: () => Promise<BundleSource>; revision?: number }) {
  const french = useTranslation().i18n.language.startsWith("fr");
  const [partSizeMiB, setPartSize] = useState(20), [slowDecisionMs, setSlow] = useState(1000);
  const [progress, setProgress] = useState(""), [error, setError] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState<{ revision: number; message: string } | null>(null);
  // Report error of the latest JSONL or shots ZIP handed to the browser, kept apart from the manual export.
  const [zipReportError, setZipReportError] = useState<string | null>(null);
  const [phase, setPhase] = useState<ExportPhase>("idle");
  const busy = phase !== "idle";
  const manualExport = useRef<{ controller: AbortController; cancellable: boolean } | null>(null);
  const currentSource = useRef(source);
  useEffect(() => { currentSource.current = source; }, [source]);
  const currentOptions = useRef({ partSizeMiB, slowDecisionMs });
  useEffect(() => { currentOptions.current = { partSizeMiB, slowDecisionMs }; }, [partSizeMiB, slowDecisionMs]);
  const bridgeRef = useRef<BundleBridge | null>(null);
  // Export controls must have their bridge before the committed UI can be used.
  useLayoutEffect(() => {
    let disk: BrowserDisk | null = null;
    let effective: string | undefined;
    let pending: Promise<BundleManifest> | null = null;
    let leased = false;
    // Revisions arriving during a build, its cleanup or a lease share the next
    // preparation. Neither a previous manifest nor its failure answers them.
    let waiting: { promise: Promise<BundleManifest>; resolve(manifest: BundleManifest): void; reject(reason: unknown): void } | null = null;
    let downloading: Promise<void> | null = null;
    let releasing: Promise<void> | null = null;
    // A preparation or a failed ZIP can detach the disk before release starts waiting for it.
    let detachedCleanup: Promise<void> | undefined;
    const lifetime = new AbortController();
    const detach = (target: BrowserDisk | null) => {
      if (!target) return;
      disk = null;
      detachedCleanup = target.dispose();
      return detachedCleanup;
    };
    const discardFailedDisk = async (target: BrowserDisk) => {
      try { await detach(target); }
      catch (cleanup) {
        // A concurrent release reports the cleanup failure separately from the original error.
        if (!lifetime.signal.aborted) console.error("[Endurance] Export cleanup failed", cleanup);
      }
      if (!lifetime.signal.aborted) detachedCleanup = undefined;
    };
    const startWaitingRefresh = () => {
      const request = waiting;
      if (!request || pending || leased) return;
      waiting = null;
      void bridge.prepare().then(request.resolve, request.reject);
    };
    const releaseLease = () => {
      leased = false;
      startWaitingRefresh();
    };
    const bridge: BundleBridge = {
      async summary() { const value = await currentSource.current(); return { schemaVersion: 2, session: value.session, capturedAtSequence: value.status.persisted }; },
      async prepare(options, lease = false) {
        lifetime.signal.throwIfAborted();
        if (!lease && options === undefined && (leased || pending)) {
          if (!waiting) {
            let resolve!: (manifest: BundleManifest) => void, reject!: (reason: unknown) => void;
            const promise = new Promise<BundleManifest>((done, fail) => { resolve = done; reject = fail; });
            waiting = { promise, resolve, reject };
          }
          return await waiting.promise;
        }
        if (leased) throw new Error("EXPORT_BUSY");
        if (lease) leased = true;
        try {
          const selectedOptions = exportOptions(options ?? (effective ? JSON.parse(effective) as ExportOptions : {}));
          const selected = JSON.stringify(selectedOptions);
          const previous = pending;
          const preparation = (async () => {
            // Explicit requests also wait for exclusive disk access. The previous
            // caller owns its result, including a rejection during cleanup.
            if (previous) await Promise.allSettled([previous]);
            lifetime.signal.throwIfAborted();
            const closing = selected !== effective ? disk : null;
            await detach(closing);
            lifetime.signal.throwIfAborted();
            const target = disk ??= await BrowserDisk.create(`endurance-export-${randomUUID()}`, undefined, undefined, lifetime.signal);
            effective = selected;
            try {
              lifetime.signal.throwIfAborted();
              return await buildBundle(await currentSource.current(), target, selectedOptions, lifetime.signal);
            } catch (error) {
              await discardFailedDisk(target);
              throw error;
            }
          })();
          pending = preparation;
          try { return await preparation; }
          finally {
            if (!lifetime.signal.aborted) detachedCleanup = undefined;
            if (pending === preparation) pending = null;
            startWaitingRefresh();
          }
        } catch (error) {
          if (lease) releaseLease();
          throw error;
        }
      },
      unlock() { releaseLease(); },
      async filePage(cursor = { path: "", offset: 0 }) {
        if (!disk || !Number.isSafeInteger(cursor.offset) || cursor.offset < 0) throw new Error("INVALID_EXPORT_CURSOR");
        const result: Array<{ path: string; offset: number; base64: string; bytes: number; eof: boolean }> = [];
        let budget = 1048576;
        const manifest = await disk.get("export-state", "manifest") as BundleManifest;
        const activePrefix = manifest.index.slice(0, -"index/root.json".length);
        for await (const row of disk.scan("files")) {
          if (row.key < cursor.path || row.key === "bundle.zip" || (row.key.startsWith("derived/") && !row.key.startsWith(activePrefix))) continue;
          const offset = row.key === cursor.path ? cursor.offset : 0, size = await disk.size(row.key);
          if (offset >= size && row.key === cursor.path) continue;
          let binary = "";
          for await (const bytes of disk.read(row.key, offset, budget)) for (const b of bytes) binary += String.fromCharCode(b);
          result.push({ path: row.key, offset, base64: btoa(binary), bytes: binary.length, eof: offset + binary.length === size });
          budget -= binary.length;
          if (budget === 0 || result.length === 128) break;
        }
        return result;
      },
      async files(after = "") {
        if (!disk) throw new Error("EXPORT_NOT_PREPARED");
        const paths: string[] = [];
        for await (const row of disk.scan("files")) if (row.key > after && row.key !== "bundle.zip") { paths.push(row.key); if (paths.length === 128) break; }
        return paths;
      },
      async chunk(path, offset) {
        if (!disk || !Number.isSafeInteger(offset) || offset < 0) throw new Error("INVALID_EXPORT_CHUNK");
        let binary = "";
        for await (const bytes of disk.read(path, offset, 65536)) for (const b of bytes) binary += String.fromCharCode(b);
        return { base64: btoa(binary), bytes: binary.length };
      },
      release() {
        if (releasing) return releasing;
        // Share cleanup before abort listeners run. The ZIP owns the disk through browser handoff.
        releasing = Promise.allSettled([pending, downloading]).then(() => {
          const closing = disk;
          disk = null;
          return closing ? closing.dispose() : detachedCleanup;
        });
        lifetime.abort();
        const request = waiting;
        waiting = null;
        request?.reject(lifetime.signal.reason);
        return releasing;
      },
      async download(options) {
        lifetime.signal.throwIfAborted();
        if (downloading) return downloading;
        downloading = (async () => {
          const manifest = await bridge.prepare(options ?? currentOptions.current, true);
          let zipWritten = false;
          try {
            if (!disk) throw new Error("EXPORT_NOT_PREPARED");
            await writeZip(disk, lifetime.signal);
            zipWritten = true;
            lifetime.signal.throwIfAborted();
            await disk.download("bundle.zip", `${manifest.session.id}-endurance.zip`);
            // Describe the ZIP the browser received, even while a manual export runs.
            if (!lifetime.signal.aborted) setZipReportError(manifest.reportError);
          } finally {
            if (disk && !lifetime.signal.aborted) {
              // Only disposal can retry a locked directory after the ZIP writer's abort.
              if (zipWritten) await removeTemporaryZip(disk, lifetime.signal);
              else await discardFailedDisk(disk);
            }
            bridge.unlock();
          }
        })();
        try { await downloading; } finally { downloading = null; }
      },
    };
    window.__tankwarsEnduranceBundle = bridge;
    bridgeRef.current = bridge;
    return () => {
      if (manualExport.current?.cancellable) manualExport.current.controller.abort();
      manualExport.current = null;
      if (window.__tankwarsEnduranceBundle === bridge) delete window.__tankwarsEnduranceBundle;
      void bridge.release().catch(e => console.error("[Endurance] Export cleanup failed", e));
    };
  }, []);
  useEffect(() => {
    if (!revision) return;
    let active = true;
    // One pending refresh; a new revision requests the latest confirmed boundary.
    void bridgeRef.current?.prepare().then(result => {
      if (active) setRefreshError(result.reportError ? { revision, message: result.reportError } : null);
    }).catch(e => {
      if (!active) return;
      setRefreshError({ revision, message: `rapport incomplet / report incomplete: ${String(e)}` });
      console.warn("[Endurance] Report refresh failed", e);
    });
    return () => { active = false; };
  }, [revision]);
  const cancel = () => {
    const attempt = manualExport.current;
    if (!attempt?.cancellable) return;
    attempt.cancellable = false;
    attempt.controller.abort();
    setPhase("cancelling");
  };
  const download = async () => {
    if (manualExport.current) return;
    const attempt = { controller: new AbortController(), cancellable: true };
    const { signal } = attempt.controller;
    manualExport.current = attempt;
    setError(null);
    setZipReportError(null);
    setProgress("");
    setPhase("preparing");
    let disk: BrowserDisk | undefined;
    let cleanupIncomplete = false;
    let result = "";
    let failure: string | null = null;
    const lockCancellation = () => {
      if (!attempt.cancellable) return;
      attempt.cancellable = false;
      if (manualExport.current === attempt) setPhase("finishing");
    };
    try {
      const options = exportOptions({ partSizeMiB, slowDecisionMs });
      disk = await BrowserDisk.create(`endurance-export-${randomUUID()}`, () => { cleanupIncomplete = true; }, lockCancellation, signal);
      signal.throwIfAborted();
      const snapshot = await currentSource.current();
      signal.throwIfAborted();
      const manifest = await buildBundle(snapshot, disk, options, signal, value => {
        if (!signal.aborted) setProgress(`${value.stage}: ${value.sequence}/${value.upper}`);
      });
      signal.throwIfAborted();
      setProgress("ZIP");
      await writeZip(disk, signal);
      signal.throwIfAborted();
      lockCancellation();
      await disk.download("bundle.zip", `${manifest.session.id}-endurance.zip`);
      result = manifest.reportError ?? (french ? "Export terminé" : "Export complete");
    } catch (cause) {
      // The in-flight operation has settled. Later clicks during cleanup cannot change its outcome.
      lockCancellation();
      if (signal.aborted) {
        result = french ? "Export annulé" : "Export cancelled";
      } else {
        failure = String(cause);
        console.error("[Endurance] Bundle export failed", cause);
      }
    }
    try { await disk?.dispose(); }
    catch (cleanup) {
      cleanupIncomplete = true;
      console.error("[Endurance] Export cleanup failed", cleanup);
    }
    if (manualExport.current !== attempt) return;
    const warning = cleanupIncomplete
      ? (french ? "Des ressources temporaires de l’export peuvent subsister." : "Temporary export resources may remain.")
      : null;
    setProgress(result);
    setError([failure, warning].filter(Boolean).join(" ") || null);
    manualExport.current = null;
    setPhase("idle");
  };
  const alert = exportAlert(french, error, zipReportError,
    !busy && refreshError?.revision === revision ? refreshError.message : null);
  return <div className="endurance-export">
    <label>{french ? "Taille des parties (Mio)" : "Part size (MiB)"}<input type="number" min="1" step="1" disabled={busy} value={partSizeMiB} onChange={e => setPartSize(e.target.valueAsNumber)} /></label>
    <label>{french ? "Décision lente (ms)" : "Slow decision (ms)"}<input type="number" min="1" step="1" disabled={busy} value={slowDecisionMs} onChange={e => setSlow(e.target.valueAsNumber)} /></label>
    <button type="button" disabled={busy} onClick={() => void download()}>{french ? "Exporter le rapport ZIP" : "Export ZIP report"}</button>
    {busy && <button type="button" disabled={phase !== "preparing"} onClick={cancel}>{french ? "Annuler l’export" : "Cancel export"}</button>}
    <p role="status">{phase === "cancelling" ? (french ? "Annulation en cours…" : "Cancelling…") : progress}</p>
    {alert && <p role="alert">{alert}</p>}
  </div>;
}
