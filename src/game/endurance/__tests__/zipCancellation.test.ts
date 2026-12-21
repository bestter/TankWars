import { describe, expect, it, vi } from "vitest";
import { cancellableDisk, one, type BundleDisk } from "../bundle/io";
import { writeZip } from "../bundle/zip";
import { MemoryDisk, PagedDisk } from "./bundleMemory";

const local = 0x04034b50, data = 0, descriptor = 0x08074b50, central = 0x02014b50, end = 0x06064b50;

async function stageFiles(disk: MemoryDisk, count: number) {
  for (let i = 0; i < count; i++) await disk.write(`${i}.bin`, one(new Uint8Array(4)));
}

function observeZip(disk: MemoryDisk, onWritten?: (signature: number) => void) {
  const blocks: number[] = [];
  vi.spyOn(disk, "write").mockImplementation((path, chunks) => {
    async function* observed() {
      for await (const chunk of chunks) {
        const signature = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength).getUint32(0, true);
        blocks.push(signature);
        yield chunk;
        // The consumer has written this block and is about to request the next one.
        onWritten?.(signature);
      }
    }
    return MemoryDisk.prototype.write.call(disk, path, observed());
  });
  return blocks;
}

describe("ZIP64 cancellation", () => {
  it.each(["read", "write", "size", "remove"] as const)("combines cancellation signals for disk %s", async operation => {
    const outer = new AbortController(), inner = new AbortController(), reason = new Error("inner operation cancelled");
    const target: BundleDisk = new MemoryDisk();
    const method = vi.spyOn(target, operation);
    const disk = cancellableDisk(target, outer.signal);
    const invoke = (signal: AbortSignal) => {
      if (operation === "write") return disk.write("one.bin", one(new Uint8Array([1])), signal);
      if (operation === "read") return disk.read("one.bin", undefined, undefined, signal)[Symbol.asyncIterator]().next();
      return disk[operation]("one.bin", signal);
    };
    inner.abort(reason);
    await expect(invoke(inner.signal)).rejects.toBe(reason);
    expect(method).not.toHaveBeenCalled();
    const live = new AbortController();
    await target.write("one.bin", one(new Uint8Array([1])));
    await invoke(live.signal);
    const active = method.mock.lastCall?.at(-1);
    expect(active).toBeInstanceOf(AbortSignal);
    expect(active).not.toBe(live.signal);
    outer.abort(reason);
    expect(active).toMatchObject({ aborted: true, reason });
  });
  it("produces the same ZIP bytes on retry with a fresh signal", async () => {
    const disk = new MemoryDisk(), reference = new MemoryDisk(), controller = new AbortController();
    await stageFiles(disk, 2);
    await stageFiles(reference, 2);
    vi.spyOn(disk, "size").mockImplementationOnce(async path => {
      controller.abort();
      return MemoryDisk.prototype.size.call(disk, path);
    });
    await expect(writeZip(disk, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(disk.files.has("bundle.zip")).toBe(false);
    await writeZip(disk, new AbortController().signal);
    await writeZip(reference);
    expect(disk.files.get("bundle.zip")).toEqual(reference.files.get("bundle.zip"));
  });

  it.each([
    { stage: "size()", stop: "size", expected: [], reads: 0 },
    { stage: "local header", stop: local, expected: [local], reads: 0 },
    { stage: "last data block", stop: data, expected: [local, data], reads: 1 },
    { stage: "end of file", stop: "eof", expected: [local, data], reads: 2 },
    { stage: "descriptor", stop: descriptor, expected: [local, data, descriptor], reads: 2 },
    { stage: "ZIP64 end", stop: end, expected: [local, data, descriptor, central, end], reads: 2 },
  ])("stops at $stage without reading or writing another block", async ({ stop, expected, reads }) => {
    const disk = new MemoryDisk(), controller = new AbortController();
    await stageFiles(disk, 1);
    const source = disk.read("0.bin"), advance = source.next.bind(source);
    const next = vi.spyOn(source, "next").mockImplementation(async () => {
      const result = await advance();
      if (stop === "eof" && result.done) controller.abort();
      return result;
    });
    const read = vi.spyOn(disk, "read").mockReturnValue(source);
    const scan = vi.spyOn(disk, "scan");
    if (stop === "size") vi.spyOn(disk, "size").mockImplementation(async path => {
      const size = await MemoryDisk.prototype.size.call(disk, path);
      controller.abort();
      return size;
    });
    const blocks = observeZip(disk, signature => { if (signature === stop) controller.abort(); });
    await expect(writeZip(disk, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(blocks).toEqual(expected);
    expect(read).toHaveBeenCalledTimes(reads ? 1 : 0);
    expect(next).toHaveBeenCalledTimes(reads);
    expect(scan).toHaveBeenCalledTimes(stop === end ? 2 : 1);
    expect(disk.tables.get("zip-central-1")?.size ?? 0).toBe(stop === end ? 1 : 0);
    expect(disk.files.has("bundle.zip")).toBe(false);
  });

  it.each(["last put", "empty file page"])("stops scanning files when cancelled during the %s", async stage => {
    const disk = new PagedDisk(), controller = new AbortController();
    await stageFiles(disk, PagedDisk.pageSize);
    const blocks = observeZip(disk), scan = vi.spyOn(disk, "scan");
    disk.onRequest = after => { if (stage === "empty file page" && after !== undefined) controller.abort(); };
    if (stage === "last put") vi.spyOn(disk, "put").mockImplementation(async (table, key, value) => {
      await MemoryDisk.prototype.put.call(disk, table, key, value);
      if (table === "zip-central-1" && disk.rowsYielded === PagedDisk.pageSize) controller.abort();
    });
    await expect(writeZip(disk, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(disk.requests).toHaveLength(stage === "last put" ? 1 : 2);
    expect(scan.mock.calls.map(([table]) => table)).toEqual(["files"]);
    expect(blocks).toHaveLength(PagedDisk.pageSize * 3);
    expect(blocks.at(-1)).toBe(descriptor);
    expect(disk.files.has("bundle.zip")).toBe(false);
  });

  it.each(["last central record", "empty final page"])("omits the ZIP64 end when cancelled at the %s", async stage => {
    const disk = new PagedDisk(), controller = new AbortController();
    await stageFiles(disk, PagedDisk.pageSize);
    disk.pagedTable = "zip-central-1";
    disk.onRequest = after => { if (stage === "empty final page" && after !== undefined) controller.abort(); };
    const blocks = observeZip(disk, signature => {
      if (stage === "last central record" && signature === central && disk.rowsYielded === PagedDisk.pageSize) controller.abort();
    });
    await expect(writeZip(disk, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(disk.requests).toHaveLength(stage === "last central record" ? 1 : 2);
    expect(blocks.filter(signature => signature === central)).toHaveLength(PagedDisk.pageSize);
    expect(blocks).not.toContain(end);
    expect(disk.files.has("bundle.zip")).toBe(false);
  });
});
