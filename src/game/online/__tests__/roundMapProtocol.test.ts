import { describe, expect, it } from "vitest";
import { makeGustV4Weather, makePlayer, makeRoundMap, makeTank } from "../../__tests__/helpers";
import { isPlayers, isStrictOnlineMessage, ONLINE_PROTOCOL_VERSION, type GameStartMessage } from "../protocol";
import { VGA_PALETTE } from "../../../types/game";

function start(): GameStartMessage {
  return { type: "GAME_START", protocolVersion: ONLINE_PROTOCOL_VERSION, freeWeapons: false, freeAdvisor: true, currentPlayerIndex: 0, map: makeRoundMap(),
    players: [makePlayer({ tank: makeTank("t1", 120, 300, { color: VGA_PALETTE.BLUE }) }),
      makePlayer({ id: "p2", name: "Player 2", tank: makeTank("t2", 620, 300, { color: VGA_PALETTE.RED }) })] };
}

describe("mandatory v2 round maps", () => {
  it.each([VGA_PALETTE.CYAN, VGA_PALETTE.BLUE])("rejects non-seat or duplicate color %s only on the wire", (color) => {
    const message = start();
    message.players[1].tank.color = color;
    expect(isPlayers(message.players)).toBe(true); // Local archives still accept VGA colors.
    expect(isStrictOnlineMessage(message)).toBe(false);
    expect(isStrictOnlineMessage({ type: "STATE_UPDATE", currentPlayerIndex: 0, roundEnded: false,
      players: message.players })).toBe(false);
    const transition = { completedRoundNumber: 1, nextRoundNumber: 2, map: makeRoundMap(2), players: message.players };
    expect(isStrictOnlineMessage({ ...transition, type: "FREE_ROUND_START" })).toBe(false);
    expect(isStrictOnlineMessage({ ...transition, type: "SHOP_FINISH", shopEpoch: 1 })).toBe(false);
  });

  it("accepts a complete initial map and rejects missing/older version contracts", () => {
    expect(isStrictOnlineMessage(start())).toBe(true);
    expect(isStrictOnlineMessage({ ...start(), freeAdvisor: false })).toBe(true);
    expect(isStrictOnlineMessage({ ...start(), freeAdvisor: undefined })).toBe(false);
    expect(isStrictOnlineMessage({ ...start(), freeAdvisor: 'false' })).toBe(false);
    expect(isStrictOnlineMessage({ ...start(), freeWeapons: true })).toBe(true);
    expect(isStrictOnlineMessage({ ...start(), freeWeapons: undefined })).toBe(false);
    expect(isStrictOnlineMessage({ ...start(), freeWeapons: 'true' })).toBe(false);
    expect(isStrictOnlineMessage({ ...start(), freeWeapons: true, freeAdvisor: false })).toBe(false);
    expect(isStrictOnlineMessage({ ...start(), protocolVersion: 9 })).toBe(false);
    expect(isStrictOnlineMessage({ ...start(), protocolVersion: 7 })).toBe(false);
    expect(isStrictOnlineMessage({ ...start(), protocolVersion: 6 })).toBe(false);
    expect(isStrictOnlineMessage({ ...start(), map: undefined })).toBe(false);
    expect(isStrictOnlineMessage({ ...start(), protocolVersion: 1 })).toBe(false);
    expect(isStrictOnlineMessage({ ...start(), protocolVersion: 3 })).toBe(false);
    expect(isStrictOnlineMessage({ ...start(), protocolVersion: 4 })).toBe(false);
    expect(isStrictOnlineMessage({ ...start(), players: [] })).toBe(false);
  });

  it("accepts a free transition only for the following round with a conforming map and roster", () => {
    const message = { type: "FREE_ROUND_START", completedRoundNumber: 1, nextRoundNumber: 2,
      map: makeRoundMap(2), players: start().players };
    expect(isStrictOnlineMessage(message)).toBe(true);
    expect(isStrictOnlineMessage({ ...message, completedRoundNumber: 0 })).toBe(false);
    expect(isStrictOnlineMessage({ ...message, map: makeRoundMap(3) })).toBe(false);
    expect(isStrictOnlineMessage({ ...message, players: [] })).toBe(false);
  });

  it("rejects malformed arrays, dimensions, materials, nonfinite values, non-gust-v4 weather and round identities", () => {
    for (const fields of [
      { heights: [] }, { materials: [] }, { width: 801 }, { height: 481 },
      { roundNumber: 0 }, { roundNumber: 1.5 }, { wind: Infinity }, { wind: 53 }, { wind: 10 },
      { weather: undefined },
      { weather: { model: "apex-gust-v3", baseSpeed: 20, gustSpeed: 30, referenceY: 300 } },
      { weather: { model: "quadratic-v1", baseSpeed: 20, gustSpeed: 30, referenceY: 300 } },
      { weather: { ...makeGustV4Weather(), gustSpeed: 3 } },
      { weather: { ...makeGustV4Weather(), referenceY: 481 } },
      { heights: new Array(800).fill(NaN) }, { heights: new Array(800).fill(481) },
      { materials: new Array(800).fill("LAVA") }, { heights: new Array(800) },
    ]) expect(isStrictOnlineMessage({ ...start(), map: { ...makeRoundMap(), ...fields } })).toBe(false);
  });

  it("rejects duplicate identities, invalid tanks, mixed bases and misplaced initial positions", () => {
    for (const modify of [
      (s: GameStartMessage) => { s.players[1].id = s.players[0].id; },
      (s: GameStartMessage) => { s.players[1].tank.id = s.players[0].tank.id; },
      (s: GameStartMessage) => { s.players[1].tank.position.x = 120; },
      (s: GameStartMessage) => { s.players[1].tank.position.x = NaN; },
      (s: GameStartMessage) => { s.players[1].tank.position.y = 299; },
      (s: GameStartMessage) => { s.players[1].tank.shield = Infinity; },
      (s: GameStartMessage) => { s.players[1].tank.health = -1; },
      (s: GameStartMessage) => { s.map.materials[130] = "ROCK"; },
    ]) {
      const message = start(); modify(message);
      expect(isStrictOnlineMessage(message)).toBe(false);
    }
  });

  it("correlates SHOP_FINISH map, completed round and next round", () => {
    const finish = { type: "SHOP_FINISH", shopEpoch: 1, completedRoundNumber: 1, nextRoundNumber: 2,
      players: start().players, map: makeRoundMap(2) };
    expect(isStrictOnlineMessage(finish)).toBe(true);
    expect(isStrictOnlineMessage({ ...finish, map: makeRoundMap(1) })).toBe(false);
    expect(isStrictOnlineMessage({ ...finish, nextRoundNumber: 3 })).toBe(false);
  });
});
