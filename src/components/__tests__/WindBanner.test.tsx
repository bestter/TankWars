// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { WindBanner } from "../WindBanner";
import { VGA_PALETTE } from "../../types/game";
import * as windModule from "../../game/wind";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => {
      if (options && options.label !== undefined && options.strength !== undefined) {
        return `${key} ${options.label} ${options.strength}`;
      }
      if (options && options.direction !== undefined) return `${key} ${options.direction} ${options.strength}`;
      return key;
    },
  }),
}));

describe("WindBanner", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(cleanup);

  it("renders correctly with CALM wind (0)", () => {
    const result = WindBanner({ windForce: 0 });

    expect(result.props.className).toBe("wind-banner");
    expect(result.props.role).toBe("group");
    expect(result.props["aria-label"]).toBe("wind_aria_label wind_dir_calm 0");
    expect(result.props.children[1].props["aria-hidden"]).toBe("true");
    expect(result.props.children[1].props.children).toBe("—");
    expect(result.props.children[4].props.children).toBe("wind_no_drift");
  });

  it.each([
    { baseSpeed: 0, gustSpeed: -73.25, baseLabel: "wind_dir_calm 0", gustLabel: "wind_dir_west 73", arrow: "←", fills: [0, 73.25 / 290 * 100] },
    { baseSpeed: 72.5, gustSpeed: 0, baseLabel: "wind_dir_east 73", gustLabel: "wind_dir_calm 0", arrow: "—", fills: [50, 0] },
    { baseSpeed: 0, gustSpeed: 0, baseLabel: "wind_dir_calm 0", gustLabel: "wind_dir_calm 0", arrow: "—", fills: [0, 0] },
    { baseSpeed: 72.5, gustSpeed: 290, baseLabel: "wind_dir_east 73", gustLabel: "wind_dir_east 290", arrow: "→", fills: [50, 100] },
  ])("shows both local readings with wind $baseSpeed and gust $gustSpeed", ({ baseSpeed, gustSpeed, baseLabel, gustLabel, arrow, fills }) => {
    render(<WindBanner windForce={0} weather={{ model: "apex-gust-v1", baseSpeed, gustSpeed, referenceY: 400 }} />);

    const visibleGust = `wind_gust_max ${gustLabel}`;
    const group = screen.getByRole("group", { name: `wind_base_label ${baseLabel}. ${visibleGust}` });
    expect(screen.getByText(`${Math.round(Math.abs(baseSpeed))} px/s`)).toBeVisible();
    expect(screen.getByText(visibleGust)).toBeVisible();
    const gustArrow = group.querySelector(".wind-banner-gust-arrow");
    expect(gustArrow).toBeVisible();
    expect(gustArrow).toHaveTextContent(arrow);
    expect(gustArrow).toHaveAttribute("aria-hidden", "true");
    const gauges = group.querySelectorAll<HTMLElement>(".wind-banner-gauge");
    expect(gauges).toHaveLength(2);
    gauges.forEach((gauge, index) => {
      expect(gauge).toBeVisible();
      expect(gauge).toHaveAttribute("aria-hidden", "true");
      expect(gauge.style.width).toBe("72px");
      const fill = gauge.querySelector<HTMLElement>(".wind-banner-gauge-fill");
      expect(parseFloat(fill?.style.width ?? "")).toBeCloseTo(fills[index]);
    });
  });

  it("renders a mid-strength EAST bar from formatWindDisplay", () => {
    const result = WindBanner({ windForce: 25 });
    const children = result.props.children;
    expect(children[1].props["aria-hidden"]).toBe("true");
    expect(children[1].props.children).toBe("→");
    expect(children[2].props.children).toBe("wind_dir_east");

    const component = children[3].props.children[1];
    const gauge = component.type(component.props);
    expect(gauge.props["aria-hidden"]).toBe("true");
    const innerBar = gauge.props.children;
    expect(innerBar.props.style.background).toBe(VGA_PALETTE.YELLOW);
    expect(parseFloat(innerBar.props.style.width)).toBeCloseTo(25 / 52 * 100);
  });

  it("keeps the v2 gauge scale and updates the accessible gust reading", () => {
    const weather = { model: "apex-gust-v2" as const, baseSpeed: 145, gustSpeed: -362.5, referenceY: 400 };
    const { rerender } = render(<WindBanner windForce={0} weather={weather} />);
    const gustFill = () => document.querySelector<HTMLElement>(".wind-banner-gust .wind-banner-gauge-fill")?.style.width;
    expect(screen.getByRole("group", { name: /wind_dir_east 145.*wind_dir_west 363/ })).toBeVisible();
    expect(screen.getByText("→")).toBeVisible();
    expect(screen.getByText("←")).toBeVisible();
    expect(gustFill()).toBe("50%");
    rerender(<WindBanner windForce={0} weather={{ ...weather, gustSpeed: 0 }} />);
    expect(screen.getByRole("group", { name: /wind_dir_east 145.*wind_dir_calm 0/ })).toBeVisible();
    expect(screen.getByText("—")).toBeVisible();
    expect(gustFill()).toBe("0%");
  });

  it.each([
    { model: "apex-gust-v3", gustSpeed: 0, fill: "0%" },
    { model: "apex-gust-v3", gustSpeed: -37.5, fill: "50%" },
    { model: "apex-gust-v3", gustSpeed: 37.5, fill: "50%" },
    { model: "apex-gust-v3", gustSpeed: -75, fill: "100%" },
    { model: "apex-gust-v3", gustSpeed: 75, fill: "100%" },
    { model: "quadratic-v1", gustSpeed: 145, fill: "50%" },
  ] as const)("fills $fill for gust $gustSpeed in $model", ({ model, gustSpeed, fill }) => {
    render(<WindBanner windForce={0} weather={{ model, baseSpeed: 145, gustSpeed, referenceY: 400 }} />);
    const gauge = screen.getByRole("group").querySelector<HTMLElement>(".wind-banner-gust .wind-banner-gauge-fill");
    expect(gauge?.style.width).toBe(fill);
  });

  it("caps extremely large values to bar width 120", () => {
    const result = WindBanner({ windForce: 1000 });
    const gauge = result.props.children[3].props.children[1];
    const rendered = gauge.type(gauge.props);
    expect(rendered.props.style.width).toBe(120);
    expect(rendered.props.children.props.style.width).toBe("100%");
  });

  it("handles unknown label correctly using fallback", () => {
    vi.spyOn(windModule, "formatWindDisplay").mockReturnValueOnce({
      direction: "EAST",
      arrow: "→",
      strength: 10,
      label: "UNKNOWN_DIR",
    });

    const result = WindBanner({ windForce: 10 });
    expect(result.props["aria-label"]).toBe("wind_aria_label wind_dir_calm 10");
    expect(result.props.children[2].props.children).toBe("wind_dir_calm");
  });
});
