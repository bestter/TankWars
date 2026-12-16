import { describe, expect, it } from "vitest";
import {
  findFreePlayerName,
  getPlayerNameIssue,
  getTooLongNamePlayerIds,
  getUniqueAiName,
  hasUniquePlayerNames,
  isReservedPlayerName,
  normalizePlayerName,
  PLAYER_NAME_MAX_LENGTH,
  truncatePlayerName,
  withNameSuffix,
} from "../playerNames";

// Shared by the local menu, the online lobby and the Worker (#491).
describe("player names", () => {
  it("validates after trim with a strict 16-character limit and no silent truncation", () => {
    expect(PLAYER_NAME_MAX_LENGTH).toBe(16);
    expect(getPlayerNameIssue("   ")).toBe("EMPTY");
    expect(getPlayerNameIssue("")).toBe("EMPTY");
    expect(getPlayerNameIssue(` ${"X".repeat(16)} `)).toBeNull();
    expect(getPlayerNameIssue("X".repeat(17))).toBe("TOO_LONG");
  });

  it("rejects isolated UTF-16 surrogates but accepts complete pairs", () => {
    for (const name of ["A\ud83d", "\ude00B", "A\ud83dB", "😀\ude00", `${"X".repeat(17)}\ud83d`]) {
      expect(getPlayerNameIssue(name)).toBe("MALFORMED");
      expect(isReservedPlayerName(name)).toBe(false);
    }
    expect(isReservedPlayerName("😀".repeat(8))).toBe(true);
    expect(getPlayerNameIssue("😀".repeat(9))).toBe("TOO_LONG");
  });

  it("lists the names longer than the limit once trimmed, never the empty ones", () => {
    const named = (id: string, name: string) => ({ id, name, isHuman: true });
    expect(getTooLongNamePlayerIds([
      named("sixteen", `  ${"X".repeat(16)}`),
      named("seventeen", "X".repeat(17)),
      named("empty", "   "),
      named("emoji", "🎯".repeat(9)),
    ])).toEqual(["seventeen", "emoji"]);
  });

  it("accepts only trimmed, valid names as reserved names", () => {
    expect(isReservedPlayerName("Élise B")).toBe(true);
    for (const value of [" Élise", "Élise ", "", "X".repeat(17), 42, null, undefined]) {
      expect(isReservedPlayerName(value)).toBe(false);
    }
  });

  it("compares names case-insensitively, keeping accents and inner spaces", () => {
    expect(normalizePlayerName("  ÉLISE  B ")).toBe("élise  b");
    expect(hasUniquePlayerNames(["Alice", "Élise", "Élise B"])).toBe(true);
    expect(hasUniquePlayerNames(["Alice", " alice "])).toBe(false);
    expect(hasUniquePlayerNames(["Élise", "élise"])).toBe(false);
  });

  it("truncates the base so a suffixed suggestion fits in 16 characters", () => {
    expect(withNameSuffix("Alice", 0)).toBe("Alice");
    expect(withNameSuffix("Alice", 2)).toBe("Alice-2");
    expect(withNameSuffix("Bartholomew Smith", 1)).toBe("Bartholomew Sm-1");
    expect(withNameSuffix("ABCDEFGHIJKLMNOP", 12)).toBe("ABCDEFGHIJKLM-12");
    // The cut never leaves a trailing space or half a surrogate pair.
    expect(withNameSuffix("Bartholomew  S x", 1)).toBe("Bartholomew  S-1");
    expect(withNameSuffix("Bartholomew S x", 1)).toBe("Bartholomew S-1");
    expect(truncatePlayerName(`${"a".repeat(15)}😀`)).toBe("a".repeat(15));
  });

  it("skips taken suffixes from the requested start", () => {
    expect(findFreePlayerName("Alice", ["alice", "ALICE-1", "Alice-3"])).toBe("Alice-2");
    expect(findFreePlayerName("Alice", ["Alice"], 1)).toBe("Alice-1");
    expect(findFreePlayerName("Alice", ["Alice-1"], 1)).toBe("Alice-2");
    expect(findFreePlayerName("Bartholomew Smith", ["Bartholomew Smit", "Bartholomew Sm-1"])).toBe("Bartholomew Sm-2");
  });

  it("counts other AIs of the same profile even when renamed", () => {
    const configs = [
      { id: "host", name: "Host", isHuman: true },
      { id: "a", name: "Robo", isHuman: false, aiProfile: "v3-sniper" as const },
      { id: "b", name: "Sniper-1", isHuman: false, aiProfile: "v1-random" as const },
    ];
    expect(getUniqueAiName("Sniper", "v3-sniper", configs, -1)).toBe("Sniper-2");
    expect(getUniqueAiName("Simple", "v1-random", configs, -1)).toBe("Simple-1");
  });
});
