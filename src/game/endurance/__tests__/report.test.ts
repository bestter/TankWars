import { expect, it } from "vitest";
import { markdownReport } from "../report";
import type { EnduranceExport } from "../types";
import { fixture } from "./helpers";

it.each([
  [true, "Rapport d’endurance", "non applicable (0)",
    "Le fichier JSON fournit un résumé. Les collections détaillées, dont les manches et les contextes d’incident, se trouvent dans le rapport ZIP."],
  [false, "Endurance report", "not applicable (0)",
    "The JSON file provides a summary. Detailed collections, including rounds and incident contexts, are in the ZIP report."],
] as const)("renders the Markdown summary in the requested language (French=%s)", (french, title, noRate, collections) => {
  const { run } = fixture();
  const data: EnduranceExport = {
    schemaVersion: 1,
    session: run.session,
    blocks: [],
    rounds: [],
    incidents: [],
    diagnostics: { evaluatedCommand: "unavailable", perturbations: "unavailable", deterministicReplay: false, combatResume: false },
  };
  Object.assign(data.session.completedMetrics.total, {
    shots: 3, resolved: 2, offensiveShots: 1, healthDealtMilli: 12500, shieldDealtMilli: 1000,
  });

  const report = markdownReport(data, french);

  expect(report).toContain(`# TankWars — ${title}\n`);
  expect(report).toContain(`\nSession: ${data.session.id}\n`);
  expect(report).toContain("| Total | 0 (0.0) | 3/2 | 50.0% (1/2) | 12.5/1 |");
  expect(report).toContain(`| Total | 0 (0.0) | 0/0 | ${noRate} |`);
  expect(report).toContain(collections);
  expect(report.trimEnd()).toMatch(/Codex — GPT-6$/);
});
