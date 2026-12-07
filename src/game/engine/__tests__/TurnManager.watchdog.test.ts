import { afterEach, describe, expect, it, vi } from "vitest";
import { GameEngine } from "../GameEngine";
import { TurnManager } from "../TurnManager";
import { TankManager } from "../../entities/TankManager";
import type { TerrainManager } from "../Terrain";
import type { AIEngine } from "../../entities/ai/AIEngine";
import { AIHeuristicStrategy } from "../../entities/ai/AIHeuristicStrategy";
import * as localPlanner from "../../entities/ai/localMaterialPlanner";
import type { CombatObserver } from "../../endurance/types";
import type { WeaponId } from "../../../types/weapon";
import { makePlayer, makeTank, flatTerrain } from "../../__tests__/helpers";
import * as random from "../../../utils/random";

const DT = 1 / 120;

function step(update: (dt: number) => void, seconds: number): void {
  const count = Math.round(seconds * 120);
  for (let i = 0; i < count; i++) update(DT);
}

describe("watchdogs de tir IA (#358)", () => {
  const engines: GameEngine[] = [];

  afterEach(() => {
    for (const engine of engines) engine.stop();
    engines.length = 0;
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function silence(): void {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(random, "secureRandom").mockReturnValue(0.5);
    vi.stubGlobal("window", {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
  }

  it("ne relance ni ne passe au joueur suivant tant qu'un projectile est actif", async () => {
    vi.useFakeTimers();
    silence();
    const self = makePlayer({
      id: "s",
      isHuman: false,
      inventory: { DRILLER: 5, MISSILE: 99 },
      tank: makeTank("s", 100, 336, { currentWeapon: "DRILLER" }),
    });
    const target = makePlayer({ id: "c", isHuman: true, tank: makeTank("c", 600, 336) });
    const tanks = new TankManager();
    tanks.setPlayers([self, target]);
    const fallback = vi.fn(() => ({ angle: 45, power: 50 }));
    const fire = vi.fn();
    const ai: AIEngine = {
      executeTurn: vi.fn().mockResolvedValue({ angle: 70, power: 90, weaponId: "DRILLER" }),
      getResolutionFallback: fallback,
    };
    const turns = new TurnManager(tanks, {} as TerrainManager, fire, ai);
    turns.connectToPhysics({ hasActiveProjectiles: () => true } as never);

    turns.startFirstTurn();
    await vi.advanceTimersByTimeAsync(1600);

    expect(fire).toHaveBeenCalledTimes(1);
    expect(self.inventory.DRILLER).toBe(4);
    step((dt) => turns.update(dt), 12.2);
    expect(ai.executeTurn).toHaveBeenCalledTimes(1);
    expect(fire).toHaveBeenCalledTimes(1);
    expect(fallback).not.toHaveBeenCalled();
    expect(self.inventory.DRILLER).toBe(4);
    expect(self.tank.currentWeapon).toBe("DRILLER");
    expect(turns.getCurrentPlayer()?.id).toBe("s");
  });

  it("émet un seul repli, ignore la décision tardive et récupère l'absence de résolution", async () => {
    vi.useFakeTimers();
    silence();
    const self = makePlayer({
      id: "s",
      isHuman: false,
      inventory: { DRILLER: 5, MISSILE: 99 },
      tank: makeTank("s", 100, 336, { currentWeapon: "DRILLER" }),
    });
    const target = makePlayer({ id: "c", isHuman: true, tank: makeTank("c", 600, 336) });
    const tanks = new TankManager();
    tanks.setPlayers([self, target]);
    let resolveDecision: ((decision: { angle: number; power: number; weaponId: "MISSILE" }) => void) | undefined;
    const fallback = vi.fn(() => ({ angle: 45, power: 50 }));
    const fire = vi.fn();
    const turns = new TurnManager(tanks, {} as TerrainManager, fire, {
      executeTurn: vi.fn().mockReturnValue(new Promise((resolve) => {
        resolveDecision = resolve;
      })),
      getResolutionFallback: fallback,
    });

    turns.startFirstTurn();
    step((dt) => turns.update(dt), 10.05);
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(fire).toHaveBeenCalledTimes(1);
    expect(self.inventory.DRILLER).toBe(4);
    expect(turns.getCurrentPlayer()?.id).toBe("s");

    resolveDecision?.({ angle: 10, power: 10, weaponId: "MISSILE" });
    await vi.advanceTimersByTimeAsync(2000);
    step((dt) => turns.update(dt), 2.3);

    expect(fallback).toHaveBeenCalledTimes(1);
    expect(fire).toHaveBeenCalledTimes(1);
    expect(self.inventory.DRILLER).toBe(4);
    expect(self.tank.currentWeapon).toBe("DRILLER");
    expect(turns.getCurrentPlayer()?.id).toBe("c");
  });

  it("laisse la décision armée et n'émet pas de repli si l'observateur refuse le dépassement", () => {
    silence();
    const self = makePlayer({
      id: "s",
      isHuman: false,
      inventory: { DRILLER: 5, MISSILE: 99 },
      tank: makeTank("s", 100, 336, { currentWeapon: "DRILLER", power: 55 }),
    });
    const target = makePlayer({ id: "c", isHuman: true, tank: makeTank("c", 600, 336) });
    const tanks = new TankManager();
    tanks.setPlayers([self, target]);
    const fallback = vi.fn(() => ({ angle: 45, power: 50 }));
    const fire = vi.fn();
    let allowDecisionTimeout = false;
    let refusals = 0;
    const observer: CombatObserver = {
      emit: (event) => {
        if (event.kind === "recovery" && event.reason === "decision-timeout") {
          refusals += 1;
          return allowDecisionTimeout;
        }
        return true;
      },
    };
    const turns = new TurnManager(tanks, {} as TerrainManager, fire, {
      executeTurn: vi.fn().mockReturnValue(new Promise(() => {})),
      getResolutionFallback: fallback,
    });
    turns.combatObserver = observer;

    turns.startFirstTurn();
    step((dt) => turns.update(dt), 10.2);
    step((dt) => turns.update(dt), 0.5);

    expect(refusals).toBeGreaterThan(1);
    expect(fallback).not.toHaveBeenCalled();
    expect(fire).not.toHaveBeenCalled();
    expect(self.inventory.DRILLER).toBe(5);
    expect(self.tank.power).toBe(55);
    expect(self.tank.currentWeapon).toBe("DRILLER");
    expect(turns.getCurrentPlayer()?.id).toBe("s");
    expect(Reflect.get(turns, "isResolutionSafetyArmed")).toBe(true);
    expect(Reflect.get(turns, "resolutionPlayer")).toBe(self);

    allowDecisionTimeout = true;
    turns.update(DT);
    step((dt) => turns.update(dt), 0.5);

    expect(fallback).toHaveBeenCalledTimes(1);
    expect(fire).toHaveBeenCalledTimes(1);
    expect(self.inventory.DRILLER).toBe(4);
    expect(Reflect.get(turns, "isResolutionSafetyArmed")).toBe(false);
    expect(turns.getCurrentPlayer()?.id).toBe("s");
  });

  it("conserve le stock et le registre quand le moteur refuse le repli", async () => {
    vi.useFakeTimers();
    silence();
    const engine = new GameEngine(800, 480, { headless: true });
    engines.push(engine);
    const self = makePlayer({
      id: "s",
      isHuman: false,
      inventory: { DRILLER: 5, MISSILE: 99 },
      tank: makeTank("s", 100, 336, { currentWeapon: "DRILLER" }),
    });
    const target = makePlayer({ id: "c", isHuman: true, tank: makeTank("c", 600, 336) });
    const tanks = new TankManager();
    tanks.setPlayers([self, target]);
    expect(engine.fireProjectile(self.tank.position, {
      angle: 45, power: 40, weaponId: "MISSILE",
    }, self.id)).toBe(true);
    const shotId = (Reflect.get(engine, "activeShotLedger") as { shotId: number }).shotId;
    const fallback = vi.fn(() => ({ angle: 45, power: 50 }));
    const turns = new TurnManager(
      tanks,
      engine.getTerrain(),
      (from, command, ownerId) => engine.fireProjectile(from, command, ownerId ?? self.id),
      {
        executeTurn: vi.fn().mockReturnValue(new Promise(() => {})),
        getResolutionFallback: fallback,
      },
    );

    turns.startFirstTurn();
    step((dt) => turns.update(dt), 12.2);

    expect(fallback).toHaveBeenCalledTimes(1);
    expect(engine.fireProjectile(self.tank.position, {
      angle: 80, power: 80, weaponId: "DRILLER",
    }, self.id)).toBe(false);
    expect(self.inventory.DRILLER).toBe(5);
    expect(self.tank.currentWeapon).toBe("DRILLER");
    expect((Reflect.get(engine, "activeShotLedger") as { shotId: number }).shotId).toBe(shotId);
    expect(engine.getActiveProjectiles()).toHaveLength(1);
  });

  it("ne réarme pas un tir abandonné par la pause ou un callback tardif", async () => {
    vi.useFakeTimers();
    silence();
    const self = makePlayer({
      id: "s",
      isHuman: false,
      inventory: { DRILLER: 5, MISSILE: 99 },
      tank: makeTank("s", 100, 336, { currentWeapon: "DRILLER" }),
    });
    const target = makePlayer({ id: "c", isHuman: true, tank: makeTank("c", 600, 336) });
    const tanks = new TankManager();
    tanks.setPlayers([self, target]);
    let resolveDecision: ((decision: { angle: number; power: number; weaponId: "DRILLER" }) => void) | undefined;
    const fire = vi.fn();
    const turns = new TurnManager(tanks, {} as TerrainManager, fire, {
      executeTurn: vi.fn().mockReturnValue(new Promise((resolve) => {
        resolveDecision = resolve;
      })),
      getResolutionFallback: vi.fn(() => ({ angle: 45, power: 50 })),
    });

    turns.startFirstTurn();
    turns.pauseForInterRound();
    resolveDecision?.({ angle: 70, power: 90, weaponId: "DRILLER" });
    await vi.advanceTimersByTimeAsync(2000);
    turns.resumeForCombat();
    step((dt) => turns.update(dt), 15);

    expect(fire).not.toHaveBeenCalled();
    expect(self.inventory.DRILLER).toBe(5);
    expect(turns.getCurrentPlayer()?.id).toBe("s");
  });

  it("laisse le tour humain en place pendant un vol de plus de 12 s", () => {
    silence();
    const human = makePlayer({ id: "h", isHuman: true, tank: makeTank("h", 100, 336) });
    const other = makePlayer({ id: "o", isHuman: true, tank: makeTank("o", 600, 336) });
    const tanks = new TankManager();
    tanks.setPlayers([human, other]);
    const fire = vi.fn();
    const turns = new TurnManager(tanks, {} as TerrainManager, fire);
    turns.connectToPhysics({ hasActiveProjectiles: () => true } as never);
    turns.startFirstTurn();

    expect(turns.tryFire()).toBe(true);
    step((dt) => turns.update(dt), 12.2);

    expect(fire).toHaveBeenCalledTimes(1);
    expect(turns.getCurrentPlayer()?.id).toBe("h");
    expect(turns.getCurrentTurnInfo()?.isInputLocked).toBe(true);
  });

  it("conserve la résolution locale si le signal de stabilisation arrive pendant le vol", () => {
    silence();
    const engine = new GameEngine(800, 480, { headless: true });
    engines.push(engine);
    engine.setPlayers([
      makePlayer({ id: "a", tank: makeTank("a", 120, 300) }),
      makePlayer({ id: "b", tank: makeTank("b", 680, 300) }),
    ]);
    const turns = engine.getTurnManager();
    const physics = engine.getPhysicsEngine();
    const resolved = vi.fn();
    engine.onShotResolved = resolved;

    expect(turns.tryFire()).toBe(true);
    expect(physics.hasActiveProjectiles()).toBe(true);
    physics.onAllProjectilesSettled?.();
    turns.update(DT);
    expect(resolved).not.toHaveBeenCalled();
    expect(turns.getCurrentTurnInfo()).toMatchObject({ turn: 1, isInputLocked: true });

    physics.clear(false); // The pending settlement request must survive without another notification.
    turns.update(DT);
    turns.update(DT);
    expect(resolved).toHaveBeenCalledOnce();
    expect(turns.getCurrentTurnInfo()).toMatchObject({ turn: 2, isInputLocked: false });
  });

  it("joue une vraie GRENADE plus de 12 s sans second tir ni passage prématuré", async () => {
    vi.useFakeTimers();
    silence();
    const engine = new GameEngine(800, 480, { headless: true, gravity: 5, windForce: 0 });
    engines.push(engine);
    const fallback = vi.fn(() => ({ angle: 45, power: 50 }));
    const launch = vi.spyOn(engine.getPhysicsEngine(), "launchProjectile");
    const resolutions: number[] = [];
    engine.onShotResolved = (preview) => resolutions.push(preview.shotId);
    engine.setAIEngine({
      executeTurn: vi.fn().mockResolvedValue({ angle: 90, power: 90, weaponId: "GRENADE" }),
      getResolutionFallback: fallback,
    });
    engine.setPlayers([
      makePlayer({
        id: "s",
        isHuman: false,
        inventory: { GRENADE: 5, MISSILE: 99 },
        tank: makeTank("s", 120, 300, { currentWeapon: "GRENADE" }),
      }),
      makePlayer({
        id: "c",
        isHuman: true,
        tank: makeTank("c", 680, 300),
      }),
    ]);
    await vi.advanceTimersByTimeAsync(1600);

    const update = (dt: number): void => {
      (Reflect.get(engine, "update") as (this: GameEngine, stepDt: number) => void).call(engine, dt);
    };
    const shooter = engine.getTankManager().getPlayerById("s");
    expect(launch).toHaveBeenCalledTimes(1);
    expect(shooter?.inventory.GRENADE).toBe(4);
    expect(engine.getPhysicsEngine().hasActiveProjectiles()).toBe(true);

    step(update, 12.2);
    expect(engine.getPhysicsEngine().hasActiveProjectiles()).toBe(true);
    expect(engine.getTurnManager().getCurrentPlayer()?.id).toBe("s");
    expect(launch).toHaveBeenCalledTimes(1);
    expect(fallback).not.toHaveBeenCalled();
    expect(resolutions).toHaveLength(0);
    expect(shooter?.inventory.GRENADE).toBe(4);

    const shell = engine.getActiveProjectiles()[0];
    shell.x = 400;
    shell.y = engine.getTerrain().getHeightAt(400) - 6;
    shell.vx = 0;
    shell.vy = 30;
    shell.bounceCount = 4;
    step(update, 2);

    expect(engine.getPhysicsEngine().hasActiveProjectiles()).toBe(false);
    expect(resolutions).toHaveLength(1);
    expect(launch).toHaveBeenCalledTimes(1);
    expect(fallback).not.toHaveBeenCalled();
    expect(shooter?.inventory.GRENADE).toBe(4);
    step(update, 3);
    expect(resolutions).toHaveLength(1);
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it.each(["NUKE", "THERMONUCLEAR"] as const)(
    "replie une ancienne arme %s équipée sur MISSILE si le délai expire avant tout choix établi (#429)",
    async (equippedNuclear) => {
      vi.useFakeTimers();
      silence();
      const self = makePlayer({
        id: "s",
        isHuman: false,
        inventory: { [equippedNuclear]: 1, MISSILE: 99 },
        tank: makeTank("s", 100, 336, { currentWeapon: equippedNuclear }),
      });
      const target = makePlayer({ id: "c", isHuman: true, tank: makeTank("c", 600, 336) });
      const tanks = new TankManager();
      tanks.setPlayers([self, target]);
      let resolveLate: ((decision: { angle: number; power: number; weaponId: WeaponId }) => void) | undefined;
      const fire = vi.fn();
      const fallback = vi.fn(() => ({ angle: 45, power: 50 }));
      const rngSpy = vi.spyOn(random, "secureRandom");
      const turns = new TurnManager(tanks, {} as TerrainManager, fire, {
        executeTurn: vi.fn().mockImplementation(() => new Promise((resolve) => {
          resolveLate = resolve;
        })),
        getResolutionFallback: fallback,
      });

      turns.startFirstTurn();
      rngSpy.mockClear();
      step((dt) => turns.update(dt), 10.05);

      expect(fallback).toHaveBeenCalledTimes(1);
      expect(rngSpy).not.toHaveBeenCalled();
      expect(fire).toHaveBeenCalledTimes(1);
      expect(fire.mock.calls[0][1]).toMatchObject({ weaponId: "MISSILE" });
      expect(self.inventory[equippedNuclear]).toBe(1);
      expect(self.tank.currentWeapon).toBe("MISSILE");

      // Réponse tardive ignorée sans tir supplémentaire ni consommation
      resolveLate?.({ angle: 25, power: 80, weaponId: equippedNuclear });
      await vi.advanceTimersByTimeAsync(2000);
      expect(fire).toHaveBeenCalledTimes(1);
      expect(self.inventory[equippedNuclear]).toBe(1);
    },
  );

  it("conserve l'arme nucléaire établie par SIMPLE même identique à l'arme équipée, puis replie sur MISSILE au tour suivant si rien n'est établi (#429)", async () => {
    vi.useFakeTimers();
    silence();
    const self = makePlayer({
      id: "s",
      isHuman: false,
      aiProfile: "v1-random",
      inventory: { NUKE: 2, MISSILE: 99 },
      tank: makeTank("s", 100, 336, { currentWeapon: "NUKE" }),
    });
    const other = makePlayer({ id: "c", isHuman: true, tank: makeTank("c", 600, 336) });
    const tanks = new TankManager();
    tanks.setPlayers([self, other]);
    let resolveTurn1: ((decision: { angle: number; power: number; weaponId: WeaponId }) => void) | undefined;
    let resolveTurn2: ((decision: { angle: number; power: number; weaponId: WeaponId }) => void) | undefined;
    const fire = vi.fn();
    const executeTurn = vi.fn<NonNullable<AIEngine["executeTurn"]>>()
      .mockImplementationOnce((_tankId, _gs, _tm, _isCurrent, onWeaponSelected) => {
        onWeaponSelected?.("NUKE");
        return new Promise((resolve) => { resolveTurn1 = resolve; });
      })
      .mockImplementationOnce(() => new Promise((resolve) => { resolveTurn2 = resolve; }));
    const turns = new TurnManager(tanks, {} as TerrainManager, fire, {
      executeTurn,
      getResolutionFallback: () => ({ angle: 45, power: 50 }),
    });

    // Tour 1 : SIMPLE a établi NUKE pendant l'attente du solveur -> le timeout tire NUKE et débite 1 unité
    turns.startFirstTurn();
    step((dt) => turns.update(dt), 10.05);
    expect(fire).toHaveBeenCalledTimes(1);
    expect(fire.mock.calls[0][1]).toMatchObject({ weaponId: "NUKE" });
    expect(self.inventory.NUKE).toBe(1);
    expect(self.tank.currentWeapon).toBe("NUKE");

    // La réponse tardive du tour 1 ne déclenche pas de second tir
    resolveTurn1?.({ angle: 10, power: 10, weaponId: "MISSILE" });
    await vi.advanceTimersByTimeAsync(2000);
    expect(fire).toHaveBeenCalledTimes(1);

    // Fin de résolution -> tour humain -> tir humain -> retour à self (tour suivant)
    step((dt) => turns.update(dt), 2.3);
    expect(turns.getCurrentPlayer()?.id).toBe("c");
    expect(turns.tryFire()).toBe(true);
    Reflect.set(turns, "awaitingTankStabilization", true);
    turns.update(DT);
    expect(turns.getCurrentPlayer()?.id).toBe("s");

    // Tour suivant : currentWeapon est toujours NUKE mais aucun nouveau choix n'est établi -> MISSILE
    step((dt) => turns.update(dt), 10.05);
    expect(fire).toHaveBeenCalledTimes(3);
    expect(fire.mock.calls[2][1]).toMatchObject({ weaponId: "MISSILE" });
    expect(self.inventory.NUKE).toBe(1);
    expect(self.tank.currentWeapon).toBe("MISSILE");

    resolveTurn2?.({ angle: 15, power: 25, weaponId: "NUKE" });
    await vi.advanceTimersByTimeAsync(2000);
    expect(fire).toHaveBeenCalledTimes(3);
    expect(self.inventory.NUKE).toBe(1);
  });

  it("utilise l'arme finale du planificateur d'OK (THERMONUCLEAR ou substitution) au timeout et refuse d'utiliser un jet amont seul (#429)", async () => {
    vi.useFakeTimers();
    silence();
    const self = makePlayer({
      id: "s",
      isHuman: false,
      aiProfile: "v2-heuristic",
      inventory: { NUKE: 1, THERMONUCLEAR: 1, DRILLER: 1, MISSILE: 99 },
      tank: makeTank("s", 100, 336, { currentWeapon: "GRENADE" }),
    });
    const target = makePlayer({ id: "c", isHuman: true, tank: makeTank("c", 600, 336, { health: 80 }) });
    const tanks = new TankManager();
    tanks.setPlayers([self, target]);

    // 1. Vérifier qu'AIHeuristicStrategy n'établit son choix qu'après chooseLocalMaterialShot (substitution NUKE -> DRILLER)
    vi.spyOn(random, "secureRandom").mockReturnValueOnce(0.1).mockReturnValue(0.99);
    vi.spyOn(localPlanner, "chooseLocalMaterialShot").mockReturnValue({
      weaponId: "DRILLER",
      point: { x: 600, y: 330, kind: "tank" },
      variant: "full",
      rawCommand: { angle: 45, power: 50 },
      command: { angle: 45, power: 50 },
      certified: true,
      reason: "useful",
    });
    const reportedWeapons: WeaponId[] = [];
    const heuristic = new AIHeuristicStrategy();
    const okCommand = await heuristic.executeTurn(
      "s",
      {
        phase: "COMBAT",
        players: [self, target],
        currentPlayerIndex: 0,
        turn: 1,
        windForce: 0,
        gravity: 260,
        roundNumber: 1,
      },
      flatTerrain(800, 480),
      () => true,
      (weaponId) => reportedWeapons.push(weaponId),
    );
    expect(okCommand.weaponId).toBe("DRILLER");
    expect(reportedWeapons).toEqual(["DRILLER"]);

    // 2. Dans TurnManager : le choix THERMONUCLEAR établi pendant la décision déclenche THERMONUCLEAR au timeout,
    //    et un refus du moteur préserve exactement l'inventaire.
    self.tank.currentWeapon = "MISSILE";
    const engine = new GameEngine(800, 480, { headless: true });
    engines.push(engine);
    const tanksEngine = new TankManager();
    tanksEngine.setPlayers([self, target]);
    const fireSpy = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    const turns = new TurnManager(
      tanksEngine,
      engine.getTerrain(),
      fireSpy,
      {
        executeTurn: vi.fn().mockImplementation((_t, _g, _tm, _ic, onWeaponSelected) => {
          onWeaponSelected?.("THERMONUCLEAR");
          return new Promise(() => {});
        }),
        getResolutionFallback: () => ({ angle: 45, power: 50 }),
      },
    );

    // Refus du moteur : aucune consommation malgré le choix établi
    turns.startFirstTurn();
    step((dt) => turns.update(dt), 10.05);
    expect(fireSpy).toHaveBeenCalledTimes(1);
    expect(fireSpy.mock.calls[0][1]).toMatchObject({ weaponId: "THERMONUCLEAR" });
    expect(self.inventory.THERMONUCLEAR).toBe(1);

    // Acceptation sur un nouveau tour avec THERMONUCLEAR établie : débite exactement 1 unité
    self.tank.currentWeapon = "MISSILE";
    const turnsAccepted = new TurnManager(
      tanksEngine,
      engine.getTerrain(),
      fireSpy,
      {
        executeTurn: vi.fn().mockImplementation((_t, _g, _tm, _ic, onWeaponSelected) => {
          onWeaponSelected?.("THERMONUCLEAR");
          return new Promise(() => {});
        }),
        getResolutionFallback: () => ({ angle: 45, power: 50 }),
      },
    );
    turnsAccepted.startFirstTurn();
    step((dt) => turnsAccepted.update(dt), 10.05);
    expect(fireSpy).toHaveBeenCalledTimes(2);
    expect(fireSpy.mock.calls[1][1]).toMatchObject({ weaponId: "THERMONUCLEAR" });
    expect(self.inventory.THERMONUCLEAR).toBe(0);
    expect(self.tank.currentWeapon).toBe("MISSILE");
  });

  it("laisse le filet et le choix établi intacts lorsque l'observateur refuse decision-timeout puis les applique à l'autorisation (#429)", () => {
    silence();
    const self = makePlayer({
      id: "s",
      isHuman: false,
      inventory: { THERMONUCLEAR: 1, MISSILE: 99 },
      tank: makeTank("s", 100, 336, { currentWeapon: "MISSILE", power: 55 }),
    });
    const target = makePlayer({ id: "c", isHuman: true, tank: makeTank("c", 600, 336) });
    const tanks = new TankManager();
    tanks.setPlayers([self, target]);
    const fire = vi.fn();
    let allowDecisionTimeout = false;
    const turns = new TurnManager(tanks, {} as TerrainManager, fire, {
      executeTurn: vi.fn().mockImplementation((_t, _g, _tm, _ic, onWeaponSelected) => {
        onWeaponSelected?.("THERMONUCLEAR");
        return new Promise(() => {});
      }),
      getResolutionFallback: () => ({ angle: 45, power: 50 }),
    });
    turns.combatObserver = {
      emit: (event) => {
        if (event.kind === "recovery" && event.reason === "decision-timeout") {
          return allowDecisionTimeout;
        }
        return true;
      },
    };

    turns.startFirstTurn();
    step((dt) => turns.update(dt), 10.2);
    expect(fire).not.toHaveBeenCalled();
    expect(self.inventory.THERMONUCLEAR).toBe(1);

    allowDecisionTimeout = true;
    turns.update(DT);
    expect(fire).toHaveBeenCalledTimes(1);
    expect(fire.mock.calls[0][1]).toMatchObject({ weaponId: "THERMONUCLEAR" });
    expect(self.inventory.THERMONUCLEAR).toBe(0);
    expect(self.tank.currentWeapon).toBe("MISSILE");
  });
});
