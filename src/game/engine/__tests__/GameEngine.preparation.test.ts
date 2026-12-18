import { afterEach, describe, expect, it, vi } from "vitest";
import { GameEngine } from "../GameEngine";
import * as preparation from "../../round/prepareRound";
import { makePlayer, makeRoundMap, makeTank } from "../../__tests__/helpers";
import { setRNG, createSeededRNG, resetRNG } from "../../../utils/random";
import type { AIEngine } from "../../entities/ai/AIEngine";
import * as wind from "../../wind";

function fourPlayers() {
  return Array.from({ length: 4 }, (_, index) => makePlayer({
    id: `p${index + 1}`,
    tank: makeTank(`t${index + 1}`, 120 + index * 180, 300),
  }));
}

function prepareWeatherEngine() {
  vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
  setRNG(createSeededRNG(18));
  return new GameEngine(800, 480, { headless: true });
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); resetRNG(); });

describe("transactional local preparation", () => {

  it.each([
    { renewal: "repeated", draws: [0, 0.499], gustSpeed: -75 },
    // Present, no repeat, band 150–224, 150 + floor(0.5 × 75), East.
    { renewal: "fresh", draws: [0, 0.5, 0.5, 0.5, 0.5], gustSpeed: 187 },
    { renewal: "calm", draws: [0.5], gustSpeed: 0 },
  ])("publishes $renewal weather to the HUD, advisor and AI throughout each full cycle", ({
    draws, gustSpeed,
  }) => {
    const engine = prepareWeatherEngine();
    const rollFirst = vi.spyOn(wind, "rollLocalWeather").mockImplementation((referenceY) =>
      ({ model: "gust-v4", baseSpeed: 50, gustSpeed: -75, referenceY }));
    const executeTurn = vi.fn<AIEngine["executeTurn"]>(() => new Promise(() => {}));
    engine.setAIEngine({ executeTurn });
    const turns = engine.getTurnManager();
    const hud = vi.fn();
    engine.onWindChange = hud;
    const players = fourPlayers();
    players[1].isHuman = false;
    engine.resetGame(players);
    const first = engine.getWeather()!;
    const second = { ...first, gustSpeed };
    const next = vi.fn(() => 0.5);
    for (const draw of draws) next.mockReturnValueOnce(draw);
    setRNG({ next });

    for (let index = 0; index < 8; index++) {
      const expected = index < 4 ? first : second;
      expect(turns.getCurrentPlayer()?.id).toBe(players[index % 4].id);
      expect(engine.captureDiagnosticState().state.weather).toEqual(expected);
      if (index % 4 === 1) {
        expect(executeTurn.mock.lastCall?.[1].weather).toEqual(expected);
      } else {
        expect(turns.captureAdvisorState()?.weather).toEqual(expected);
      }
      expect(next).toHaveBeenCalledTimes(index < 4 ? 0 : draws.length);
      if (index < 7) turns.nextTurn();
    }
    expect(rollFirst).toHaveBeenCalledOnce();
    expect(executeTurn).toHaveBeenCalledTimes(2);
    expect(hud.mock.calls).toEqual([[0, first], [0, second]]);
    expect(engine.getWeather()).not.toBe(first);
    expect(engine.getInitialRoundMap()?.weather).toEqual(first);
    engine.stop();
  });

  it("draws the new round's first gust without using the previous round's active gust", () => {
    const engine = prepareWeatherEngine();
    const rollLocalWeather = wind.rollLocalWeather;
    const nextRoundDraw = vi.fn(() => 0.5)
      .mockReturnValueOnce(0) // Calm base wind
      .mockReturnValueOnce(0) // Gust present
      .mockReturnValueOnce(0.499); // Band 150–224 for a fresh gust, or a repeat if the old gust leaks
    vi.spyOn(wind, "rollLocalWeather")
      .mockImplementationOnce(referenceY => ({ model: "gust-v4", baseSpeed: 0, gustSpeed: -25, referenceY }))
      .mockImplementation(referenceY => rollLocalWeather(referenceY, nextRoundDraw));

    engine.setPlayers(fourPlayers());
    expect(engine.getWeather()?.gustSpeed).toBe(-25);
    expect(engine.startNextRound(undefined, undefined, 2)).toBe(true);
    expect(engine.getWeather()).toMatchObject({ model: "gust-v4", baseSpeed: 0, gustSpeed: 187 });
    expect(nextRoundDraw).toHaveBeenCalledTimes(5);
    engine.stop();
  });

  it("skips the repeat draw on the cycle after a calm one", () => {
    const engine = prepareWeatherEngine();
    vi.spyOn(wind, "rollLocalWeather").mockImplementation(referenceY =>
      ({ model: "gust-v4", baseSpeed: -30, gustSpeed: 274, referenceY }));
    const hud = vi.fn();
    engine.onWindChange = hud;
    engine.setPlayers(fourPlayers());
    const first = engine.getWeather()!;
    const next = vi.fn(() => 0.5)
      .mockReturnValueOnce(0.5) // Cycle 2: no gust
      .mockReturnValueOnce(0) // Cycle 3: gust present, then straight to the band draw
      .mockReturnValueOnce(0.2125) // Band 75–149
      .mockReturnValueOnce(0) // 75 px/s
      .mockReturnValueOnce(0.499); // West
    setRNG({ next });
    const turns = engine.getTurnManager();
    for (let passage = 0; passage < 4; passage++) turns.nextTurn();
    expect(engine.getWeather()).toEqual({ ...first, gustSpeed: 0 });
    expect(next).toHaveBeenCalledTimes(1);
    for (let passage = 0; passage < 4; passage++) turns.nextTurn();
    expect(engine.getWeather()).toEqual({ ...first, gustSpeed: -75 });
    expect(next).toHaveBeenCalledTimes(5);
    expect(hud.mock.calls.map(([, weather]) => weather.gustSpeed)).toEqual([274, 0, -75]);
    engine.stop();
  });

  it("keeps an imposed historical weather for the whole round without drawing", () => {
    const engine = prepareWeatherEngine();
    const weather = { model: "apex-gust-v3" as const, baseSpeed: 10, gustSpeed: -22.375, referenceY: 300 };
    const rollCycle = vi.spyOn(wind, "rollCycleWeather");
    const next = vi.fn(() => 0.5);
    engine.setPlayers(fourPlayers(), { ...makeRoundMap(1, 300), weather });
    setRNG({ next });
    for (let passage = 0; passage < 9; passage++) engine.getTurnManager().nextTurn();
    expect(engine.getWeather()).toEqual(weather);
    expect(rollCycle).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
    engine.stop();
  });

  it("waits for Zeus to finish, skips eliminated passages and draws nothing at round end", () => {
    const engine = prepareWeatherEngine();
    const turns = engine.getTurnManager();
    engine.setPlayers(fourPlayers());
    const first = engine.getWeather();
    const next = vi.fn(() => 0.5);
    setRNG({ next });
    turns.nextTurn(); // p2
    turns.nextTurn(); // p3
    turns.onSpecialTurn = player => player.id === "p1";
    expect(turns.beginTurnAt("p1")).toBe(true); // Zeus interrupts before p4
    expect(engine.getWeather()).toBe(first);
    expect(next).not.toHaveBeenCalled();
    expect(engine.getTankManager().applyZeusStrike("p1", "p4")).toBe(true);
    turns.completeSpecialTurn(false);
    expect(turns.getCurrentPlayer()?.id).toBe("p2");
    expect(next).toHaveBeenCalledOnce();
    expect(engine.getTankManager().applyZeusStrike("p1", "p3")).toBe(true);
    turns.completeSpecialTurn(true);
    expect(next).toHaveBeenCalledOnce();
    engine.stop();
  });

  it("repeats generated weather from a seed across cycles and a new round", () => {
    const run = () => {
      const engine = prepareWeatherEngine();
      const weather = [];
      for (let round = 1; round <= 2; round++) {
        if (round === 1) engine.setPlayers(fourPlayers());
        else expect(engine.startNextRound(undefined, undefined, round)).toBe(true);
        weather.push(engine.getWeather());
        for (let passage = 0; passage < 4; passage++) engine.getTurnManager().nextTurn();
        const next = engine.getWeather();
        expect(next).not.toBe(weather.at(-1));
        expect(next).toMatchObject({
          baseSpeed: weather.at(-1)?.baseSpeed, referenceY: weather.at(-1)?.referenceY,
        });
        weather.push(next);
      }
      engine.stop();
      return weather;
    };
    const sequence = run();
    expect(sequence).toHaveLength(4);
    expect(sequence.every(weather => weather?.model === "gust-v4" && wind.isLocalWeather(weather, 480))).toBe(true);
    expect(run()).toEqual(sequence);
  });

  it("keeps the weather after a Zeus re-anchor while a surviving tank still needs its passage", () => {
    const engine = prepareWeatherEngine();
    const turns = engine.getTurnManager();
    engine.setPlayers(fourPlayers());
    const first = engine.getWeather();
    const next = vi.fn(() => 0.5);
    setRNG({ next });

    turns.nextTurn(); // p2
    turns.nextTurn(); // p3
    turns.onSpecialTurn = player => player.id === "p1";
    expect(turns.beginTurnAt("p1")).toBe(true);
    expect(engine.getTankManager().applyZeusStrike("p1", "p2")).toBe(true);
    turns.completeSpecialTurn(false);
    expect(turns.getCurrentPlayer()?.id).toBe("p3");
    expect(engine.getWeather()).toBe(first);
    expect(next).not.toHaveBeenCalled();

    turns.nextTurn();
    expect(turns.getCurrentPlayer()?.id).toBe("p4");
    expect(engine.getWeather()).toBe(first);
    expect(next).not.toHaveBeenCalled();
    turns.nextTurn();
    expect(turns.getCurrentPlayer()?.id).toBe("p1");
    expect(next).toHaveBeenCalledOnce();
    engine.stop();
  });

  it("clears local weather and initialRoundMap on resetGame without players", () => {
    vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
    const engine = new GameEngine(800, 480, { headless: true, windForce: 0 });
    setRNG(createSeededRNG(18));
    engine.setPlayers([makePlayer({ id: "p1", tank: makeTank("t1", 120, 300) }),
      makePlayer({ id: "p2", tank: makeTank("t2", 620, 300) })]);
    expect(engine.getWeather()).toBeDefined();
    expect(engine.getInitialRoundMap()).not.toBeNull();

    engine.resetGame();

    expect(engine.getWeather()).toBeUndefined();
    expect(engine.getInitialRoundMap()).toBeNull();
    expect(engine.getWindForce()).toBe(0);
  });

  it("stops combat without changing terrain, wind or roster, then resets each tank once after retry", () => {
    vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
    setRNG(createSeededRNG(18));
    const engine = new GameEngine(800, 480);
    engine.setPlayers([makePlayer({ id: "p1", tank: makeTank("t1", 120, 300) }),
      makePlayer({ id: "p2", tank: makeTank("t2", 620, 300) })]);
    const players = engine.getTankManager().getPlayers();
    players[0].money = 555;
    players[0].inventory.NUKE = 2;
    players[0].tank.health = 30;
    const before = structuredClone(players);
    const map = engine.getCombatMap(1);
    const firstTurn = vi.spyOn(engine.getTurnManager(), "startFirstTurn");
    const applyPlayers = vi.spyOn(engine.getTankManager(), "setPlayers");
    vi.spyOn(preparation, "prepareRound").mockReturnValueOnce({ ok: false, reason: "ROUND_PREPARATION_FAILED" });
    expect(() => engine.startNextRound(undefined, undefined, 2)).toThrow("ROUND_PREPARATION_FAILED");
    expect(engine.getCombatMap(1)).toEqual(map);
    expect(engine.getTankManager().getPlayers()).toEqual(before);
    expect(engine.isRoundCombatActive()).toBe(false);
    expect(firstTurn).not.toHaveBeenCalled();
    expect(applyPlayers).not.toHaveBeenCalled();
    expect(engine.startNextRound(undefined, undefined, 2)).toBe(true);
    expect(firstTurn).toHaveBeenCalledOnce();
    expect(applyPlayers).toHaveBeenCalledOnce();
    expect(engine.getTankManager().getPlayers()[0]).toMatchObject({ money: 555, inventory: { NUKE: 2 }, tank: { health: 100 } });
    engine.stop();
  });
});
