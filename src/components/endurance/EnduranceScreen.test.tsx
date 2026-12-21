import reference from "../../../Scripts/endurance/scenarios/issue-361-rock-cliff.json";
// @vitest-environment jsdom
import { Blob as NodeBlob, Buffer } from "node:buffer";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EnduranceScreen } from "./EnduranceScreen";
import { EnduranceSession } from "../../game/endurance/session";
import { IndexedEnduranceStorage } from "../../game/endurance/storage";
import type { BundleManifest } from "../../game/endurance/bundle/format";
import type { JournalEntry } from "../../game/endurance/journal";
import { fixture } from "../../game/endurance/__tests__/helpers";
import fr from "../../locales/fr.json";
import en from "../../locales/en.json";

const language = vi.hoisted(() => ({ value: "fr" }));
const exports = vi.hoisted(() => ({
  manifests: [] as Array<{ journal: { complete: boolean }; session: { id: string; config: { seed?: number | null } } }>,
  disks: [] as Array<{ files: Map<string, Uint8Array> }>,
}));
vi.mock("../../game/endurance/bundle/browserDisk", async () => {
  const { MemoryDisk } = await import("../../game/endurance/__tests__/bundleMemory");
  const { readJson } = await import("../../game/endurance/bundle/io");
  return { BrowserDisk: { create: async () => {
    const disk = new MemoryDisk();
    exports.disks.push(disk);
    return Object.assign(disk, { dispose: async () => {}, download: async () => {
      exports.manifests.push(await readJson(disk, "manifest.json") as typeof exports.manifests[number]);
      blobs.push(new NodeBlob([disk.files.get("bundle.zip")!]));
    } });
  } } };
});
vi.mock("react-i18next", () => ({ useTranslation: () => ({ i18n: { language: language.value },
  t: (key: string, params?: Record<string, unknown>) => {
    const dict = (language.value === "fr" ? fr : en) as unknown as Record<string, string>;
    let text = dict[key] ?? key;
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        text = text.replace(new RegExp(`{{${k}}}`, "g"), String(v));
      }
    }
    return text;
  } }) }));
vi.mock("../GameCanvas", () => ({ GameCanvas: () => null }));
let blobs: NodeBlob[] = [];
beforeEach(() => {
  blobs = [];
  exports.manifests = [];
  exports.disks = [];
  vi.stubEnv("MODE", "endurance"); vi.stubGlobal("indexedDB", new IDBFactory()); vi.stubGlobal("IDBKeyRange", IDBKeyRange);
  vi.stubGlobal("Blob", NodeBlob);
  vi.stubGlobal("URL", { createObjectURL: (blob: NodeBlob) => { blobs.push(blob); return "blob:test"; }, revokeObjectURL: vi.fn() });
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
describe("JSONL and native exports through the interface (combat replaced by a fixture)", () => {
  it.each([7000, 14000, 28000, 29000])("preserves an exact %i ms duration entered in minutes", async durationMs => {
    language.value = "fr";
    render(<EnduranceScreen onExit={vi.fn()} />);
    const minutes = screen.getByLabelText(fr.endurance_minutes);
    // Match Driver.configure: fractional minutes are enabled for short runs.
    minutes.setAttribute("step", "any");
    fireEvent.change(minutes, { target: { value: String(durationMs / 60000) } });
    fireEvent.click(screen.getByRole("button", { name: fr.endurance_start }));
    const stop = await screen.findByRole("button", { name: fr.endurance_stop });
    fireEvent.click(stop);
    await waitFor(() => expect((screen.getByRole("button", { name: fr.btn_menu }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: /^JSON$/ }));
    await waitFor(() => expect(blobs).toHaveLength(1));
    expect(JSON.parse(await blobs[0].text())).toMatchObject({ session: { config: { maxDurationMs: durationMs, seed: null } } });
  });

  it("blocks a start with an out-of-range or fractional seed", () => {
    language.value = "fr";
    render(<EnduranceScreen onExit={vi.fn()} />);
    const seed = screen.getByRole<HTMLInputElement>("spinbutton", { name: fr.endurance_seed });
    for (const value of ["-1", "0.5", "4294967296"]) {
      fireEvent.change(seed, { target: { value } });
      expect(seed.checkValidity()).toBe(false);
      fireEvent.click(screen.getByRole("button", { name: fr.endurance_start }));
      expect(screen.queryByRole("button", { name: fr.endurance_stop })).toBeNull();
    }
    fireEvent.change(seed, { target: { value: "4294967295" } });
    expect(seed.checkValidity()).toBe(true);
  });

  it("rejects a file in the submitted seed field", () => {
    language.value = "fr";
    render(<EnduranceScreen onExit={vi.fn()} />);
    vi.spyOn(FormData.prototype, "get").mockReturnValueOnce(new File(["0"], "seed.txt"));
    fireEvent.click(screen.getByRole("button", { name: fr.endurance_start }));
    expect(screen.getByRole("alert").textContent).toContain("INVALID_ENDURANCE_CONFIG");
    expect(screen.queryByRole("button", { name: fr.endurance_stop })).toBeNull();
  });

  it.each([" ", "-0"])("preserves blank or canonical zero from seed %j in the native summary", async rawSeed => {
    language.value = "fr";
    render(<EnduranceScreen onExit={vi.fn()} />);
    const field = screen.getByRole("spinbutton", { name: fr.endurance_seed });
    expect(field.getAttribute("inputmode")).toBe("numeric");
    if (rawSeed === "-0") {
      fireEvent.change(field, { target: { value: rawSeed } });
    } else {
      // A number input sanitizes whitespace before FormData reads the value.
      vi.spyOn(FormData.prototype, "get").mockReturnValueOnce(rawSeed);
    }
    fireEvent.click(screen.getByRole("button", { name: fr.endurance_start }));
    const stop = await screen.findByRole("button", { name: fr.endurance_stop });
    fireEvent.click(stop);
    await waitFor(() => expect((screen.getByRole("button", { name: fr.btn_menu }) as HTMLButtonElement).disabled).toBe(false));
    const summary = await window.__tankwarsEnduranceBundle?.summary();
    expect(summary?.session.config.seed).toBe(rawSeed === "-0" ? 0 : null);
  });

  it.each(["fr", "en"])("exports a stopped journal and global shots archive through the %s interface", async locale => {
    language.value = locale;
    const dict = locale === "fr" ? fr : en;
    render(<EnduranceScreen onExit={vi.fn()} />);
    const initialSeed = locale === "fr" ? 0 : 4106073387;
    const field = screen.getByRole("spinbutton", { name: dict.endurance_seed, description: dict.endurance_seed_hint });
    fireEvent.change(field, { target: { value: String(initialSeed) } });
    fireEvent.click(screen.getByRole("button", { name: dict.endurance_start }));
    const stop = await screen.findByRole("button", { name: dict.endurance_stop });
    await waitFor(() => expect(window.__tankwarsEnduranceTest).toBeDefined());
    fireEvent.click(stop);
    await waitFor(() => expect((screen.getByRole("button", { name: dict.btn_menu }) as HTMLButtonElement).disabled).toBe(false));

    // Test JSONL export
    fireEvent.click(screen.getByRole("button", { name: /^JSONL$/ }));
    await waitFor(() => expect(blobs).toHaveLength(1));
    expect(exports.manifests.at(-1)?.journal.complete).toBe(true);
    expect(exports.manifests.at(-1)?.session.config.seed).toBe(initialSeed);
    expect(new Uint8Array(await blobs[0].arrayBuffer()).slice(0, 4)).toEqual(new Uint8Array([80, 75, 3, 4]));

    // Test Global Shots Export from DiagnosticPanel
    blobs = [];
    const exportShotsBtn = screen.getByRole("button", { name: dict.diagnostics_export });
    fireEvent.click(exportShotsBtn);
    await waitFor(() => expect(blobs).toHaveLength(1));
    expect(exports.manifests.at(-1)?.session.id).toBeDefined();
  });

  it.each(["fr", "en"])("exports recovered session shots and jsonl without filter confusion in %s", async locale => {
    language.value = locale;
    const dict = locale === "fr" ? fr : en;
    const storage = new IndexedEnduranceStorage(); const f = fixture();
    const run = new EnduranceSession(f.config, storage, undefined, "test-build");
    await run.start();
    await run.stop("manual");
    await run.close();

    render(<EnduranceScreen onExit={vi.fn()} />);

    // Recovered shots export button
    const shotsBtn = await screen.findByRole("button", { name: dict.diagnostics_export });
    blobs = [];
    fireEvent.click(shotsBtn);
    await waitFor(() => expect(blobs).toHaveLength(1));
    expect(exports.manifests.at(-1)?.session.id).toBe(run.session.id);

    // Recovered jsonl export button
    blobs = [];
    fireEvent.click(screen.getByRole("button", { name: /^JSONL$/ }));
    await waitFor(() => expect(blobs).toHaveLength(1));
    expect(exports.manifests.at(-1)?.journal.complete).toBe(true);

    storage.close();
  });

  it("marks recovered running checkpoints incomplete without mounting combat", async () => {
    language.value = "fr";
    const storage = new IndexedEnduranceStorage(); const f = fixture();
    await storage.save({ session: f.run.session, block: null });
    await storage.appendJournal([], { schemaVersion: 1, sessionId: f.run.session.id, emitted: 0, persisted: 0, complete: true, error: null });
    render(<EnduranceScreen onExit={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: /^JSONL$/ }));
    await waitFor(() => expect(blobs).toHaveLength(1));
    expect(exports.manifests.at(-1)?.journal.complete).toBe(false);
    expect(window.__tankwarsEnduranceTest).toBeUndefined(); storage.close();
  });

  it("configures freeWeapons and freeAdvisor coupling in endurance screen and persists session config", async () => {
    language.value = "fr";
    render(<EnduranceScreen onExit={vi.fn()} />);

    const weaponsBox = screen.getByRole("checkbox", { name: /^Mode armes gratuites$/i }) as HTMLInputElement;
    const advisorBox = screen.getByRole("checkbox", { name: /^Mode conseiller gratuit$/i }) as HTMLInputElement;
    expect(weaponsBox.checked).toBe(false);
    expect(advisorBox.checked).toBe(false);
    expect(advisorBox.disabled).toBe(false);

    // Checking freeWeapons locks freeAdvisor checked and disabled
    fireEvent.click(weaponsBox);
    expect(weaponsBox.checked).toBe(true);
    expect(advisorBox.checked).toBe(true);
    expect(advisorBox.disabled).toBe(true);

    // Unchecking freeWeapons restores previous preference (false), then enabling freeAdvisor alone works
    fireEvent.click(weaponsBox);
    expect(weaponsBox.checked).toBe(false);
    expect(advisorBox.disabled).toBe(false);
    expect(advisorBox.checked).toBe(false);

    fireEvent.click(advisorBox);
    expect(advisorBox.checked).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: fr.endurance_start }));
    const stop = await screen.findByRole("button", { name: fr.endurance_stop });
    await waitFor(() => expect(window.__tankwarsEnduranceTest).toBeDefined());

    const page = await window.__tankwarsEnduranceTest!.readJournalText(0, 10);
    const rows = page.text ? page.text.trim().split("\n").map(l => JSON.parse(l) as { event: { kind: string; metadata?: unknown } }) : [];
    const sessionStart = rows.find(e => e.event.kind === "session-start");
    expect(
      sessionStart?.event.kind === "session-start" &&
        (sessionStart.event.metadata as { config: { freeWeapons?: boolean; freeAdvisor?: boolean } }).config,
    ).toMatchObject({ freeWeapons: false, freeAdvisor: true });

    fireEvent.click(stop);
    await waitFor(() => expect((screen.getByRole("button", { name: fr.btn_menu }) as HTMLButtonElement).disabled).toBe(false));
  });
});

describe("final automatic report after a stop during an active block", () => {
  /** Decodes every confirmed journal part staged for the automatic report. */
  function stagedJournal(disk: { files: Map<string, Uint8Array> }) {
    return [...disk.files.keys()].filter(path => path.startsWith("journal/")).toSorted()
      .flatMap(path => new TextDecoder().decode(disk.files.get(path)).trim().split("\n"))
      .map(line => JSON.parse(line) as { sequence: number; event: { kind: string } });
  }

  async function stopDuringBlock() {
    language.value = "fr";
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    let releaseStop!: () => void;
    const held = new Promise<void>(resolve => { releaseStop = resolve; });
    let blockActive = false, stopSaveHeld = false;
    const save = IndexedEnduranceStorage.prototype.save;
    vi.spyOn(IndexedEnduranceStorage.prototype, "save").mockImplementation(async function (this: IndexedEnduranceStorage, checkpoint) {
      // Hold the interrupted block's checkpoint: the stop has already published its status.
      if (checkpoint.block?.status === "interrupted" && !stopSaveHeld) { stopSaveHeld = true; await held; }
      await save.call(this, checkpoint);
      if (checkpoint.block?.status === "running") blockActive = true;
    });
    render(<EnduranceScreen onExit={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: fr.endurance_start }));
    const stop = await screen.findByRole("button", { name: fr.endurance_stop });
    await waitFor(() => expect(blockActive).toBe(true));
    const prepare = vi.spyOn(window.__tankwarsEnduranceBundle!, "prepare");
    fireEvent.click(stop);
    await waitFor(() => expect(stopSaveHeld).toBe(true));
    // The stopped status and interrupted block already moved the revision to its last value.
    await waitFor(() => expect(prepare).toHaveBeenCalledTimes(1));
    let answered = false;
    void prepare.mock.results[0].value.then(() => { answered = true; }, () => { answered = true; });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(answered).toBe(false);
    await act(async () => { releaseStop(); });
    await waitFor(() => expect((screen.getByRole("button", { name: fr.btn_menu }) as HTMLButtonElement).disabled).toBe(false));
    const manifests = await Promise.all(prepare.mock.results.map(result => result.value as Promise<BundleManifest>));
    const report = manifests.at(-1)!;
    expect(report.session).toMatchObject({ status: "stopped", reason: "manual", interrupted: 1 });
    return { report, log };
  }

  it("includes the rejected stop batch exactly once in each JSONL and shots ZIP after automatic refresh", async () => {
    const append = IndexedEnduranceStorage.prototype.appendJournal;
    const rejected: JournalEntry[] = [];
    vi.spyOn(IndexedEnduranceStorage.prototype, "appendJournal").mockImplementation(async function (this: IndexedEnduranceStorage, entries, status) {
      if (entries.some(entry => entry.event.kind === "session-stop")) {
        rejected.push(...entries);
        throw new DOMException("final batch quota", "QuotaExceededError");
      }
      await append.call(this, entries, status);
    });
    const { report } = await stopDuringBlock();
    expect(report).toMatchObject({ complete: false, unconfirmed: true, journal: { complete: false, error: expect.stringContaining("quota") } });
    expect(rejected.at(-1)?.event.kind).toBe("session-stop");
    expect(report.journal.persisted + rejected.length).toBe(report.journal.emitted);
    for (const [i, name] of ["JSONL", fr.diagnostics_export].entries()) {
      fireEvent.click(screen.getByRole("button", { name }));
      await waitFor(() => expect(blobs).toHaveLength(i + 1));
      expect(exports.disks).toHaveLength(1);
      expect(exports.manifests[i].journal).toEqual(report.journal);
      // ZIP64 STORE contains each native JSONL line verbatim.
      const zip = Buffer.from(await blobs[i].arrayBuffer());
      for (const entry of rejected) {
        const bytes = Buffer.from(JSON.stringify(entry) + "\n");
        expect(zip.indexOf(bytes)).toBeGreaterThan(0);
        expect.soft(zip.lastIndexOf(bytes)).toBe(zip.indexOf(bytes));
      }
    }
  });

  it.each([false, true])("prepares it from the finalized journal, including session-stop (final status write fails: %s)", async failFinal => {
    if (failFinal) {
      const append = IndexedEnduranceStorage.prototype.appendJournal;
      vi.spyOn(IndexedEnduranceStorage.prototype, "appendJournal").mockImplementation(async function (this: IndexedEnduranceStorage, entries, status) {
        // Entries, session-stop included, are confirmed; only the final complete status fails.
        if (!entries.length && status.complete) throw new Error("final status quota");
        await append.call(this, entries, status);
      });
    }
    const { report, log } = await stopDuringBlock();
    expect(report.journal.persisted).toBe(report.journal.emitted);
    expect(exports.disks).toHaveLength(1);
    const journal = stagedJournal(exports.disks[0]);
    expect(journal.at(-1)).toMatchObject({ sequence: report.journal.persisted, event: { kind: "session-stop" } });
    if (failFinal) {
      // A real finalization failure stays visible in the final report and the interface.
      expect(report.journal).toMatchObject({ complete: false, error: "Error: final status quota" });
      expect(report).toMatchObject({ complete: false, session: { collection: "incomplete", storageError: "Journal: Error: final status quota" } });
      expect(screen.getAllByRole("alert").map(alert => alert.textContent)).toContain("Journal: Error: final status quota");
      expect(log).toHaveBeenCalledWith("[Endurance] Journal failed", expect.any(Error));
    } else {
      expect(report.journal).toMatchObject({ complete: true, error: null });
      expect(report).toMatchObject({ complete: true, reportComplete: true, reportError: null, session: { collection: "complete", storageError: null } });
      expect(log).not.toHaveBeenCalled();
    }
  });
});

// File.text is supplied explicitly because jsdom's File does not implement the browser API.
it.each(["fr", "en"])("imports, rejects replacement, removes and restores generated mode (%s)", async locale => {
  language.value = locale; const dict = locale === "fr" ? fr : en;
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(new Proxy({}, { get: () => () => undefined }) as CanvasRenderingContext2D);
  render(<EnduranceScreen onExit={vi.fn()} />);
  const count = screen.getByLabelText(dict.num_players) as HTMLSelectElement;
  const start = screen.getByRole("button", { name: dict.endurance_start }) as HTMLButtonElement;
  const upload = (text: string) => fireEvent.change(screen.getByTestId("endurance-scenario-input"), { target: { files: [{ text: async () => text }] } });
  expect(count.disabled).toBe(false);
  upload(JSON.stringify(reference));
  await screen.findByTestId("endurance-scenario-preview");
  expect(count.value).toBe("2"); expect(count.disabled).toBe(true);
  const profile = screen.getByLabelText(dict.endurance_profile.replace("{{number}}", "2")) as HTMLSelectElement;
  fireEvent.change(profile, { target: { value: "v4-smart" } }); expect(profile.value).toBe("v4-smart");
  upload('{"schemaVersion":');
  await waitFor(() => expect(screen.getByRole("alert").textContent).toContain(dict.endurance_scenario_invalid));
  expect(start.disabled).toBe(true); expect(screen.queryByTestId("endurance-scenario-preview")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: dict.endurance_scenario_remove }));
  expect(start.disabled).toBe(false); expect(count.disabled).toBe(false); expect(count.value).toBe("4");
  upload(JSON.stringify(reference)); await screen.findByTestId("endurance-scenario-preview");
  fireEvent.click(start); const stop = await screen.findByRole("button", { name: dict.endurance_stop }); fireEvent.click(stop);
  await waitFor(() => expect((screen.getByRole("button", { name: dict.btn_menu }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole("button", { name: /^JSON$/ })); await waitFor(() => expect(blobs).toHaveLength(1));
  const exported = JSON.parse(await blobs[0].text());
  expect(exported.session.config.scenario).toEqual(reference);
  expect(exported.session.config.players[1]).toMatchObject({ aiProfile: "v4-smart", tank: { position: { x: 695.675, y: 339 } } });
});
