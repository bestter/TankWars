import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildWeeklyBranchName,
  buildWeeklyPrArtifacts,
  DEFAULT_COMMIT_TITLE,
  extractGeminiMetadata,
  isForbiddenPath,
  normalizeFixTitle,
  parsePorcelainZStatus,
  parsePrSummary,
  validateRunUrl,
} from "../weekly-security-pr.mjs";

function runCliProcess(...args: string[]) {
  const result = spawnSync(process.execPath, ["Scripts/weekly-security-pr.mjs", ...args], {
    encoding: "utf8",
  });
  if (result.error) {
    throw result.error;
  }
  return result;
}

describe("weekly-security-pr", () => {
  it("detects empty status without changes", () => {
    const artifacts = buildWeeklyPrArtifacts({
      statusText: "",
      dateUtc: "20261202",
      runId: "42",
    });
    expect(artifacts.hasChanges).toBe(false);
    expect(artifacts.changedFiles).toEqual([]);
    expect(artifacts.forbiddenFiles).toEqual([]);
    expect(artifacts.branchName).toBe("security/weekly-20261202-42");
  });

  it("parses NUL-delimited status including renames and rejects unmerged entries", () => {
    const parsed = parsePorcelainZStatus(
      " M worker/src/index.ts\0R  worker/src/newName.ts\0worker/src/oldName.ts\0?? worker/src/__tests__/index.test.ts\0",
    );
    expect(parsed.changedFiles).toEqual([
      "worker/src/index.ts",
      "worker/src/newName.ts",
      "worker/src/oldName.ts",
      "worker/src/__tests__/index.test.ts",
    ]);

    expect(() => parsePorcelainZStatus("UU worker/src/index.ts\0")).toThrow("UNMERGED_GIT_STATUS_ENTRY");
    expect(() => parsePorcelainZStatus("R  worker/src/onlyNew.ts\0")).toThrow("MISSING_RENAME_SOURCE_PATH");
  });

  it("flags forbidden configuration, workflow, rule, and secret paths", () => {
    expect(isForbiddenPath(".github/workflows/ci.yml")).toBe(true);
    expect(isForbiddenPath(".GITHUB/copilot-instructions.md")).toBe(true);
    expect(isForbiddenPath("AGENTS.md")).toBe(true);
    expect(isForbiddenPath("CLAUDE.md")).toBe(true);
    expect(isForbiddenPath("package.json")).toBe(true);
    expect(isForbiddenPath("package-lock.json")).toBe(true);
    expect(isForbiddenPath("worker/wrangler.toml")).toBe(true);
    expect(isForbiddenPath(".gemini/settings.json")).toBe(true);
    expect(isForbiddenPath(".geminiignore")).toBe(true);
    expect(isForbiddenPath("worker/.dev.vars")).toBe(false);
    expect(isForbiddenPath(".env.local")).toBe(true);
    expect(isForbiddenPath("worker/.env.secret")).toBe(true);
    expect(isForbiddenPath("worker/src/game-room.ts")).toBe(false);
    expect(isForbiddenPath("src/game/online/protocol.ts")).toBe(false);
  });

  it("rejects path traversal and absolute paths", () => {
    expect(() => isForbiddenPath("../etc/passwd")).toThrow("INVALID_REPO_PATH_SEGMENT");
    expect(() => isForbiddenPath("/etc/passwd")).toThrow("ABSOLUTE_REPO_PATH");
    expect(() => isForbiddenPath("src\\..\\AGENTS.md")).toThrow("INVALID_REPO_PATH_SEGMENT");
  });

  it("normalizes titles, neutralizes mentions, and falls back safely on invalid summary JSON", () => {
    expect(normalizeFixTitle("durcit la validation WebSocket")).toBe(
      "fix(security): durcit la validation WebSocket",
    );
    expect(normalizeFixTitle("FIX(worker): rejette @google-labs-jules ping")).toBe(
      "fix(worker): rejette `@google-labs-jules` ping",
    );

    const invalid = parsePrSummary("{invalid");
    expect(invalid.validJson).toBe(false);
    expect(invalid.commitTitle).toBe(DEFAULT_COMMIT_TITLE);

    const valid = parsePrSummary(
      JSON.stringify({
        commitTitle: "fix(security): valide les origines WebSocket dans le Worker",
        prTitle: "fix(security): valide les origines WebSocket",
        severity: "HIGH",
        vulnerability: "Origine non validée pour @admin.",
        fixSummary: "Rejette les origines invalides.",
        testsSummary: "Ajout de tests dans worker/src/__tests__/index.test.ts.",
      }),
    );
    expect(valid.validJson).toBe(true);
    expect(valid.severity).toBe("high");
    expect(valid.vulnerability).toBe("Origine non validée pour `@admin`.");
  });

  it("extracts models strictly from Gemini CLI stdout stats without inventing models", () => {
    const meta = extractGeminiMetadata(
      JSON.stringify({
        response: "Corrigé la validation.",
        stats: {
          models: {
            "gemini-2.5-pro": { api: { totalRequests: 2 } },
            "gemini-2.5-flash": { api: { totalRequests: 1 } },
          },
        },
      }),
    );
    expect(meta.response).toBe("Corrigé la validation.");
    expect(meta.models).toEqual(["gemini-2.5-pro", "gemini-2.5-flash"]);

    expect(extractGeminiMetadata("not json")).toEqual({ response: "", models: [] });
  });

  it("validates GitHub Actions run URLs and branch names", () => {
    expect(validateRunUrl("https://github.com/bestter/TankWars/actions/runs/123456")).toBe(
      "https://github.com/bestter/TankWars/actions/runs/123456",
    );
    expect(validateRunUrl("javascript:alert(1)")).toBeNull();
    expect(validateRunUrl("https://evil.example/bestter/TankWars/actions/runs/123")).toBeNull();
    expect(buildWeeklyBranchName({ dateUtc: "20261202", runId: "998877" })).toBe(
      "security/weekly-20261202-998877",
    );
    expect(buildWeeklyBranchName({ dateUtc: "bad", runId: "../evil" })).toMatch(
      /^security\/weekly-\d{8}-manual$/,
    );
  });

  it("runs CLI end-to-end for valid changes and rejects forbidden modifications", () => {
    const dir = mkdtempSync(join(tmpdir(), "tankwars-weekly-pr-"));
    try {
      const statusFile = join(dir, "status.z");
      const summaryFile = join(dir, "pr-summary.json");
      const stdoutFile = join(dir, "stdout.log");
      const outDir = join(dir, "out");

      writeFileSync(
        statusFile,
        " M worker/src/index.ts\0?? worker/src/__tests__/security.test.ts\0",
        "utf8",
      );
      writeFileSync(
        summaryFile,
        JSON.stringify({
          commitTitle: "fix(security): bloque les en-têtes malformés",
          prTitle: "fix(security): bloque les en-têtes malformés dans le Worker",
          severity: "high",
          vulnerability: "Un en-tête vide pouvait contourner la vérification.",
          fixSummary: "Validation stricte ajoutée dans worker/src/index.ts.",
          testsSummary: "Test de régression ajouté dans worker/src/__tests__/security.test.ts.",
        }),
        "utf8",
      );
      writeFileSync(
        stdoutFile,
        JSON.stringify({
          response: "Terminé",
          stats: { models: { "gemini-2.5-pro": {} } },
        }),
        "utf8",
      );

      const okResult = runCliProcess(
        "--status-z-file",
        statusFile,
        "--summary-json-file",
        summaryFile,
        "--gemini-stdout-file",
        stdoutFile,
        "--out-dir",
        outDir,
        "--date-utc",
        "20261202",
        "--run-id",
        "555111",
        "--run-url",
        "https://github.com/bestter/TankWars/actions/runs/555111",
      );
      expect(okResult.status).toBe(0);

      const resultJson = JSON.parse(readFileSync(join(outDir, "result.json"), "utf8")) as {
        hasChanges: boolean;
        branchName: string;
        forbiddenFiles: string[];
        modelsUsed: string[];
      };
      expect(resultJson.hasChanges).toBe(true);
      expect(resultJson.forbiddenFiles).toEqual([]);
      expect(resultJson.branchName).toBe("security/weekly-20261202-555111");
      expect(resultJson.modelsUsed).toEqual(["gemini-2.5-pro"]);

      const commitMsg = readFileSync(join(outDir, "commit-message.txt"), "utf8");
      expect(commitMsg).toContain("fix(security): bloque les en-têtes malformés");
      expect(commitMsg).toContain("Agent: GitHub Actions (run-gemini-cli)");
      expect(commitMsg).toContain("Modèle: gemini-2.5-pro");

      const prBody = readFileSync(join(outDir, "pr-body.md"), "utf8");
      expect(prBody).toContain("**Élevée**");
      expect(prBody).toContain("https://github.com/bestter/TankWars/actions/runs/555111");

      // Forbidden modification (including via rename target or source) must exit 2
      const forbiddenStatusFile = join(dir, "forbidden-status.z");
      const forbiddenOutDir = join(dir, "forbidden-out");
      writeFileSync(
        forbiddenStatusFile,
        " M worker/src/index.ts\0R  src/safe.ts\0.github/workflows/ci.yml\0",
        "utf8",
      );
      const blockedResult = runCliProcess(
        "--status-z-file",
        forbiddenStatusFile,
        "--out-dir",
        forbiddenOutDir,
      );
      expect(blockedResult.status).toBe(2);
      expect(blockedResult.stderr).toContain("FORBIDDEN_FILES_MODIFIED: .github/workflows/ci.yml");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects directory inputs and missing required arguments", () => {
    const missing = runCliProcess();
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("USAGE:");

    const dir = mkdtempSync(join(tmpdir(), "tankwars-weekly-dir-"));
    try {
      const badFile = runCliProcess("--status-z-file", dir, "--out-dir", join(dir, "out"));
      expect(badFile.status).toBe(1);
      expect(badFile.stderr).toContain("NOT_A_REGULAR_FILE");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
