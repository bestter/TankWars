import { describe, expect, it, vi } from "vitest";
import { makePlayer, makeRoundMap, makeTank } from "../../__tests__/helpers";
import { GameEngine } from "../../engine/GameEngine";
import { consumeWeaponForFire } from "../../shop/shopTransaction";
import { confirmShotPhysics, earningsPlayers, validateEarnings } from "../earningsValidation";
import { initialRoomScene } from "../roomPhysics";
import { isStrictOnlineMessage, type ShotEarningsMessage } from "../protocol";

function fixture(): { roster: ReturnType<typeof makePlayer>[]; report: ShotEarningsMessage } {
  const roster = [makePlayer({ id: "a", name: "Player a", tank: makeTank("a", 100, 300, { color: "#5555FF" }) }),
    makePlayer({ id: "b", name: "Player b", tank: makeTank("b", 650, 300, { color: "#FF5555", maxShield: 50, shield: 20 }) })];
  return { roster, report: { type: "SHOT_EARNINGS", shotId: 1, authorityEpoch: 1,
    players: earningsPlayers(roster), awards: [{ playerId: "a", amount: 5 }],
    deadSlots: [false, false], directHitVictimIds: [],
    roundOutcome: { isRoundEnd: false, isDraw: false, roundWinnerId: null } } };
}

describe("v3 earnings authority", () => {
  it("accepts neighboring values across a half-millipixel and rejects a larger deviation", () => {
    const { roster, report } = fixture();
    const scene = { ...initialRoomScene(makeRoundMap(), roster), directHitVictimIds: [] };
    const boundary = 100.0005;
    scene.players[0].tank.position.x = boundary;
    report.players[0].tank.position.x = boundary - 2 ** -46;
    expect(Math.round(boundary * 1000)).not.toBe(Math.round(report.players[0].tank.position.x * 1000));
    expect(confirmShotPhysics(report, scene)?.[0].tank.position.x).toBe(boundary);
    report.players[0].tank.position.x = boundary + 0.00101;
    expect(confirmShotPhysics(report, scene)).toBeNull();
  });

  it("normalizes network death health and shield and preserves calculated awards and engine objects", () => {
    const { roster, report } = fixture();
    roster[1].tank.isDead = true;
    roster[1].tank.health = 37;
    roster[1].tank.position.x = -100;
    const copy = earningsPlayers(roster);
    expect(copy[1].tank).toMatchObject({ health: 0, shield: 0, position: { x: -100, y: 300 } });
    copy[1].inventory.GRENADE = 0;
    expect(roster[1].inventory.GRENADE).toBe(3);
    expect(roster[1].tank.health).toBe(37);
    report.players = copy; copy[1].inventory = { ...roster[1].inventory };
    report.deadSlots[1] = true;
    report.roundOutcome = { isRoundEnd: true, isDraw: false, roundWinnerId: "a" };
    expect(validateEarnings(report, roster, "a", "BULLDOZER").ok).toBe(true);
    expect(report.awards).toEqual([{ playerId: "a", amount: 5 }]);
  });

  it("allows reinforced shield to decrease above standard but refuses new points and a changed standard", () => {
    const { roster, report } = fixture();
    roster[1].tank.shield = 75;
    report.players[1].tank.shield = 73.5;
    expect(validateEarnings(report, roster, "a", "MISSILE")).toMatchObject({ ok: true });
    report.players[1].tank.shield = 76;
    expect(validateEarnings(report, roster, "a", "MISSILE")).toEqual({ ok: false, reason: "CAP_MISMATCH" });
    report.players[1].tank.shield = 73.5;
    report.players[1].tank.maxShield = 200;
    expect(validateEarnings(report, roster, "a", "MISSILE")).toEqual({ ok: false, reason: "CAP_MISMATCH" });
  });

  it("matches identities by id, ignores money and attribution, copies only physical fields", () => {
    const { roster, report } = fixture();
    report.players.reverse();
    report.players[0].money = 0;
    report.players[0].tank.health = 100;
    report.players[0].tank.shield = 10;
    report.players[0].tank.lastHitBy = "untrusted";
    report.players[0].tank.lastDirectAttackerId = "untrusted";
    report.players[0].tank.hitReaction = { wasDirectHit: true, fallDistance: 500 };
    const result = validateEarnings(report, roster, "a", "MISSILE");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.players[1].money).toBe(roster[1].money);
    expect(result.players[1].tank).toMatchObject({ health: 100, shield: 10, hitReaction: { fallDistance: 120 } });
    expect(result.players[1].tank.lastHitBy).toBeUndefined();
    expect(result.players[1].tank.lastDirectAttackerId).toBeUndefined();
    expect(roster[1].tank.shield).toBe(20);
  });

  it.each([
    [60, 20, true], [50, 10, true], [60.0000000001, 20, false],
    [60, 20.0000000001, false], [70, 10, false], [50, 30, false],
    [101, 20, false], [60, 51, false],
  ])("checks health %s and shield %s separately without tolerance", (health, shield, accepted) => {
    const { roster, report } = fixture();
    roster[1].tank.health = 60;
    report.players[1].tank.health = health;
    report.players[1].tank.shield = shield;
    if (health === 60 && shield === 20) report.awards = [];
    const before = structuredClone(roster);
    const result = validateEarnings(report, roster, "a", "MISSILE");
    expect(result.ok).toBe(accepted);
    if (!accepted) expect(result).toEqual({ ok: false, reason: "CAP_MISMATCH" });
    expect(roster).toEqual(before);
  });

  it.each([
    ["IDENTITY_MISMATCH", (r: ShotEarningsMessage) => { r.players[1].name = "other"; }],
    ["INVENTORY_MISMATCH", (r: ShotEarningsMessage) => { r.players[1].inventory.GRENADE = 0; }],
    ["DEATH_INCONSISTENT", (r: ShotEarningsMessage) => { r.deadSlots[1] = true; }],
  ] as const)("preserves %s priority over an increase", (reason, mutate) => {
    const { roster, report } = fixture();
    report.players[1].tank.shield = 30;
    mutate(report);
    expect(validateEarnings(report, roster, "a", "MISSILE")).toEqual({ ok: false, reason });
  });

  it.each([
    ["MISSING_PLAYER", (r: ShotEarningsMessage) => { r.players.pop(); }],
    ["DUPLICATE_PLAYER", (r: ShotEarningsMessage) => { r.players.push(r.players[0]); }],
    ["DEATH_INCONSISTENT", (r: ShotEarningsMessage) => { r.players[1].tank.isDead = true; }],
    ["IDENTITY_MISMATCH", (r: ShotEarningsMessage) => { r.players[1].name += " "; }],
    ["INVENTORY_MISMATCH", (r: ShotEarningsMessage) => { r.players[1].inventory.GRENADE = 2; }],
    ["CAP_MISMATCH", (r: ShotEarningsMessage) => { r.players[1].tank.shield = 51; }],
    ["CAP_MISMATCH", (r: ShotEarningsMessage) => { r.players[1].tank.maxShield = 51; }],
    ["ROUND_MISMATCH", (r: ShotEarningsMessage) => { r.roundOutcome.isRoundEnd = true; }],
    ["ILLEGAL_VICTIM", (r: ShotEarningsMessage) => { r.directHitVictimIds = ["a"]; }],
    ["ILLEGAL_VICTIM", (r: ShotEarningsMessage) => { r.directHitVictimIds = ["b", "b"]; }],
    ["MALFORMED", (r: ShotEarningsMessage) => { r.awards.push(r.awards[0]); }],
    ["MALFORMED", (r: ShotEarningsMessage) => { r.awards = [{ playerId: "a", amount: 1_000_000 }]; }],
    ["MALFORMED", (r: ShotEarningsMessage) => { r.awards = [{ playerId: "b", amount: 5 }]; }],
    ["MALFORMED", (r: ShotEarningsMessage) => { r.players[1].tank.position.x = 9999; }],
    ["ILLEGAL_VICTIM", (r: ShotEarningsMessage) => { r.directHitVictimIds = ["b"]; }],
  ] as const)("refuses %s before modifying the roster", (reason, mutate) => {
    const { roster, report } = fixture();
    report.players[1].tank.shield = 15;
    if (reason === "ILLEGAL_VICTIM") {
      report.players[1].tank.shield = 20;
      report.awards = [];
    }
    const before = structuredClone(roster);
    mutate(report);
    expect(validateEarnings(report, roster, "a", "MISSILE")).toEqual({ ok: false, reason });
    expect(roster).toEqual(before);
  });

  it("prioritizes resurrection over health/caps and accepts absent inventory keys as zero", () => {
    const { roster, report } = fixture();
    roster[1].tank.isDead = true; roster[1].tank.health = 0;
    report.players[1].tank.health = -1;
    expect(validateEarnings(report, roster, "a", "MISSILE")).toEqual({ ok: false, reason: "RESURRECTION" });
    const next = fixture();
    next.report.players[1].inventory.BULLET = 0;
    next.report.awards = [];
    expect(validateEarnings(next.report, next.roster, "a", "MISSILE").ok).toBe(true);
  });

  it("allows the rounded absorption of a depleted fractional shield on a direct hit", () => {
    const { roster, report } = fixture();
    roster[1].tank.shield = 0.2;
    report.players[1].tank.shield = 0;
    report.players[1].tank.health = roster[1].tank.health - 10;
    report.awards[0].amount = 33;
    report.directHitVictimIds = ["b"];
    expect(validateEarnings(report, roster, "a", "MISSILE").ok).toBe(true);

    report.awards[0].amount = 34;
    expect(validateEarnings(report, roster, "a", "MISSILE")).toEqual({ ok: false, reason: "MALFORMED" });
    report.awards[0].amount = 33;
    report.directHitVictimIds = [];
    expect(validateEarnings(report, roster, "a", "MISSILE")).toEqual({ ok: false, reason: "MALFORMED" });
  });

  it("accepts the actual CLUSTER reward when individual impacts round up", () => {
    const map = { ...makeRoundMap(1, 240), weather: undefined };
    map.materials.fill("ROCK");
    const rows = [120, 169.811, 500, 690].map((x, index) => {
      const id = `player-${index}`;
      return makePlayer({ id, name: id, tank: makeTank(id, x, 240), inventory: { CLUSTER: 1 } });
    });
    rows[0].tank.currentWeapon = "CLUSTER";
    const engine = new GameEngine(map.width, map.height, { headless: true });
    vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
    try {
      engine.setLocalMatch(true);
      engine.reconstructCombat(map, rows);
      engine.setLocalMatch(false);
      engine.setLocalPlayerId(rows[0].id);
      const roster = earningsPlayers(engine.getTankManager().getPlayers());
      const accepted = consumeWeaponForFire(roster[0], "CLUSTER");
      if (!accepted.ok) throw new Error(accepted.reason);
      roster[0] = accepted.player;
      engine.getTurnManager().executeRemoteFire({ angle: 12, power: 24, weaponId: "CLUSTER" }, {
        fromSlot: 0, identity: { shotId: 1, isFirstShotOfRound: true, physicsSeed: 1 }, mode: "LIVE_LOCAL",
      });
      const update = Reflect.get(engine, "update") as (dt: number) => void;
      for (let step = 0; step < 2400 && !engine.getPendingShotResult(); step++) update.call(engine, 1 / 120);
      const result = engine.getPendingShotResult();
      expect(result?.awards).toMatchObject([{ playerId: roster[0].id, amount: 11 }]);
      if (!result) throw new Error("The test shot did not settle");
      const players = earningsPlayers(engine.getTankManager().getPlayers());
      expect(Math.ceil((roster[1].tank.health - players[1].tank.health) * 1000)).toBe(2500);
      const report: ShotEarningsMessage = {
        type: "SHOT_EARNINGS", shotId: 1, authorityEpoch: 1, players,
        awards: result.awards.map(({ playerId, amount }) => ({ playerId, amount })),
        directHitVictimIds: result.directHitVictimIds, deadSlots: players.map(player => player.tank.isDead),
        roundOutcome: result.roundOutcome,
      };
      const validation = validateEarnings(report, roster, roster[0].id, "CLUSTER");
      expect(validation.ok, validation.ok ? undefined : validation.reason).toBe(true);
      report.awards[0].amount = 12;
      expect(validateEarnings(report, roster, roster[0].id, "CLUSTER")).toEqual({ ok: false, reason: "MALFORMED" });
    } finally {
      engine.stop();
      vi.unstubAllGlobals();
    }
  });

  it("rejects negative or non-integer award amounts even when called directly", () => {
    const { roster, report } = fixture();
    report.awards = [{ playerId: "a", amount: -5 }];
    expect(validateEarnings(report, roster, "a", "MISSILE")).toEqual({ ok: false, reason: "MALFORMED" });

    report.awards = [{ playerId: "a", amount: 1.5 }];
    expect(validateEarnings(report, roster, "a", "MISSILE")).toEqual({ ok: false, reason: "MALFORMED" });
  });

  it("validates structural fields before domain decisions and fits four complete players under 8192 characters", () => {
    const { report, roster } = fixture();
    report.players[1].tank.position.y = 900;
    expect(isStrictOnlineMessage(report)).toBe(true);
    const malformed = structuredClone(report);
    malformed.players[1].tank.power = 101;
    expect(isStrictOnlineMessage(malformed)).toBe(false);
    expect(isStrictOnlineMessage({ ...report, players: [{ ...roster[0], aiProfile: "unknown" }] })).toBe(false);
    expect(JSON.stringify({ ...report, players: [...report.players, ...report.players] }).length).toBeLessThan(8192);
  });
});
