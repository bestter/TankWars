import { describe, expect, it, vi } from "vitest";
import { makePlayer, makeRoundMap, makeTank } from "../../__tests__/helpers";
import { createSeededRNG, resetRNG, setRNG } from "../../../utils/random";
import { generateTerrain } from "../generateTerrain";
import { hasSafeRockBase, selectSpawnPositions } from "../spawnPlacement";
import { isRoundMap, prepareRound, spawnTerrain, hasValidSpawnRoster, MAX_ROUND_MAP_CANDIDATES } from "../prepareRound";
import type { AiProfile } from "../../../types/player";

function roster(count = 4, profile: AiProfile = "v1-random") {
  return Array.from({ length: count }, (_, i) => makePlayer({
    id: `p${i}`, isHuman: i === 0, aiProfile: i === 0 ? undefined : profile,
    tank: makeTank(`t${i}`, 120 + i * 120, 300, { health: 35, lastHitBy: "p1" }),
  }));
}


describe("complete bounded round preparation", () => {
  it("keeps paid reinforcement through a failed preparation and consumes it once on success", () => {
    const [buyer, survivor, destroyed, standard] = roster();
    for (const player of [buyer, survivor, destroyed, standard]) player.tank.maxShield = 40;
    buyer.reinforcedShieldPending = true;
    buyer.tank.isDead = true;
    buyer.tank.shield = 75;
    survivor.tank.shield = 75;
    destroyed.tank.shield = 75;
    destroyed.tank.isDead = true;
    standard.tank.shield = 25;
    const players = [buyer, survivor, destroyed, standard];
    const impossible = makeRoundMap();
    impossible.materials = impossible.materials.map((_, x) => x % 2 === 0 ? "ROCK" : "DIRT");
    expect(prepareRound(players, 800, 480, 2, () => 0.5, () => impossible).ok).toBe(false);
    expect(buyer.reinforcedShieldPending).toBe(true);
    const ready = prepareRound(players, 800, 480, 2, () => 0.5, () => makeRoundMap());
    if (!ready.ok) throw new Error(ready.reason);
    expect(ready.players.map(({ tank }) => [tank.shield, tank.maxShield])).toEqual([[160, 40], [75, 40], [40, 40], [40, 40]]);
    expect(ready.players[0]).not.toHaveProperty("reinforcedShieldPending");
    ready.players[0].tank.shield = 75;
    const next = prepareRound(ready.players, 800, 480, 3, () => 0.5, () => makeRoundMap());
    expect(next.ok && next.players[0].tank.shield).toBe(75);
  });
  it("preserves the extracted generator's values and draw order", () => {
    const rng = createSeededRNG(18);
    const next = vi.fn(() => rng.next());
    const generated = generateTerrain(800, 480, next);
    // Captured from the original generator at HEAD before extracting it.
    const expected = [395.54320652352953, 395.9045232420469, 395.77738569744804,
      409.399283088983, 338.9212844243617, 253.94883633601503];
    [0, 1, 2, 100, 400, 799].forEach((x, i) => expect(generated.heights[x]).toBeCloseTo(expected[i], 10));
    expect(next).toHaveBeenCalledTimes(33);
  });

  it.each(["v1-random", "v2-heuristic", "v3-sniper", "v4-smart"] as const)("seed 18: all counts with %s", (profile) => {
    for (const count of [2, 3, 4]) {
      const players = roster(count, profile);
      const before = structuredClone(players);
      const rng = createSeededRNG(18);
      const result = prepareRound(players, 800, 480, 1, () => rng.next());
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.reason);
      expect(hasValidSpawnRoster(result.map, result.players)).toBe(true);
      expect(players).toEqual(before);
      expect(result.players.map((p) => p.money)).toEqual(players.map((p) => p.money));
      expect(result.players.map((p) => p.inventory)).toEqual(players.map((p) => p.inventory));
      expect(result.players.every((p) => p.tank.health === p.tank.maxHealth && p.tank.lastHitBy === undefined)).toBe(true);
    }
  });

  it("constant 0.5: fallback restarts a bad partial placement and avoids the old mixed base at 104", () => {
    const map = makeRoundMap();
    map.materials.fill("ROCK", 100, 111);
    const terrain = spawnTerrain(800, map);
    const xs = selectSpawnPositions(roster(), terrain, () => 0.5);
    expect(xs).not.toBeNull();
    expect(xs?.every((x) => hasSafeRockBase(x, terrain))).toBe(true);
    expect([...xs!].sort((a, b) => a - b)).toEqual([123, 223, 323, 423]);
  });

  it("fallback includes the fractional leftmost admissible centers", () => {
    const map = { heights: new Array<number>(401).fill(300), materials: new Array<"DIRT">(401).fill("DIRT") };
    const xs = selectSpawnPositions(roster(3), spawnTerrain(401, map), () => 0.5);
    expect([...xs!].sort((a, b) => a - b)).toEqual([52.13, 152.13, 252.13]);
  });

  it.each(Array.from({ length: 256 }, (_, mask) => mask))(
    "matches an independent exhaustive search on fragmented map mask=%i", (mask) => {
      // Width 400 gives integer margins (52, 348). Material boundaries and the 100 px
      // separation are integers, so any feasible continuous packing has an integer packing.
      const widths = [15, 35, 25, 75, 20, 80, 60, 90];
      let feasible = 0;
      let impossible = 0;
      // Each map gets its own timeout while retaining all 256 maps and three roster sizes.
      const materials: Array<'ROCK' | 'DIRT'> = widths.flatMap((width, i) =>
        new Array<'ROCK' | 'DIRT'>(width).fill(mask & (1 << i) ? 'ROCK' : 'DIRT'),
      );
      const map = { heights: new Array<number>(400).fill(300), materials };
      // Oracle enumerates column intersections directly, without the production predicate or intervals.
      const candidates = Array.from({ length: 297 }, (_, i) => 52 + i).filter((x) => {
        const touched = materials.filter((_, column) =>
          Math.min(column + 1, x + 12) - Math.max(column, x - 12) > 0,
        );
        return touched.every((value) => value === 'ROCK') || touched.every((value) => value !== 'ROCK');
      });
      for (const count of [2, 3, 4]) {
        const cache = new Map<string, boolean>();
        const search = (start: number, remaining: number): boolean => {
          if (remaining === 0) return true;
          const key = `${start}:${remaining}`;
          const cached = cache.get(key);
          if (cached !== undefined) return cached;
          for (let i = start; i < candidates.length; i++) {
            let next = i + 1;
            while (next < candidates.length && candidates[next] - candidates[i] < 100) next++;
            if (search(next, remaining - 1)) {
              cache.set(key, true);
              return true;
            }
          }
          cache.set(key, false);
          return false;
        };
        const expected = search(0, count);
        if (expected) feasible++; else impossible++;
        const actual = selectSpawnPositions(roster(count), spawnTerrain(400, map), () => 0.5);
        expect(actual !== null, `mask=${mask}, count=${count}`).toBe(expected);
        if (actual) {
          const sorted = [...actual].sort((a, b) => a - b);
          expect(sorted.every((x) => candidates.includes(x))).toBe(true);
          expect(sorted.slice(1).every((x, i) => x - sorted[i] >= 100)).toBe(true);
        }
      }
      expect(feasible).toBeGreaterThan(0);
      expect(impossible).toBeGreaterThan(0);
    },
  );

  it("keeps the exact minimum distance when fractional addition rounds downward", () => {
    const map = { heights: new Array<number>(801).fill(300), materials: new Array<"DIRT">(801).fill("DIRT") };
    const xs = selectSpawnPositions(roster(4), spawnTerrain(801, map), () => 0.5)!;
    const sorted = [...xs].sort((a, b) => a - b);
    expect(sorted[0]).toBe(801 * 0.13);
    expect(sorted.slice(1).every((x, i) => x - sorted[i] >= 100)).toBe(true);
  });

  it("discards an impossible candidate, applies no partial reset and succeeds on the next", () => {
    const players = roster();
    const before = structuredClone(players);
    const impossible = makeRoundMap();
    impossible.materials = impossible.materials.map((_, x) => x % 2 === 0 ? "ROCK" : "DIRT");
    const generate = vi.fn().mockReturnValueOnce(impossible).mockReturnValue(makeRoundMap());
    const result = prepareRound(players, 800, 480, 3, () => 0.5, generate);
    expect(result.ok).toBe(true);
    expect(generate).toHaveBeenCalledTimes(2);
    expect(players).toEqual(before);
  });

  it("stops at 16 total candidates and preserves every input on failure", () => {
    const players = roster();
    const before = structuredClone(players);
    const impossible = makeRoundMap();
    impossible.materials = impossible.materials.map((_, x) => x % 2 === 0 ? "ROCK" : "DIRT");
    const generate = vi.fn().mockReturnValue(impossible);
    expect(prepareRound(players, 800, 480, 1, () => 0.5, generate)).toEqual({ ok: false, reason: "ROUND_PREPARATION_FAILED" });
    expect(generate).toHaveBeenCalledTimes(MAX_ROUND_MAP_CANDIDATES);
    expect(players).toEqual(before);
  });

  it("records gust-v4 weather from each initial surface and keeps legacy local maps valid only for local mode", () => {
    const rng = createSeededRNG(18);
    const round = (number: number) => {
      const result = prepareRound(roster(), 800, 480, number, () => rng.next());
      if (!result.ok) throw new Error(result.reason);
      return result.map;
    };
    const first = round(1);
    const second = round(2);
    expect(first.wind).toBe(0);
    expect(first.weather?.model).toBe("gust-v4");
    expect(first.weather?.referenceY).toBe(Math.max(...first.heights));
    expect(second.weather?.referenceY).toBe(Math.max(...second.heights));
    expect(first.weather).not.toEqual(second.weather);
    expect(isRoundMap(first, true)).toBe(true);
    expect(isRoundMap(first)).toBe(true);
    const legacyScalar = { ...first, wind: 18, weather: undefined };
    expect(isRoundMap(legacyScalar)).toBe(false);
    expect(isRoundMap(legacyScalar, true)).toBe(true);
    const legacyHistorical = {
      ...first,
      wind: 0,
      weather: { model: "apex-gust-v3" as const, baseSpeed: 20, gustSpeed: 30, referenceY: first.weather!.referenceY },
    };
    expect(isRoundMap(legacyHistorical)).toBe(false);
    expect(isRoundMap(legacyHistorical, true)).toBe(true);
  });

  it("is deterministic with a private RNG", () => {
    const run = () => { const rng = createSeededRNG(18); return prepareRound(roster(), 800, 480, 2, () => rng.next()); };
    const first = run();
    setRNG({ next: () => { throw new Error("Global RNG used"); } });
    try { expect(run()).toEqual(first); } finally { resetRNG(); }
  });

  it("applies human SOFT preference and prepares gust-v4 weather", () => {
    const map = makeRoundMap(1, 200);
    map.materials.fill("SOFT", 300, 501);
    map.heights.fill(420, 300, 501);
    const players = [
      makePlayer({ id: "p1", isHuman: true, tank: makeTank("t1", 120, 200) }),
      makePlayer({ id: "p2", isHuman: true, tank: makeTank("t2", 600, 200) }),
    ];
    // Draw sequence: shuffle (0.5 -> [0, 1]), then for player 0 sample SOFT (0.5 -> x=400, rejected by 0.1)
    // followed by DIRT (0.1 -> x=163.2, accepted without RNG draw); for player 1 sample DIRT (0.9 -> x=636.8).
    let drawIndex = 0;
    const rng = () => {
      const n = drawIndex++;
      if (n === 0) return 0.5;
      if (n === 1) return 0.5; // x=400 (SOFT)
      if (n === 2) return 0.1; // reject SOFT (< 0.25)
      if (n <= 201) return 0.1; // player 0 DIRT at 163.2
      return 0.9; // player 1 DIRT at 636.8
    };
    const result = prepareRound(players, 800, 480, 1, rng, () => map);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.reason);
    expect(result.map.wind).toBe(0);
    expect(result.map.weather?.model).toBe("gust-v4");
    expect(result.map.weather?.referenceY).toBe(420);
    expect(isRoundMap(result.map)).toBe(true);
    expect(result.players[0].tank.position.x).toBeCloseTo(163.2, 6);
    expect(result.players[1].tank.position.x).toBeCloseTo(636.8, 6);
    expect(result.players.every((p) => result.map.materials[Math.floor(p.tank.position.x)] === "DIRT")).toBe(true);
    expect(hasValidSpawnRoster(result.map, result.players)).toBe(true);
  });

  it("uses deterministic fallback when all SOFT samples for humans are rejected", () => {
    const map = makeRoundMap(1, 300);
    map.materials.fill("SOFT");
    const players = [
      makePlayer({ id: "p1", isHuman: true, tank: makeTank("t1", 120, 300) }),
      makePlayer({ id: "p2", isHuman: true, tank: makeTank("t2", 600, 300) }),
    ];
    // n=0 (shuffle -> [0, 1]); then odd draws = x (0.8 -> 577.6), even draws = SOFT rejection (0.1 < 0.25).
    // Without SOFT rejection, sampling places the two players at [577.6, 163.2] without hitting fallback.
    let drawIndex = 0;
    const rng = () => {
      const n = drawIndex++;
      if (n === 0) return 0.5;
      return n % 2 === 1 ? 0.8 : 0.1;
    };
    const result = prepareRound(players, 800, 480, 1, rng, () => map);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.reason);
    expect(result.map.wind).toBe(0);
    expect(result.map.weather?.model).toBe("gust-v4");
    expect(isRoundMap(result.map)).toBe(true);
    expect(result.players.map((p) => p.tank.position.x)).toEqual([104, 204]);
    expect(hasValidSpawnRoster(result.map, result.players)).toBe(true);
  });

  it("requires gust-v4 (wind=0) for online maps while keeping scalar wind and historical weather valid locally", () => {
    const onlineValid = makeRoundMap(1, 300);
    expect(isRoundMap(onlineValid)).toBe(true);
    expect(isRoundMap(onlineValid, true)).toBe(true);

    const scalarOnly = { ...makeRoundMap(1, 300), wind: 25, weather: undefined };
    expect(isRoundMap(scalarOnly)).toBe(false);
    expect(isRoundMap(scalarOnly, true)).toBe(true);

    const apexV3 = {
      ...makeRoundMap(1, 300),
      wind: 0,
      weather: { model: "apex-gust-v3" as const, baseSpeed: 20, gustSpeed: -60, referenceY: 300 },
    };
    expect(isRoundMap(apexV3)).toBe(false);
    expect(isRoundMap(apexV3, true)).toBe(true);

    const quadraticV1 = {
      ...makeRoundMap(1, 300),
      wind: 0,
      weather: { model: "quadratic-v1" as const, baseSpeed: 20, gustSpeed: 40, referenceY: 300 },
    };
    expect(isRoundMap(quadraticV1)).toBe(false);
    expect(isRoundMap(quadraticV1, true)).toBe(true);

    const nonZeroWindWithGust = { ...makeRoundMap(1, 300), wind: 5 };
    expect(isRoundMap(nonZeroWindWithGust)).toBe(false);
  });
});
