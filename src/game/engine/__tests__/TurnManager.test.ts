import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { TurnManager } from '../TurnManager';
import type { TankManager } from '../../entities/TankManager';
import type { TerrainManager } from '../Terrain';
import type { AIEngine } from '../../entities/ai/AIEngine';
import { makePlayer } from '../../__tests__/helpers';

describe('TurnManager', () => {
  let turnManager: TurnManager;
  let mockTankManager: Partial<TankManager>;
  let mockTerrainManager: Partial<TerrainManager>;
  const mockFireCallback = vi.fn();
  let mockAiEngine: Partial<AIEngine>;

  beforeEach(() => {
    mockTankManager = {
      getPlayers: vi.fn().mockReturnValue([]),
      anyTankIsFalling: vi.fn().mockReturnValue(false),
    };
    mockTerrainManager = {};
    mockFireCallback.mockReset();
    mockAiEngine = {};

    turnManager = new TurnManager(
      mockTankManager as TankManager,
      mockTerrainManager as TerrainManager,
      mockFireCallback,
      mockAiEngine as AIEngine
    );
  });

  it('automates a human special turn and preserves its lock across every ordinary release path', () => {
    vi.stubGlobal('window', { addEventListener: vi.fn(), removeEventListener: vi.fn() });
    const a = makePlayer({ id: 'a', isHuman: true });
    const b = makePlayer({ id: 'b', isHuman: true });
    mockTankManager.getPlayers = vi.fn(() => [a, b]);
    const ai = vi.fn(); turnManager.setAIEngine({ executeTurn: ai });
    const special = vi.fn((player) => player.id === 'a');
    turnManager.onSpecialTurn = special;
    turnManager.startFirstTurn();
    expect(special).toHaveBeenCalledTimes(1);
    turnManager.setLocalPlayerId('a');
    turnManager.syncTurn(1);
    turnManager.unlockAfterCatchUp();
    turnManager.rejectPendingFireIntent();
    turnManager.resumeForCombat();
    turnManager.nextTurn();
    turnManager.update(20);
    expect(turnManager.getCurrentPlayer()?.id).toBe('a');
    expect(turnManager.getCurrentTurnInfo()?.isInputLocked).toBe(true);
    expect(turnManager.tryFire()).toBe(false);
    expect(mockFireCallback).not.toHaveBeenCalled();
    expect(ai).not.toHaveBeenCalled();
    turnManager.completeSpecialTurn(false);
    expect(turnManager.getCurrentPlayer()?.id).toBe('b');
    turnManager.removeInputListeners(); vi.unstubAllGlobals();
  });

  it.each(['CATCH_UP', 'ACTIVE_RECOVERY'] as const)('replays the last GRENADE as a projectile without changing the post-consumption weapon (%s)', (mode) => {
    const a = makePlayer({ id: 'a', inventory: { GRENADE: 0 }, isHuman: true });
    mockTankManager.getPlayers = vi.fn(() => [a]);
    turnManager.executeRemoteFire({ angle: 45, power: 60, weaponId: 'GRENADE' }, {
      fromSlot: 0, mode, identity: { shotId: 12, isFirstShotOfRound: false, physicsSeed: 123 },
    });
    expect(a.inventory.GRENADE).toBe(0);
    expect(a.tank.currentWeapon).toBe('MISSILE');
    expect(mockFireCallback).toHaveBeenCalledWith(a.tank.position, { angle: 45, power: 60, weaponId: 'GRENADE' }, 'a', expect.objectContaining({ physicsSeed: 123 }));
  });

  describe('AI GameState snapshot', () => {
    it('passes currentRoundNumber to the AI GameState snapshot', async () => {
      const onlyAi = makePlayer({
        id: 'ai-1',
        isHuman: false,
        aiProfile: 'v1-random',
      });
      mockTankManager.getPlayers = vi.fn().mockReturnValue([onlyAi]);
      const executeTurn = vi.fn().mockResolvedValue({ angle: 50, power: 60 });
      turnManager.setAIEngine({ executeTurn });
      turnManager.setRoundNumber(3);
      turnManager.startFirstTurn();
      await Promise.resolve();
      expect(executeTurn).toHaveBeenCalled();
      const state = executeTurn.mock.calls[0][1] as { roundNumber?: number };
      expect(state.roundNumber).toBe(3);
    });
  });

  describe('keyboard and catch-up', () => {
    afterEach(() => {
      turnManager.removeInputListeners();
      vi.unstubAllGlobals();
    });

    it('ignores Space fire shortcut when focus is inside an anchor link', () => {
      let keyDownHandler: ((event: KeyboardEvent) => void) | undefined;
      vi.stubGlobal('window', {
        addEventListener: vi.fn((type: string, handler: EventListenerOrEventListenerObject) => {
          if (type === 'keydown' && typeof handler === 'function') {
            keyDownHandler = handler as unknown as (event: KeyboardEvent) => void;
          }
        }),
        removeEventListener: vi.fn(),
      });
      class FakeElement {
        private readonly inLink: boolean;
        constructor(inLink: boolean) {
          this.inLink = inLink;
        }
        closest(selector: string): FakeElement | null {
          return this.inLink && selector.includes('a[href]') ? this : null;
        }
      }
      vi.stubGlobal('Element', FakeElement);

      const human = makePlayer({ id: 'h1', isHuman: true });
      mockTankManager.getPlayers = vi.fn(() => [human]);
      turnManager.startFirstTurn();
      turnManager.setupInputListeners();

      expect(keyDownHandler).toBeDefined();
      const preventDefault = vi.fn();
      keyDownHandler!({
        key: ' ',
        target: new FakeElement(true),
        preventDefault,
      } as unknown as KeyboardEvent);
      expect(mockFireCallback).not.toHaveBeenCalled();
      expect(preventDefault).not.toHaveBeenCalled();

      keyDownHandler!({
        key: ' ',
        target: new FakeElement(false),
        preventDefault,
      } as unknown as KeyboardEvent);
      expect(mockFireCallback).toHaveBeenCalledTimes(1);
    });

    it('exposes isCatchUp on CurrentTurnInfo across lockForCatchUp and unlockAfterCatchUp', () => {
      const a = makePlayer({ id: 'a', isHuman: true });
      mockTankManager.getPlayers = vi.fn(() => [a]);
      const hudUpdates: Array<{ isCatchUp?: boolean } | null> = [];
      turnManager.onHudUpdate = (info) => {
        hudUpdates.push(info);
      };

      turnManager.startFirstTurn();
      expect(turnManager.getCurrentTurnInfo()?.isCatchUp).toBe(false);

      turnManager.lockForCatchUp();
      expect(turnManager.getCurrentTurnInfo()?.isCatchUp).toBe(true);
      expect(hudUpdates.at(-1)?.isCatchUp).toBe(true);

      turnManager.unlockAfterCatchUp();
      expect(turnManager.getCurrentTurnInfo()?.isCatchUp).toBe(false);
      expect(hudUpdates.at(-1)?.isCatchUp).toBe(false);
    });
  });


  describe('AI error handling', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    it('advances turn safely if AI engine throws an error', async () => {
      const p1 = makePlayer({ id: 'human', isHuman: true });
      const ai = makePlayer({ id: 'ai-error', isHuman: false });
      mockTankManager.getPlayers = vi.fn().mockReturnValue([p1, ai]);

      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const executeTurn = vi.fn().mockRejectedValue(new Error('AI crash simulation'));
      turnManager.setAIEngine({ executeTurn });

      turnManager.startFirstTurn();
      turnManager.nextTurn();
      await Promise.resolve();
      await Promise.resolve();

      expect(consoleErrorSpy).toHaveBeenCalledWith(
        '[TurnManager] AI turn failed:',
        'AI crash simulation'
      );
      expect(mockFireCallback).not.toHaveBeenCalled();
      expect(turnManager.getCurrentPlayer()?.id).toBe('ai-error');

      await vi.advanceTimersByTimeAsync(1000);

      expect(turnManager.getCurrentPlayer()?.id).toBe('human');
      expect(mockFireCallback).not.toHaveBeenCalled();

      turnManager.nextTurn();
      await Promise.resolve();
      await Promise.resolve();

      expect(executeTurn).toHaveBeenCalledTimes(2);
      expect(mockFireCallback).not.toHaveBeenCalled();
    });
  });

  describe('AI lifecycle cancellation', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.clearAllTimers();
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    it('silently ignores a deferred AI decision after inter-round pause', async () => {
      const ai = makePlayer({ id: 'ai-deferred', isHuman: false });
      const human = makePlayer({ id: 'human', isHuman: true });
      mockTankManager.getPlayers = vi.fn().mockReturnValue([ai, human]);
      let resolveDecision:
        | ((decision: { angle: number; power: number; weaponId: 'MISSILE' }) => void)
        | undefined;
      const executeTurn = vi.fn().mockReturnValue(new Promise((resolve) => {
        resolveDecision = resolve;
      }));
      turnManager.setAIEngine({ executeTurn });

      turnManager.startFirstTurn();
      expect(executeTurn).toHaveBeenCalledOnce();
      expect(turnManager.getCurrentPlayer()?.id).toBe('ai-deferred');

      turnManager.pauseForInterRound();
      resolveDecision?.({ angle: 45, power: 60, weaponId: 'MISSILE' });
      await Promise.resolve();
      await Promise.resolve();

      expect(mockFireCallback).not.toHaveBeenCalled();
      expect(turnManager.getCurrentPlayer()?.id).toBe('ai-deferred');
      expect(vi.getTimerCount()).toBe(0);
    });

    it('cancels the AI thinking delay without firing or logging afterward', async () => {
      const ai = makePlayer({ id: 'ai-thinking', isHuman: false });
      const human = makePlayer({ id: 'human', isHuman: true });
      mockTankManager.getPlayers = vi.fn().mockReturnValue([ai, human]);
      const executeTurn = vi.fn().mockResolvedValue({
        angle: 45,
        power: 60,
        weaponId: 'MISSILE' as const,
      });
      turnManager.setAIEngine({ executeTurn });

      turnManager.startFirstTurn();
      await Promise.resolve();
      await Promise.resolve();
      expect(vi.getTimerCount()).toBeGreaterThan(0);
      expect(turnManager.getCurrentPlayer()?.id).toBe('ai-thinking');

      turnManager.pauseForInterRound();
      await Promise.resolve();
      await Promise.resolve();

      expect(mockFireCallback).not.toHaveBeenCalled();
      expect(turnManager.getCurrentPlayer()?.id).toBe('ai-thinking');
      expect(vi.getTimerCount()).toBe(0);
    });

    it('lets the next human act after the turn-lock watchdog invalidates a pending AI decision', async () => {
      const ai = makePlayer({ id: 'ai-watchdog', isHuman: false });
      const human = makePlayer({ id: 'human-next', isHuman: true });
      mockTankManager.getPlayers = vi.fn().mockReturnValue([ai, human]);
      let resolveDecision:
        | ((decision: { angle: number; power: number; weaponId: 'MISSILE' }) => void)
        | undefined;
      const executeTurn = vi.fn().mockReturnValue(new Promise((resolve) => {
        resolveDecision = resolve;
      }));
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      turnManager.setAIEngine({ executeTurn });

      turnManager.startFirstTurn();
      expect(turnManager.getCurrentPlayer()?.id).toBe('ai-watchdog');

      turnManager.update(12.1);

      expect(mockFireCallback).not.toHaveBeenCalled();
      expect(turnManager.getCurrentPlayer()?.id).toBe('human-next');
      expect(turnManager.getCurrentTurnInfo()?.isInputLocked).toBe(false);
      expect(turnManager.tryFire()).toBe(true);
      expect(mockFireCallback).toHaveBeenCalledOnce();

      resolveDecision?.({ angle: 45, power: 60, weaponId: 'MISSILE' });
      await Promise.resolve();
      await Promise.resolve();

      expect(mockFireCallback).toHaveBeenCalledOnce();
      expect(turnManager.getCurrentPlayer()?.id).toBe('human-next');
      expect(vi.getTimerCount()).toBe(0);
    });

    it('does not log or schedule recovery for a stale AI failure', async () => {
      const ai = makePlayer({ id: 'ai-failure', isHuman: false });
      const human = makePlayer({ id: 'human', isHuman: true });
      mockTankManager.getPlayers = vi.fn().mockReturnValue([ai, human]);
      let rejectDecision: ((reason: Error) => void) | undefined;
      const executeTurn = vi.fn().mockReturnValue(new Promise((_, reject) => {
        rejectDecision = reject;
      }));
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      turnManager.setAIEngine({ executeTurn });

      turnManager.startFirstTurn();
      turnManager.pauseForInterRound();
      rejectDecision?.(new Error('late failure'));
      await Promise.resolve();
      await Promise.resolve();

      expect(consoleErrorSpy).not.toHaveBeenCalled();
      expect(mockFireCallback).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe('reset', () => {
    it('restores turn 1 and lets a local human fire again', () => {
      const human = makePlayer({
        id: 'human-1',
        isHuman: true,
        inventory: { GRENADE: 2 },
        tank: makePlayer().tank,
      });
      human.tank.currentWeapon = 'GRENADE';
      mockTankManager.getPlayers = vi.fn().mockReturnValue([human]);

      turnManager.startFirstTurn();
      Object.assign(turnManager, {
        turnNumber: 5,
        isInputLocked: true,
        interRoundPaused: true,
      });

      turnManager.reset();

      expect(turnManager.getCurrentTurnNumber()).toBe(1);
      expect(turnManager.isAwaitingServerTurnAfterLocalShot()).toBe(false);
      expect(turnManager.getCurrentTurnInfo()?.turn).toBe(1);
      expect(turnManager.getCurrentTurnInfo()?.isInputLocked).toBe(false);
      expect(turnManager.tryFire()).toBe(true);
      expect(mockFireCallback).toHaveBeenCalledTimes(1);
    });
  });

  describe('special turns', () => {
    it('reanchors immediately on Zeus and preserves the circular B → C → A rotation', () => {
      const players = [
        makePlayer({ id: 'a', isHuman: true }),
        makePlayer({ id: 'b', isHuman: false }),
        makePlayer({ id: 'c', isHuman: true }),
      ];
      mockTankManager.getPlayers = vi.fn().mockReturnValue(players);
      turnManager.onSpecialTurn = (player) => player.id === 'b';
      turnManager.startFirstTurn();

      expect(turnManager.beginTurnAt('b')).toBe(true);
      expect(turnManager.getCurrentPlayer()?.id).toBe('b');
      turnManager.completeSpecialTurn(false);
      expect(turnManager.getCurrentPlayer()?.id).toBe('c');
      turnManager.nextTurn();
      expect(turnManager.getCurrentPlayer()?.id).toBe('a');
    });

    it('invalidates an obsolete asynchronous AI decision when the turn is reanchored', async () => {
      const players = [
        makePlayer({ id: 'a', isHuman: false }),
        makePlayer({ id: 'b', isHuman: true }),
      ];
      mockTankManager.getPlayers = vi.fn().mockReturnValue(players);
      let resolveDecision: ((command: { angle: number; power: number; weaponId: 'MISSILE' }) => void) | undefined;
      const executeTurn = vi.fn().mockReturnValue(new Promise((resolve) => {
        resolveDecision = resolve;
      }));
      turnManager.setAIEngine({ executeTurn });
      turnManager.startFirstTurn();
      expect(executeTurn).toHaveBeenCalledOnce();

      expect(turnManager.beginTurnAt('b')).toBe(true);
      resolveDecision?.({ angle: 45, power: 50, weaponId: 'MISSILE' });
      await Promise.resolve();
      await Promise.resolve();

      expect(turnManager.getCurrentPlayer()?.id).toBe('b');
      expect(mockFireCallback).not.toHaveBeenCalled();
    });
  });

  describe('earnings resolution', () => {
    function prepareResolvedLocalShot(gate: { hasEarnings: boolean; isRoundEnd: boolean }) {
      const players = [
        makePlayer({ id: 'p1', isHuman: true }),
        makePlayer({ id: 'p2', isHuman: true }),
      ];
      mockTankManager.getPlayers = vi.fn().mockReturnValue(players);
      turnManager.startFirstTurn();
      turnManager.onShotResolutionReady = vi.fn().mockReturnValue(gate);
      Object.assign(turnManager, { hasUnresolvedShot: true, settlingShotWasLocal: true });
      const finish = Reflect.get(turnManager, 'finishShotResolution') as () => void;
      finish.call(turnManager);
    }

    it('advances immediately when a rewarded shot is resolved', () => {
      prepareResolvedLocalShot({ hasEarnings: true, isRoundEnd: false });
      expect(turnManager.getCurrentTurnNumber()).toBe(2);
      expect(turnManager.isWaitingForEarningsRelease()).toBe(false);
      turnManager.releaseResolvedShot();
      expect(turnManager.getCurrentTurnNumber()).toBe(2);
    });

    it('releases a zero-gain resolution immediately', () => {
      prepareResolvedLocalShot({ hasEarnings: false, isRoundEnd: false });
      expect(turnManager.getCurrentTurnNumber()).toBe(2);
      expect(turnManager.isWaitingForEarningsRelease()).toBe(false);
    });

    it('announces a round end immediately instead of advancing the turn', () => {
      const roundEnd = vi.fn();
      turnManager.onResolvedRoundEnd = roundEnd;
      prepareResolvedLocalShot({ hasEarnings: true, isRoundEnd: true });
      expect(roundEnd).toHaveBeenCalledTimes(1);
      expect(turnManager.getCurrentTurnNumber()).toBe(1);
    });
  });

  describe('HUD update throttling', () => {
    function createHumanPlayer() {
      return makePlayer({
        id: 'human-1',
        tank: {
          ...makePlayer().tank,
          id: 'tank-human',
          angle: 45,
          power: 50,
          currentWeapon: 'MISSILE',
        },
        inventory: { MISSILE: 99, GRENADE: 2 },
      });
    }

    beforeEach(() => {
      vi.useFakeTimers();
      mockTankManager.getPlayers = vi.fn().mockReturnValue([createHumanPlayer()]);
      turnManager = new TurnManager(
        mockTankManager as TankManager,
        mockTerrainManager as TerrainManager,
        mockFireCallback,
        mockAiEngine as AIEngine,
      );
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('throttles rapid angle adjustments to one follow-up dispatch', () => {
      const hudUpdates = vi.fn();
      turnManager.onHudUpdate = hudUpdates;

      turnManager.adjustAngle(1);
      turnManager.adjustAngle(1);
      turnManager.adjustAngle(1);

      expect(hudUpdates).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(66);

      expect(hudUpdates).toHaveBeenCalledTimes(2);
      expect(hudUpdates.mock.calls[1][0].angle).toBe(48);
    });

    it('dispatches immediately on structural weapon change during throttle window', () => {
      const hudUpdates = vi.fn();
      turnManager.onHudUpdate = hudUpdates;

      turnManager.adjustAngle(2);
      hudUpdates.mockClear();

      turnManager.adjustAngle(1);
      turnManager.selectWeapon('GRENADE');

      expect(hudUpdates).toHaveBeenCalledTimes(1);
      expect(hudUpdates.mock.calls[0][0].currentWeapon).toBe('GRENADE');
    });

    it('clears pending HUD throttle timer on removeInputListeners', () => {
      const hudUpdates = vi.fn();
      turnManager.onHudUpdate = hudUpdates;

      turnManager.adjustAngle(1);
      hudUpdates.mockClear();

      turnManager.adjustAngle(1);
      turnManager.removeInputListeners();

      vi.advanceTimersByTime(100);

      expect(hudUpdates).not.toHaveBeenCalled();
    });
  });

  describe('online multiplayer input gating', () => {
    const player1 = makePlayer({
      id: 'player-1',
      name: 'Host',
      isHuman: true,
      tank: { ...makePlayer().tank, id: 'tank-1' },
    });
    const player2 = makePlayer({
      id: 'player-2',
      name: 'Guest',
      isHuman: true,
      tank: { ...makePlayer().tank, id: 'tank-2' },
    });

    beforeEach(() => {
      mockTankManager.getPlayers = vi.fn().mockReturnValue([player1, player2]);
      turnManager = new TurnManager(
        mockTankManager as TankManager,
        mockTerrainManager as TerrainManager,
        mockFireCallback,
        mockAiEngine as AIEngine,
      );
    });

    it('locks guest input on host turn after setLocalPlayerId + startFirstTurn', () => {
      turnManager.setLocalPlayerId('player-2');
      turnManager.startFirstTurn();

      const info = turnManager.getCurrentTurnInfo();
      expect(info?.playerId).toBe('player-1');
      expect(info?.isInputLocked).toBe(true);
      expect(turnManager.tryFire()).toBe(false);
    });

    it('unlocks guest input when server syncs to their turn', () => {
      turnManager.setLocalPlayerId('player-2');
      turnManager.startFirstTurn();

      turnManager.syncTurn(1);

      const info = turnManager.getCurrentTurnInfo();
      expect(info?.playerId).toBe('player-2');
      expect(info?.isInputLocked).toBe(false);
      expect(turnManager.tryFire()).toBe(true);
      expect(mockFireCallback).toHaveBeenCalledTimes(1);
    });

    it('locks and emits only an intention before the authoritative SHOT echo', () => {
      const intent = vi.fn();
      player1.inventory = { GRENADE: 2 };
      player1.tank.currentWeapon = 'GRENADE';
      turnManager.setLocalPlayerId('player-1');
      turnManager.setFireIntentHandler(intent);
      turnManager.startFirstTurn();

      expect(turnManager.tryFire()).toBe(true);
      expect(intent).toHaveBeenCalledWith({
        angle: player1.tank.angle,
        power: player1.tank.power,
        weaponId: 'GRENADE',
      });
      expect(mockFireCallback).not.toHaveBeenCalled();
      expect(player1.inventory.GRENADE).toBe(2);
      expect(turnManager.tryFire()).toBe(false);

      turnManager.rejectPendingFireIntent();
      expect(turnManager.getCurrentTurnInfo()?.isInputLocked).toBe(false);
      player1.tank.currentWeapon = 'MISSILE';
      player1.inventory = {};
    });

    it('consumes ammunition only when replaying the authoritative live SHOT', () => {
      player1.inventory = { GRENADE: 2 };
      player1.tank.currentWeapon = 'GRENADE';
      turnManager.setLocalPlayerId('player-1');
      turnManager.setFireIntentHandler(vi.fn());
      turnManager.startFirstTurn();
      expect(turnManager.tryFire()).toBe(true);

      turnManager.executeRemoteFire(
        { angle: 45, power: 60, weaponId: 'GRENADE' },
        {
          fromSlot: 0,
          identity: { shotId: 11, isFirstShotOfRound: true },
          mode: 'LIVE_LOCAL',
        },
      );

      expect(mockFireCallback).toHaveBeenCalledOnce();
      expect(player1.inventory.GRENADE).toBe(1);
      expect(mockFireCallback.mock.calls[0][3]).toMatchObject({
        shotId: 11,
        suppressEconomyReport: false,
      });
      player1.tank.currentWeapon = 'MISSILE';
      player1.inventory = {};
    });

    it('replays catch-up physics without consuming ammo or reporting economy', () => {
      player2.inventory = { NUKE: 1 };
      turnManager.setLocalPlayerId('player-1');
      turnManager.startFirstTurn();

      turnManager.executeRemoteFire(
        { angle: 30, power: 75, weaponId: 'NUKE' },
        {
          fromSlot: 1,
          identity: { shotId: 12, isFirstShotOfRound: false },
          mode: 'CATCH_UP',
        },
      );

      expect(player2.inventory.NUKE).toBe(1);
      expect(mockFireCallback.mock.calls[0][3]).toMatchObject({
        shotId: 12,
        suppressEconomyReport: true,
      });
      player2.inventory = {};
    });

    it('recovers an active local shot without consuming ammo and emits settlement', () => {
      const onShotSettled = vi.fn();
      const onAuthoritativeShotSettled = vi.fn();
      player1.inventory = { GRENADE: 1 };
      player1.tank.currentWeapon = 'GRENADE';
      turnManager.setLocalPlayerId('player-1');
      turnManager.startFirstTurn();
      turnManager.onShotSettled = onShotSettled;
      turnManager.onAuthoritativeShotSettled = onAuthoritativeShotSettled;

      turnManager.executeRemoteFire(
        { angle: 45, power: 60, weaponId: 'GRENADE' },
        {
          fromSlot: 0,
          identity: { shotId: 13, isFirstShotOfRound: true },
          mode: 'ACTIVE_RECOVERY',
        },
      );

      expect(player1.inventory.GRENADE).toBe(1);
      expect(mockFireCallback.mock.calls[0][3]).toMatchObject({
        shotId: 13,
        suppressEconomyReport: false,
      });

      Reflect.set(turnManager, 'awaitingTankStabilization', true);
      turnManager.update(0.016);

      expect(onShotSettled).toHaveBeenCalledTimes(1);
      expect(onAuthoritativeShotSettled).toHaveBeenCalledWith(
        13,
        'ACTIVE_RECOVERY',
      );
      player1.tank.currentWeapon = 'MISSILE';
      player1.inventory = {};
    });

    it('recovers an active authority replay without impersonating the shooter', () => {
      const onShotSettled = vi.fn();
      const onAuthoritativeShotSettled = vi.fn();
      player2.inventory = { GRENADE: 1 };
      player2.tank.currentWeapon = 'GRENADE';
      turnManager.setLocalPlayerId('player-1');
      turnManager.startFirstTurn();
      turnManager.onShotSettled = onShotSettled;
      turnManager.onAuthoritativeShotSettled = onAuthoritativeShotSettled;

      turnManager.executeRemoteFire(
        { angle: 135, power: 55, weaponId: 'GRENADE' },
        {
          fromSlot: 1,
          identity: { shotId: 14, isFirstShotOfRound: false },
          mode: 'ACTIVE_RECOVERY',
        },
      );

      expect(player2.inventory.GRENADE).toBe(1);
      Reflect.set(turnManager, 'awaitingTankStabilization', true);
      turnManager.update(0.016);

      expect(onShotSettled).not.toHaveBeenCalled();
      expect(onAuthoritativeShotSettled).toHaveBeenCalledWith(
        14,
        'ACTIVE_RECOVERY',
      );
      player2.tank.currentWeapon = 'MISSILE';
      player2.inventory = {};
    });

    it('refreshes input lock when setLocalPlayerId is called after startFirstTurn', () => {
      turnManager.startFirstTurn();
      expect(turnManager.getCurrentTurnInfo()?.isInputLocked).toBe(false);

      turnManager.setLocalPlayerId('player-2');

      expect(turnManager.getCurrentTurnInfo()?.isInputLocked).toBe(true);
    });

    it('does not advance turn index locally after a local shot resolves in online mode', () => {
      turnManager.setLocalPlayerId('player-1');
      turnManager.startFirstTurn();
      expect(turnManager.tryFire()).toBe(true);

      Reflect.set(turnManager, 'awaitingTankStabilization', true);
      turnManager.update(0.016);

      expect(Reflect.get(turnManager, 'currentPlayerIndex')).toBe(0);
      expect(turnManager.getCurrentTurnInfo()?.isInputLocked).toBe(true);
    });

    it('replays remote fire from the correct slot even when turn index is desynced', () => {
      turnManager.startFirstTurn();
      expect(Reflect.get(turnManager, 'currentPlayerIndex')).toBe(0);

      mockTankManager.anyTankIsFalling = vi.fn().mockReturnValue(true);

      turnManager.executeRemoteFire(
        { angle: 45, power: 60, weaponId: 'MISSILE' },
        { fromSlot: 1 },
      );

      expect(Reflect.get(turnManager, 'currentPlayerIndex')).toBe(1);
      expect(mockFireCallback).toHaveBeenCalledTimes(1);
      expect(mockFireCallback.mock.calls[0][2]).toBe('player-2');
    });

    it('replays remote fire while tanks are falling (bypasses local falling guard)', () => {
      turnManager.syncTurn(1);
      mockTankManager.anyTankIsFalling = vi.fn().mockReturnValue(true);

      turnManager.executeRemoteFire(
        { angle: 90, power: 70, weaponId: 'MISSILE' },
        { fromSlot: 1 },
      );

      expect(mockFireCallback).toHaveBeenCalledTimes(1);
    });

    it('replays remote fire by ownerId when fromSlot is omitted', () => {
      turnManager.startFirstTurn();

      turnManager.executeRemoteFire(
        { angle: 12, power: 55, weaponId: 'GRENADE' },
        { ownerId: 'player-2' },
      );

      expect(Reflect.get(turnManager, 'currentPlayerIndex')).toBe(1);
      expect(mockFireCallback).toHaveBeenCalledTimes(1);
      expect(mockFireCallback.mock.calls[0][2]).toBe('player-2');
    });

    it('ignores remote fire when ownerId does not match any player', () => {
      turnManager.startFirstTurn();

      turnManager.executeRemoteFire(
        { angle: 12, power: 55, weaponId: 'MISSILE' },
        { ownerId: 'unknown-player' },
      );

      expect(mockFireCallback).not.toHaveBeenCalled();
    });

    it('does not emit onShotSettled when a remote replay settles after syncTurn advanced', () => {
      const onShotSettled = vi.fn();
      turnManager.setLocalPlayerId('player-2');
      turnManager.startFirstTurn();
      turnManager.onShotSettled = onShotSettled;

      turnManager.executeRemoteFire(
        { angle: 45, power: 60, weaponId: 'MISSILE' },
        { fromSlot: 0 },
      );

      // Server STATE_UPDATE arrives before the remote replay finishes on this client.
      turnManager.syncTurn(1);

      Reflect.set(turnManager, 'awaitingTankStabilization', true);
      turnManager.update(0.016);

      expect(onShotSettled).not.toHaveBeenCalled();
      expect(turnManager.getCurrentTurnInfo()?.playerId).toBe('player-2');
      expect(turnManager.getCurrentTurnInfo()?.isInputLocked).toBe(false);
      expect(turnManager.tryFire()).toBe(true);
    });

    it('stays locked when syncTurn repeats the same index after a local shot', () => {
      turnManager.setLocalPlayerId('player-1');
      turnManager.startFirstTurn();
      expect(turnManager.tryFire()).toBe(true);

      Reflect.set(turnManager, 'awaitingTankStabilization', true);
      turnManager.update(0.016);

      // Stale GAME_START / reconnect with same index must not re-unlock the firer.
      turnManager.syncTurn(0);

      expect(turnManager.getCurrentTurnInfo()?.isInputLocked).toBe(true);
      expect(turnManager.tryFire()).toBe(false);
    });

    it('unlocks only after server advances away then back to the local player', () => {
      turnManager.setLocalPlayerId('player-1');
      turnManager.startFirstTurn();
      expect(turnManager.tryFire()).toBe(true);

      Reflect.set(turnManager, 'awaitingTankStabilization', true);
      turnManager.update(0.016);
      expect(turnManager.getCurrentTurnInfo()?.isInputLocked).toBe(true);

      // Server gives the turn to player 2
      turnManager.syncTurn(1);
      expect(turnManager.getCurrentTurnInfo()?.isInputLocked).toBe(true);
      expect(turnManager.tryFire()).toBe(false);

      // Full cycle later: server returns the turn to player 1
      turnManager.syncTurn(0);
      expect(turnManager.getCurrentTurnInfo()?.isInputLocked).toBe(false);
      expect(turnManager.tryFire()).toBe(true);
    });

    it('emits onShotSettled only for locally fired shots in online mode', () => {
      const onShotSettled = vi.fn();
      turnManager.setLocalPlayerId('player-1');
      turnManager.startFirstTurn();
      turnManager.onShotSettled = onShotSettled;

      expect(turnManager.tryFire()).toBe(true);

      Reflect.set(turnManager, 'awaitingTankStabilization', true);
      turnManager.update(0.016);

      expect(onShotSettled).toHaveBeenCalledTimes(1);
      expect(turnManager.getCurrentTurnInfo()?.isInputLocked).toBe(true);
    });

    it('sets isResolving to false during remote aiming and true during shot resolution', () => {
      turnManager.setLocalPlayerId('player-1');
      turnManager.startFirstTurn();

      // Remote player 2's turn
      turnManager.syncTurn(1);
      const aimingInfo = turnManager.getCurrentTurnInfo();
      expect(aimingInfo?.playerId).toBe('player-2');
      expect(aimingInfo?.isInputLocked).toBe(true);
      expect(aimingInfo?.isResolving).toBe(false);

      // Remote player 2 fires
      turnManager.executeRemoteFire(
        { angle: 45, power: 50, weaponId: 'MISSILE' },
        { fromSlot: 1 },
      );
      const resolvingInfo = turnManager.getCurrentTurnInfo();
      expect(resolvingInfo?.isResolving).toBe(true);

      // Settlement finishes
      Reflect.set(turnManager, 'awaitingTankStabilization', true);
      turnManager.update(0.016);
      expect(turnManager.getCurrentTurnInfo()?.isResolving).toBe(false);
    });

    it('tracks isAwaitingServerTurn across remote settlement and syncTurn, and isCatchUp during CATCH_UP replay', () => {
      turnManager.setLocalPlayerId('player-1');
      turnManager.startFirstTurn();

      // Remote player 2 fires and settles before server STATE_UPDATE
      turnManager.syncTurn(1);
      turnManager.executeRemoteFire(
        { angle: 45, power: 50, weaponId: 'MISSILE' },
        { fromSlot: 1 },
      );
      expect(turnManager.getCurrentTurnInfo()?.isAwaitingServerTurn).toBe(false);
      Reflect.set(turnManager, 'awaitingTankStabilization', true);
      turnManager.update(0.016);
      expect(turnManager.getCurrentTurnInfo()?.isResolving).toBe(false);
      expect(turnManager.getCurrentTurnInfo()?.isAwaitingServerTurn).toBe(true);

      // Server advances back to player 1
      turnManager.syncTurn(0);
      expect(turnManager.getCurrentTurnInfo()?.isAwaitingServerTurn).toBe(false);

      // CATCH_UP shot reports isCatchUp: true even while settling
      turnManager.executeRemoteFire(
        { angle: 45, power: 50, weaponId: 'MISSILE' },
        { fromSlot: 1, mode: 'CATCH_UP', identity: { shotId: 2, isFirstShotOfRound: false } },
      );
      expect(turnManager.getCurrentTurnInfo()?.isCatchUp).toBe(true);
      Reflect.set(turnManager, 'awaitingTankStabilization', true);
      turnManager.update(0.016);
      expect(turnManager.getCurrentTurnInfo()?.isCatchUp).toBe(false);
    });

    it('preserves isAwaitingServerTurn when catch-up syncTurn repeats the settled shooter before STATE_UPDATE', () => {
      turnManager.setLocalPlayerId('player-1');
      turnManager.startFirstTurn();

      turnManager.lockForCatchUp();
      turnManager.executeRemoteFire(
        { angle: 45, power: 50, weaponId: 'MISSILE' },
        { fromSlot: 1, mode: 'ACTIVE_RECOVERY', identity: { shotId: 1, isFirstShotOfRound: true } },
      );

      Reflect.set(turnManager, 'awaitingTankStabilization', true);
      turnManager.update(0.016);
      expect(turnManager.getCurrentTurnInfo()?.isAwaitingServerTurn).toBe(true);

      // Catch-up snapshot onIdle applies snapshot.currentPlayerIndex (still shooter slot 1).
      turnManager.syncTurn(1);
      expect(turnManager.getCurrentTurnInfo()?.isAwaitingServerTurn).toBe(true);

      // SHOT_EARNINGS_APPLIED arrives before STATE_UPDATE and unlocks catch-up.
      turnManager.unlockAfterCatchUp();
      expect(turnManager.getCurrentTurnInfo()?.isCatchUp).toBe(false);
      expect(turnManager.getCurrentTurnInfo()?.isAwaitingServerTurn).toBe(true);

      // Authoritative STATE_UPDATE advances the turn to player 0.
      turnManager.syncTurn(0);
      expect(turnManager.getCurrentTurnInfo()?.isAwaitingServerTurn).toBe(false);
    });

    it('clears isAwaitingServerTurn when deferred STATE_UPDATE advances the turn while catch-up is still locked', () => {
      const player3 = makePlayer({
        id: 'player-3',
        name: 'CPU-2',
        isHuman: false,
        tank: { ...makePlayer().tank, id: 'tank-3' },
      });
      mockTankManager.getPlayers = vi.fn().mockReturnValue([player1, player2, player3]);
      turnManager.setLocalPlayerId('player-1');
      turnManager.startFirstTurn();

      turnManager.lockForCatchUp();
      turnManager.executeRemoteFire(
        { angle: 45, power: 50, weaponId: 'MISSILE' },
        { fromSlot: 1, mode: 'ACTIVE_RECOVERY', identity: { shotId: 1, isFirstShotOfRound: true } },
      );

      Reflect.set(turnManager, 'awaitingTankStabilization', true);
      turnManager.update(0.016);
      expect(turnManager.getCurrentTurnInfo()?.isAwaitingServerTurn).toBe(true);

      // onIdle first applies snapshot.currentPlayerIndex (slot 1), then flushes deferred STATE_UPDATE (slot 2) while catchUpLocked is still true.
      turnManager.syncTurn(1);
      expect(turnManager.getCurrentTurnInfo()?.isAwaitingServerTurn).toBe(true);
      turnManager.syncTurn(2);
      expect(turnManager.getCurrentTurnInfo()?.isAwaitingServerTurn).toBe(false);

      turnManager.unlockAfterCatchUp();
      expect(turnManager.getCurrentTurnInfo()?.playerId).toBe('player-3');
      expect(turnManager.getCurrentTurnInfo()?.isCatchUp).toBe(false);
      expect(turnManager.getCurrentTurnInfo()?.isAwaitingServerTurn).toBe(false);
    });

    it('keeps local controls locked on same-sequence syncTurn after ACTIVE_RECOVERY and unlocks when a higher eventSequence confirms advancement', () => {
      turnManager.setLocalPlayerId('player-1');
      turnManager.startFirstTurn();

      turnManager.lockForCatchUp();
      turnManager.executeRemoteFire(
        { angle: 45, power: 50, weaponId: 'MISSILE' },
        {
          fromSlot: 0,
          mode: 'ACTIVE_RECOVERY',
          identity: { shotId: 1, isFirstShotOfRound: true, eventSequence: 1 },
        },
      );

      Reflect.set(turnManager, 'awaitingTankStabilization', true);
      turnManager.update(0.016);
      expect(turnManager.isAwaitingServerTurnAfterLocalShot()).toBe(true);

      // Snapshot/state repeating slot 0 at eventSequence 1 or without sequence keeps lock.
      turnManager.syncTurn(0, { eventSequence: 1 });
      turnManager.syncTurn(0);
      turnManager.unlockAfterCatchUp();
      expect(turnManager.isAwaitingServerTurnAfterLocalShot()).toBe(true);
      expect(turnManager.getCurrentTurnInfo()?.isInputLocked).toBe(true);
      expect(turnManager.tryFire()).toBe(false);

      // Authoritative update at eventSequence 2 returning to slot 0 unlocks controls.
      turnManager.syncTurn(0, { eventSequence: 2 });
      expect(turnManager.isAwaitingServerTurnAfterLocalShot()).toBe(false);
      expect(turnManager.getCurrentTurnInfo()?.isAwaitingServerTurn).toBe(false);
      expect(turnManager.getCurrentTurnInfo()?.isInputLocked).toBe(false);
      expect(turnManager.tryFire()).toBe(true);
    });

    it('supersedes local shot wait only when an accepted remote shot follows, never on a refused fire', () => {
      turnManager.setLocalPlayerId('player-1');
      turnManager.startFirstTurn();

      turnManager.lockForCatchUp();
      turnManager.executeRemoteFire(
        { angle: 45, power: 50, weaponId: 'MISSILE' },
        {
          fromSlot: 0,
          mode: 'ACTIVE_RECOVERY',
          identity: { shotId: 1, isFirstShotOfRound: true, eventSequence: 1 },
        },
      );

      Reflect.set(turnManager, 'awaitingTankStabilization', true);
      turnManager.update(0.016);
      expect(turnManager.isAwaitingServerTurnAfterLocalShot()).toBe(true);

      // A refused remote fire must not clear the local shot wait.
      mockFireCallback.mockReturnValueOnce(false);
      turnManager.executeRemoteFire(
        { angle: 135, power: 50, weaponId: 'MISSILE' },
        {
          fromSlot: 1,
          mode: 'LIVE_REMOTE',
          identity: { shotId: 2, isFirstShotOfRound: false, eventSequence: 2 },
        },
      );
      expect(turnManager.isAwaitingServerTurnAfterLocalShot()).toBe(true);

      // An accepted subsequent remote shot supersedes the earlier local wait.
      turnManager.executeRemoteFire(
        { angle: 135, power: 50, weaponId: 'MISSILE' },
        {
          fromSlot: 1,
          mode: 'LIVE_REMOTE',
          identity: { shotId: 2, isFirstShotOfRound: false, eventSequence: 2 },
        },
      );
      expect(turnManager.isAwaitingServerTurnAfterLocalShot()).toBe(false);

      Reflect.set(turnManager, 'awaitingTankStabilization', true);
      turnManager.update(0.016);
      turnManager.syncTurn(0, { eventSequence: 2 });
      turnManager.unlockAfterCatchUp();

      expect(turnManager.getCurrentTurnInfo()?.isInputLocked).toBe(false);
      expect(turnManager.tryFire()).toBe(true);
    });

    it('exposes isSpecialTurn while special turn lock is held', () => {
      turnManager.startFirstTurn();
      expect(turnManager.getCurrentTurnInfo()?.isSpecialTurn).toBe(false);

      turnManager.lockSpecialTurn();
      expect(turnManager.getCurrentTurnInfo()?.isSpecialTurn).toBe(true);

      turnManager.completeSpecialTurn(false);
      expect(turnManager.getCurrentTurnInfo()?.isSpecialTurn).toBe(false);
    });
  });

  describe('AI grenade settlement vs safety net', () => {
    let human: ReturnType<typeof makePlayer>;
    let ai: ReturnType<typeof makePlayer>;

    function createPlayers() {
      human = makePlayer({
        id: 'player-1',
        name: 'Joueur-1',
        isHuman: true,
        tank: { ...makePlayer().tank, id: 'tank-1' },
      });
      ai = makePlayer({
        id: 'player-2',
        name: 'CPU-1',
        isHuman: false,
        tank: {
          ...makePlayer().tank,
          id: 'tank-2',
          currentWeapon: 'GRENADE',
        },
        inventory: { GRENADE: 5, MISSILE: 99 },
      });
    }

    async function playHumanThenLetAiFire() {
      turnManager.startFirstTurn();
      expect(turnManager.getCurrentPlayer()?.id).toBe('player-1');
      expect(turnManager.tryFire()).toBe(true);

      Reflect.set(turnManager, 'awaitingTankStabilization', true);
      turnManager.update(0.016);
      expect(turnManager.getCurrentPlayer()?.id).toBe('player-2');

      await vi.advanceTimersByTimeAsync(1600);
      expect(mockFireCallback).toHaveBeenCalledTimes(2);
    }

    beforeEach(() => {
      vi.useFakeTimers();
      createPlayers();
      mockTankManager.getPlayers = vi.fn().mockReturnValue([human, ai]);
      mockTankManager.anyTankIsFalling = vi.fn().mockReturnValue(false);
      mockFireCallback.mockReset();
      mockAiEngine = {
        executeTurn: vi.fn().mockResolvedValue({
          angle: 74.6,
          power: 89,
          weaponId: 'GRENADE',
        }),
      };
      turnManager = new TurnManager(
        mockTankManager as TankManager,
        mockTerrainManager as TerrainManager,
        mockFireCallback,
        mockAiEngine as AIEngine,
      );
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('does not skip the human when a late grenade settlement arrives after the AI safety net', async () => {
      await playHumanThenLetAiFire();

      // Grenade still bouncing: 4.5s safety net currently force-advances to human.
      turnManager.update(5);
      expect(turnManager.getCurrentPlayer()?.id).toBe('player-1');

      // Real explosion + settlement arrives after the premature advance.
      Reflect.set(turnManager, 'awaitingTankStabilization', true);
      turnManager.update(0.016);

      expect(turnManager.getCurrentPlayer()?.id).toBe('player-1');
      expect(turnManager.getCurrentTurnInfo()?.isHuman).toBe(true);
    });

    it('does not force-advance an AI turn while a grenade is still in flight', async () => {
      const physics = {
        hasActiveProjectiles: vi.fn(() => mockFireCallback.mock.calls.length === 2),
      };
      turnManager.connectToPhysics(physics as never);

      await playHumanThenLetAiFire();

      turnManager.update(5);

      expect(turnManager.getCurrentPlayer()?.id).toBe('player-2');
      expect(turnManager.getCurrentTurnInfo()?.isInputLocked).toBe(true);
    });
  });
});
