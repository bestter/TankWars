import { describe, it, expect, vi, beforeEach } from "vitest";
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

  it("renders correctly with CALM wind (0)", () => {
    const result = WindBanner({ windForce: 0 });

    expect(result.props.className).toBe("wind-banner");
    expect(result.props.role).toBe("group");
    expect(result.props["aria-label"]).toBe("wind_aria_label wind_dir_calm 0");
    expect(result.props.children[1].props["aria-hidden"]).toBe("true");
    expect(result.props.children[1].props.children).toBe("—");
    expect(result.props.children[4].props.children).toBe("wind_no_drift");
  });

  it("exposes a gust on its own in the group name and visible label", () => {
    const result = WindBanner({ windForce: 0, weather: {
      model: "quadratic-v1", baseSpeed: 0, gustSpeed: -73.25, referenceY: 400,
    } });
    expect(result.props["aria-label"]).toBe("wind_base_label wind_dir_calm 0. wind_gust_max wind_dir_west 73");
    expect(result.props.children[4]).toBe(false);
    const [label, gauge] = result.props.children[5].props.children;
    expect(label.props.children).toBe("wind_gust_max wind_dir_west 73");
    const rendered = gauge.type(gauge.props);
    expect(rendered.props["aria-hidden"]).toBe("true");
    expect(parseFloat(rendered.props.children.props.style.width)).toBeCloseTo(73.25 / 290 * 100);
  });

  it("scales the compact bars independently for the base wind and gust", () => {
    const { props } = WindBanner({ windForce: 0, weather: {
      model: "quadratic-v1", baseSpeed: 72.5, gustSpeed: 290, referenceY: 400,
    } });
    const baseGauge = props.children[3].props.children[1];
    const gustGauge = props.children[5].props.children[1];
    expect(baseGauge.props.width).toBe(gustGauge.props.width);
    expect(baseGauge.type(baseGauge.props).props.children.props.style.width).toBe("50%");
    expect(gustGauge.type(gustGauge.props).props.children.props.style.width).toBe("100%");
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
