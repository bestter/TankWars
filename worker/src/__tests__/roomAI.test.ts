import { afterEach, describe, expect, it, vi } from "vitest";
import { AIByProfileStrategy } from "../../../src/game/entities/ai/AIByProfileStrategy";
import type { AimMemory } from "../../../src/game/entities/ai/aimMemory";
import { flatTerrain, makeGameState, makeGustV4Weather, makePlayer, makeTank, makeRoundMap } from "../../../src/game/__tests__/helpers";
import type { GameState } from "../../../src/types/game";
import type { TerrainManager } from "../../../src/game/engine/Terrain";
import type { AIObserver } from "../../../src/game/observation";
import { initialRoomScene } from "../../../src/game/online/roomPhysics";
import type { Player } from "../../../src/types/player";
import { createSeededRNG, resetRNG, setRNG } from "../../../src/utils/random";
import { planRoomAITurn } from "../roomAI";

const terrain = initialRoomScene(makeRoundMap(), []).terrain;
const current = () => true;
function fixture(profile: Player["aiProfile"]) {
  const actor = makePlayer({ id: "actor", tank: makeTank("tank-a", 150, 300,
    { lastHitBy: "target", hitReaction: { wasDirectHit: true, fallDistance: 8 } }) });
  const target = makePlayer({ id: "target", tank: makeTank("tank-b", 640, 300) });
  const state = makeGameState(actor, target, profile);
  state.players[0].aiProfile = profile;
  state.roundNumber = 2;
  state.windForce = 7;
  state.localShotContext = { isFirstShotOfRound: true, playerCountAtMatchStart: 2 };
  return state;
}

afterEach(() => { resetRNG(); vi.restoreAllMocks(); });

async function compareWithObservedLocal(state: GameState, terrain: TerrainManager, seed: number, previous: AimMemory) {
  const localState = structuredClone(state);
  const localShooter = localState.players[localState.currentPlayerIndex];
  const rng = createSeededRNG(seed);
  const memories = new Map([[localShooter.id, { ...previous }]]);
  const local = new AIByProfileStrategy(current, { random: rng.next, memories });
  const observe = vi.fn<AIObserver>();
  local.onDecisionObserved = observe;
  const command = await local.executeTurn(localShooter.tank.id, localState, terrain);
  const room = await planRoomAITurn(state, terrain, seed, previous, current);
  expect(room).toEqual({ command, memory: memories.get(localShooter.id), reaction: localShooter.tank.hitReaction,
    rngState: rng.state(), fallback: false });
  expect(observe).toHaveBeenCalledOnce();
  return { room, trace: observe.mock.calls[0][0] };
}

describe("persistable room AI decisions", () => {
  it.each(["v1-random", "v2-heuristic", "v3-sniper", "v4-smart", undefined] as const)(
    "matches consecutive local decisions and private RNG state for %s", async (profile) => {
      const rng = createSeededRNG(420);
      setRNG(rng);
      const local = new AIByProfileStrategy();
      let selected: string | undefined;
      local.onTargetSelected = (_actor, target) => { selected = target; };
      let memory: AimMemory | undefined;
      for (const round of [2, 2, 3]) {
        const state = fixture(profile);
        state.roundNumber = round;
        state.localShotContext!.isFirstShotOfRound = !memory || memory.lastRoundNumber !== round;
        const localState = structuredClone(state);
        const seed = rng.state();
        const expected = await local.executeTurn("tank-a", localState, terrain);
        const after = rng.state();
        const shot = await planRoomAITurn(state, terrain, seed, memory, current);
        expect(shot).toMatchObject({ command: expected, fallback: false, rngState: after,
          reaction: localState.players[0].tank.hitReaction, memory: { currentTargetId: selected,
            lastRoundNumber: round, currentTargetAttempts: memory?.lastRoundNumber === round ? 2 : 1 } });
        expect(rng.state()).toBe(after);
        memory = shot?.memory;
      }
    });

  it.each([false, true])("resets OK's attempt on a revenge target change and matches its post-offset command (reaction: %s)", async reaction => {
    const state = fixture("v2-heuristic");
    const attacker = makePlayer({ id: "attacker", tank: makeTank("tank-c", 465, 300) });
    state.players.push(attacker);
    state.localShotContext = { isFirstShotOfRound: false, playerCountAtMatchStart: 3 };
    state.players[0].tank.lastHitBy = attacker.id;
    state.players[0].tank.hitReaction = reaction ? { wasDirectHit: true, fallDistance: 110 } : undefined;
    const previous = { currentTargetId: "target", currentTargetAttempts: 4, lastRoundNumber: 2 };
    const { room, trace } = await compareWithObservedLocal(state, terrain, 1, previous);
    expect(room?.memory).toEqual({ currentTargetId: attacker.id, currentTargetAttempts: 1, lastRoundNumber: 2 });
    expect(trace.diagnostics).toMatchObject({ targetReason: "revenge" });
    expect(trace.steps.find(step => step.kind === "gaffe")?.parameters.occurred).toBe(false);
    if (reaction) expect(trace.final).not.toEqual(trace.evaluated);
    else expect(trace.final).toEqual(trace.evaluated);
  });

  it("uses the same safe lateral SNIPER alternative when the initial missile would provoke survival", async () => {
    const shooter = makePlayer({ id: "s", isHuman: false, aiProfile: "v3-sniper", inventory: {},
      tank: makeTank("s", 100, 336, { health: 30 }) });
    const target = makePlayer({ id: "c", inventory: {}, tank: makeTank("c", 400, 336, { health: 60 }) });
    const state = makeGameState(shooter, target, "v3-sniper");
    state.turn = 5;
    state.roundNumber = 12;
    state.localShotContext = { isFirstShotOfRound: true, playerCountAtMatchStart: 2 };
    const { trace } = await compareWithObservedLocal(state, flatTerrain(800, 480), 420,
      { currentTargetId: target.id, currentTargetAttempts: 2, lastRoundNumber: 12 });
    expect(trace.diagnostics).toMatchObject({ lethalTransition: { analysis: { status: "risk", reason: "provoked-survival" },
      reason: "alternative-accepted", alternatives: expect.arrayContaining([expect.objectContaining({ accepted: true })]) } });
  });

  it("isolates concurrent room calculations and discards expired work", async () => {
    const seeds = [15, 913];
    const decide = (seed: number) => planRoomAITurn(fixture("v2-heuristic"), terrain, seed, undefined, current);
    const isolated = [await decide(seeds[0]), await decide(seeds[1])];
    expect(await Promise.all(seeds.map(decide))).toEqual(isolated);
    expect(await planRoomAITurn(fixture("v2-heuristic"), terrain, seeds[0], undefined, () => false)).toBeNull();
  });

  it.each(["error", "no-ammo"])("commits only the fallback draws after %s", async (reason) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(AIByProfileStrategy.prototype, "executeTurn").mockImplementation(async () => {
      if (reason === "error") throw new Error("unavailable");
      return { angle: 50, power: 49, weaponId: "NUKE" };
    });
    const rng = createSeededRNG(92);
    const dispatcher = new AIByProfileStrategy(current, { memories: new Map(), random: rng.next });
    const expected = { ...dispatcher.getResolutionFallback(), weaponId: "MISSILE" };
    const previous = { currentTargetId: "target", currentTargetAttempts: 7, lastRoundNumber: 1 };
    expect(await planRoomAITurn(fixture("v4-smart"), terrain, 92, previous, current)).toEqual({
      command: expected, rngState: rng.state(), fallback: true,
    });
    expect(previous.currentTargetAttempts).toBe(7);
  });

  it.each(["v2-heuristic", "v3-sniper", "v4-smart"] as const)(
    "plans %s with the active cycle gust-v4 weather matching the local strategy",
    async (profile) => {
      const state = fixture(profile);
      state.windForce = 0;
      state.weather = makeGustV4Weather({ baseSpeed: 32, gustSpeed: -165, referenceY: 300 });
      const { room } = await compareWithObservedLocal(state, terrain, 777, {
        currentTargetId: "target",
        currentTargetAttempts: 1,
        lastRoundNumber: 2,
      });
      expect(room?.fallback).toBe(false);
    },
  );
});
