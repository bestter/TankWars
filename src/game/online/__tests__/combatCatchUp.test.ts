import { describe, expect, it } from "vitest";
import { makeGustV4Weather, makePlayer, makeRoundMap, makeTank } from "../../__tests__/helpers";
import { CombatCatchUpAssembler, fragmentCombat, validatedCombatSuffix, type CombatSnapshot } from "../combatCatchUp";
import { encodedCombatBytes, MAX_COMBAT_MESSAGE_BYTES } from "../combatTransport";
import { isStrictOnlineMessage, type ShotMessage } from "../protocol";

function snapshot(count = 0): CombatSnapshot {
  const players = [makePlayer({ id: "a", name: "Player a", tank: makeTank("a", 120, 300, { color: "#5555FF" }) }), makePlayer({ id: "b", name: "Player b", tank: makeTank("b", 650, 300, { color: "#FF5555" }) })];
  return { freeWeapons: false, freeAdvisor: true, roundNumber: 1, map: makeRoundMap(),
    weather: makeGustV4Weather(), weatherCycle: 1,
    initialPlayers: players, players,
    currentPlayerIndex: 0, economicRevision: 12, roundEarningsByPlayer: { a: 20, b: 0 },
    activeShotId: null, activeShot: null, authoritySlot: 0, authorityEpoch: 2,
    zeus: { type: "ZEUS_STATE", activeZeusId: null, currentPlayerIndex: 0, rotationSlots: [], deadSlots: [false, false], activeStrike: null, lastAppliedStrikeId: 0 },
    events: Array.from({ length: count }, (_, index) => ({ type: "SHOT", actionId: `action-${index + 1}`, shotId: index + 1,
      eventSequence: index + 1, roundNumber: 1, physicsSeed: index, shotNumberInRound: index + 1,
      isFirstShotOfRound: index === 0, ownerId: "a", slot: 0, command: { angle: 45, power: 50, weaponId: "MISSILE" },
      weather: makeGustV4Weather(), weatherCycle: 1 })),
  };
}

describe("coherent bounded combat transport", () => {
  it.each([
    { journalCycle: 1, gustSpeed: 0 },
    { journalCycle: 1, gustSpeed: 190 },
    { journalCycle: 2, gustSpeed: 190 },
  ])("rejects a mismatch between the active shot (cycle 2, gust $gustSpeed) and its calm journal entry (cycle $journalCycle)", ({ journalCycle, gustSpeed }) => {
    const source = snapshot(1);
    const event = source.events[0];
    if (event.type !== "SHOT") throw new Error("Missing shot fixture");
    event.weatherCycle = journalCycle;
    const weather = makeGustV4Weather({ gustSpeed });
    source.weatherCycle = 2;
    source.weather = weather;
    source.activeShotId = event.shotId;
    source.activeShot = {
      ...event, weather, weatherCycle: 2, shooterSettled: false, earningsApplied: false,
      releaseAt: null, zeusEvaluated: false, appointment: null,
    };
    const restore = () => {
      const assembler = new CombatCatchUpAssembler();
      return fragmentCombat(source, "active-weather").map(part => assembler.accept(part)).at(-1);
    };
    expect(() => restore()).toThrow("Invalid active shot");
    source.events = [{ ...event, weather, weatherCycle: 2 }];
    expect(restore()?.activeShot).toEqual(source.activeShot);
  });

  it.each(["players", "completedShop"])("rejects a different seat color in the recovered %s", (field) => {
    const source = snapshot();
    const changed = structuredClone(source.players);
    changed[1].tank.color = "#B300FF";
    if (field === "players") source.players = changed;
    else source.completedShop = {
      type: "SHOP_FINISH", shopEpoch: 1, completedRoundNumber: 0, nextRoundNumber: 1,
      map: source.map, players: changed,
    };
    const assembler = new CombatCatchUpAssembler();
    expect(() => {
      for (const message of fragmentCombat(source, "conflicting-colors")) assembler.accept(message);
    }).toThrow(field === "players" ? "Invalid combat roster" : "Invalid shop recovery");
  });

  it("fragments the base and an unlimited round journal with envelopes under 64 KiB", () => {
    const source = snapshot(2000);
    const messages = fragmentCombat(source, "batch");
    expect(messages.filter((m) => m.type === "COMBAT_CATCH_UP_FRAGMENT" && m.kind === "BASE").length).toBeGreaterThan(1);
    expect(messages.filter((m) => m.type === "COMBAT_CATCH_UP_FRAGMENT" && m.kind === "EVENTS").length).toBeGreaterThan(1);
    expect(messages.every((m) => encodedCombatBytes(m) <= MAX_COMBAT_MESSAGE_BYTES)).toBe(true);
    for (const message of messages) expect(isStrictOnlineMessage(message)).toBe(true);
    source.players[0].money = 0;
    const assembler = new CombatCatchUpAssembler();
    let rebuilt: CombatSnapshot | null = null;
    for (const message of messages) rebuilt = assembler.accept(message) ?? rebuilt;
    expect(rebuilt?.events).toHaveLength(2000);
    expect(rebuilt?.players[0].money).toBe(1000);
    expect(rebuilt?.roundEarningsByPlayer).toEqual({ a: 20, b: 0 });
    expect(assembler.accept(messages[0])).toBeNull();
  });

  it("validates the recovered free-round result and readiness against the room roster", () => {
    const source = snapshot();
    source.freeWeapons = true;
    source.initialPlayers[1].isHuman = false;
    source.freeRoundEnd = { isDraw: true, roundWinnerId: null, ready: {
      type: "ROUND_READY_STATE", roundNumber: 1, humanSlots: [0], readySlots: [], preparationFailed: false,
    } };
    const restore = (value: CombatSnapshot) => {
      const assembler = new CombatCatchUpAssembler();
      return fragmentCombat(value, "free-round").map((message) => assembler.accept(message)).at(-1);
    };
    expect(restore(source)?.freeRoundEnd).toEqual(source.freeRoundEnd);
    expect(() => restore({ ...source, freeAdvisor: false })).toThrow("Invalid combat snapshot");
    expect(() => restore({ ...source, freeWeapons: false })).toThrow("Invalid free round summary");
    for (const ready of [
      { ...source.freeRoundEnd.ready, humanSlots: [1] },
      { ...source.freeRoundEnd.ready, roundNumber: 2 },
      { ...source.freeRoundEnd.ready, readySlots: [0, 0] },
    ]) {
      expect(() => restore({ ...source, freeRoundEnd: { isDraw: true, roundWinnerId: null, ready } }))
        .toThrow("Invalid free round summary");
    }
    expect(() => restore({
      ...source,
      zeus: {
        ...source.zeus,
        activeStrike: {
          roundNumber: 1,
          eventSequence: 1,
          afterShotId: 0,
          type: "ZEUS_STRIKE",
          strikeId: 1,
          zeusId: "a",
          targetId: "b",
          resolveAt: 800,
        },
      },
    })).toThrow("Invalid free round summary");
  });

  it("requires END and every fragment, tolerates identical duplicates and late delivery", () => {
    const messages = fragmentCombat(snapshot(4), "batch");
    const assembler = new CombatCatchUpAssembler();
    expect(assembler.accept(messages[0])).toBeNull();
    expect(assembler.accept(messages.at(-1)!)).toBeNull();
    for (const message of messages.slice(1, -2)) {
      expect(assembler.accept(message)).toBeNull();
      expect(assembler.accept(message)).toBeNull();
    }
    expect(assembler.accept(messages.at(-2)!)?.events).toHaveLength(4);
  });

  it("rejects contradictory fragments and event holes; ignores an abandoned batch", () => {
    const messages = fragmentCombat(snapshot(4), "first");
    const assembler = new CombatCatchUpAssembler();
    assembler.accept(messages[0]); assembler.accept(messages[1]);
    const base = messages[1];
    if (base.type !== "COMBAT_CATCH_UP_FRAGMENT" || base.kind !== "BASE") throw new Error("Missing base fixture");
    expect(() => assembler.accept({ ...base, data: "different" })).toThrow("Contradictory");
    const next = fragmentCombat(snapshot(4), "next");
    assembler.accept(next[0]);
    expect(assembler.accept(messages.at(-1)!)).toBeNull();
    const events = next.find((m) => m.type === "COMBAT_CATCH_UP_FRAGMENT" && m.kind === "EVENTS")!;
    events.events[1].eventSequence = 99;
    expect(() => { for (const part of next.slice(1)) assembler.accept(part); }).toThrow("Invalid combat envelope");
  });

  const header = { catchUpId: "batch", roundNumber: 1, fragmentCount: 3, boundary: 2 };
  const base = { ...header, type: "COMBAT_CATCH_UP_FRAGMENT", index: 0, kind: "BASE", data: "{}" };
  const eventPart = { ...header, type: "COMBAT_CATCH_UP_FRAGMENT", index: 1, kind: "EVENTS",
    events: snapshot(2).events, firstSequence: 1, lastSequence: 2 };
  it.each([
    { ...header, type: "COMBAT_CATCH_UP_FRAGMENT" },
    { ...base, data: undefined }, { ...base, data: 2 }, { ...base, data: "" },
    { ...base, index: -1 }, { ...base, index: 0.5 }, { ...base, index: "0" },
    { ...base, index: 3 }, { ...base, kind: "OTHER" }, { ...base, events: [] },
    { ...base, roundNumber: 0 }, { ...base, fragmentCount: 0 }, { ...base, boundary: -1 },
    { ...header, type: "COMBAT_CATCH_UP_BEGIN", index: 0 },
    { ...header, type: "COMBAT_CATCH_UP_END", kind: "BASE" },
    { ...eventPart, events: undefined }, { ...eventPart, events: {} }, { ...eventPart, events: [] },
    { ...eventPart, firstSequence: 0 }, { ...eventPart, lastSequence: 3 },
    { ...eventPart, firstSequence: 2, lastSequence: 1 }, { ...eventPart, firstSequence: "1" },
    { ...eventPart, boundary: 1 }, { ...eventPart, data: "unexpected" },
    { ...eventPart, events: [{ type: "ZEUS_STATE" }] },
    { ...eventPart, events: [{ type: "COMBAT_CATCH_UP_BEGIN", ...header }] },
    { ...eventPart, events: snapshot(2).events.map((event) => ({ ...event, roundNumber: 2 })) },
    { ...eventPart, events: snapshot(2).events.map((event) => ({ ...event, eventSequence: 1 })) },
    { ...eventPart, events: snapshot(2).events.map((event) => ({ ...event, command: { angle: 45, power: 101, weaponId: "MISSILE" } })) },
  ])("rejects malformed fragments (%j)", (message) => {
    expect(isStrictOnlineMessage(message)).toBe(false);
  });

  it("accepts only the four combat event variants", () => {
    const identity = { roundNumber: 1, eventSequence: 1, afterShotId: 0 };
    const events = [snapshot(1).events[0],
      { type: "ZEUS_APPOINTED", ...identity, appointmentId: 1, zeusId: "a", zeusSlot: 0, rotationSlots: [0, 1] },
      { type: "ZEUS_STRIKE", ...identity, strikeId: 1, zeusId: "a", targetId: "b", resolveAt: 800 },
      { type: "ZEUS_STRIKE_APPLIED", ...identity, strikeId: 1, zeusId: "a", targetId: "b",
        economicRevision: 1, roundEarningsByPlayer: { a: 75, b: 0 }, award: { playerId: "a", amount: 75 },
        balances: [{ playerId: "a", money: 1075 }, { playerId: "b", money: 1000 }], deadSlots: [false, true], nextPlayerIndex: null,
        roundOutcome: { isRoundEnd: true, isDraw: false, roundWinnerId: "a" },
        weather: makeGustV4Weather(), weatherCycle: 1 }];
    for (const event of events) {
      const message = { ...eventPart, firstSequence: 1, lastSequence: 1, events: [event] };
      expect(isStrictOnlineMessage(message)).toBe(true);
    }
  });

  it("retains cross-fragment sequence and final snapshot validation", () => {
    const messages = fragmentCombat(snapshot(2), "cross-fragment");
    const index = messages.findIndex((m) => m.type === "COMBAT_CATCH_UP_FRAGMENT" && m.kind === "EVENTS");
    const event = snapshot(2).events[1];
    const original = messages[index];
    if (original.type !== "COMBAT_CATCH_UP_FRAGMENT" || original.kind !== "EVENTS") throw new Error("Missing event fixture");
    messages[index] = { ...original, firstSequence: 2, lastSequence: 2, events: [event] };
    expect(isStrictOnlineMessage(messages[index])).toBe(true);
    const assembler = new CombatCatchUpAssembler();
    expect(() => { for (const message of messages) assembler.accept(message); }).toThrow("Discontinuous");
    const invalid = snapshot(); invalid.roundEarningsByPlayer.a = -1;
    const finalAssembler = new CombatCatchUpAssembler();
    expect(() => { for (const message of fragmentCombat(invalid, "invalid-base")) finalAssembler.accept(message); }).toThrow("Invalid combat snapshot");
  });

  it("bounds complete UTF-8 envelopes at exactly 64 KiB", () => {
    const empty = { ...base, data: "" };
    const capacity = MAX_COMBAT_MESSAGE_BYTES - encodedCombatBytes(empty);
    const exact = { ...base, data: "😀".repeat(Math.floor(capacity / 4)) + "a".repeat(capacity % 4) };
    expect(encodedCombatBytes(exact)).toBe(MAX_COMBAT_MESSAGE_BYTES);
    expect(JSON.stringify(exact).length).toBeLessThan(MAX_COMBAT_MESSAGE_BYTES);
    expect(isStrictOnlineMessage(exact)).toBe(true);
    const over = { ...exact, data: exact.data + "a" };
    expect(isStrictOnlineMessage(over)).toBe(false);
  });

  it("measures UTF-8 JSON escaping including the envelope", () => {
    const message = { envelope: "a", payload: "é😀\n" };
    expect(encodedCombatBytes(message)).toBe(new TextEncoder().encode(JSON.stringify(message)).length);
    expect(encodedCombatBytes(message)).toBeGreaterThan(JSON.stringify(message).length);
  });

  it("fragments and validates multi-cycle gust-v4 journals within 64 KiB and rejects inconsistent weather progression", () => {
    const cycle1 = makeGustV4Weather({ baseSpeed: 18, gustSpeed: -120, referenceY: 300 });
    const cycle2 = makeGustV4Weather({ baseSpeed: 18, gustSpeed: 0, referenceY: 300 });
    const cycle3 = makeGustV4Weather({ baseSpeed: 18, gustSpeed: 190, referenceY: 300 });
    const multi = snapshot(0);
    multi.map = makeRoundMap(1, 300, cycle1);
    multi.weather = cycle3;
    multi.weatherCycle = 3;
    multi.events = [
      {
        type: "SHOT", shotId: 1, roundNumber: 1, shotNumberInRound: 1, eventSequence: 1, physicsSeed: 1,
        isFirstShotOfRound: true, ownerId: "a", slot: 0, actionId: "s1",
        command: { angle: 45, power: 50, weaponId: "MISSILE" },
        weather: cycle1, weatherCycle: 1,
      },
      {
        type: "SHOT", shotId: 2, roundNumber: 1, shotNumberInRound: 2, eventSequence: 2, physicsSeed: 2,
        isFirstShotOfRound: false, ownerId: "b", slot: 1, actionId: "s2",
        command: { angle: 135, power: 55, weaponId: "MISSILE" },
        weather: cycle2, weatherCycle: 2,
      },
      {
        type: "SHOT", shotId: 3, roundNumber: 1, shotNumberInRound: 3, eventSequence: 3, physicsSeed: 3,
        isFirstShotOfRound: false, ownerId: "a", slot: 0, actionId: "s3",
        command: { angle: 50, power: 60, weaponId: "MISSILE" },
        weather: cycle3, weatherCycle: 3,
      },
    ];
    multi.activeShotId = null;
    multi.activeShot = null;

    const parts = fragmentCombat(multi, "multi-cycle");
    for (const part of parts) {
      expect(encodedCombatBytes(part)).toBeLessThanOrEqual(MAX_COMBAT_MESSAGE_BYTES);
      expect(isStrictOnlineMessage(part)).toBe(true);
    }
    const okAssembler = new CombatCatchUpAssembler();
    let assembled: CombatSnapshot | null = null;
    for (const part of parts) assembled = okAssembler.accept(part) ?? assembled;
    expect(assembled).toEqual(multi);

    // Reject regressed weatherCycle
    const regressed = structuredClone(multi);
    (regressed.events[2] as ShotMessage).weatherCycle = 1;
    const regAssembler = new CombatCatchUpAssembler();
    expect(() => { for (const p of fragmentCombat(regressed, "reg")) regAssembler.accept(p); }).toThrow();

    // Reject mismatched baseSpeed vs round map
    const badBase = structuredClone(multi);
    (badBase.events[1] as ShotMessage).weather = makeGustV4Weather({ baseSpeed: -18, gustSpeed: 0, referenceY: 300 });
    const baseAssembler = new CombatCatchUpAssembler();
    expect(() => { for (const p of fragmentCombat(badBase, "bad-base")) baseAssembler.accept(p); }).toThrow();

    // Reject same cycle with conflicting gustSpeed
    const conflictGust = structuredClone(multi);
    conflictGust.weather = makeGustV4Weather({ baseSpeed: 18, gustSpeed: -200, referenceY: 300 });
    const conflictAssembler = new CombatCatchUpAssembler();
    expect(() => { for (const p of fragmentCombat(conflictGust, "conflict")) conflictAssembler.accept(p); }).toThrow();

    // Reject non-gust-v4 weather in snapshot
    const legacy = structuredClone(multi) as unknown as { weather: unknown };
    legacy.weather = { model: "apex-gust-v3", baseSpeed: 18, gustSpeed: 0, referenceY: 300 };
    const legacyAssembler = new CombatCatchUpAssembler();
    expect(() => { for (const p of fragmentCombat(legacy as unknown as CombatSnapshot, "legacy")) legacyAssembler.accept(p); }).toThrow();
  });

  it.each(["STATE_UPDATE", "ZEUS_STATE"] as const)(
    "rejects a future-sequence %s with invalid weather in validatedCombatSuffix",
    (type) => {
      const base = snapshot(0);
      const opening = makeGustV4Weather({ baseSpeed: 12, gustSpeed: 80, referenceY: 300 });
      base.map = makeRoundMap(1, 300, opening);
      base.weather = opening;
      const firstShot: ShotMessage = {
        type: "SHOT",
        actionId: "shot-1",
        shotId: 1,
        eventSequence: 1,
        roundNumber: 1,
        physicsSeed: 1,
        shotNumberInRound: 1,
        isFirstShotOfRound: true,
        ownerId: "a",
        slot: 0,
        command: { angle: 45, power: 50, weaponId: "MISSILE" },
        weather: opening,
        weatherCycle: 1,
      };
      const badWeather = makeGustV4Weather({ baseSpeed: -12, gustSpeed: 80, referenceY: 300 });
      const futureControl = type === "STATE_UPDATE"
        ? {
            type,
            roundNumber: 1,
            eventSequence: 2,
            economicRevision: 12,
            currentPlayerIndex: 1,
            roundEnded: false,
            weather: badWeather,
            weatherCycle: 1,
          }
        : {
            type,
            roundNumber: 1,
            eventSequence: 2,
            activeZeusId: null,
            currentPlayerIndex: 1,
            rotationSlots: [],
            deadSlots: [false, false],
            activeStrike: null,
            lastAppliedStrikeId: 0,
            weather: badWeather,
            weatherCycle: 1,
          };

      expect(() => validatedCombatSuffix(base, [firstShot, futureControl])).toThrow("Invalid combat weather");
    },
  );

  it.each([
    { label: "weather without weatherCycle", weather: makeGustV4Weather({ baseSpeed: 12, gustSpeed: 80, referenceY: 300 }), weatherCycle: undefined },
    { label: "weatherCycle without weather", weather: undefined, weatherCycle: 2 },
    { label: "mismatched baseSpeed vs round map", weather: makeGustV4Weather({ baseSpeed: -12, gustSpeed: 80, referenceY: 300 }), weatherCycle: 2 },
    { label: "regressed weatherCycle below prefixWeather", weather: makeGustV4Weather({ baseSpeed: 12, gustSpeed: 80, referenceY: 300 }), weatherCycle: 1 },
    { label: "conflicting gustSpeed on same prefix cycle", weather: makeGustV4Weather({ baseSpeed: 12, gustSpeed: -90, referenceY: 300 }), weatherCycle: 2 },
  ])("rejects inconsistent snapshot baseline ($label) in validatedCombatSuffix", ({ weather, weatherCycle }) => {
    const opening = makeGustV4Weather({ baseSpeed: 12, gustSpeed: 80, referenceY: 300 });
    const cycle2 = makeGustV4Weather({ baseSpeed: 12, gustSpeed: 140, referenceY: 300 });
    const base = snapshot(1);
    base.map = makeRoundMap(1, 300, opening);
    base.events = [{ ...(base.events[0] as ShotMessage), weather: cycle2, weatherCycle: 2 }];
    expect(() => validatedCombatSuffix({ ...base, weather, weatherCycle }, [])).toThrow("Invalid combat weather");
  });
});
