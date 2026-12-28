import { describe, it, expect, vi } from "vitest";
import { spawnAcceptsMaterial, TERRAIN_MATERIAL } from "../../../types/terrain";

describe("spawnAcceptsMaterial", () => {
  it("always accepts non-penalized materials without drawing RNG", () => {
    const rng = vi.fn(() => 0);
    expect(spawnAcceptsMaterial(TERRAIN_MATERIAL.DIRT, true, rng)).toBe(true);
    expect(spawnAcceptsMaterial(TERRAIN_MATERIAL.DIRT, false, rng)).toBe(true);
    expect(spawnAcceptsMaterial(TERRAIN_MATERIAL.ROCK, true, rng)).toBe(true);
    expect(spawnAcceptsMaterial(TERRAIN_MATERIAL.SOFT, false, rng)).toBe(true);
    expect(rng).not.toHaveBeenCalled();
  });

  it("rejects 25% of SOFT samples for humans in every mode", () => {
    const zeroRng = vi.fn(() => 0);
    expect(spawnAcceptsMaterial(TERRAIN_MATERIAL.SOFT, true, zeroRng)).toBe(false);
    expect(zeroRng).toHaveBeenCalledTimes(1);

    const belowThreshold = vi.fn(() => 0.24);
    expect(spawnAcceptsMaterial(TERRAIN_MATERIAL.SOFT, true, belowThreshold)).toBe(false);
    expect(belowThreshold).toHaveBeenCalledTimes(1);

    const atThreshold = vi.fn(() => 0.25);
    expect(spawnAcceptsMaterial(TERRAIN_MATERIAL.SOFT, true, atThreshold)).toBe(true);
    expect(atThreshold).toHaveBeenCalledTimes(1);
  });

  it("rejects 25% of ROCK samples for AI in every mode", () => {
    const zeroRng = vi.fn(() => 0);
    expect(spawnAcceptsMaterial(TERRAIN_MATERIAL.ROCK, false, zeroRng)).toBe(false);
    expect(zeroRng).toHaveBeenCalledTimes(1);

    const belowThreshold = vi.fn(() => 0.24);
    expect(spawnAcceptsMaterial(TERRAIN_MATERIAL.ROCK, false, belowThreshold)).toBe(false);
    expect(belowThreshold).toHaveBeenCalledTimes(1);

    const atThreshold = vi.fn(() => 0.25);
    expect(spawnAcceptsMaterial(TERRAIN_MATERIAL.ROCK, false, atThreshold)).toBe(true);
    expect(atThreshold).toHaveBeenCalledTimes(1);
  });
});
