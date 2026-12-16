// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { NamedPlayerConfig } from "../playerNameUi";
import { usePlayerNameValidation } from "../usePlayerNameValidation";

const player = (id: string, name: string): NamedPlayerConfig => ({
  id,
  name,
  isHuman: true,
});

describe("usePlayerNameValidation", () => {
  it("marks the edited player as invalid and every other triple duplicate as a source", () => {
    const configs = [
      player("p1", "Patate"),
      player("p2", "PATATE"),
      player("p3", " patate "),
    ];
    const { result } = renderHook(() => usePlayerNameValidation(configs));
    let namesAreUnique = true;

    act(() => {
      result.current.focusName("p3");
      namesAreUnique = result.current.validateNames(
        result.current.pendingPlayerId(),
      );
    });

    expect(namesAreUnique).toBe(false);
    expect([...result.current.visibleErrorIds]).toEqual(["p3"]);
    expect([...result.current.conflictSourceIds]).toEqual(["p1", "p2"]);
    expect(result.current.pendingPlayerId()).toBeUndefined();
  });

  it("clears a stale error while editing and remains clear after correction", () => {
    const p1 = player("p1", "Patate");
    const p2 = player("p2", "PATATE");
    const { result, rerender } = renderHook(
      ({ configs }: { configs: readonly NamedPlayerConfig[] }) =>
        usePlayerNameValidation(configs),
      { initialProps: { configs: [p1, p2] } },
    );

    act(() => {
      result.current.validateNames("p2");
    });
    expect([...result.current.visibleErrorIds]).toEqual(["p2"]);

    act(() => {
      result.current.beginNameEdit(p2);
    });
    expect(result.current.visibleErrorIds.size).toBe(0);
    expect(result.current.pendingPlayerId()).toBe("p2");

    rerender({ configs: [p1, { ...p2, name: "Carotte" }] });
    let namesAreUnique = false;
    act(() => {
      namesAreUnique = result.current.validateNames("p2");
    });

    expect(namesAreUnique).toBe(true);
    expect(result.current.visibleErrorIds.size).toBe(0);
    expect(result.current.conflictSourceIds.size).toBe(0);
  });

  it("clears visible errors when player count is reduced and the removed player had the error", () => {
    const p1 = player("p1", "Patate");
    const p2 = player("p2", "Carotte");
    const p3 = player("p3", "Salade");
    const p4 = player("p4", "Patate");

    const { result, rerender } = renderHook(
      ({ configs }: { configs: readonly NamedPlayerConfig[] }) =>
        usePlayerNameValidation(configs),
      { initialProps: { configs: [p1, p2, p3, p4] } },
    );

    act(() => {
      result.current.validateNames("p4");
    });
    expect([...result.current.visibleErrorIds]).toEqual(["p4"]);
    expect([...result.current.conflictSourceIds]).toEqual(["p1"]);

    // Reduce to 2 players: [p1, p2]
    rerender({ configs: [p1, p2] });
    expect(result.current.visibleErrorIds.size).toBe(0);
    expect(result.current.conflictSourceIds.size).toBe(0);
  });

  it("marks empty names as invalid and populates emptyNameErrorIds", () => {
    const p1 = player("p1", "Patate");
    const p2 = player("p2", "   ");
    const { result } = renderHook(() => usePlayerNameValidation([p1, p2]));

    let isValid = true;
    act(() => {
      isValid = result.current.validateNames("p2");
    });

    expect(isValid).toBe(false);
    expect([...result.current.visibleErrorIds]).toEqual(["p2"]);
    expect([...result.current.emptyNameErrorIds]).toEqual(["p2"]);
    expect(result.current.conflictSourceIds.size).toBe(0);
  });

  it("marks names too long once trimmed as invalid, apart from empty names, when asked to", () => {
    const sixteen = player("p1", "  ABCDEFGHIJKLMNOP ");
    const seventeen = player("p2", "ABCDEFGHIJKLMNOPQ");
    const empty = player("p3", "");
    const { result } = renderHook(() =>
      usePlayerNameValidation([sixteen, seventeen, empty], { validateOnlineNames: true }));

    let isValid = true;
    act(() => {
      isValid = result.current.validateNames("p2");
    });

    // Leaving the too long field shows only its error.
    expect(isValid).toBe(false);
    expect([...result.current.visibleErrorIds]).toEqual(["p2"]);
    expect([...result.current.tooLongNameErrorIds]).toEqual(["p2"]);
    expect(result.current.emptyNameErrorIds.size).toBe(0);

    act(() => {
      isValid = result.current.validateNames();
    });

    // On submit, every invalid field shows its own kind of error; 16 letters after trim() are valid.
    expect(isValid).toBe(false);
    expect([...result.current.visibleErrorIds].sort()).toEqual(["p2", "p3"]);
    expect([...result.current.tooLongNameErrorIds]).toEqual(["p2"]);
    expect([...result.current.emptyNameErrorIds]).toEqual(["p3"]);
  });

  it("reveals every empty or too long name on request, still preferring a field for a duplicate", () => {
    const configs = [
      player("p1", "Patate"),
      player("p2", ""),
      player("p3", "ABCDEFGHIJKLMNOPQ"),
      player("p4", "PATATE"),
    ];
    const { result } = renderHook(() => usePlayerNameValidation(configs, { validateOnlineNames: true }));

    let isValid = true;
    act(() => {
      // Without the option, a preferred field hides the other fields' untouched errors.
      isValid = result.current.validateNames("p1");
    });
    expect(isValid).toBe(false);
    expect([...result.current.visibleErrorIds]).toEqual(["p1"]);

    act(() => {
      isValid = result.current.validateNames("p1", undefined, { revealAllInvalid: true });
    });
    expect(isValid).toBe(false);
    expect([...result.current.visibleErrorIds].sort()).toEqual(["p1", "p2", "p3"]);
    expect([...result.current.conflictSourceIds]).toEqual(["p4"]);
  });

  it.each(["ABCDEFGHIJKLMNOPQ", "A\ud83d"])("keeps the other field's own error when editing %j", (name) => {
    const first = player("p1", name);
    const second = player("p2", name);
    const { result, rerender } = renderHook(({ configs }) =>
      usePlayerNameValidation(configs, { validateOnlineNames: true }), { initialProps: { configs: [first, second] } });

    act(() => { result.current.validateNames(); });
    expect([...result.current.visibleErrorIds].sort()).toEqual(["p1", "p2"]);

    act(() => { result.current.beginNameEdit(first); });
    rerender({ configs: [{ ...first, name: "Alice" }, second] });
    expect([...result.current.visibleErrorIds]).toEqual(["p2"]);
    expect(result.current.conflictSourceIds.size).toBe(0);
  });

  it("revalidates without a preferred field and without revealing untouched errors on request", () => {
    const configs = [player("p1", "Patate"), player("p2", ""), player("p3", "PATATE")];
    const { result } = renderHook(() => usePlayerNameValidation(configs));

    let isValid = true;
    act(() => {
      isValid = result.current.validateNames(undefined, undefined, { revealAllInvalid: false });
    });
    // The duplicate still gets one error, on the group's last field; the empty name stays quiet.
    expect(isValid).toBe(false);
    expect([...result.current.visibleErrorIds]).toEqual(["p3"]);
    expect(result.current.emptyNameErrorIds.size).toBe(0);
  });

  it("leaves the length alone by default, as the local menu still cuts its input", () => {
    const seventeen = player("p1", "ABCDEFGHIJKLMNOPQ");
    const { result } = renderHook(() => usePlayerNameValidation([seventeen, player("p2", "Patate")]));

    let isValid = false;
    act(() => {
      isValid = result.current.validateNames();
    });

    expect(isValid).toBe(true);
    expect(result.current.visibleErrorIds.size).toBe(0);
    expect(result.current.tooLongNameErrorIds.size).toBe(0);
  });

  it("supports immediate validation with overrideConfigs before state re-renders", () => {
    const p1 = player("p1", "Sniper");
    const p2 = player("p2", "Simple");
    const { result } = renderHook(() => usePlayerNameValidation([p1, p2]));

    const nextConfigs: NamedPlayerConfig[] = [p1, { ...p2, name: "Sniper" }];
    let isValid = true;
    act(() => {
      isValid = result.current.validateNames("p2", nextConfigs);
    });

    expect(isValid).toBe(false);
  });
});

