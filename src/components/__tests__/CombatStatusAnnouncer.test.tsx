// @vitest-environment jsdom
import { StrictMode } from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, act, cleanup } from "@testing-library/react";
import { CombatStatusAnnouncer } from "../CombatStatusAnnouncer";
import type { CurrentTurnInfo } from "../../game/engine/TurnManager";
import { VGA_PALETTE } from "../../types/game";
import fr from "../../locales/fr.json";
import en from "../../locales/en.json";

const currentLang = vi.hoisted(() => ({ lang: "fr" }));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => {
      const dict = (currentLang.lang === "fr" ? fr : en) as Record<string, unknown>;
      const raw = dict[key];
      if (typeof raw !== "string") return key;
      if (!options) return raw;
      let text = raw;
      for (const [k, v] of Object.entries(options)) {
        text = text.replace(new RegExp(`{{\\s*${k}\\s*}}`, "g"), String(v));
      }
      return text;
    },
    i18n: {
      language: currentLang.lang,
      changeLanguage: (next: string) => {
        currentLang.lang = next;
      },
    },
  }),
}));

describe("CombatStatusAnnouncer", () => {
  beforeEach(() => {
    currentLang.lang = "fr";
    cleanup();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  const baseTurnInfo: CurrentTurnInfo = {
    playerId: "p1",
    playerName: "Player 1",
    isHuman: true,
    playerColor: VGA_PALETTE.RED,
    angle: 45,
    power: 50,
    currentWeapon: "MISSILE",
    inventory: { MISSILE: -1 },
    turn: 1,
    isInputLocked: false,
    tanksAreFalling: false,
  };

  it("mounts polite status live region with initially empty content before updates", () => {
    const { container } = render(
      <CombatStatusAnnouncer round={1} turnInfo={null} wind={0} />
    );

    const region = screen.getByRole("status");
    expect(region).toBeDefined();
    expect(region.getAttribute("aria-live")).toBe("polite");
    expect(region.className).toContain("visually-hidden");
    expect(region.textContent).toBe("");
    expect(container.firstChild).toBe(region);
  });

  it("announces round turn, player name and calm wind on initial mount with data", async () => {
    render(<CombatStatusAnnouncer round={1} turnInfo={baseTurnInfo} wind={0} />);

    const region = screen.getByRole("status");
    // After effect commit
    expect(region.textContent).toBe("Tour 1, Player 1, vent calme");
  });

  it("announces east and west wind matching WindBanner format in FR and EN", () => {
    // East wind (positive force)
    const { rerender } = render(
      <CombatStatusAnnouncer round={1} turnInfo={baseTurnInfo} wind={25} />
    );
    const region = screen.getByRole("status");
    expect(region.textContent).toBe("Tour 1, Player 1, vent EST force 25");

    // West wind (negative force)
    rerender(
      <CombatStatusAnnouncer
        round={1}
        turnInfo={{ ...baseTurnInfo, turn: 2, playerId: "p2", playerName: "CPU 2" }}
        wind={-15}
      />
    );
    expect(region.textContent).toBe("Tour 2, CPU 2, vent OUEST force 15");

    // Switch to English
    currentLang.lang = "en";
    rerender(
      <CombatStatusAnnouncer
        round={1}
        turnInfo={{ ...baseTurnInfo, turn: 3, playerId: "p1" }}
        wind={30}
      />
    );
    expect(region.textContent).toBe("Turn 3, Player 1, wind EAST strength 30");

    rerender(
      <CombatStatusAnnouncer
        round={1}
        turnInfo={{ ...baseTurnInfo, turn: 4, playerId: "p2", playerName: "CPU 2" }}
        wind={0}
      />
    );
    expect(region.textContent).toBe("Turn 4, CPU 2, calm wind");
  });

  it("announces new turn when players share the same name but have different playerId", () => {
    const p1: CurrentTurnInfo = { ...baseTurnInfo, playerId: "id-1", playerName: "Ace", turn: 1 };
    const p2: CurrentTurnInfo = { ...baseTurnInfo, playerId: "id-2", playerName: "Ace", turn: 2 };

    const { rerender } = render(<CombatStatusAnnouncer round={1} turnInfo={p1} wind={0} />);
    const region = screen.getByRole("status");
    expect(region.textContent).toBe("Tour 1, Ace, vent calme");

    rerender(<CombatStatusAnnouncer round={1} turnInfo={p2} wind={0} />);
    expect(region.textContent).toBe("Tour 2, Ace, vent calme");
  });

  it("does not re-announce on aiming, power, weapon or inventory changes", () => {
    const { rerender } = render(<CombatStatusAnnouncer round={1} turnInfo={baseTurnInfo} wind={0} />);
    const region = screen.getByRole("status");
    expect(region.textContent).toBe("Tour 1, Player 1, vent calme");

    const record: MutationRecord[] = [];
    const observer = new MutationObserver((mutations) => record.push(...mutations));
    observer.observe(region, { characterData: true, childList: true, subtree: true });

    // Aim change
    rerender(<CombatStatusAnnouncer round={1} turnInfo={{ ...baseTurnInfo, angle: 46 }} wind={0} />);
    // Power change
    rerender(<CombatStatusAnnouncer round={1} turnInfo={{ ...baseTurnInfo, angle: 46, power: 55 }} wind={0} />);
    // Weapon change
    rerender(
      <CombatStatusAnnouncer
        round={1}
        turnInfo={{ ...baseTurnInfo, angle: 46, power: 55, currentWeapon: "GRENADE", inventory: { MISSILE: -1, GRENADE: 3 } }}
        wind={0}
      />
    );

    const mutations = [...record, ...observer.takeRecords()];
    expect(mutations).toHaveLength(0);
    expect(region.textContent).toBe("Tour 1, Player 1, vent calme");
    observer.disconnect();
  });

  it("handles remote opponent turn: aims with locked inputs without resolving, announces once on fire, and ignores HUD updates during shot", () => {
    const opponentAiming: CurrentTurnInfo = {
      ...baseTurnInfo,
      playerId: "p2",
      playerName: "Opponent",
      turn: 2,
      isInputLocked: true,
      isResolving: false,
      tanksAreFalling: false,
    };

    const { rerender } = render(
      <CombatStatusAnnouncer round={1} turnInfo={opponentAiming} wind={0} />
    );
    const region = screen.getByRole("status");
    expect(region.textContent).toBe("Tour 2, Opponent, vent calme");

    const record: MutationRecord[] = [];
    const observer = new MutationObserver((mutations) => record.push(...mutations));
    observer.observe(region, { characterData: true, childList: true, subtree: true });

    // 1. L'adversaire vise. Les commandes locales sont verrouillées et le HUD reçoit une mise à jour.
    rerender(
      <CombatStatusAnnouncer
        round={1}
        turnInfo={{ ...opponentAiming, angle: 60, power: 75 }}
        wind={0}
      />
    );
    // Aucune annonce de résolution ne doit être émise
    expect([...record, ...observer.takeRecords()]).toHaveLength(0);
    expect(region.textContent).toBe("Tour 2, Opponent, vent calme");

    // 2. L'adversaire tire. L'annonce de résolution doit être émise une seule fois.
    rerender(
      <CombatStatusAnnouncer
        round={1}
        turnInfo={{ ...opponentAiming, angle: 60, power: 75, isResolving: true }}
        wind={0}
      />
    );
    expect(region.textContent).toBe("Résolution du tir");
    const resolvingRecords = [...record, ...observer.takeRecords()];
    expect(resolvingRecords.length).toBeGreaterThan(0);

    // 3. Le HUD reçoit une autre mise à jour pendant le même tir. L'annonce ne doit pas se répéter.
    record.length = 0;
    rerender(
      <CombatStatusAnnouncer
        round={1}
        turnInfo={{ ...opponentAiming, angle: 60, power: 75, isResolving: true }}
        wind={5}
      />
    );
    expect([...record, ...observer.takeRecords()]).toHaveLength(0);
    expect(region.textContent).toBe("Résolution du tir");

    observer.disconnect();
  });

  it("tracks sequential shot resolution, falling tanks, and avoids second resolving announcement when falling settles with input locked", () => {
    const { rerender } = render(<CombatStatusAnnouncer round={1} turnInfo={baseTurnInfo} wind={0} />);
    const region = screen.getByRole("status");
    expect(region.textContent).toBe("Tour 1, Player 1, vent calme");

    // Shot fired -> enters resolution
    rerender(
      <CombatStatusAnnouncer
        round={1}
        turnInfo={{ ...baseTurnInfo, isInputLocked: true, tanksAreFalling: false }}
        wind={0}
      />
    );
    expect(region.textContent).toBe("Résolution du tir");

    // Craters formed -> tanks are falling
    rerender(
      <CombatStatusAnnouncer
        round={1}
        turnInfo={{ ...baseTurnInfo, isInputLocked: true, tanksAreFalling: true }}
        wind={0}
      />
    );
    expect(region.textContent).toBe("Chute des tanks");

    // Tanks settle, but input lock is still active before turn advancement
    rerender(
      <CombatStatusAnnouncer
        round={1}
        turnInfo={{ ...baseTurnInfo, isInputLocked: true, tanksAreFalling: false }}
        wind={0}
      />
    );
    // Must NOT re-announce resolution
    expect(region.textContent).toBe("Chute des tanks");

    // Turn advances to player 2
    rerender(
      <CombatStatusAnnouncer
        round={1}
        turnInfo={{
          ...baseTurnInfo,
          playerId: "p2",
          playerName: "Player 2",
          turn: 2,
          isInputLocked: false,
          tanksAreFalling: false,
        }}
        wind={0}
      />
    );
    expect(region.textContent).toBe("Tour 2, Player 2, vent calme");
  });

  it("prioritizes falling announcement when falling and resolution become visible simultaneously", () => {
    const { rerender } = render(<CombatStatusAnnouncer round={1} turnInfo={baseTurnInfo} wind={0} />);
    const region = screen.getByRole("status");
    expect(region.textContent).toBe("Tour 1, Player 1, vent calme");

    // Simultaneous resolution + falling
    rerender(
      <CombatStatusAnnouncer
        round={1}
        turnInfo={{ ...baseTurnInfo, isInputLocked: true, tanksAreFalling: true }}
        wind={0}
      />
    );
    expect(region.textContent).toBe("Chute des tanks");

    // Falling settles, input still locked
    rerender(
      <CombatStatusAnnouncer
        round={1}
        turnInfo={{ ...baseTurnInfo, isInputLocked: true, tanksAreFalling: false }}
        wind={0}
      />
    );
    // Stays at falling announcement, does not announce resolution afterwards
    expect(region.textContent).toBe("Chute des tanks");
  });

  it("announces round 2 turn 1 even if player and turn number are identical to round 1", () => {
    const { rerender } = render(<CombatStatusAnnouncer round={1} turnInfo={baseTurnInfo} wind={0} />);
    const region = screen.getByRole("status");
    expect(region.textContent).toBe("Tour 1, Player 1, vent calme");

    // Start round 2 with same player and turn 1
    rerender(<CombatStatusAnnouncer round={2} turnInfo={baseTurnInfo} wind={10} />);
    expect(region.textContent).toBe("Tour 1, Player 1, vent EST force 10");
  });

  it("captures orderly mutations via MutationObserver across turn lifecycle", async () => {
    const mutations: string[] = [];
    const { rerender } = render(<CombatStatusAnnouncer round={1} turnInfo={null} wind={0} />);
    const region = screen.getByRole("status");

    const observer = new MutationObserver(() => {
      mutations.push(region.textContent ?? "");
    });
    observer.observe(region, { characterData: true, childList: true, subtree: true });

    // 1. Initial turn announcement
    act(() => {
      rerender(<CombatStatusAnnouncer round={1} turnInfo={baseTurnInfo} wind={0} />);
    });
    await Promise.resolve();

    // 2. Shot resolution
    act(() => {
      rerender(
        <CombatStatusAnnouncer
          round={1}
          turnInfo={{ ...baseTurnInfo, isInputLocked: true, tanksAreFalling: false }}
          wind={0}
        />
      );
    });
    await Promise.resolve();

    // 3. Falling
    act(() => {
      rerender(
        <CombatStatusAnnouncer
          round={1}
          turnInfo={{ ...baseTurnInfo, isInputLocked: true, tanksAreFalling: true }}
          wind={0}
        />
      );
    });
    await Promise.resolve();

    // 4. Settling (no change)
    act(() => {
      rerender(
        <CombatStatusAnnouncer
          round={1}
          turnInfo={{ ...baseTurnInfo, isInputLocked: true, tanksAreFalling: false }}
          wind={0}
        />
      );
    });
    await Promise.resolve();

    // 5. Next turn
    act(() => {
      rerender(
        <CombatStatusAnnouncer
          round={1}
          turnInfo={{ ...baseTurnInfo, playerId: "p2", playerName: "CPU 2", turn: 2, isInputLocked: false }}
          wind={0}
        />
      );
    });
    await Promise.resolve();

    expect(mutations).toEqual([
      "Tour 1, Player 1, vent calme",
      "Résolution du tir",
      "Chute des tanks",
      "Tour 2, CPU 2, vent calme",
    ]);

    observer.disconnect();
  });

  it("clears message and produces no ghost announcements when turnInfo becomes null", () => {
    const { rerender } = render(<CombatStatusAnnouncer round={1} turnInfo={baseTurnInfo} wind={0} />);
    const region = screen.getByRole("status");
    expect(region.textContent).toBe("Tour 1, Player 1, vent calme");

    rerender(<CombatStatusAnnouncer round={1} turnInfo={null} wind={0} />);
    expect(region.textContent).toBe("");
  });

  it("keeps initial turn announcement under React StrictMode even when isResolving is true", () => {
    render(
      <StrictMode>
        <CombatStatusAnnouncer
          round={1}
          turnInfo={{ ...baseTurnInfo, isResolving: true }}
          wind={0}
        />
      </StrictMode>
    );
    const region = screen.getByRole("status");
    expect(region.textContent).toBe("Tour 1, Player 1, vent calme");
  });

  it("suppresses announcements during catch-up replay and announces once catch-up unlocks", () => {
    const { rerender } = render(
      <CombatStatusAnnouncer
        round={1}
        turnInfo={{ ...baseTurnInfo, isCatchUp: true }}
        wind={0}
      />
    );
    const region = screen.getByRole("status");
    expect(region.textContent).toBe("");

    rerender(
      <CombatStatusAnnouncer
        round={1}
        turnInfo={{ ...baseTurnInfo, turn: 2, isResolving: true, isCatchUp: true }}
        wind={20}
      />
    );
    expect(region.textContent).toBe("");

    rerender(
      <CombatStatusAnnouncer
        round={1}
        turnInfo={{ ...baseTurnInfo, turn: 2, isResolving: false, isCatchUp: false }}
        wind={20}
      />
    );
    expect(region.textContent).toBe("Tour 2, Player 1, vent EST force 20");
  });

  it("does not re-render or mutate live region when only aim angle or power changes", () => {
    const { rerender } = render(
      <CombatStatusAnnouncer round={1} turnInfo={baseTurnInfo} wind={0} />
    );
    const region = screen.getByRole("status");
    expect(region.textContent).toBe("Tour 1, Player 1, vent calme");

    const observer = new MutationObserver(() => {});
    observer.observe(region, { childList: true, subtree: true, characterData: true });

    rerender(
      <CombatStatusAnnouncer
        round={1}
        turnInfo={{ ...baseTurnInfo, angle: 60, power: 80 }}
        wind={0}
      />
    );
    rerender(
      <CombatStatusAnnouncer
        round={1}
        turnInfo={{ ...baseTurnInfo, angle: 65, power: 85 }}
        wind={0}
      />
    );

    expect(observer.takeRecords()).toHaveLength(0);
    observer.disconnect();
    expect(region.textContent).toBe("Tour 1, Player 1, vent calme");
  });

  it("handles consecutive AI turns without announcing resolution during AI aim preparation or FIRE rejection", async () => {
    const ai1: CurrentTurnInfo = {
      ...baseTurnInfo,
      playerId: "ai-1",
      playerName: "Simple",
      isHuman: false,
      turn: 2,
      isInputLocked: true,
      isResolving: false,
      tanksAreFalling: false,
    };
    const { rerender } = render(<CombatStatusAnnouncer round={1} turnInfo={ai1} wind={0} />);
    const region = screen.getByRole("status");
    expect(region.textContent).toBe("Tour 2, Simple, vent calme");

    const mutations: string[] = [];
    const observer = new MutationObserver(() => {
      mutations.push(region.textContent ?? "");
    });
    observer.observe(region, { characterData: true, childList: true, subtree: true });

    // AI aim adjustment and even omitted isResolving on AI turn must not announce resolution
    act(() => {
      rerender(<CombatStatusAnnouncer round={1} turnInfo={{ ...ai1, angle: 62, power: 71 }} wind={0} />);
    });
    await Promise.resolve();
    act(() => {
      rerender(<CombatStatusAnnouncer round={1} turnInfo={{ ...ai1, isResolving: undefined }} wind={0} />);
    });
    await Promise.resolve();
    expect(mutations).toHaveLength(0);

    // AI fires -> resolves -> falls
    act(() => {
      rerender(<CombatStatusAnnouncer round={1} turnInfo={{ ...ai1, isResolving: true }} wind={0} />);
    });
    await Promise.resolve();
    act(() => {
      rerender(<CombatStatusAnnouncer round={1} turnInfo={{ ...ai1, isResolving: true, tanksAreFalling: true }} wind={0} />);
    });
    await Promise.resolve();

    // Next AI turn -> announces new turn once
    act(() => {
      rerender(
        <CombatStatusAnnouncer
          round={1}
          turnInfo={{ ...ai1, playerId: "ai-2", playerName: "Expert", turn: 3, isResolving: false, tanksAreFalling: false }}
          wind={0}
        />,
      );
    });
    await Promise.resolve();

    // Online human FIRE intent lock then FIRE_REJECTED unlock before SHOT
    const humanOnline: CurrentTurnInfo = {
      ...baseTurnInfo,
      playerId: "h-1",
      playerName: "Host",
      turn: 4,
      isInputLocked: false,
      isResolving: false,
    };
    act(() => {
      rerender(<CombatStatusAnnouncer round={1} turnInfo={humanOnline} wind={0} />);
    });
    await Promise.resolve();
    const countBeforeIntent = mutations.length;
    act(() => {
      rerender(<CombatStatusAnnouncer round={1} turnInfo={{ ...humanOnline, isInputLocked: true, isResolving: false }} wind={0} />);
    });
    await Promise.resolve();
    act(() => {
      rerender(<CombatStatusAnnouncer round={1} turnInfo={{ ...humanOnline, isInputLocked: false, isResolving: false }} wind={0} />);
    });
    await Promise.resolve();
    expect(mutations.slice(countBeforeIntent)).toHaveLength(0);

    expect(mutations).toEqual([
      "Résolution du tir",
      "Chute des tanks",
      "Tour 3, Expert, vent calme",
      "Tour 4, Host, vent calme",
    ]);
    observer.disconnect();
  });

  it("announces ended gust once when transitioning from active gust to calm gust with the same non-zero base wind in FR and EN", async () => {
    const p1: CurrentTurnInfo = { ...baseTurnInfo, playerId: "p1", playerName: "Player 1", turn: 1 };
    const p2: CurrentTurnInfo = { ...baseTurnInfo, playerId: "p2", playerName: "CPU 2", turn: 2 };

    // Cycle 1, Tour 1 : bourrasque active + vent de base non nul
    const { rerender } = render(
      <CombatStatusAnnouncer round={1} turnInfo={p1} wind={40} gustSpeed={-142.4} />,
    );
    const region = screen.getByRole("status");
    expect(region.textContent).toBe(
      "Tour 1, Player 1. Vent de base EST, 40 px/s. Bourrasque max. OUEST, 142 px/s",
    );

    // Transitions intra-tour (résolution + chute) : ne doivent pas perdre hadActiveGust
    rerender(
      <CombatStatusAnnouncer
        round={1}
        turnInfo={{ ...p1, isInputLocked: true, isResolving: true, tanksAreFalling: false }}
        wind={40}
        gustSpeed={-142.4}
      />,
    );
    expect(region.textContent).toBe("Résolution du tir");

    rerender(
      <CombatStatusAnnouncer
        round={1}
        turnInfo={{ ...p1, isInputLocked: true, isResolving: true, tanksAreFalling: true }}
        wind={40}
        gustSpeed={-142.4}
      />,
    );
    expect(region.textContent).toBe("Chute des tanks");

    // Cycle 1, Tour 2 : même cycle actif
    rerender(
      <CombatStatusAnnouncer round={1} turnInfo={p2} wind={40} gustSpeed={-142.4} />,
    );
    expect(region.textContent).toBe(
      "Tour 2, CPU 2. Vent de base EST, 40 px/s. Bourrasque max. OUEST, 142 px/s",
    );

    // Cycle 2, Tour 3 : la bourrasque cesse (gustSpeed = 0) mais le vent de base reste 40 EST
    rerender(
      <CombatStatusAnnouncer round={1} turnInfo={{ ...p1, turn: 3 }} wind={40} gustSpeed={0} />,
    );
    expect(region.textContent).toBe(
      "Tour 3, Player 1. Vent de base EST, 40 px/s. Bourrasque terminée, 0 px/s",
    );

    // Aucune répétition lors de nouveaux rendus dans le même tour (visée / verrouillage sans résolution)
    const record: MutationRecord[] = [];
    const observer = new MutationObserver((mutations) => record.push(...mutations));
    observer.observe(region, { characterData: true, childList: true, subtree: true });

    rerender(
      <CombatStatusAnnouncer
        round={1}
        turnInfo={{ ...p1, turn: 3, angle: 55, power: 65 }}
        wind={40}
        gustSpeed={0}
      />,
    );
    rerender(
      <CombatStatusAnnouncer
        round={1}
        turnInfo={{ ...p1, turn: 3, angle: 55, power: 65, isInputLocked: true, isResolving: false }}
        wind={40}
        gustSpeed={0}
      />,
    );
    rerender(
      <CombatStatusAnnouncer
        round={1}
        turnInfo={{ ...p1, turn: 3, angle: 55, power: 65, isInputLocked: false, isResolving: false }}
        wind={40}
        gustSpeed={0}
      />,
    );
    await Promise.resolve();
    expect([...record, ...observer.takeRecords()]).toHaveLength(0);
    expect(region.textContent).toBe(
      "Tour 3, Player 1. Vent de base EST, 40 px/s. Bourrasque terminée, 0 px/s",
    );
    observer.disconnect();

    // Cycle 2, Tour 4 : même cycle calme -> ne répète plus "Bourrasque terminée, 0 px/s"
    rerender(
      <CombatStatusAnnouncer round={1} turnInfo={{ ...p2, turn: 4 }} wind={40} gustSpeed={0} />,
    );
    expect(region.textContent).toBe("Tour 4, CPU 2. Vent de base EST, 40 px/s");

    // Cycle 3 actif -> Cycle 4 calme : annonce de nouveau la fin de bourrasque
    rerender(
      <CombatStatusAnnouncer round={1} turnInfo={{ ...p1, turn: 5 }} wind={40} gustSpeed={85} />,
    );
    expect(region.textContent).toBe(
      "Tour 5, Player 1. Vent de base EST, 40 px/s. Bourrasque max. EST, 85 px/s",
    );

    rerender(
      <CombatStatusAnnouncer round={1} turnInfo={{ ...p2, turn: 6 }} wind={40} gustSpeed={0} />,
    );
    expect(region.textContent).toBe(
      "Tour 6, CPU 2. Vent de base EST, 40 px/s. Bourrasque terminée, 0 px/s",
    );

    // Vérification en anglais sur une nouvelle séquence actif -> calme
    currentLang.lang = "en";
    rerender(
      <CombatStatusAnnouncer round={1} turnInfo={{ ...p1, turn: 7 }} wind={40} gustSpeed={90} />,
    );
    expect(region.textContent).toBe(
      "Turn 7, Player 1. Base wind EAST, 40 px/s. Max gust EAST, 90 px/s",
    );

    rerender(
      <CombatStatusAnnouncer round={1} turnInfo={{ ...p2, turn: 8 }} wind={40} gustSpeed={0} />,
    );
    expect(region.textContent).toBe(
      "Turn 8, CPU 2. Base wind EAST, 40 px/s. Gust ended, 0 px/s",
    );

    const enRecord: MutationRecord[] = [];
    const enObserver = new MutationObserver((mutations) => enRecord.push(...mutations));
    enObserver.observe(region, { characterData: true, childList: true, subtree: true });
    rerender(
      <CombatStatusAnnouncer
        round={1}
        turnInfo={{ ...p2, turn: 8, angle: 70 }}
        wind={40}
        gustSpeed={0}
      />,
    );
    await Promise.resolve();
    expect([...enRecord, ...enObserver.takeRecords()]).toHaveLength(0);
    enObserver.disconnect();

    rerender(
      <CombatStatusAnnouncer round={1} turnInfo={{ ...p1, turn: 9 }} wind={40} gustSpeed={0} />,
    );
    expect(region.textContent).toBe("Turn 9, Player 1. Base wind EAST, 40 px/s");
  });

  it.each([
    { speed: 40, fr: "5–74", en: "5–74" },
    { speed: 100, fr: "75–149", en: "75–149" },
    { speed: 187, fr: "150–224", en: "150–224" },
    { speed: 250, fr: "225–274", en: "225–274" },
    { speed: 290, fr: "275–300", en: "275–300" },
  ])("announces only the $fr px/s gust-v4 band for ±$speed in FR and EN", ({ speed, fr: frRange, en: enRange }) => {
    for (const [lang, sign, expected] of [
      ["fr", 1, `Tour 1, Player 1. Vent de base OUEST, 20 px/s. Bourrasque EST, ${frRange} px/s`],
      ["fr", -1, `Tour 1, Player 1. Vent de base OUEST, 20 px/s. Bourrasque OUEST, ${frRange} px/s`],
      ["en", 1, `Turn 1, Player 1. Base wind WEST, 20 px/s. Gust EAST, ${enRange} px/s`],
      ["en", -1, `Turn 1, Player 1. Base wind WEST, 20 px/s. Gust WEST, ${enRange} px/s`],
    ] as const) {
      currentLang.lang = lang;
      const { unmount } = render(
        <CombatStatusAnnouncer round={1} turnInfo={baseTurnInfo} wind={-20} gustSpeed={sign * speed} weatherModel="gust-v4" />,
      );
      const text = screen.getByRole("status").textContent;
      expect(text).toBe(expected);
      expect(text).not.toContain(String(speed));
      expect(text).not.toMatch(/max\.|Max gust/);
      unmount();
    }
  });

  it("states calm gust-v4 air and announces the end of a gust once per active cycle in FR and EN", () => {
    const p1: CurrentTurnInfo = { ...baseTurnInfo, playerId: "p1", playerName: "Player 1", turn: 1 };
    const p2: CurrentTurnInfo = { ...baseTurnInfo, playerId: "p2", playerName: "CPU 2", turn: 2 };
    const announce = (round: number, turnInfo: CurrentTurnInfo, gustSpeed: number) => rerender(
      <CombatStatusAnnouncer round={round} turnInfo={turnInfo} wind={40} gustSpeed={gustSpeed} weatherModel="gust-v4" />,
    );

    // A round that starts calm states it without announcing an end.
    const { rerender } = render(
      <CombatStatusAnnouncer round={1} turnInfo={p1} wind={40} gustSpeed={0} weatherModel="gust-v4" />,
    );
    const region = screen.getByRole("status");
    expect(region.textContent).toBe("Tour 1, Player 1. Vent de base EST, 40 px/s. Bourrasque CALME, 0 px/s");

    announce(1, p2, -142);
    expect(region.textContent).toBe("Tour 2, CPU 2. Vent de base EST, 40 px/s. Bourrasque OUEST, 75–149 px/s");
    announce(1, { ...p1, turn: 3 }, 0);
    expect(region.textContent).toBe("Tour 3, Player 1. Vent de base EST, 40 px/s. Bourrasque terminée, 0 px/s");
    announce(1, { ...p1, turn: 3, angle: 70 }, 0);
    expect(region.textContent).toBe("Tour 3, Player 1. Vent de base EST, 40 px/s. Bourrasque terminée, 0 px/s");
    announce(1, { ...p2, turn: 4 }, 0);
    expect(region.textContent).toBe("Tour 4, CPU 2. Vent de base EST, 40 px/s. Bourrasque CALME, 0 px/s");

    currentLang.lang = "en";
    announce(1, { ...p1, turn: 5 }, 300);
    expect(region.textContent).toBe("Turn 5, Player 1. Base wind EAST, 40 px/s. Gust EAST, 275–300 px/s");
    announce(1, { ...p2, turn: 6 }, 0);
    expect(region.textContent).toBe("Turn 6, CPU 2. Base wind EAST, 40 px/s. Gust ended, 0 px/s");
    announce(1, { ...p1, turn: 7 }, 0);
    expect(region.textContent).toBe("Turn 7, Player 1. Base wind EAST, 40 px/s. Gust CALM, 0 px/s");

    // A new round clears the active gust: no end announcement on its calm first turn.
    announce(1, { ...p2, turn: 8 }, 5);
    expect(region.textContent).toBe("Turn 8, CPU 2. Base wind EAST, 40 px/s. Gust EAST, 5–74 px/s");
    announce(2, p1, 0);
    expect(region.textContent).toBe("Turn 1, Player 1. Base wind EAST, 40 px/s. Gust CALM, 0 px/s");
  });

  it("reads the same gust per model at the start of a turn, keeping the exact historical reading", () => {
    const { rerender } = render(
      <CombatStatusAnnouncer round={1} turnInfo={baseTurnInfo} wind={0} gustSpeed={75} weatherModel="apex-gust-v3" />,
    );
    const region = screen.getByRole("status");
    expect(region.textContent).toBe("Tour 1, Player 1. Vent de base CALME, 0 px/s. Bourrasque max. EST, 75 px/s");
    // Weather only changes between cycles: the same turn is not announced again.
    rerender(<CombatStatusAnnouncer round={1} turnInfo={baseTurnInfo} wind={0} gustSpeed={75} weatherModel="gust-v4" />);
    expect(region.textContent).toBe("Tour 1, Player 1. Vent de base CALME, 0 px/s. Bourrasque max. EST, 75 px/s");
    rerender(<CombatStatusAnnouncer round={1} turnInfo={{ ...baseTurnInfo, turn: 2 }} wind={0} gustSpeed={75} weatherModel="gust-v4" />);
    expect(region.textContent).toBe("Tour 2, Player 1. Vent de base CALME, 0 px/s. Bourrasque EST, 75–149 px/s");
    rerender(<CombatStatusAnnouncer round={1} turnInfo={{ ...baseTurnInfo, turn: 3 }} wind={0} gustSpeed={0} weatherModel="apex-gust-v3" />);
    expect(region.textContent).toBe("Tour 3, Player 1. Vent de base CALME, 0 px/s. Bourrasque terminée, 0 px/s");
    rerender(<CombatStatusAnnouncer round={1} turnInfo={{ ...baseTurnInfo, turn: 4 }} wind={0} gustSpeed={0} weatherModel="apex-gust-v3" />);
    expect(region.textContent).toBe("Tour 4, Player 1. Vent de base CALME, 0 px/s");
  });

  it("does not announce gust ended on calm round start, new round, non-increasing turn reset, or online mode", () => {
    const p1: CurrentTurnInfo = { ...baseTurnInfo, playerId: "p1", playerName: "Player 1", turn: 1 };
    const p2: CurrentTurnInfo = { ...baseTurnInfo, playerId: "p2", playerName: "CPU 2", turn: 2 };

    // 1. Début de manche 1 au calme
    const { rerender } = render(
      <CombatStatusAnnouncer round={1} turnInfo={p1} wind={40} gustSpeed={0} />,
    );
    const region = screen.getByRole("status");
    expect(region.textContent).toBe("Tour 1, Player 1. Vent de base EST, 40 px/s");

    // 2. Bourrasque active en manche 1 puis passage à la manche 2 au calme
    rerender(<CombatStatusAnnouncer round={1} turnInfo={p2} wind={40} gustSpeed={-60} />);
    expect(region.textContent).toBe(
      "Tour 2, CPU 2. Vent de base EST, 40 px/s. Bourrasque max. OUEST, 60 px/s",
    );

    rerender(<CombatStatusAnnouncer round={2} turnInfo={p1} wind={40} gustSpeed={0} />);
    expect(region.textContent).toBe("Tour 1, Player 1. Vent de base EST, 40 px/s");

    // 3. Redémarrage en manche 2 avec tour non croissant (turn = 1 après turn = 2)
    rerender(<CombatStatusAnnouncer round={2} turnInfo={p2} wind={40} gustSpeed={60} />);
    expect(region.textContent).toBe(
      "Tour 2, CPU 2. Vent de base EST, 40 px/s. Bourrasque max. EST, 60 px/s",
    );

    rerender(<CombatStatusAnnouncer round={2} turnInfo={p1} wind={40} gustSpeed={0} />);
    expect(region.textContent).toBe("Tour 1, Player 1. Vent de base EST, 40 px/s");

    // 4. Mode en ligne (gustSpeed omis) : comportement inchangé
    rerender(<CombatStatusAnnouncer round={2} turnInfo={p2} wind={40} />);
    expect(region.textContent).toBe("Tour 2, CPU 2, vent EST force 40");
  });

  it.each(["Carlo", "Bob"])("skips queued LIVE_REMOTE turns after %s and announces only the current weather", (lastPlayer) => {
    const status = (playerName: string, wind: number, gustSpeed: number, overrides: Partial<CurrentTurnInfo> = {}) => (
      <CombatStatusAnnouncer
        gameMode="online" round={1} wind={wind} gustSpeed={gustSpeed} weatherModel="gust-v4"
        turnInfo={{
          ...baseTurnInfo, playerId: playerName, playerName, isInputLocked: playerName !== "Bob",
          isResolving: false, isCatchUp: false, ...overrides,
        }}
      />
    );
    const { rerender } = render(status(lastPlayer, -20, -120));
    const region = screen.getByRole("status");
    expect(region.textContent).toContain("Bourrasque OUEST, 75–149 px/s");

    // Only an already announced player gets the regular shot and falling updates.
    rerender(status("Carlo", -20, -120, { isResolving: true }));
    expect(region.textContent).toBe(lastPlayer === "Carlo" ? "Résolution du tir" : "");
    rerender(status("Carlo", -20, -120, { isResolving: true, tanksAreFalling: true }));
    expect(region.textContent).toBe(lastPlayer === "Carlo" ? "Chute des tanks" : "");

    // Live shots queued while Bob lagged behind span two weather cycles.
    rerender(status("Diane", -20, -120, { isResolving: true }));
    expect(region.textContent).toBe("");
    rerender(status("Diane", -20, -120, { isResolving: true, tanksAreFalling: true }));
    expect(region.textContent).toBe("");
    rerender(status("Alice", 40, 0, { isResolving: true }));
    expect(region.textContent).toBe("");
    rerender(status("Alice", 40, 0, { isAwaitingServerTurn: true }));
    expect(region.textContent).toBe("");

    // Online sync can return to the same player with the same turn number.
    rerender(status("Bob", 40, 0));
    expect(region.textContent).toBe("Tour 1, Bob. Vent de base EST, 40 px/s. Bourrasque terminée, 0 px/s");
    rerender(status("Bob", 40, 0, { isInputLocked: true, isResolving: true }));
    expect(region.textContent).toBe("Résolution du tir");
    rerender(status("Carlo", 40, 0));
    expect(region.textContent).toBe("Tour 1, Carlo. Vent de base EST, 40 px/s. Bourrasque CALME, 0 px/s");
  });

  it.each(["Bob", "Carlo"])("skips an online Zeus turn with outdated weather, then announces %s with the current weather", (nextPlayer) => {
    const status = (playerName: string, wind: number, gustSpeed: number, overrides: Partial<CurrentTurnInfo> = {}) => (
      <CombatStatusAnnouncer
        gameMode="online" round={1} wind={wind} gustSpeed={gustSpeed} weatherModel="gust-v4"
        turnInfo={{
          ...baseTurnInfo, playerId: playerName, playerName, isInputLocked: playerName !== "Bob",
          isResolving: false, isCatchUp: false, isSpecialTurn: false, ...overrides,
        }}
      />
    );
    const { rerender } = render(status("Bob", -20, -120));
    const region = screen.getByRole("status");
    expect(region.textContent).toContain("Bourrasque OUEST, 75–149 px/s");

    // The deferred result keeps the previous gust on the HUD while Zeus strikes.
    rerender(status("Alice", -20, -120, { isSpecialTurn: true }));
    expect(region.textContent).toBe("");
    // The next cycle's shot was already queued behind that result.
    rerender(status("Diane", 40, 0, { isResolving: true }));
    expect(region.textContent).toBe("");
    rerender(status("Diane", 40, 0, { isAwaitingServerTurn: true }));
    expect(region.textContent).toBe("");

    rerender(status(nextPlayer, 40, 0));
    expect(region.textContent).toBe(`Tour 1, ${nextPlayer}. Vent de base EST, 40 px/s. Bourrasque terminée, 0 px/s`);
    region.textContent = "unchanged";
    rerender(status(nextPlayer, 40, 0, { angle: 60 }));
    expect(region.textContent).toBe("unchanged");
  });

  it("reacts when only the online Zeus turn starts or ends for the same player", () => {
    const status = (isSpecialTurn: boolean, gustSpeed: number) => (
      <CombatStatusAnnouncer
        gameMode="online" round={1} wind={-20} gustSpeed={gustSpeed} weatherModel="gust-v4"
        turnInfo={{ ...baseTurnInfo, isInputLocked: true, isResolving: false, isCatchUp: false, isSpecialTurn }}
      />
    );
    const { rerender } = render(status(false, -120));
    const region = screen.getByRole("status");
    const announcement = region.textContent;
    expect(announcement).toContain("Bourrasque OUEST, 75–149 px/s");
    rerender(status(true, -120));
    expect(region.textContent).toBe("");
    rerender(status(false, -120));
    expect(region.textContent).toBe(announcement);
  });

  it("still announces a local Zeus turn with its current weather", () => {
    const status = (turn: number, playerName: string, isSpecialTurn: boolean) => (
      <CombatStatusAnnouncer
        gameMode="local" round={1} wind={-20} gustSpeed={-120} weatherModel="gust-v4"
        turnInfo={{ ...baseTurnInfo, turn, playerId: playerName, playerName, isHuman: false, isInputLocked: true, isSpecialTurn }}
      />
    );
    const { rerender } = render(status(1, "Bob", false));
    rerender(status(2, "Alice", true));
    expect(screen.getByRole("status").textContent).toBe("Tour 2, Alice. Vent de base OUEST, 20 px/s. Bourrasque OUEST, 75–149 px/s");
  });

  it("stays silent when mounted in the middle of an online shot and announces the first current player", () => {
    const { rerender } = render(
      <CombatStatusAnnouncer gameMode="online" round={1} turnInfo={{ ...baseTurnInfo, isResolving: true }} wind={-20} />,
    );
    const region = screen.getByRole("status");
    expect(region.textContent).toBe("");
    rerender(<CombatStatusAnnouncer gameMode="online" round={1} turnInfo={{ ...baseTurnInfo, isResolving: false }} wind={40} />);
    expect(region.textContent).toBe("Tour 1, Player 1, vent EST force 40");
  });

  it("waits for STATE_UPDATE after recovered shot earnings before announcing the player and gust", () => {
    const recovered = {
      ...baseTurnInfo, playerId: "p2", playerName: "Guest", isInputLocked: true, isResolving: false,
    };
    const status = (turnInfo: CurrentTurnInfo, gustSpeed: number) => (
      <CombatStatusAnnouncer round={1} turnInfo={turnInfo} wind={20} gustSpeed={gustSpeed} weatherModel="gust-v4" />
    );
    const { rerender } = render(status({ ...recovered, isCatchUp: true, isResolving: true }, -120));
    const region = screen.getByRole("status");
    expect(region.textContent).toBe("");

    // SHOT_EARNINGS_APPLIED ends catch-up, but the player and weather still belong to the settled shot.
    rerender(status({ ...recovered, isCatchUp: false, isAwaitingServerTurn: true }, -120));
    expect(region.textContent).toBe("");

    rerender(status({ ...baseTurnInfo, isAwaitingServerTurn: false }, 120));
    expect(region.textContent).toBe("Tour 1, Player 1. Vent de base EST, 20 px/s. Bourrasque EST, 75–149 px/s");
  });

  it("announces online gust-v4 bands, gust ended once when turn stays 1 across players, and stays silent during catch-up", () => {
    const p1: CurrentTurnInfo = { ...baseTurnInfo, playerId: "p1", playerName: "Host", turn: 1 };
    const p2: CurrentTurnInfo = { ...baseTurnInfo, playerId: "p2", playerName: "Guest", turn: 1 };

    // Silent during catch-up
    const { rerender } = render(
      <CombatStatusAnnouncer
        round={1}
        turnInfo={{ ...p1, isCatchUp: true }}
        wind={20}
        gustSpeed={-120}
        weatherModel="gust-v4"
      />,
    );
    const region = screen.getByRole("status");
    expect(region.textContent).toBe("");

    // Live cycle 1 with active gust
    rerender(
      <CombatStatusAnnouncer round={1} turnInfo={p1} wind={20} gustSpeed={-120} weatherModel="gust-v4" />,
    );
    expect(region.textContent).toBe("Tour 1, Host. Vent de base EST, 20 px/s. Bourrasque OUEST, 75–149 px/s");

    // Waiting alone must clear the region without losing the last announced gust.
    rerender(
      <CombatStatusAnnouncer round={1} turnInfo={{ ...p1, isAwaitingServerTurn: true }} wind={20} gustSpeed={-120} weatherModel="gust-v4" />,
    );
    expect(region.textContent).toBe("");

    // Same turn=1, next player p2, cycle becomes calm -> announces gust ended once
    rerender(
      <CombatStatusAnnouncer round={1} turnInfo={p2} wind={20} gustSpeed={0} weatherModel="gust-v4" />,
    );
    expect(region.textContent).toBe("Tour 1, Guest. Vent de base EST, 20 px/s. Bourrasque terminée, 0 px/s");

    // Next player p1, still calm -> calm without repeating gust ended
    rerender(
      <CombatStatusAnnouncer round={1} turnInfo={p1} wind={20} gustSpeed={0} weatherModel="gust-v4" />,
    );
    expect(region.textContent).toBe("Tour 1, Host. Vent de base EST, 20 px/s. Bourrasque CALME, 0 px/s");
  });
});
