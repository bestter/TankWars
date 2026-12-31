import { makeGustV4Weather } from "../../__tests__/helpers";
import { describe, expect, it } from "vitest";
import {
  decodeFireMessage,
  decodeShopBuySellMessage,
  decodeShopReadyMessage,
  hasValidOnlinePlayerNames,
  isShopVisitCounters,
  isStrictOnlineMessage,
  readProtocolVersion,
} from "../protocol";
import { MAX_ACTION_ID_LENGTH } from "../actionId";
import { makePlayer, makeOnlineTank } from "../../__tests__/helpers";

describe("strict online protocol", () => {
  it("validates private advisor nonces, balances and settlement and keeps public counters private", () => {
    const request = { type: "ADVISOR_REQUEST", requestId: 1, turnId: 0, roundNumber: 1 };
    const state = { type: "ADVISOR_STATE", turnId: 0, roundNumber: 1, nextRequestNumber: 2, tokens: 98, purchasedThisVisit: 0 };
    for (const value of [request, state, { ...request, type: "ADVISOR_SETTLE", applied: false },
      { ...request, type: "ADVISOR_RESULT", status: "REFUNDED", tokens: 1 }]) {
      expect(isStrictOnlineMessage(value)).toBe(true);
    }
    for (const value of [{ ...request, requestId: 0 }, { ...request, turnId: -1 },
      { ...state, tokens: 100 }, { ...state, purchasedThisVisit: 1.5 },
      { ...request, type: "ADVISOR_SETTLE", applied: "yes" }]) {
      expect(isStrictOnlineMessage(value)).toBe(false);
    }
    expect(isShopVisitCounters({ p1: { ADVISOR_TOKEN: 1 } })).toBe(false);
  });
  it.each(["__proto__", "constructor", "prototype", "toString", "valueOf"])(
    "refuse l’identifiant de joueur réservé %s dans SHOP_STATE",
    (id) => {
      const player = makePlayer({ id: "player-1", tank: makeOnlineTank(0, 120) });
      const message = {
        type: "SHOP_STATE", shopEpoch: 1, roundNumber: 1, readySlots: [],
        purchasesByPlayerId: {}, aiShopApplied: true,
      };
      expect(isStrictOnlineMessage({ ...message, players: [player] })).toBe(true);
      expect(isStrictOnlineMessage({ ...message, players: [{ ...player, id }] })).toBe(false);
    },
  );

  describe("isInventory via FIRE_REJECTED", () => {
    const validateInventory = (inventory: unknown) => isStrictOnlineMessage({
      type: "FIRE_REJECTED",
      reason: "MALFORMED",
      inventory,
      currentWeapon: "MISSILE",
    });

    it.each(["__proto__", "constructor", "prototype", "toString", "valueOf"])(
      "refuse un actionId entrant en collision avec Object.prototype (%s)",
      (actionId) => {
        expect(decodeFireMessage({
          type: "FIRE",
          actionId,
          command: { angle: 45, power: 50, weaponId: "MISSILE" },
        }).ok).toBe(false);
      },
    );

    it("refuse les clés prototype-polluting dans les enregistrements JSON", () => {
      const protoPayload = JSON.parse('{"type":"SHOP_STATE","shopEpoch":1,"roundNumber":1,"readySlots":[],"players":[],"purchasesByPlayerId":{"__proto__":{"MISSILE":1}},"aiShopApplied":true}');
      expect(isStrictOnlineMessage(protoPayload)).toBe(false);
      const constructorPayload = JSON.parse('{"type":"FIRE_REJECTED","reason":"MALFORMED","inventory":{"constructor":1},"currentWeapon":"MISSILE"}');
      expect(isStrictOnlineMessage(constructorPayload)).toBe(false);
      const toStringShopPayload = JSON.parse('{"type":"SHOP_STATE","shopEpoch":1,"roundNumber":1,"readySlots":[],"players":[],"purchasesByPlayerId":{"toString":{"MISSILE":1}},"aiShopApplied":true}');
      expect(isStrictOnlineMessage(toStringShopPayload)).toBe(false);
      const valueOfEarningsPayload = JSON.parse('{"type":"SHOT_EARNINGS_APPLIED","shotId":1,"economicRevision":1,"roundEarningsByPlayer":{"valueOf":10},"awards":[],"balances":[],"hasEarnings":false,"blockDurationMs":0,"roundOutcome":{"isRoundEnd":false,"isDraw":false,"roundWinnerId":null}}');
      expect(isStrictOnlineMessage(valueOfEarningsPayload)).toBe(false);
    });

    it("accepte un inventaire vide et les quantités entières aux bornes", () => {
      expect(validateInventory({})).toBe(true);
      expect(validateInventory({ MISSILE: 0, NUKE: Number.MAX_SAFE_INTEGER })).toBe(true);
    });

    it("refuse une arme inconnue après une entrée valide", () => {
      expect(validateInventory({ MISSILE: 1, LASER: 1 })).toBe(false);
    });

    it.each([-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "1"])(
      "refuse la quantité invalide %s",
      (count) => {
        expect(validateInventory({ MISSILE: 1, NUKE: count })).toBe(false);
      },
    );

    it.each([[], null, 1, "inventory", true, undefined])(
      "refuse un inventaire non-record : %s",
      (inventory) => {
        expect(validateInventory(inventory)).toBe(false);
      },
    );
  });

  describe("isShopVisitCounters via SHOP_STATE", () => {
    const validateCounters = (purchasesByPlayerId: unknown) => isStrictOnlineMessage({
      type: "SHOP_STATE",
      shopEpoch: 3,
      roundNumber: 2,
      readySlots: [],
      players: [],
      purchasesByPlayerId,
      aiShopApplied: true,
    });

    // Empty counters and a single player's purchases are covered below.
    it("accepte plusieurs joueurs, dont un sans achats, et les bornes entières", () => {
      expect(validateCounters({
        p1: {},
        p2: { MISSILE: 0, NUKE: Number.MAX_SAFE_INTEGER },
        p3: { GRENADE: 2 },
      })).toBe(true);
    });

    it.each([[], null, 1, "counters", true, undefined])(
      "refuse des compteurs non-record au premier ou au deuxième niveau : %s",
      (counters) => {
        expect(validateCounters(counters)).toBe(false);
        expect(validateCounters({ p1: { MISSILE: 1 }, p2: counters })).toBe(false);
      },
    );

    it("refuse une arme inconnue après un joueur et une entrée valides", () => {
      expect(validateCounters({ p1: {}, p2: { MISSILE: 1, LASER: 1 } })).toBe(false);
    });

    it.each([-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "1"])(
      "refuse le compteur invalide %s",
      (count) => {
        expect(validateCounters({ p1: {}, p2: { MISSILE: 1, NUKE: count } })).toBe(false);
      },
    );
  });

  it("accepts a complete SHOT identity", () => {
    expect(isStrictOnlineMessage({
      type: "SHOT",
      physicsSeed: 1, eventSequence: 1,
      actionId: "fire-4",
      shotId: 4,
      roundNumber: 2,
      shotNumberInRound: 1,
      isFirstShotOfRound: true,
      slot: 0,
      ownerId: "p1",
      command: { angle: 45, power: 60, weaponId: "MISSILE" },
      weather: makeGustV4Weather(),
      weatherCycle: 1,
    })).toBe(true);
  });

  it("rejects malformed, decimal, and unknown-weapon payloads", () => {
    expect(isStrictOnlineMessage({ type: "SHOT_EARNINGS", shotId: 1, authorityEpoch: 1, awards: [{ playerId: "p1", amount: 1.5 }], deadSlots: [false], directHitVictimIds: [], roundOutcome: { isRoundEnd: false, isDraw: false, roundWinnerId: null } })).toBe(false);
    expect(isStrictOnlineMessage({ type: "SHOT", actionId: "fire-1", shotId: 1, roundNumber: 1, shotNumberInRound: 1, isFirstShotOfRound: true, slot: 0, ownerId: "p1", command: { angle: 0, power: 1, weaponId: "LASER" } })).toBe(false);
  });

  it("accepts strict Zeus events and rejects Zeus as a FireCommand weapon", () => {
    expect(isStrictOnlineMessage({
      type: "ZEUS_APPOINTED",
      roundNumber: 1, eventSequence: 1, afterShotId: 0,
      appointmentId: 1,
      zeusId: "p2",
      zeusSlot: 1,
      rotationSlots: [1, 2, 0],
    })).toBe(true);
    expect(isStrictOnlineMessage({
      type: "ZEUS_STRIKE",
      roundNumber: 1, eventSequence: 2, afterShotId: 0,
      strikeId: 4,
      zeusId: "p2",
      targetId: "p1",
      resolveAt: 1000,
    })).toBe(true);
    expect(isStrictOnlineMessage({
      type: "ZEUS_STRIKE_APPLIED",
      economicRevision: 1, roundEarningsByPlayer: { "player-2": 88 },
      roundNumber: 1, eventSequence: 3, afterShotId: 0,
      strikeId: 4,
      zeusId: "p2",
      targetId: "p1",
      award: { playerId: "p2", amount: 75 },
      balances: [{ playerId: "p2", money: 325 }],
      deadSlots: [true, false],
      roundOutcome: { isRoundEnd: true, isDraw: false, roundWinnerId: "p2" },
      nextPlayerIndex: null,
      weather: makeGustV4Weather(),
      weatherCycle: 1,
    })).toBe(true);
    expect(isStrictOnlineMessage({
      type: "ZEUS_STATE",
      activeZeusId: "p2",
      currentPlayerIndex: 1,
      rotationSlots: [1, 0],
      deadSlots: [false, false],
      activeStrike: null,
      lastAppliedStrikeId: 0,
    })).toBe(true);
    expect(isStrictOnlineMessage({
      type: "SHOT",
      physicsSeed: 1, eventSequence: 1,
      actionId: "fire-1",
      shotId: 1,
      roundNumber: 1,
      shotNumberInRound: 1,
      isFirstShotOfRound: true,
      slot: 0,
      ownerId: "p1",
      command: { angle: 45, power: 50, weaponId: "ZEUS_LIGHTNING" },
    })).toBe(false);
  });

  it("décode les intentions boutique et omet les champs malformés du refus", () => {
    expect(
      decodeShopBuySellMessage({
        type: "SHOP_BUY_SELL",
        shopEpoch: 2,
        actionId: "buy-1",
        weaponId: "NUKE",
        delta: 1,
      }),
    ).toMatchObject({ ok: true });

    expect(
      decodeShopBuySellMessage({
        type: "SHOP_BUY_SELL",
        shopEpoch: 2,
        actionId: "buy-2",
        weaponId: "LASER",
        delta: 2,
      }),
    ).toEqual({
      ok: false,
      rejection: {
        type: "SHOP_REJECTED",
        shopEpoch: 2,
        actionId: "buy-2",
        reason: "MALFORMED",
      },
    });

    expect(
      decodeShopReadyMessage({ type: "SHOP_READY", shopEpoch: 2 }),
    ).toEqual({
      ok: false,
      rejection: {
        type: "SHOP_REJECTED",
        shopEpoch: 2,
        reason: "MALFORMED",
      },
    });
  });

  it("valide FIRE et SHOP_STATE et refuse l’ancien rattrapage partiel", () => {
    expect(
      decodeFireMessage({
        type: "FIRE",
        actionId: "fire-1",
        command: { angle: 45, power: 50, weaponId: "NUKE" },
      }),
    ).toMatchObject({ ok: true });
    expect(
      decodeFireMessage({
        type: "FIRE",
        actionId: "fire-2",
        command: { angle: 45, power: 50, weaponId: "LASER" },
      }),
    ).toEqual({ ok: false, actionId: "fire-2" });

    expect(
      isStrictOnlineMessage({
        type: "SHOP_STATE",
        shopEpoch: 3,
        roundNumber: 2,
        readySlots: [0],
        players: [],
        purchasesByPlayerId: { p1: { NUKE: 1 } },
        aiShopApplied: true,
      }),
    ).toBe(true);
    expect(
      isStrictOnlineMessage({
        type: "SHOT_CATCH_UP",
        roundNumber: 2,
        activeShotId: null,
        shots: [],
        lastFireResult: null,
      }),
    ).toBe(false);
  });

  it("borne la puissance des FIRE stricts et accepte les limites inclusives", () => {
    for (const [index, power] of [-1, 101, Infinity, NaN].entries()) {
      const actionId = `strict-power-invalid-${index}`;
      expect(
        decodeFireMessage({
          type: "FIRE",
          actionId,
          command: { angle: 45, power, weaponId: "MISSILE" },
        }),
      ).toEqual({ ok: false, actionId });
    }

    for (const power of [0, 100]) {
      expect(
        decodeFireMessage({
          type: "FIRE",
          actionId: `strict-power-${power}`,
          command: { angle: 45, power, weaponId: "MISSILE" },
        }),
      ).toMatchObject({ ok: true });
    }
  });

  it("borne l'angle des FIRE stricts et accepte les limites inclusives", () => {
    for (const [index, angle] of [-361, 361, Infinity, NaN].entries()) {
      const actionId = `strict-angle-invalid-${index}`;
      expect(
        decodeFireMessage({
          type: "FIRE",
          actionId,
          command: { angle, power: 50, weaponId: "MISSILE" },
        }),
      ).toEqual({ ok: false, actionId });
    }

    for (const angle of [-360, 360]) {
      expect(
        decodeFireMessage({
          type: "FIRE",
          actionId: `strict-angle-${angle}`,
          command: { angle, power: 50, weaponId: "MISSILE" },
        }),
      ).toMatchObject({ ok: true });
    }
  });

  it("applique les bornes partagées aux SHOT autoritaires", () => {
    const makeShot = (angle: number, power: number) => ({
      type: "SHOT",
      physicsSeed: 1, eventSequence: 1,
      actionId: "fire-bounds",
      shotId: 9,
      roundNumber: 2,
      shotNumberInRound: 1,
      isFirstShotOfRound: true,
      slot: 0,
      ownerId: "p1",
      command: { angle, power, weaponId: "MISSILE" },
      weather: makeGustV4Weather(),
      weatherCycle: 1,
    });

    expect(isStrictOnlineMessage(makeShot(-360, 0))).toBe(true);
    expect(isStrictOnlineMessage(makeShot(360, 100))).toBe(true);
    expect(isStrictOnlineMessage(makeShot(-361, 50))).toBe(false);
    expect(isStrictOnlineMessage(makeShot(361, 50))).toBe(false);
    expect(isStrictOnlineMessage(makeShot(45, -1))).toBe(false);
    expect(isStrictOnlineMessage(makeShot(45, 101))).toBe(false);
  });

  it("borne les actionId réseau à 64 caractères", () => {
    const maxLengthId = "a".repeat(MAX_ACTION_ID_LENGTH);
    const overlongId = "b".repeat(MAX_ACTION_ID_LENGTH + 1);
    const command = { angle: 45, power: 50, weaponId: "MISSILE" } as const;

    expect(
      decodeFireMessage({ type: "FIRE", actionId: maxLengthId, command }),
    ).toMatchObject({ ok: true });
    expect(
      decodeFireMessage({ type: "FIRE", actionId: overlongId, command }),
    ).toEqual({ ok: false });
    expect(
      decodeFireMessage({ type: "FIRE", actionId: ` ${"a".repeat(62)}`, command }),
    ).toEqual({ ok: false });
    expect(
      decodeFireMessage({ type: "FIRE", actionId: `\u00a0${"a".repeat(62)}`, command }),
    ).toEqual({ ok: false });
    expect(
      decodeShopBuySellMessage({
        type: "SHOP_BUY_SELL",
        shopEpoch: 1,
        actionId: overlongId,
        weaponId: "GRENADE",
        delta: 1,
      }),
    ).toEqual({
      ok: false,
      rejection: {
        type: "SHOP_REJECTED",
        shopEpoch: 1,
        weaponId: "GRENADE",
        delta: 1,
        reason: "MALFORMED",
      },
    });
    expect(
      isStrictOnlineMessage({
        type: "SHOT",
      physicsSeed: 1, eventSequence: 1,
        actionId: `ai-${crypto.randomUUID()}`,
        shotId: 8,
        roundNumber: 1,
        shotNumberInRound: 1,
        isFirstShotOfRound: true,
        slot: 1,
        ownerId: "p2",
        command,
        weather: makeGustV4Weather(),
        weatherCycle: 1,
      }),
    ).toBe(true);
  });

  it("valide l'ack boutique optionnel par slot et actionId", () => {
    expect(
      isStrictOnlineMessage({
        type: "SHOP_STATE",
        shopEpoch: 3,
        roundNumber: 2,
        readySlots: [],
        players: [],
        purchasesByPlayerId: {},
        aiShopApplied: true,
        acknowledgedAction: { slot: 0, actionId: "shop-action-1" },
      }),
    ).toBe(true);
    expect(
      isStrictOnlineMessage({
        type: "SHOP_STATE",
        shopEpoch: 3,
        roundNumber: 2,
        readySlots: [],
        players: [],
        purchasesByPlayerId: {},
        aiShopApplied: true,
        acknowledgedAction: { slot: 0, actionId: " shop-action-1" },
      }),
    ).toBe(false);
  });

  it("valide JOIN_NAME_REJECTED : motif, nom renvoyé borné et noms réservés uniques (#491)", () => {
    const valid = { type: "JOIN_NAME_REJECTED", reason: "DUPLICATE", name: "alice", takenNames: ["Alice", "Robo"] };
    expect(isStrictOnlineMessage(valid)).toBe(true);
    expect(isStrictOnlineMessage({ ...valid, reason: "EMPTY", name: "" })).toBe(true);
    expect(isStrictOnlineMessage({ ...valid, reason: "MALFORMED", name: "" })).toBe(true);
    expect(isStrictOnlineMessage({ ...valid, reason: "TOO_LONG", name: "X".repeat(64) })).toBe(true);
    expect(isStrictOnlineMessage({ ...valid, reason: "TOO_LONG", name: "Bob" })).toBe(true);
    expect(isStrictOnlineMessage({ ...valid, name: "😀" })).toBe(true);
    expect(isStrictOnlineMessage({ ...valid, takenNames: [] })).toBe(true);
    for (const invalid of [
      { ...valid, reason: "TAKEN" },
      { ...valid, reason: "EMPTY", name: "Alice" },
      { ...valid, reason: "MALFORMED", name: "\ud83d" },
      { ...valid, reason: "TOO_LONG", name: `${"X".repeat(17)}\ude00` },
      { ...valid, name: "Alice\ud83d" },
      { ...valid, takenNames: ["A\ud83d"] },
      { ...valid, name: " alice" },
      { ...valid, name: "X".repeat(65) },
      { ...valid, name: 42 },
      { ...valid, takenNames: ["Alice", "alice"] },
      { ...valid, takenNames: [" Alice"] },
      { ...valid, takenNames: ["X".repeat(17)] },
      { ...valid, takenNames: ["A", "B", "C", "D", "E"] },
      { ...valid, takenNames: "Alice" },
    ]) {
      expect(isStrictOnlineMessage(invalid)).toBe(false);
    }
  });

  it("exige des noms valides et uniques dans les rosters en ligne (#491)", () => {
    const players = [
      makePlayer({ id: "p1", name: "Alice", tank: makeOnlineTank(0, 120) }),
      makePlayer({ id: "p2", name: "Robo", isHuman: false, tank: makeOnlineTank(1, 620) }),
    ];
    const update = { type: "STATE_UPDATE", currentPlayerIndex: 0, roundEnded: false, players };
    expect(hasValidOnlinePlayerNames(players)).toBe(true);
    expect(isStrictOnlineMessage(update)).toBe(true);
    for (const name of ["ALICE", " Robo", "", "X".repeat(17), "A\ud83d"]) {
      const renamed = [players[0], { ...players[1], name }];
      expect(hasValidOnlinePlayerNames(renamed)).toBe(false);
      expect(isStrictOnlineMessage({ ...update, players: renamed })).toBe(false);
    }
  });

  it("exige protocolVersion sur REQUEST_GAME_START et accepte PROTOCOL_MISMATCH", () => {
    expect(
      isStrictOnlineMessage({
        type: "REQUEST_GAME_START",
        roundNumber: 1,
        lastSeenShotId: 0,
        lastAppliedShopEpoch: 0,
      }),
    ).toBe(false);
    expect(
      isStrictOnlineMessage({
        type: "REQUEST_GAME_START",
        protocolVersion: 4,
        roundNumber: 1,
        lastSeenShotId: 0,
        lastAppliedShopEpoch: 0,
      }),
    ).toBe(false);
    expect(
      isStrictOnlineMessage({
        type: "REQUEST_GAME_START",
        protocolVersion: 8,
        roundNumber: 1,
        lastSeenShotId: 0,
        lastAppliedShopEpoch: 0,
      }),
    ).toBe(false);
    expect(
      isStrictOnlineMessage({
        type: "REQUEST_GAME_START",
        protocolVersion: 9,
        roundNumber: 1,
        lastSeenShotId: 0,
        lastAppliedShopEpoch: 0,
      }),
    ).toBe(false);
    expect(
      isStrictOnlineMessage({
        type: "REQUEST_GAME_START",
        protocolVersion: 10,
        roundNumber: 1,
        lastSeenShotId: 0,
        lastAppliedShopEpoch: 0,
      }),
    ).toBe(true);
    expect(
      isStrictOnlineMessage({
        type: "PROTOCOL_MISMATCH",
        requiredVersion: 1,
        receivedVersion: null,
      }),
    ).toBe(true);
    expect(
      isStrictOnlineMessage({
        type: "GAME_START",
        protocolVersion: 7,
        currentPlayerIndex: 0,
      }),
    ).toBe(false);
    expect(readProtocolVersion({ type: "GAME_START" })).toBeNull();
    expect(
      readProtocolVersion({ type: "GAME_START", protocolVersion: 7 }),
    ).toBe(7);
  });


  it("validates free-round confirmation identities and distinct human seats", () => {
    const confirmed = { type: "ROUND_READY_STATE", roundNumber: 1, humanSlots: [0, 2], readySlots: [2],
      preparationFailed: false };
    expect(isStrictOnlineMessage({ type: "ROUND_READY", roundNumber: 1 })).toBe(true);
    expect(isStrictOnlineMessage({ type: "ROUND_READY", roundNumber: 0 })).toBe(false);
    expect(isStrictOnlineMessage(confirmed)).toBe(true);
    expect(isStrictOnlineMessage({ ...confirmed, readySlots: [2, 2] })).toBe(false);
    expect(isStrictOnlineMessage({ ...confirmed, readySlots: [1] })).toBe(false);
    expect(isStrictOnlineMessage({ ...confirmed, humanSlots: [0, 4] })).toBe(false);
    expect(isStrictOnlineMessage({ ...confirmed, humanSlots: [2, 2] })).toBe(false);
    expect(isStrictOnlineMessage({ ...confirmed, humanSlots: [], readySlots: [] })).toBe(false);
    expect(isStrictOnlineMessage({ ...confirmed, preparationFailed: true })).toBe(false);
    expect(isStrictOnlineMessage({ ...confirmed, preparationFailed: true, readySlots: [2, 0] })).toBe(true);
    expect(isStrictOnlineMessage({ ...confirmed, preparationFailed: true, writeFailure: "TRANSITION", readySlots: [2, 0] })).toBe(false);
    expect(isStrictOnlineMessage({ ...confirmed, writeFailure: "CONFIRMATION" })).toBe(true);
    expect(isStrictOnlineMessage({ ...confirmed, writeFailure: "TRANSITION" })).toBe(false);
    expect(isStrictOnlineMessage({ ...confirmed, writeFailure: "TRANSITION", readySlots: [2, 0] })).toBe(true);
    expect(isStrictOnlineMessage({ ...confirmed, writeFailure: "CONFIRMATION", readySlots: [2, 0] })).toBe(false);
    expect(isStrictOnlineMessage({ ...confirmed, writeFailure: "UNKNOWN" })).toBe(false);
  });

  it("rejects legacy FIRE and shop intentions without an adapter", () => {
    for (const payload of [
      { type: "FIRE", command: { angle: 45, power: 50, weaponId: "MISSILE" } },
      { type: "SHOP_BUY_SELL", player: { id: "p1" }, slot: 0 },
      { type: "SHOP_ADVANCE", nextIndex: 1 },
      { type: "SHOP_READY" },
    ]) expect(isStrictOnlineMessage(payload)).toBe(false);
  });

  it("valide les métadonnées optionnelles de séquence sur STATE_UPDATE et ZEUS_STATE", () => {
    const baseStateUpdate = {
      type: "STATE_UPDATE",
      currentPlayerIndex: 0,
      roundEnded: false,
    };
    const baseZeusState = {
      type: "ZEUS_STATE",
      activeZeusId: null,
      currentPlayerIndex: 0,
      rotationSlots: [],
      deadSlots: [false, false],
      activeStrike: null,
      lastAppliedStrikeId: 0,
    };

    expect(isStrictOnlineMessage(baseStateUpdate)).toBe(true);
    expect(isStrictOnlineMessage({
      ...baseStateUpdate,
      roundNumber: 1,
      eventSequence: 2,
      economicRevision: 3,
    })).toBe(true);
    expect(isStrictOnlineMessage({ ...baseStateUpdate, eventSequence: -1 })).toBe(false);
    expect(isStrictOnlineMessage({ ...baseStateUpdate, roundNumber: 1.5 })).toBe(false);
    expect(isStrictOnlineMessage({ ...baseStateUpdate, economicRevision: NaN })).toBe(false);

    expect(isStrictOnlineMessage(baseZeusState)).toBe(true);
    expect(isStrictOnlineMessage({
      ...baseZeusState,
      roundNumber: 1,
      eventSequence: 2,
    })).toBe(true);
    expect(isStrictOnlineMessage({ ...baseZeusState, eventSequence: -1 })).toBe(false);
    expect(isStrictOnlineMessage({ ...baseZeusState, roundNumber: 1.5 })).toBe(false);
  });
});
