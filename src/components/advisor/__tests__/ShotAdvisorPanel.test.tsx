// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18next from "i18next";
import { I18nextProvider } from "react-i18next";
import fr from "../../../locales/fr.json";
import en from "../../../locales/en.json";
import { ShotAdvisorPanel } from "../ShotAdvisorPanel";
import type { AdvisorView } from "../AdvisorController";

afterEach(cleanup);
async function show(view: AdvisorView, language = "fr") {
  const i18n = i18next.createInstance();
  await i18n.init({ lng: language, resources: { fr: { translation: fr }, en: { translation: en } }, interpolation: { escapeValue: false } });
  const handlers = { request: vi.fn(), setObjective: vi.fn() };
  render(<I18nextProvider i18n={i18n}><ShotAdvisorPanel view={view} {...handlers} /></I18nextProvider>);
  return handlers;
}
describe("advisor accessible production UI", () => {
  it("keeps the result panel and objective available while the next consultation is waiting for settlement", async () => {
    const { request } = await show({ playerId: "self", status: "empty", objective: "SURVIE", tokens: 1, settling: true });
    const button = screen.getByRole<HTMLButtonElement>("button", { name: fr.advisor_title });
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(request).not.toHaveBeenCalled();
    expect(screen.getByRole<HTMLSelectElement>("combobox").disabled).toBe(false);
    expect(screen.getByRole("status").textContent).toContain(fr.advisor_empty);
  });

  it.each(["fr", "en"])("renders translated predictions, reserve, and omits any Apply button in %s", async (language) => {
    const resources = language === "fr" ? fr : en;
    await show({
      playerId: "self",
      objective: "OPTIMISER_PROFIT",
      status: "result",
      tokens: 2,
      freeAdvisor: false,
      names: { enemy: "Bob" },
      result: {
        objective: "OPTIMISER_PROFIT",
        command: { angle: 60.4, power: 50, weaponId: "NUKE" },
        targetIds: ["enemy"],
        gain: 1000,
        cost: 900,
        profit: 100,
        shooterDestroyed: true,
        consequences: [{ playerId: "enemy", health: 10, shield: 20, destroyed: true }],
      },
    }, language);
    expect(screen.getByText(resources.advisor_shooter_destroyed)).toBeDefined();
    expect(screen.getByText(/60.4/)).toBeDefined();
    expect(screen.getByText(/Bob :|Bob:/)).toBeDefined();
    expect(screen.getByText(/1000/)).toBeDefined();
    expect(screen.getByText(resources.advisor_prediction)).toBeDefined();
    expect(screen.getByText(language === "fr" ? "Réserve : 2 jetons" : "Reserve: 2 tokens")).toBeDefined();
    expect(screen.getAllByRole("button")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: /Appliquer|Apply/i })).toBeNull();
  });

  it("shows unlimited advice and omits Apply button in free advisor mode", async () => {
    await show({ playerId: "self", objective: "OPTIMISER_PROFIT", status: "idle", freeAdvisor: true }, "fr");
    expect(screen.getByText(fr.advisor_tokens_unlimited)).toBeDefined();
    expect(screen.getAllByRole("button")).toHaveLength(1);
    cleanup();
    await show({ playerId: "self", objective: "OPTIMISER_PROFIT", status: "idle", freeAdvisor: true }, "en");
    expect(screen.getByText(en.advisor_tokens_unlimited)).toBeDefined();
  });

  it.each([true, false])("only keeps preferences enabled for a last-token refund (refunding: %s)", async refunding => {
    const handlers = await show({ playerId: "self", status: refunding ? "empty" : "result", objective: "SURVIE",
      tokens: 0, settling: true, refunding });
    const button = screen.getByRole<HTMLButtonElement>("button", { name: fr.advisor_title });
    const objective = screen.getByRole<HTMLSelectElement>("combobox");
    expect(button.disabled).toBe(true);
    expect(objective.disabled).toBe(!refunding);
    expect(Boolean(screen.queryByText(fr.advisor_no_tokens))).toBe(!refunding);
    if (refunding) {
      const user = userEvent.setup();
      await user.tab();
      expect(document.activeElement).toBe(objective);
      await user.selectOptions(objective, "OPTIMISER_PROFIT");
      expect(handlers.setObjective).toHaveBeenCalledWith("OPTIMISER_PROFIT");
    }
  });

  it("keeps objective selection and keyboard access during last-token calculation, disables request only", async () => {
    const handlers = await show({ playerId: "self", objective: "SURVIE", status: "calculating", tokens: 0, freeAdvisor: false });
    expect(screen.getByRole("button", { name: fr.advisor_title }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("combobox").hasAttribute("disabled")).toBe(false);
    expect(screen.queryByText(fr.advisor_no_tokens)).toBeNull();
    const user = userEvent.setup();
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole("combobox"));
    await user.selectOptions(screen.getByRole("combobox"), "OPTIMISER_PROFIT");
    expect(handlers.setObjective).toHaveBeenCalledWith("OPTIMISER_PROFIT");
    expect(handlers.request).not.toHaveBeenCalled();
  });

  it("disables advisor request and objective selector at 0 tokens outside calculation with accessible message", async () => {
    const handlers = await show({ playerId: "self", objective: "SURVIE", status: "idle", tokens: 0, freeAdvisor: false }, "fr");
    const requestBtn = screen.getByRole("button", { name: fr.advisor_title });
    const select = screen.getByRole("combobox");
    expect(requestBtn.hasAttribute("disabled")).toBe(true);
    expect(select.hasAttribute("disabled")).toBe(true);
    const notice = screen.getByText(fr.advisor_no_tokens);
    expect(notice.id).not.toBe("");
    expect(requestBtn.getAttribute("aria-describedby")).toBe(notice.id);
    fireEvent.click(requestBtn);
    expect(handlers.request).not.toHaveBeenCalled();
  });

  it("renders OPTIMISER_PROFIT as first option and SURVIE as second option", async () => {
    await show({ playerId: "self", objective: "OPTIMISER_PROFIT", status: "idle", tokens: 1, freeAdvisor: false });
    const select = screen.getByRole("combobox");
    const options = select.querySelectorAll("option");
    expect(options).toHaveLength(2);
    expect(options[0].value).toBe("OPTIMISER_PROFIT");
    expect(options[0].textContent).toBe(fr.advisor_profit);
    expect(options[1].value).toBe("SURVIE");
    expect(options[1].textContent).toBe(fr.advisor_survival);
  });

  it.each(["empty", "error", "expired"] as const)("shows understandable %s state without DEV traces", async (status) => {
    await show({ playerId: "self", objective: "SURVIE", status, tokens: 1, freeAdvisor: false });
    expect(screen.getByText(fr[`advisor_${status}`])).toBeDefined();
  });

  it("does not render without an eligible human", async () => {
    await show({ objective: "SURVIE", status: "idle" });
    expect(screen.queryByRole("button", { name: fr.advisor_title })).toBeNull();
  });

  it.each(["fr", "en"] as const)("renders a single spinner with the calculating cause in %s and omits it in other states", async (language) => {
    const resources = language === "fr" ? fr : en;
    await show({ playerId: "self", objective: "SURVIE", status: "calculating", tokens: 1, freeAdvisor: false }, language);
    const spinners = screen.getAllByRole("progressbar", { name: resources.advisor_calculating });
    expect(spinners).toHaveLength(1);
    expect(spinners[0].getAttribute("value")).toBeNull();
    expect(screen.getByText(resources.advisor_calculating)).toBeDefined();

    for (const status of ["idle", "empty", "error", "expired"] as const) {
      cleanup();
      await show({ playerId: "self", objective: "SURVIE", status, tokens: 1, freeAdvisor: false }, language);
      expect(screen.queryByRole("progressbar")).toBeNull();
    }
  });
});
