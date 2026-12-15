import { describe, expect, it } from "vitest";
import type { Player } from "../../../types/player";
import { getShopPolicy } from "../shopPolicy";
import { guardShopAction, guardShopEnter } from "../shopSessionGuard";
import {
  ADVISOR_TOKEN,
  ADVISOR_TOKEN_MAX_STOCK,
  ADVISOR_TOKEN_PRICE,
  applyShopTransaction,
  consumeWeaponForFire,
  normalizeInventoryAtShopOpen,
  withInitialAdvisorTokens,
  type ShopVisitCounters,
} from "../shopTransaction";
import {
  decodeShopBuySellMessage,
  isPlayers,
  isShopVisitCounters,
  isStrictOnlineMessage,
  readShopPurchaseTarget,
} from "../../online/protocol";

function createPlayer(overrides: Partial<Player> = {}): Player {
  return {
    id: "player-1",
    name: "Joueur",
    isHuman: true,
    money: 5_000,
    inventory: {},
    tank: {
      id: "tank-1",
      position: { x: 100, y: 300 },
      angle: 45,
      power: 50,
      health: 100,
      maxHealth: 100,
      shield: 40,
      maxShield: 40,
      isDead: false,
      color: "#5555FF",
      currentWeapon: "MISSILE",
    },
    ...overrides,
  };
}

describe("reinforced shield transactions", () => {
  const equipmentId = "REINFORCED_SHIELD" as const;
  const player = createPlayer({ money: 420 });

  it("reserves 420 without equipping and refunds exactly once without restoring the quota", () => {
    const buy = applyShopTransaction({ player, counters: {}, equipmentId, delta: 1 });
    expect(buy).toMatchObject({ ok: true, player: { money: 0, reinforcedShieldPending: true, tank: { shield: 40 } },
      counters: { [player.id]: { REINFORCED_SHIELD: 1 } } });
    expect(buy.player.inventory).toEqual(player.inventory);
    const cancel = applyShopTransaction({ player: buy.player, counters: buy.counters, equipmentId, delta: -1 });
    expect(cancel).toEqual({ ok: true, player, counters: buy.counters });
    expect(applyShopTransaction({ player: cancel.player, counters: cancel.counters, equipmentId, delta: -1 }))
      .toMatchObject({ ok: false, reason: "NO_STOCK", player: { money: 420 } });
    expect(applyShopTransaction({ player: cancel.player, counters: cancel.counters, equipmentId, delta: 1 }))
      .toMatchObject({ ok: false, reason: "PURCHASE_LIMIT" });
    const other = { ...player, id: "another-player" };
    expect(applyShopTransaction({ player: other, counters: cancel.counters, equipmentId, delta: 1 }).ok).toBe(true);
  });

  it("refuses an unusable reinforcement without charging or consuming the quota", () => {
    const missingTank = structuredClone(player);
    Reflect.deleteProperty(missingTank, "tank");
    for (const [buyer, reason] of [
      [missingTank, "MALFORMED"],
      [{ ...player, tank: { ...player.tank, maxShield: 0 } }, "NOT_SOLD"],
    ] as const) {
      const counters = {};
      expect(applyShopTransaction({ player: buyer, counters, equipmentId, delta: 1 }))
        .toEqual({ ok: false, reason, player: buyer, counters });
      expect(buyer.money).toBe(420);
      expect(counters).toEqual({});
    }
  });

  it("checks the exact balance and standard, and allows a destroyed tank with old shield", () => {
    expect(applyShopTransaction({ player: { ...player, money: 419 }, counters: {}, equipmentId, delta: 1 }))
      .toMatchObject({ ok: false, reason: "INSUFFICIENT_FUNDS" });
    const reinforced = { ...player, tank: { ...player.tank, shield: 41 } };
    expect(applyShopTransaction({ player: reinforced, counters: {}, equipmentId, delta: 1 }))
      .toMatchObject({ ok: false, reason: "SHIELD_ALREADY_REINFORCED" });
    expect(applyShopTransaction({ player: reinforced, counters: {}, equipmentId, delta: -1 }).ok).toBe(false);
    const destroyed = { ...reinforced, tank: { ...reinforced.tank, isDead: true } };
    expect(applyShopTransaction({ player: destroyed, counters: {}, equipmentId, delta: 1 }).ok).toBe(true);
  });
});

describe("advisor token local shop transactions and online protocol isolation", () => {
  it("buys at exact 50 $, rejects 49 $, allows >12 per visit up to 99 cap, and limits cancellation to current visit", () => {
    expect(ADVISOR_TOKEN_PRICE).toBe(50);
    expect(ADVISOR_TOKEN_MAX_STOCK).toBe(99);

    // 49 $ rejected without mutating
    const broke = createPlayer({ money: 49, advisorTokens: 2 });
    const rejectedBroke = applyShopTransaction({
      player: broke,
      counters: {},
      equipmentId: ADVISOR_TOKEN,
      delta: 1,
    });
    expect(rejectedBroke).toMatchObject({ ok: false, reason: "INSUFFICIENT_FUNDS", player: broke, counters: {} });

    // Exactly 50 $ accepted
    const exact = createPlayer({ money: 50, advisorTokens: 2 });
    const boughtExact = applyShopTransaction({
      player: exact,
      counters: {},
      equipmentId: ADVISOR_TOKEN,
      delta: 1,
    });
    expect(boughtExact).toMatchObject({
      ok: true,
      player: { money: 0, advisorTokens: 3 },
      counters: { [exact.id]: { [ADVISOR_TOKEN]: 1 } },
    });

    // Cannot cancel initial or previous-round tokens
    const noVisitCancel = applyShopTransaction({
      player: exact,
      counters: {},
      equipmentId: ADVISOR_TOKEN,
      delta: -1,
    });
    expect(noVisitCancel).toMatchObject({ ok: false, reason: "NO_STOCK", player: exact, counters: {} });

    // Unlimited purchases per visit (> 12) when funds & cap allow
    let currentPlayer = createPlayer({ money: 1_000, advisorTokens: 2 });
    let counters: ShopVisitCounters = {};
    for (let i = 0; i < 15; i++) {
      const tx = applyShopTransaction({
        player: currentPlayer,
        counters,
        equipmentId: ADVISOR_TOKEN,
        delta: 1,
      });
      expect(tx.ok).toBe(true);
      if (!tx.ok) return;
      currentPlayer = tx.player;
      counters = tx.counters;
    }
    expect(currentPlayer.advisorTokens).toBe(17);
    expect(currentPlayer.money).toBe(1_000 - 15 * 50);
    expect(counters[currentPlayer.id]?.[ADVISOR_TOKEN]).toBe(15);

    // Cancel 1 unit bought this visit, refunds 50 $ and allows re-buying
    const canceled = applyShopTransaction({
      player: currentPlayer,
      counters,
      equipmentId: ADVISOR_TOKEN,
      delta: -1,
    });
    expect(canceled).toMatchObject({
      ok: true,
      player: { money: 300, advisorTokens: 16 },
      counters: { [currentPlayer.id]: { [ADVISOR_TOKEN]: 14 } },
    });
    if (!canceled.ok) return;
    const rebought = applyShopTransaction({
      player: canceled.player,
      counters: canceled.counters,
      equipmentId: ADVISOR_TOKEN,
      delta: 1,
    });
    expect(rebought).toMatchObject({
      ok: true,
      player: { money: 250, advisorTokens: 17 },
      counters: { [currentPlayer.id]: { [ADVISOR_TOKEN]: 15 } },
    });

    // Stock 98 -> 99 succeeds, 99 rejects with STOCK_CAP
    const at98 = createPlayer({ money: 200, advisorTokens: 98 });
    const to99 = applyShopTransaction({
      player: at98,
      counters: {},
      equipmentId: ADVISOR_TOKEN,
      delta: 1,
    });
    expect(to99).toMatchObject({ ok: true, player: { money: 150, advisorTokens: 99 } });
    if (!to99.ok) return;
    const overCap = applyShopTransaction({
      player: to99.player,
      counters: to99.counters,
      equipmentId: ADVISOR_TOKEN,
      delta: 1,
    });
    expect(overCap).toMatchObject({ ok: false, reason: "STOCK_CAP", player: { money: 150, advisorTokens: 99 } });
  });

  it("allows private advisor purchases while rejecting token counters in shared shop state", () => {
    expect(readShopPurchaseTarget({ equipmentId: ADVISOR_TOKEN })).toEqual({ equipmentId: ADVISOR_TOKEN });
    expect(
      decodeShopBuySellMessage({
        type: "SHOP_BUY_SELL",
        shopEpoch: 1,
        actionId: "action-advisor",
        equipmentId: ADVISOR_TOKEN,
        delta: 1,
      }),
    ).toMatchObject({ ok: true, message: { equipmentId: ADVISOR_TOKEN } });
    expect(isShopVisitCounters({ "player-1": { [ADVISOR_TOKEN]: 1 } })).toBe(false);
  });

  it("validates playerCount and pre-existing advisorTokens in withInitialAdvisorTokens and isolates advisorTokens from online wire messages", () => {
    const p = createPlayer();
    expect(withInitialAdvisorTokens([p], 3)[0].advisorTokens).toBe(3);
    expect(withInitialAdvisorTokens([{ ...p, advisorTokens: 7 }], 3)[0].advisorTokens).toBe(7);
    for (const invalidCount of [-1, 1.5, ADVISOR_TOKEN_MAX_STOCK + 1, Number.NaN]) {
      expect(() => withInitialAdvisorTokens([p], invalidCount)).toThrow("INVALID_INITIAL_ADVISOR_TOKENS");
    }
    for (const badExisting of [-1, 1.5, ADVISOR_TOKEN_MAX_STOCK + 1, Number.NaN]) {
      expect(() => withInitialAdvisorTokens([{ ...p, advisorTokens: badExisting }], 2)).toThrow("INVALID_INITIAL_ADVISOR_TOKENS");
    }

    expect(isPlayers([p])).toBe(true);
    expect(isPlayers([{ ...p, advisorTokens: 0 }])).toBe(true);
    expect(isPlayers([{ ...p, advisorTokens: ADVISOR_TOKEN_MAX_STOCK }])).toBe(true);
    for (const badTokens of [-1, ADVISOR_TOKEN_MAX_STOCK + 1, 1.5, "2", null]) {
      expect(isPlayers([{ ...p, advisorTokens: badTokens }])).toBe(false);
    }

    // Strict online wire messages reject advisorTokens even when in 0..99 range
    const playerWithTokens = createPlayer({ advisorTokens: 2 });
    // Online rosters also require distinct names (#491): only advisorTokens may cause a refusal here.
    const player2 = createPlayer({ id: "player-2", name: "Player 2", tank: { ...p.tank, id: "tank-2", color: "#FF5555" } });
    expect(isPlayers([playerWithTokens, player2], false, false)).toBe(false);
    expect(
      isStrictOnlineMessage({
        type: "STATE_UPDATE",
        currentPlayerIndex: 0,
        roundEnded: false,
        players: [playerWithTokens, player2],
      }),
    ).toBe(false);
    expect(
      isStrictOnlineMessage({
        type: "SHOP_STATE",
        shopEpoch: 1,
        roundNumber: 1,
        readySlots: [],
        players: [playerWithTokens, player2],
        purchasesByPlayerId: {},
        aiShopApplied: false,
      }),
    ).toBe(false);
    expect(
      isStrictOnlineMessage({
        type: "STATE_UPDATE",
        currentPlayerIndex: 0,
        roundEnded: false,
        players: [p, player2],
      }),
    ).toBe(true);
  });
});

describe("politique boutique", () => {
  it("définit les plafonds globaux sans vendre MISSILE", () => {
    expect(getShopPolicy("NUKE")).toEqual({
      maxStock: 2,
      maxPurchasesPerVisit: 1,
    });
    expect(getShopPolicy("THERMONUCLEAR")).toEqual({
      maxStock: 1,
      maxPurchasesPerVisit: 1,
    });
    expect(getShopPolicy("GRENADE")).toEqual({
      maxStock: Number.POSITIVE_INFINITY,
      maxPurchasesPerVisit: 12,
    });
    expect(getShopPolicy("MISSILE")).toEqual({
      maxStock: Number.POSITIVE_INFINITY,
      maxPurchasesPerVisit: 12,
    });
  });
});

describe("transactions boutique", () => {
  it.each([0, 2, -2, Number.NaN])(
    "refuse le delta runtime invalide %s sans mutation",
    (delta) => {
      const player = createPlayer({ money: 500, inventory: { GRENADE: 1 } });
      const counters: ShopVisitCounters = {};
      const result = applyShopTransaction({
        player,
        counters,
        weaponId: "GRENADE",
        delta: delta as 1 | -1,
      });

      expect(result).toMatchObject({ ok: false, reason: "MALFORMED" });
      expect(result.player).toBe(player);
      expect(result.counters).toBe(counters);
    },
  );

  it("achète et vend immuablement avec le prix serveur", () => {
    const original = createPlayer({ money: 500, inventory: { GRENADE: 1 } });
    const bought = applyShopTransaction({
      player: original,
      counters: {},
      weaponId: "GRENADE",
      delta: 1,
    });
    expect(bought.ok).toBe(true);
    if (!bought.ok) return;
    expect(bought.player.money).toBe(425);
    expect(bought.player.inventory.GRENADE).toBe(2);
    expect(bought.counters[original.id]?.GRENADE).toBe(1);
    expect(original).toEqual(createPlayer({ money: 500, inventory: { GRENADE: 1 } }));

    const sold = applyShopTransaction({
      player: bought.player,
      counters: bought.counters,
      weaponId: "GRENADE",
      delta: -1,
    });
    expect(sold.ok).toBe(true);
    if (!sold.ok) return;
    expect(sold.player.money).toBe(500);
    expect(sold.player.inventory.GRENADE).toBe(1);
    expect(sold.counters[original.id]?.GRENADE).toBe(1);
  });

  it("applique l'ordre STOCK_CAP, PURCHASE_LIMIT, puis fonds", () => {
    const capped = applyShopTransaction({
      player: createPlayer({ money: 0, inventory: { NUKE: 2 } }),
      counters: {},
      weaponId: "NUKE",
      delta: 1,
    });
    expect(capped).toMatchObject({ ok: false, reason: "STOCK_CAP" });

    const limited = applyShopTransaction({
      player: createPlayer({ money: 0, inventory: { NUKE: 1 } }),
      counters: { "player-1": { NUKE: 1 } },
      weaponId: "NUKE",
      delta: 1,
    });
    expect(limited).toMatchObject({ ok: false, reason: "PURCHASE_LIMIT" });

    const poor = applyShopTransaction({
      player: createPlayer({ money: 419, inventory: { NUKE: 1 } }),
      counters: {},
      weaponId: "NUKE",
      delta: 1,
    });
    expect(poor).toMatchObject({ ok: false, reason: "INSUFFICIENT_FUNDS" });
  });

  it.each([
    -1,
    0.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
  ])("refuse le solde initial illégal %s à l'achat avec MALFORMED", (money) => {
    const player = createPlayer({ money, inventory: { GRENADE: 0 } });
    const counters: ShopVisitCounters = {};
    const result = applyShopTransaction({
      player,
      counters,
      weaponId: "GRENADE",
      delta: 1,
    });

    expect(result).toMatchObject({ ok: false, reason: "MALFORMED" });
    expect(result.player).toBe(player);
    expect(result.counters).toBe(counters);
  });

  it.each([
    {
      weaponId: "NUKE" as const,
      inventory: { NUKE: 1 },
      counters: {},
      expected: { ok: true, stock: 2 },
    },
    {
      weaponId: "THERMONUCLEAR" as const,
      inventory: { THERMONUCLEAR: 1 },
      counters: {},
      expected: { ok: false, reason: "STOCK_CAP" },
    },
    {
      weaponId: "GRENADE" as const,
      inventory: { GRENADE: 2 },
      counters: { "player-1": { GRENADE: 12 } },
      expected: { ok: false, reason: "PURCHASE_LIMIT" },
    },
    {
      weaponId: "MISSILE" as const,
      inventory: {},
      counters: {},
      expected: { ok: false, reason: "NOT_SOLD" },
    },
  ])("applique la matrice boutique $weaponId", ({
    weaponId,
    inventory,
    counters,
    expected,
  }) => {
    const result = applyShopTransaction({
      player: createPlayer({ inventory }),
      counters,
      weaponId,
      delta: 1,
    });

    expect(result).toMatchObject(
      expected.ok
        ? {
            ok: true,
            player: { inventory: { [weaponId]: expected.stock } },
          }
        : { ok: false, reason: expected.reason },
    );
  });

  it("permet vente puis rachat sans restaurer un quota déjà consommé", () => {
    const player = createPlayer({ inventory: { NUKE: 2 } });
    const sold = applyShopTransaction({
      player,
      counters: {},
      weaponId: "NUKE",
      delta: -1,
    });
    expect(sold.ok).toBe(true);
    if (!sold.ok) return;
    const rebought = applyShopTransaction({
      player: sold.player,
      counters: sold.counters,
      weaponId: "NUKE",
      delta: 1,
    });
    expect(rebought).toMatchObject({ ok: true });

    const soldAfterPurchase = applyShopTransaction({
      player: createPlayer({ inventory: { NUKE: 1 } }),
      counters: { "player-1": { NUKE: 1 } },
      weaponId: "NUKE",
      delta: -1,
    });
    expect(soldAfterPurchase.ok).toBe(true);
    if (!soldAfterPurchase.ok) return;
    const denied = applyShopTransaction({
      player: soldAfterPurchase.player,
      counters: soldAfterPurchase.counters,
      weaponId: "NUKE",
      delta: 1,
    });
    expect(denied).toMatchObject({ ok: false, reason: "PURCHASE_LIMIT" });
  });

  it("refuse seulement l'arme dont le stock est illégal", () => {
    const player = createPlayer({ inventory: { NUKE: 3, GRENADE: 1 } });
    const nuke = applyShopTransaction({
      player,
      counters: {},
      weaponId: "NUKE",
      delta: -1,
    });
    expect(nuke).toMatchObject({ ok: false, reason: "ILLEGAL_INVENTORY" });

    const grenade = applyShopTransaction({
      player,
      counters: {},
      weaponId: "GRENADE",
      delta: 1,
    });
    expect(grenade).toMatchObject({ ok: true });
  });

  it.each([-1, 0.5, Number.MAX_SAFE_INTEGER + 1])(
    "refuse le compteur corrompu %s avec MALFORMED",
    (count) => {
      const counters = {
        "player-1": { GRENADE: count },
      } as ShopVisitCounters;
      const result = applyShopTransaction({
        player: createPlayer({ inventory: { GRENADE: 1 } }),
        counters,
        weaponId: "GRENADE",
        delta: -1,
      });
      expect(result).toMatchObject({ ok: false, reason: "MALFORMED" });
    },
  );

  it("refuse les débordements de stock avec MALFORMED", () => {
    const result = applyShopTransaction({
      player: createPlayer({
        inventory: { GRENADE: Number.MAX_SAFE_INTEGER },
      }),
      counters: {},
      weaponId: "GRENADE",
      delta: 1,
    });
    expect(result).toMatchObject({ ok: false, reason: "MALFORMED" });
  });

  it("refuse MISSILE, le stock nul et l'overflow à la vente", () => {
    expect(
      applyShopTransaction({
        player: createPlayer(),
        counters: {},
        weaponId: "MISSILE",
        delta: -1,
      }),
    ).toMatchObject({ ok: false, reason: "NOT_SOLD" });
    expect(
      applyShopTransaction({
        player: createPlayer(),
        counters: {},
        weaponId: "GRENADE",
        delta: -1,
      }),
    ).toMatchObject({ ok: false, reason: "NO_STOCK" });
    expect(
      applyShopTransaction({
        player: createPlayer({
          money: Number.MAX_SAFE_INTEGER,
          inventory: { GRENADE: 1 },
        }),
        counters: {},
        weaponId: "GRENADE",
        delta: -1,
      }),
    ).toMatchObject({ ok: false, reason: "MALFORMED" });
  });

  it.each([
    -1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
  ])("refuse le solde initial illégal %s à la vente", (money) => {
    const player = createPlayer({ money, inventory: { GRENADE: 1 } });
    const counters: ShopVisitCounters = {};
    const result = applyShopTransaction({
      player,
      counters,
      weaponId: "GRENADE",
      delta: -1,
    });

    expect(result).toMatchObject({ ok: false, reason: "MALFORMED" });
    expect(result.player).toBe(player);
    expect(result.counters).toBe(counters);
  });

  it.each([
    -1,
    0.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
  ])("refuse le stock non sûr %s sans toucher aux autres armes", (stock) => {
    const player = createPlayer({
      inventory: { NUKE: stock, GRENADE: 1 },
    });
    const result = applyShopTransaction({
      player,
      counters: {},
      weaponId: "NUKE",
      delta: -1,
    });

    expect(result).toMatchObject({ ok: false, reason: "ILLEGAL_INVENTORY" });
    expect(player.inventory.GRENADE).toBe(1);
  });
});

describe("normalisation et consommation", () => {
  it("normalise les stocks non sûrs, clamp les armes lourdes et garde l'argent", () => {
    const normalized = normalizeInventoryAtShopOpen(
      createPlayer({
        money: -1,
        inventory: {
          NUKE: 3,
          THERMONUCLEAR: 4,
          GRENADE: Number.NaN,
          CLUSTER: -1,
        },
      }),
    );
    expect(normalized.money).toBe(-1);
    expect(normalized.inventory).toMatchObject({
      NUKE: 2,
      THERMONUCLEAR: 1,
      GRENADE: 0,
      CLUSTER: 0,
    });
  });

  it("consomme l'arme demandée et revient à MISSILE à la dernière munition", () => {
    const first = consumeWeaponForFire(
      createPlayer({ inventory: { NUKE: 2 } }),
      "NUKE",
    );
    expect(first).toMatchObject({
      ok: true,
      player: { inventory: { NUKE: 1 }, tank: { currentWeapon: "NUKE" } },
    });
    if (!first.ok) return;
    const second = consumeWeaponForFire(first.player, "NUKE");
    expect(second).toMatchObject({
      ok: true,
      player: { inventory: { NUKE: 0 }, tank: { currentWeapon: "MISSILE" } },
    });
  });

  it("isole les refus FIRE à l'arme demandée", () => {
    const illegalNuke = createPlayer({ inventory: { NUKE: 3, GRENADE: 1 } });
    expect(consumeWeaponForFire(illegalNuke, "NUKE")).toMatchObject({
      ok: false,
      reason: "ILLEGAL_INVENTORY",
    });
    expect(consumeWeaponForFire(illegalNuke, "MISSILE")).toMatchObject({ ok: true });
    expect(consumeWeaponForFire(illegalNuke, "GRENADE")).toMatchObject({ ok: true });
    expect(consumeWeaponForFire(createPlayer(), "NUKE")).toMatchObject({
      ok: false,
      reason: "NO_AMMO",
    });
  });
});

describe("gardes de session", () => {
  it("distingue création, reprise et boutique indisponible", () => {
    const base = {
      isHumanSlot: true,
      roundEnded: true,
      shotInFlight: false,
      zeusStrikeActive: false,
      serverRoundNumber: 2,
      requestedRoundNumber: 2,
      session: null,
    } as const;
    expect(guardShopEnter(base)).toEqual({ ok: true, mode: "CREATE" });
    expect(
      guardShopEnter({
        ...base,
        session: { epoch: 4, roundNumber: 2, readySlots: [] },
      }),
    ).toEqual({ ok: true, mode: "RESUME" });
    expect(guardShopEnter({ ...base, requestedRoundNumber: 3 })).toEqual({
      ok: false,
      reason: "SHOP_NOT_AVAILABLE",
    });
  });

  it("distingue boutique fermée, epoch périmée et joueur prêt", () => {
    const base = {
      isHumanSlot: true,
      slot: 0,
      actionId: "action-1",
      requestedEpoch: 3,
      session: null,
    } as const;
    expect(guardShopAction(base)).toEqual({ ok: false, reason: "SHOP_CLOSED" });
    const session = { epoch: 3, roundNumber: 2, readySlots: [0] };
    expect(
      guardShopAction({ ...base, requestedEpoch: 2, session }),
    ).toEqual({ ok: false, reason: "STALE_SHOP_EPOCH" });
    expect(guardShopAction({ ...base, session })).toEqual({
      ok: false,
      reason: "ALREADY_READY",
    });
  });

  it("refuse un actionId de plus de 64 caractères avant les autres gardes", () => {
    expect(
      guardShopAction({
        isHumanSlot: true,
        slot: 0,
        actionId: "x".repeat(65),
        requestedEpoch: 3,
        session: null,
      }),
    ).toEqual({ ok: false, reason: "MALFORMED" });
  });
});
