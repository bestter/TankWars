import { describe, it, expect } from "vitest";
import en from "../en.json";
import fr from "../fr.json";
import i18n, { detectRouteLanguage } from "../../i18n";

function flattenKeys(value: unknown, prefix = ""): string[] {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return prefix ? [prefix] : [];
  }
  const entries = Object.entries(value as Record<string, unknown>);
  const keys: string[] = [];
  for (const [key, child] of entries) {
    const path = prefix ? `${prefix}.${key}` : key;
    keys.push(...flattenKeys(child, path));
  }
  return keys;
}

describe("i18n locale parity", () => {
  it("keeps the same translation keys in en.json and fr.json", () => {
    const enKeys = flattenKeys(en).toSorted();
    const frKeys = flattenKeys(fr).toSorted();
    expect(frKeys).toEqual(enKeys);
  });

  it("keeps the short AI player names aligned in both languages", () => {
    const expectedNames = {
      ai_name_expert: "Expert",
      ai_name_ok: "OK",
      ai_name_simple: "Simple",
      ai_name_sniper: "Sniper",
    };
    expect(en).toMatchObject(expectedNames);
    expect(fr).toMatchObject(expectedNames);
  });

  // react-i18next <Trans> copies HTML attributes onto React nodes.
  // A string `style="..."` on <strong> crashes React and freezes the shop → next-round flow.
  it("does not embed HTML style attributes that React rejects as string style props", () => {
    const htmlStyleAttr = /<[a-zA-Z]+[^>]*\sstyle\s*=/;
    const locales: Array<{ lang: string; catalog: Record<string, unknown> }> = [
      { lang: "en", catalog: en as Record<string, unknown> },
      { lang: "fr", catalog: fr as Record<string, unknown> },
    ];
    for (const { lang, catalog } of locales) {
      for (const [key, value] of Object.entries(catalog)) {
        if (typeof value === "string") {
          expect(value, `${lang}.${key}`).not.toMatch(htmlStyleAttr);
        }
      }
    }
  });

  it("detects French route paths and explicit lng queries while leaving root detection to browser/storage order", () => {
    expect(detectRouteLanguage("/fr")).toBe("fr");
    expect(detectRouteLanguage("/fr/")).toBe("fr");
    expect(detectRouteLanguage("/fr/index.html")).toBe("fr");
    expect(detectRouteLanguage("/TankWars/fr/", "/TankWars/")).toBe("fr");
    expect(detectRouteLanguage("/")).toBeUndefined();
    expect(detectRouteLanguage("/guide/")).toBeUndefined();
    expect(detectRouteLanguage("/TankWars/", "/TankWars/")).toBeUndefined();
    expect(detectRouteLanguage("/", "/", "?lng=en")).toBe("en");
    expect(detectRouteLanguage("/TankWars/", "/TankWars/", "?lng=en")).toBe("en");
    expect(detectRouteLanguage("/", "/", "?lng=fr")).toBe("fr");
    expect(detectRouteLanguage("/fr/", "/", "?lng=en")).toBe("fr");
    expect(detectRouteLanguage("/", "/", "?lng=de")).toBeUndefined();
    expect(detectRouteLanguage("/", "/", "?lng=en&lng=fr")).toBeUndefined();
    expect(detectRouteLanguage("/", "/", "?lang=fr")).toBeUndefined();
  });

  it("prioritizes the restored choice, then the explicit route and query, then the history entry choice, the browser language and stored preference", () => {
    expect(i18n.options.detection?.order).toEqual([
      "restoredChoice",
      "routeFrPath",
      "explicitLanguageQuery",
      "historyLanguageChoice",
      "navigator",
      "localStorage",
      "htmlTag",
    ]);
  });
});
