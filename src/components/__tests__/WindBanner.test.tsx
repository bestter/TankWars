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
      if (options && options.min !== undefined) return `${key} ${options.direction} ${options.min}–${options.max}`;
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

  describe("gust-v4 bands", () => {
    /** jsdom serializes inline colors as rgb(). */
    const rgb = (hex: string) => `rgb(${[1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16)).join(", ")})`;
    const gustPart = () => document.querySelector<HTMLElement>(".wind-banner-gust");
    const gustFill = () => gustPart()?.querySelector<HTMLElement>(".wind-banner-gauge-fill");

    it.each([
      { speed: 40, range: "5–74", fill: "20%", color: VGA_PALETTE.GREEN },
      { speed: 100, range: "75–149", fill: "40%", color: VGA_PALETTE.YELLOW },
      { speed: 187, range: "150–224", fill: "60%", color: VGA_PALETTE.YELLOW },
      { speed: 250, range: "225–274", fill: "80%", color: VGA_PALETTE.RED },
      { speed: 290, range: "275–300", fill: "100%", color: VGA_PALETTE.RED },
    ])("shows the $range px/s band for ±$speed without revealing the exact value", ({ speed, range, fill, color }) => {
      for (const [sign, direction, arrow] of [[1, "wind_dir_east", "→"], [-1, "wind_dir_west", "←"]] as const) {
        const { unmount } = render(<WindBanner windForce={0} weather={{ model: "gust-v4", baseSpeed: 0, gustSpeed: sign * speed, referenceY: 400 }} />);
        const reading = `wind_gust_range ${direction} ${range}`;
        const group = screen.getByRole("group", { name: `wind_base_label wind_dir_calm 0. ${reading}` });
        expect(screen.getByText(reading)).toBeVisible();
        expect(gustPart()?.querySelector(".wind-banner-gust-arrow")).toHaveTextContent(arrow);
        expect(gustFill()?.style.width).toBe(fill);
        expect(gustFill()?.style.background).toBe(rgb(color));
        expect(group.textContent).not.toContain(String(speed));
        expect(group.getAttribute("aria-label")).not.toContain(String(speed));
        unmount();
      }
    });

    it.each([5, 74, 75, 149, 150, 224, 225, 274, 275, 300])("puts the %s px/s band edge in its own band", speed => {
      render(<WindBanner windForce={0} weather={{ model: "gust-v4", baseSpeed: 0, gustSpeed: speed, referenceY: 400 }} />);
      const band = windModule.gustV4Band(speed)!;
      expect(screen.getByText(`wind_gust_range wind_dir_east ${band.min}–${band.max}`)).toBeVisible();
      expect(gustFill()?.style.width).toBe(`${band.level * 20}%`);
    });

    it("renders +75 and +149 px/s identically", () => {
      const html = (gustSpeed: number) => {
        const { container, unmount } = render(<WindBanner windForce={0} weather={{ model: "gust-v4", baseSpeed: 60, gustSpeed, referenceY: 400 }} />);
        const markup = container.innerHTML;
        unmount();
        return markup;
      };
      const low = html(75);
      expect(low).toBe(html(149));
      expect(low).toContain("width: 40%");
      expect(low).not.toContain("75 px/s");
    });

    it("shows a calm gust-v4 cycle at 0 px/s with an empty gauge, even with base wind", () => {
      render(<WindBanner windForce={0} weather={{ model: "gust-v4", baseSpeed: -145, gustSpeed: 0, referenceY: 400 }} />);
      expect(screen.getByRole("group", { name: "wind_base_label wind_dir_west 145. wind_gust_calm wind_dir_calm undefined" })).toBeVisible();
      expect(gustPart()?.querySelector(".wind-banner-gust-arrow")).toHaveTextContent("—");
      expect(gustFill()?.style.width).toBe("0%");
      expect(gustFill()?.style.background).toBe(rgb(VGA_PALETTE.GREEN));
    });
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
