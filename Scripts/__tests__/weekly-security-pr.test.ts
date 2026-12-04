import { execFileSync, spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  buildWeeklyBranchName,
  buildWeeklyPrArtifacts,
  DEFAULT_COMMIT_TITLE,
  DEFAULT_VULNERABILITY_SUMMARY,
  derivePublicKeySpkiB64,
  extractGeminiMetadata,
  isForbiddenPath,
  normalizeFixTitle,
  parsePorcelainZStatus,
  parsePrSummary,
  sealAuditBundle,
  sha256Hex,
  unsealAuditBundle,
  validatePatchText,
} from "../weekly-security-pr.mjs";
import {
  createExecGit,
  createGithubApiClient,
  ensureIdempotentBranchAndPr,
  evaluateDisclosureChannel,
  publishToSecurityAdvisory,
  type GithubApiFn,
} from "../weekly-security-publish.mjs";

function runPrCli(...args: string[]) {
  const result = spawnSync(process.execPath, ["Scripts/weekly-security-pr.mjs", ...args], {
    encoding: "utf8",
  });
  if (result.error) {
    throw result.error;
  }
  return result;
}

function runPublishCliProcess(args: string[], envOverrides: Record<string, string> = {}) {
  const result = spawnSync(process.execPath, ["Scripts/weekly-security-publish.mjs", ...args], {
    encoding: "utf8",
    env: { ...process.env, ...envOverrides },
  });
  if (result.error) {
    throw result.error;
  }
  return result;
}

const SAMPLE_BASE_SHA = "a".repeat(40);
const SAMPLE_PATCH = [
  "diff --git a/worker/src/index.ts b/worker/src/index.ts",
  "index 1111111111111111111111111111111111111111..2222222222222222222222222222222222222222 100644",
  "--- a/worker/src/index.ts",
  "+++ b/worker/src/index.ts",
  "@@ -1 +1 @@",
  "-export const ok = false;",
  "+export const ok = true;",
  "",
].join("\n");

describe("weekly-security-pr", () => {
  it("detects empty status without changes and never exposes sensitive fields", () => {
    const artifacts = buildWeeklyPrArtifacts({
      statusText: "",
      baseSha: SAMPLE_BASE_SHA,
    });
    expect(artifacts.hasChanges).toBe(false);
    expect(artifacts.changedFiles).toEqual([]);
    expect(artifacts.forbiddenFiles).toEqual([]);
    expect(artifacts.privatePayload).toBeNull();
    expect(artifacts.publicStatus).toEqual({
      hasChanges: false,
      safeToPublish: false,
      blockedReason: null,
      statusMessage: "Aucune modification détectée.",
    });
  });

  it("parses NUL-delimited status including renames/untracked and rejects unmerged entries", () => {
    const parsed = parsePorcelainZStatus(
      " M worker/src/index.ts\0R  worker/src/newName.ts\0worker/src/oldName.ts\0?? worker/src/__tests__/index.test.ts\0",
    );
    expect(parsed.changedFiles).toEqual([
      "worker/src/index.ts",
      "worker/src/newName.ts",
      "worker/src/oldName.ts",
      "worker/src/__tests__/index.test.ts",
    ]);
    expect(parsed.untrackedFiles).toEqual(["worker/src/__tests__/index.test.ts"]);

    expect(() => parsePorcelainZStatus("UU worker/src/index.ts\0")).toThrow("UNMERGED_GIT_STATUS_ENTRY");
    expect(() => parsePorcelainZStatus("R  worker/src/onlyNew.ts\0")).toThrow("MISSING_RENAME_SOURCE_PATH");
  });

  it("flags forbidden configs, verifier scripts, rules, git dirs, and env files", () => {
    expect(isForbiddenPath(".git/hooks/pre-commit")).toBe(true);
    expect(isForbiddenPath(".github/workflows/ci.yml")).toBe(true);
    expect(isForbiddenPath("AGENTS.md")).toBe(true);
    expect(isForbiddenPath("CLAUDE.md")).toBe(true);
    expect(isForbiddenPath("package.json")).toBe(true);
    expect(isForbiddenPath("package-lock.json")).toBe(true);
    expect(isForbiddenPath("vite.config.ts")).toBe(true);
    expect(isForbiddenPath("vitest.config.ts")).toBe(true);
    expect(isForbiddenPath("worker/wrangler.toml")).toBe(true);
    expect(isForbiddenPath("Scripts/weekly-security-pr.mjs")).toBe(true);
    expect(isForbiddenPath("Scripts/weekly-security-publish.mjs")).toBe(true);
    expect(isForbiddenPath("Scripts/__tests__/weekly-security-pr.test.ts")).toBe(true);
    expect(isForbiddenPath(".env.local")).toBe(true);
    expect(isForbiddenPath("worker/src/game-room.ts")).toBe(false);
    expect(isForbiddenPath("src/game/online/protocol.ts")).toBe(false);
  });

  it("validates unified patches and blocks forbidden paths, symlinks, submodules, and executables before git apply", () => {
    expect(validatePatchText(SAMPLE_PATCH)).toEqual({
      paths: ["worker/src/index.ts"],
      forbiddenFiles: [],
      unsafeModes: [],
    });

    const symlinkPatch = [
      "diff --git a/src/evil-link b/src/evil-link",
      "new file mode 120000",
      "index 0000000..1111111",
      "--- /dev/null",
      "+++ b/src/evil-link",
      "@@ -0,0 +1 @@",
      "+/etc/passwd",
      "",
    ].join("\n");
    expect(() => validatePatchText(symlinkPatch)).toThrow("UNSAFE_PATCH_FILE_MODE:new file mode:120000");

    const executablePatch = [
      "diff --git a/Scripts/new-helper.sh b/Scripts/new-helper.sh",
      "new file mode 100755",
      "index 0000000..1111111",
      "--- /dev/null",
      "+++ b/Scripts/new-helper.sh",
      "@@ -0,0 +1 @@",
      "+#!/bin/sh",
      "",
    ].join("\n");
    expect(() => validatePatchText(executablePatch)).toThrow("UNSAFE_PATCH_FILE_MODE:new file mode:100755");

    const forbiddenScriptPatch = [
      "diff --git a/Scripts/weekly-security-pr.mjs b/Scripts/weekly-security-pr.mjs",
      "index 1111111..2222222 100644",
      "--- a/Scripts/weekly-security-pr.mjs",
      "+++ b/Scripts/weekly-security-pr.mjs",
      "@@ -1 +1 @@",
      "-a",
      "+b",
      "",
    ].join("\n");
    expect(() => validatePatchText(forbiddenScriptPatch)).toThrow("FORBIDDEN_FILES_IN_PATCH");
  });

  it("never falls back to raw Gemini response when summary JSON is invalid or missing", () => {
    const rawSecretLeak = "EXPLOIT DETAILS: /api/rooms allows unauthenticated bypass in worker/src/index.ts";
    const stdoutJson = JSON.stringify({
      response: rawSecretLeak,
      stats: { models: { "gemini-2.5-pro": {} } },
    });

    const invalidSummary = parsePrSummary("{not valid json");
    expect(invalidSummary.validJson).toBe(false);
    expect(invalidSummary.commitTitle).toBe(DEFAULT_COMMIT_TITLE);
    expect(invalidSummary.vulnerability).toBe(DEFAULT_VULNERABILITY_SUMMARY);

    const meta = extractGeminiMetadata(stdoutJson);
    expect(meta.models).toEqual(["gemini-2.5-pro"]);

    const artifacts = buildWeeklyPrArtifacts({
      statusText: " M worker/src/index.ts\0",
      patchText: SAMPLE_PATCH,
      baseSha: SAMPLE_BASE_SHA,
      summaryJsonText: "{invalid json",
      geminiStdoutText: stdoutJson,
    });

    expect(artifacts.privatePayload).not.toBeNull();
    expect(artifacts.privatePayload?.usedFallbackSummary).toBe(true);
    expect(artifacts.privatePayload?.commitMessage).not.toContain("EXPLOIT DETAILS");
    expect(artifacts.privatePayload?.prBody).not.toContain("EXPLOIT DETAILS");
    expect(artifacts.privatePayload?.advisoryDescription).not.toContain("EXPLOIT DETAILS");
    expect(artifacts.privatePayload?.commitMessage).toContain(DEFAULT_VULNERABILITY_SUMMARY);
    expect(artifacts.publicStatus.statusMessage).not.toContain("worker/src/index.ts");
    expect(artifacts.publicStatus.statusMessage).not.toContain("EXPLOIT DETAILS");
  });

  it("normalizes titles and neutralizes mentions cleanly", () => {
    expect(normalizeFixTitle("durcit la validation WebSocket")).toBe(
      "fix(security): durcit la validation WebSocket",
    );
    expect(normalizeFixTitle("FIX(worker): bloque @google-labs-jules ping")).toBe(
      "fix(worker): bloque `@google-labs-jules` ping",
    );
  });

  it("seals and unseals audit bundles with RSA-OAEP + AES-GCM and rejects wrong base SHA or unencrypted bundles", () => {
    const { privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    const publicKeyB64 = derivePublicKeySpkiB64(privateKey);
    const sealed = sealAuditBundle({
      baseSha: SAMPLE_BASE_SHA,
      patchText: SAMPLE_PATCH,
      summaryJsonText: JSON.stringify({
        commitTitle: "fix(security): valide l'origine HTTP",
        prTitle: "fix(security): valide l'origine HTTP",
        severity: "high",
        vulnerability: "Détail privé de la vulnérabilité.",
        fixSummary: "Rejette les origines invalides.",
        testsSummary: "Test ajouté.",
      }),
      modelsUsed: ["gemini-2.5-pro"],
      publicKeySpkiB64: publicKeyB64,
      requireEncryption: true,
    });

    expect(sealed).not.toContain("Détail privé de la vulnérabilité");
    expect(sealed).not.toContain("worker/src/index.ts");

    const unsealed = unsealAuditBundle({
      bundleJsonText: sealed,
      expectedBaseSha: SAMPLE_BASE_SHA,
      privateKeyPem: privateKey,
      requireEncryption: true,
    });
    expect(unsealed.patchText).toBe(SAMPLE_PATCH);
    expect(unsealed.modelsUsed).toEqual(["gemini-2.5-pro"]);

    const otherSha = "b".repeat(40);
    expect(() =>
      unsealAuditBundle({
        bundleJsonText: sealed,
        expectedBaseSha: otherSha,
        privateKeyPem: privateKey,
        requireEncryption: true,
      }),
    ).toThrow("AUDIT_BUNDLE_BASE_SHA_MISMATCH");

    const plaintextBundle = sealAuditBundle({
      baseSha: SAMPLE_BASE_SHA,
      patchText: SAMPLE_PATCH,
      requireEncryption: false,
    });
    expect(() =>
      unsealAuditBundle({
        bundleJsonText: plaintextBundle,
        expectedBaseSha: SAMPLE_BASE_SHA,
        requireEncryption: true,
      }),
    ).toThrow("UNENCRYPTED_BUNDLE_REJECTED");
  });

  it("stops before execution/publication on public repo when no private channel or transport key is configured", () => {
    expect(
      evaluateDisclosureChannel({
        repoPrivate: false,
        hasGeminiApiKey: true,
        hasSecurityAdvisoryToken: false,
        privateSecurityRepo: "",
        hasPrivateSecurityToken: false,
        hasPatchPrivateKey: false,
      }),
    ).toMatchObject({
      shouldRun: false,
      channel: "none",
      reason: "NO_PRIVATE_DISCLOSURE_CHANNEL",
    });

    expect(
      evaluateDisclosureChannel({
        repoPrivate: false,
        hasGeminiApiKey: true,
        hasSecurityAdvisoryToken: true,
        hasPatchPrivateKey: false,
      }),
    ).toMatchObject({
      shouldRun: false,
      channel: "none",
      reason: "MISSING_PATCH_TRANSPORT_KEY",
    });

    expect(
      evaluateDisclosureChannel({
        repoPrivate: false,
        hasGeminiApiKey: true,
        hasSecurityAdvisoryToken: true,
        hasPatchPrivateKey: true,
      }),
    ).toMatchObject({
      shouldRun: true,
      channel: "security-advisory",
      requireEncryption: true,
    });

    expect(
      evaluateDisclosureChannel({
        repoPrivate: false,
        hasGeminiApiKey: true,
        privateSecurityRepo: "bestter/TankWars-security",
        hasPrivateSecurityToken: true,
        hasPatchPrivateKey: true,
      }),
    ).toMatchObject({
      shouldRun: true,
      channel: "private-repo",
      requireEncryption: true,
    });

    expect(
      evaluateDisclosureChannel({
        repoPrivate: true,
        hasGeminiApiKey: true,
      }),
    ).toMatchObject({
      shouldRun: true,
      channel: "self-repo",
      requireEncryption: false,
    });
  });

  it("handles concurrent main advance and idempotent PR retry against a real bare git remote without overwriting", async () => {
    const sandbox = mkdtempSync(join(tmpdir(), "tankwars-idempotent-"));
    const remoteDir = join(sandbox, "remote.git");
    const seedDir = join(sandbox, "seed");
    const work1Dir = join(sandbox, "work1");
    const work2Dir = join(sandbox, "work2");

    try {
      execFileSync("git", ["init", "--bare", "-q", remoteDir]);
      execFileSync("git", ["clone", "-q", remoteDir, seedDir]);
      execFileSync("git", ["checkout", "-B", "main", "-q"], { cwd: seedDir });
      writeFileSync(join(seedDir, "app.ts"), "export const v = 1;\n");
      execFileSync("git", ["add", "app.ts"], { cwd: seedDir });
      execFileSync(
        "git",
        ["-c", "user.name=Seed", "-c", "user.email=seed@example.com", "commit", "-q", "-m", "init"],
        { cwd: seedDir },
      );
      execFileSync("git", ["push", "-u", "origin", "main", "-q"], { cwd: seedDir });
      const baseSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: seedDir, encoding: "utf8" }).trim();

      // Advance main concurrently while audit/verify run on baseSha
      writeFileSync(join(seedDir, "README.md"), "# Updated main concurrently\n");
      execFileSync("git", ["add", "README.md"], { cwd: seedDir });
      execFileSync(
        "git",
        ["-c", "user.name=Seed", "-c", "user.email=seed@example.com", "commit", "-q", "-m", "concurrent main"],
        { cwd: seedDir },
      );
      execFileSync("git", ["push", "origin", "main", "-q"], { cwd: seedDir });
      const newerMainSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: seedDir, encoding: "utf8" }).trim();
      expect(newerMainSha).not.toBe(baseSha);

      // Run 1 checks out locked baseSha and creates fix commit
      execFileSync("git", ["clone", "-q", remoteDir, work1Dir]);
      execFileSync("git", ["checkout", "-q", baseSha], { cwd: work1Dir });
      writeFileSync(join(work1Dir, "app.ts"), "export const v = 2;\n");
      const patchText = execFileSync("git", ["diff", "--binary", baseSha], {
        cwd: work1Dir,
        encoding: "utf8",
      });
      const patchHash = sha256Hex(patchText);
      const branchName = buildWeeklyBranchName({ baseSha, patchSha256: patchHash });
      execFileSync("git", ["switch", "--no-track", "-c", branchName, baseSha, "-q"], { cwd: work1Dir });
      execFileSync("git", ["add", "app.ts"], { cwd: work1Dir });
      execFileSync(
        "git",
        ["-c", "user.name=Bot", "-c", "user.email=bot@example.com", "commit", "-q", "-m", "fix"],
        {
          cwd: work1Dir,
          env: {
            ...process.env,
            GIT_AUTHOR_DATE: "2026-12-02T11:00:00Z",
            GIT_COMMITTER_DATE: "2026-12-02T11:00:00Z",
          },
        },
      );
      const commit1Oid = execFileSync("git", ["rev-parse", "HEAD"], { cwd: work1Dir, encoding: "utf8" }).trim();
      const tree1Oid = execFileSync("git", ["rev-parse", "HEAD^{tree}"], { cwd: work1Dir, encoding: "utf8" }).trim();

      // Simulate PR creation failing AFTER push succeeds
      const pulls: Array<{ number: number; html_url: string; head: { ref: string; sha: string }; base: { ref: string } }> = [];
      let failPrPost = true;
      const apiCalls: string[] = [];
      const mockApi: GithubApiFn = async (method, path, body) => {
        apiCalls.push(`${method} ${path}`);
        if (method === "GET" && path === "/repos/bestter/TankWars-security") {
          return { status: 200, data: { private: true } };
        }
        if (method === "GET" && path.startsWith("/repos/bestter/TankWars-security/pulls")) {
          return { status: 200, data: pulls };
        }
        if (method === "POST" && path === "/repos/bestter/TankWars-security/pulls") {
          if (failPrPost) {
            throw new Error("GITHUB_API_HTTP_502");
          }
          const payload = body as { head: string; base: string };
          const remoteTip = execFileSync("git", ["rev-parse", `refs/heads/${payload.head}`], {
            cwd: remoteDir,
            encoding: "utf8",
          }).trim();
          const pr = {
            number: 17,
            html_url: "https://github.com/bestter/TankWars-security/pull/17",
            head: { ref: payload.head, sha: remoteTip },
            base: { ref: payload.base },
          };
          pulls.push(pr);
          return { status: 201, data: pr };
        }
        throw new Error(`UNEXPECTED_API:${method} ${path}`);
      };

      const runGit1 = createExecGit({ cwd: work1Dir });
      await expect(
        ensureIdempotentBranchAndPr({
          targetRepo: "bestter/TankWars-security",
          remoteUrl: remoteDir,
          baseBranch: "main",
          baseSha,
          branchName,
          localTreeOid: tree1Oid,
          localCommitOid: commit1Oid,
          prTitle: "fix(security): fix",
          prBody: "body",
          runGit: runGit1,
          githubApi: mockApi,
        }),
      ).rejects.toThrow("GITHUB_API_HTTP_502");

      // Remote branch MUST exist and have parent == baseSha (not newerMainSha)
      const pushedTip = execFileSync("git", ["rev-parse", `refs/heads/${branchName}`], {
        cwd: remoteDir,
        encoding: "utf8",
      }).trim();
      const pushedParent = execFileSync("git", ["rev-parse", `refs/heads/${branchName}^`], {
        cwd: remoteDir,
        encoding: "utf8",
      }).trim();
      expect(pushedTip).toBe(commit1Oid);
      expect(pushedParent).toBe(baseSha);

      // Run 2 (retry) produces a different commit timestamp/OID but identical tree on baseSha
      execFileSync("git", ["clone", "-q", remoteDir, work2Dir]);
      execFileSync("git", ["switch", "--no-track", "-c", branchName, baseSha, "-q"], { cwd: work2Dir });
      writeFileSync(join(work2Dir, "app.ts"), "export const v = 2;\n");
      execFileSync("git", ["add", "app.ts"], { cwd: work2Dir });
      execFileSync(
        "git",
        ["-c", "user.name=Bot", "-c", "user.email=bot@example.com", "commit", "-q", "-m", "fix"],
        {
          cwd: work2Dir,
          env: {
            ...process.env,
            GIT_AUTHOR_DATE: "2026-12-02T12:00:00Z",
            GIT_COMMITTER_DATE: "2026-12-02T12:00:00Z",
          },
        },
      );
      const commit2Oid = execFileSync("git", ["rev-parse", "HEAD"], { cwd: work2Dir, encoding: "utf8" }).trim();
      const tree2Oid = execFileSync("git", ["rev-parse", "HEAD^{tree}"], { cwd: work2Dir, encoding: "utf8" }).trim();
      expect(commit2Oid).not.toBe(commit1Oid);
      expect(tree2Oid).toBe(tree1Oid);

      failPrPost = false;
      const runGit2 = createExecGit({ cwd: work2Dir });
      const retryResult = await ensureIdempotentBranchAndPr({
        targetRepo: "bestter/TankWars-security",
        remoteUrl: remoteDir,
        baseBranch: "main",
        baseSha,
        branchName,
        localTreeOid: tree2Oid,
        localCommitOid: commit2Oid,
        prTitle: "fix(security): fix",
        prBody: "body",
        runGit: runGit2,
        githubApi: mockApi,
      });
      expect(retryResult).toEqual({
        status: "created_pr",
        branchReused: true,
        prNumber: 17,
        prUrl: "https://github.com/bestter/TankWars-security/pull/17",
      });
      // Remote branch tip must NOT have been overwritten
      const tipAfterRetry = execFileSync("git", ["rev-parse", `refs/heads/${branchName}`], {
        cwd: remoteDir,
        encoding: "utf8",
      }).trim();
      expect(tipAfterRetry).toBe(commit1Oid);

      // Run 3 detects existing PR idempotently
      const thirdResult = await ensureIdempotentBranchAndPr({
        targetRepo: "bestter/TankWars-security",
        remoteUrl: remoteDir,
        baseBranch: "main",
        baseSha,
        branchName,
        localTreeOid: tree2Oid,
        localCommitOid: commit2Oid,
        prTitle: "fix(security): fix",
        prBody: "body",
        runGit: runGit2,
        githubApi: mockApi,
      });
      expect(thirdResult).toEqual({
        status: "reused_pr",
        branchReused: true,
        prNumber: 17,
        prUrl: "https://github.com/bestter/TankWars-security/pull/17",
      });

      // Different local tree on existing branch must fail without overwriting remote
      await expect(
        ensureIdempotentBranchAndPr({
          targetRepo: "bestter/TankWars-security",
          remoteUrl: remoteDir,
          baseBranch: "main",
          baseSha,
          branchName,
          localTreeOid: "f".repeat(40),
          localCommitOid: commit2Oid,
          prTitle: "fix(security): fix",
          prBody: "body",
          runGit: runGit2,
          githubApi: mockApi,
        }),
      ).rejects.toThrow("REMOTE_BRANCH_CONTENT_MISMATCH");

      // Public target repository must fail closed before pushing
      const publicApi: GithubApiFn = async () => ({ status: 200, data: { private: false } });
      await expect(
        ensureIdempotentBranchAndPr({
          targetRepo: "bestter/TankWars",
          remoteUrl: remoteDir,
          baseBranch: "main",
          baseSha,
          branchName: "security/weekly-other",
          localTreeOid: tree2Oid,
          localCommitOid: commit2Oid,
          prTitle: "fix(security): fix",
          prBody: "body",
          runGit: runGit2,
          githubApi: publicApi,
        }),
      ).rejects.toThrow("TARGET_REPOSITORY_NOT_PRIVATE");
      expect(apiCalls.length).toBeGreaterThan(0);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it("publishes idempotently via Security Advisory draft + temporary private fork", async () => {
    const sandbox = mkdtempSync(join(tmpdir(), "tankwars-advisory-"));
    const forkBare = join(sandbox, "fork.git");
    const workDir = join(sandbox, "work");

    try {
      execFileSync("git", ["init", "--bare", "-q", forkBare]);
      execFileSync("git", ["clone", "-q", forkBare, workDir]);
      execFileSync("git", ["checkout", "-B", "main", "-q"], { cwd: workDir });
      writeFileSync(join(workDir, "app.ts"), "export const a = 1;\n");
      execFileSync("git", ["add", "app.ts"], { cwd: workDir });
      execFileSync(
        "git",
        ["-c", "user.name=Seed", "-c", "user.email=seed@example.com", "commit", "-q", "-m", "init"],
        { cwd: workDir },
      );
      execFileSync("git", ["push", "-u", "origin", "main", "-q"], { cwd: workDir });
      const baseSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: workDir, encoding: "utf8" }).trim();

      writeFileSync(join(workDir, "app.ts"), "export const a = 2;\n");
      const branchName = buildWeeklyBranchName({ baseSha, patchSha256: "c".repeat(64) });
      execFileSync("git", ["switch", "--no-track", "-c", branchName, baseSha, "-q"], { cwd: workDir });
      execFileSync("git", ["add", "app.ts"], { cwd: workDir });
      execFileSync(
        "git",
        ["-c", "user.name=Bot", "-c", "user.email=bot@example.com", "commit", "-q", "-m", "fix"],
        { cwd: workDir },
      );
      const localCommitOid = execFileSync("git", ["rev-parse", "HEAD"], { cwd: workDir, encoding: "utf8" }).trim();
      const localTreeOid = execFileSync("git", ["rev-parse", "HEAD^{tree}"], { cwd: workDir, encoding: "utf8" }).trim();

      const trackingId = `${baseSha.slice(0, 7)}-${"c".repeat(10)}`;
      let forkReady = false;
      let createAdvisoryCalls = 0;
      const drafts: Array<{ ghsa_id: string; description: string; private_fork: { full_name: string; private: boolean } | null }> = [];
      const forkPulls: Array<{ number: number; html_url: string; head: { ref: string; sha: string }; base: { ref: string } }> = [];

      const runGitBase = createExecGit({ cwd: workDir });
      const runGitLocal: typeof runGitBase = (args, opts) => {
        const mapped = args.map((arg) =>
          arg === "https://github.com/bestter/TankWars-ghsa-aaaa-bbbb-cccc.git" ? forkBare : arg,
        );
        return runGitBase(mapped, opts);
      };

      const mockApi: GithubApiFn = async (method, path, body) => {
        if (method === "GET" && path.startsWith("/repos/bestter/TankWars/security-advisories?state=")) {
          return { status: 200, data: path.includes("state=draft") ? drafts : [] };
        }
        if (method === "POST" && path === "/repos/bestter/TankWars/security-advisories") {
          createAdvisoryCalls += 1;
          const payload = body as { description: string };
          const adv = {
            ghsa_id: "GHSA-aaaa-bbbb-cccc",
            description: payload.description,
            private_fork: null,
          };
          drafts.push(adv);
          return { status: 201, data: adv };
        }
        if (method === "POST" && path === "/repos/bestter/TankWars/security-advisories/GHSA-aaaa-bbbb-cccc/forks") {
          return { status: 202, data: {} };
        }
        if (method === "GET" && path === "/repos/bestter/TankWars/security-advisories/GHSA-aaaa-bbbb-cccc") {
          if (!forkReady) {
            forkReady = true;
            return { status: 200, data: drafts[0] };
          }
          drafts[0].private_fork = {
            full_name: "bestter/TankWars-ghsa-aaaa-bbbb-cccc",
            private: true,
          };
          return { status: 200, data: drafts[0] };
        }
        if (method === "GET" && path === "/repos/bestter/TankWars-ghsa-aaaa-bbbb-cccc") {
          return { status: 200, data: { private: true } };
        }
        if (method === "GET" && path.startsWith("/repos/bestter/TankWars-ghsa-aaaa-bbbb-cccc/pulls")) {
          return { status: 200, data: forkPulls };
        }
        if (method === "POST" && path === "/repos/bestter/TankWars-ghsa-aaaa-bbbb-cccc/pulls") {
          const payload = body as { head: string; base: string };
          const pr = {
            number: 1,
            html_url: "https://github.com/bestter/TankWars-ghsa-aaaa-bbbb-cccc/pull/1",
            head: { ref: payload.head, sha: localCommitOid },
            base: { ref: payload.base },
          };
          forkPulls.push(pr);
          return { status: 201, data: pr };
        }
        throw new Error(`UNEXPECTED_API:${method} ${path}`);
      };

      const first = await publishToSecurityAdvisory({
        ownerRepo: "bestter/TankWars",
        baseBranch: "main",
        baseSha,
        branchName,
        localTreeOid,
        localCommitOid,
        advisorySummary: "Validation stricte",
        advisoryDescription: `Desc\n<!-- weekly-security-id: ${trackingId} -->`,
        severity: "high",
        trackingId,
        prTitle: "fix(security): validation",
        prBody: "body",
        runGit: runGitLocal,
        githubApi: mockApi,
        sleep: async () => {},
        forkPollAttempts: 3,
        forkPollIntervalMs: 0,
      });
      expect(first).toEqual({
        channel: "security-advisory",
        advisoryReused: false,
        ghsaId: "GHSA-aaaa-bbbb-cccc",
        status: "created_pr",
        branchReused: false,
        prNumber: 1,
        prUrl: "https://github.com/bestter/TankWars-ghsa-aaaa-bbbb-cccc/pull/1",
      });

      const second = await publishToSecurityAdvisory({
        ownerRepo: "bestter/TankWars",
        baseBranch: "main",
        baseSha,
        branchName,
        localTreeOid,
        localCommitOid,
        advisorySummary: "Validation stricte",
        advisoryDescription: `Desc\n<!-- weekly-security-id: ${trackingId} -->`,
        severity: "high",
        trackingId,
        prTitle: "fix(security): validation",
        prBody: "body",
        runGit: runGitLocal,
        githubApi: mockApi,
        sleep: async () => {},
      });
      expect(createAdvisoryCalls).toBe(1);
      expect(second).toEqual({
        channel: "security-advisory",
        advisoryReused: true,
        ghsaId: "GHSA-aaaa-bbbb-cccc",
        status: "reused_pr",
        branchReused: true,
        prNumber: 1,
        prUrl: "https://github.com/bestter/TankWars-ghsa-aaaa-bbbb-cccc/pull/1",
      });
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it("runs CLI modes end-to-end without leaking private fields to stdout", () => {
    const dir = mkdtempSync(join(tmpdir(), "tankwars-weekly-cli-"));
    try {
      const { privateKey } = generateKeyPairSync("rsa", {
        modulusLength: 2048,
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
        publicKeyEncoding: { type: "spki", format: "pem" },
      });
      const privFile = join(dir, "priv.pem");
      writeFileSync(privFile, privateKey, "utf8");

      const pubRes = runPrCli("--mode", "derive-public-key", "--private-key-file", privFile);
      expect(pubRes.status).toBe(0);
      const pubB64 = pubRes.stdout.trim();
      expect(pubB64.length).toBeGreaterThan(20);

      const statusFile = join(dir, "status.z");
      const auditOut = join(dir, "audit-out");
      writeFileSync(statusFile, " M worker/src/index.ts\0?? worker/src/__tests__/sec.test.ts\0", "utf8");
      const checkRes = runPrCli(
        "--mode",
        "audit-check",
        "--status-z-file",
        statusFile,
        "--out-dir",
        auditOut,
        "--base-sha",
        SAMPLE_BASE_SHA,
      );
      expect(checkRes.status).toBe(0);
      const publicStatus = JSON.parse(readFileSync(join(auditOut, "public-status.json"), "utf8")) as {
        hasChanges: boolean;
        safeToPublish: boolean;
        statusMessage: string;
      };
      expect(publicStatus.hasChanges).toBe(true);
      expect(publicStatus.safeToPublish).toBe(true);
      expect(JSON.stringify(publicStatus)).not.toContain("worker/src/index.ts");

      const patchFile = join(dir, "fix.patch");
      const summaryFile = join(dir, "summary.json");
      const stdoutFile = join(dir, "stdout.json");
      const sealedDir = join(dir, "sealed");
      writeFileSync(patchFile, SAMPLE_PATCH, "utf8");
      writeFileSync(summaryFile, "not valid json", "utf8");
      writeFileSync(
        stdoutFile,
        JSON.stringify({ response: "RAW SECRET RESPONSE", stats: { models: { "gemini-2.5-pro": {} } } }),
        "utf8",
      );

      const sealRes = runPrCli(
        "--mode",
        "seal",
        "--patch-file",
        patchFile,
        "--summary-json-file",
        summaryFile,
        "--gemini-stdout-file",
        stdoutFile,
        "--out-dir",
        sealedDir,
        "--base-sha",
        SAMPLE_BASE_SHA,
        "--public-key-b64",
        pubB64,
        "--require-encryption",
        "true",
      );
      expect(sealRes.status).toBe(0);

      const verifyDir = join(dir, "verify-unsealed");
      const unsealVerifyRes = runPrCli(
        "--mode",
        "unseal-verify",
        "--bundle-file",
        join(sealedDir, "audit-bundle.enc"),
        "--out-dir",
        verifyDir,
        "--base-sha",
        SAMPLE_BASE_SHA,
        "--private-key-file",
        privFile,
        "--require-encryption",
        "true",
      );
      expect(unsealVerifyRes.status).toBe(0);
      expect(readFileSync(join(verifyDir, "fix.patch"), "utf8")).toBe(SAMPLE_PATCH);

      const publishInputDir = join(dir, "pub-in");
      const unsealPubRes = runPrCli(
        "--mode",
        "unseal-publish",
        "--bundle-file",
        join(sealedDir, "audit-bundle.enc"),
        "--out-dir",
        publishInputDir,
        "--base-sha",
        SAMPLE_BASE_SHA,
        "--private-key-file",
        privFile,
        "--require-encryption",
        "true",
      );
      expect(unsealPubRes.status).toBe(0);

      const publishOutDir = join(dir, "pub-out");
      const buildPrivRes = runPrCli(
        "--mode",
        "build-private-payload",
        "--status-z-file",
        statusFile,
        "--patch-file",
        join(publishInputDir, "fix.patch"),
        "--summary-json-file",
        join(publishInputDir, "summary.json"),
        "--gemini-stdout-file",
        join(publishInputDir, "models.json"),
        "--out-dir",
        publishOutDir,
        "--base-sha",
        SAMPLE_BASE_SHA,
      );
      expect(buildPrivRes.status).toBe(0);
      const commitMsg = readFileSync(join(publishOutDir, "commit-message.txt"), "utf8");
      expect(commitMsg).not.toContain("RAW SECRET RESPONSE");
      expect(commitMsg).toContain("Modèle: gemini-2.5-pro");

      const channelCheck = runPublishCliProcess([
        "--mode",
        "check-channel",
        "--repo-private",
        "false",
        "--has-gemini-key",
        "true",
        "--has-advisory-token",
        "false",
        "--private-repo",
        "",
        "--has-private-repo-token",
        "false",
        "--has-patch-private-key",
        "false",
      ]);
      expect(channelCheck.status).toBe(0);
      expect(JSON.parse(channelCheck.stdout)).toMatchObject({
        shouldRun: false,
        channel: "none",
        reason: "NO_PRIVATE_DISCLOSURE_CHANNEL",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("checks HTTP status before reading response body in createGithubApiClient", async () => {
    const okResponse = new Response(JSON.stringify({ private: true }), { status: 200 });
    const errResponse = new Response("forbidden", { status: 403 });
    const errTextSpy = vi.spyOn(errResponse, "text");

    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(okResponse)
      .mockResolvedValueOnce(errResponse);
    vi.stubGlobal("fetch", fetchMock);

    try {
      const api = createGithubApiClient({ token: "test-token", apiBaseUrl: "https://api.example.test/" });
      const okRes = await api("GET", "/repos/bestter/TankWars-security");
      expect(okRes).toEqual({ status: 200, data: { private: true } });

      await expect(api("GET", "/repos/bestter/TankWars")).rejects.toThrow("GITHUB_API_HTTP_403");
      expect(errTextSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
