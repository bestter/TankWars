// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { makeGustV4Weather, makeOnlineTank, makePlayer, makeRoundMap } from "../../game/__tests__/helpers";
import { GameEngine } from "../../game/engine/GameEngine";
import { clearOnlineSession, readOnlineSession } from "../../utils/onlineSession";
import { createEmptyShopSession } from "../gameCanvasReducer";
import { usePersistOnlineCanvas } from "../usePersistOnlineCanvas";

afterEach(() => { clearOnlineSession(); });

it("saves the engine's new round despite stale React weather and retains the last coherent session", () => {
  const engine = new GameEngine(800, 480);
  engine.setLocalMatch(false);
  const players = [
    makePlayer({ id: "a", name: "Alice", tank: makeOnlineTank(0, 120) }),
    makePlayer({ id: "b", name: "Bob", tank: makeOnlineTank(1, 620) }),
  ];
  const initialMap = makeRoundMap();
  engine.restoreRoundTerrain(initialMap);
  const opts: Parameters<typeof usePersistOnlineCanvas>[0] = {
    gameMode: "online", freeWeapons: false, roomId: "room-test", slot: 0, token: "token", localPlayerId: "a",
    gamePhase: "COMBAT", currentManche: 1, uiPlayers: players, shopPlayers: [], currentShopIndex: 0,
    roundResult: null, lastRoundOutcome: null, canvasWind: 0, canvasWeather: initialMap.weather, initialMap,
    earningsOverlay: null, shopSession: createEmptyShopSession(), lastAppliedShopEpoch: 0,
    lastCompletedRoundNumber: 0, lastSeenShotId: 0, pendingFireIntent: null, fireRejection: null,
    engineRef: { current: engine }, authoritySlotRef: { current: 0 }, authorityEpochRef: { current: 1 },
    lastAppliedShotIdRef: { current: 0 }, lastAppliedZeusStrikeIdRef: { current: 0 },
  };
  const { rerender, unmount } = renderHook(usePersistOnlineCanvas, { initialProps: opts });
  expect(readOnlineSession()?.canvas.currentManche).toBe(1);

  const opening = makeGustV4Weather({ baseSpeed: 40, gustSpeed: 80 });
  engine.restoreRoundTerrain(makeRoundMap(2, 300, opening));
  rerender({ ...opts, lastCompletedRoundNumber: 1 });
  expect(readOnlineSession()?.canvas.currentManche).toBe(1);

  const current = { ...opening, gustSpeed: -95 };
  engine.setWindForce(0, current);
  const roundTwo = { ...opts, currentManche: 2, lastCompletedRoundNumber: 1 };
  rerender(roundTwo);
  const saved = readOnlineSession();
  expect(saved?.meta.initialMap?.weather).toEqual(opening);
  expect(saved?.canvas.map.weather).toEqual(current);
  expect(saved?.canvas.weather).toEqual(current);

  engine.setWindForce(0, { ...current, referenceY: 310 });
  rerender({ ...roundTwo, canvasWeather: current });
  expect(readOnlineSession()).toEqual(saved);
  unmount();
});
