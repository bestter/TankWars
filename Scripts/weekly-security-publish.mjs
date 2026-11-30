import { execFile } from "node:child_process";
import { constants as fsFlags } from "node:fs";
import { chmod, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const REPO_SLUG_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SHA40_PATTERN = /^[0-9a-f]{40}$/;
const SAFE_BRANCH_REF_PATTERN = /^[A-Za-z0-9_./-]+$/;
const MAX_PAYLOAD_BYTES = 256 * 1024;

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isValidRepoSlug(value) {
  return typeof value === "string" && REPO_SLUG_PATTERN.test(value.trim());
}

function isSafeBranchRef(value) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    !value.startsWith("-") &&
    !value.startsWith(".") &&
    !value.endsWith(".") &&
    !value.includes("..") &&
    !value.includes("@{") &&
    SAFE_BRANCH_REF_PATTERN.test(value)
  );
}

export function evaluateDisclosureChannel({
  repoPrivate = false,
  hasGeminiApiKey = false,
  hasSecurityAdvisoryToken = false,
  privateSecurityRepo = "",
  hasPrivateSecurityToken = false,
  hasPatchPrivateKey = false,
}) {
  const cleanPrivateRepo = typeof privateSecurityRepo === "string" ? privateSecurityRepo.trim() : "";
  if (cleanPrivateRepo.length > 0 && !isValidRepoSlug(cleanPrivateRepo)) {
    return {
      shouldRun: false,
      channel: "none",
      reason: "INVALID_PRIVATE_SECURITY_REPO",
      requireEncryption: !repoPrivate,
    };
  }

  let channel = "none";
  if (cleanPrivateRepo.length > 0 && hasPrivateSecurityToken) {
    channel = "private-repo";
  } else if (hasSecurityAdvisoryToken) {
    channel = "security-advisory";
  } else if (repoPrivate === true) {
    channel = "self-repo";
  }

  const requireEncryption = repoPrivate !== true;

  if (channel === "none") {
    return {
      shouldRun: false,
      channel: "none",
      reason: "NO_PRIVATE_DISCLOSURE_CHANNEL",
      requireEncryption,
    };
  }

  if (requireEncryption && !hasPatchPrivateKey) {
    return {
      shouldRun: false,
      channel: "none",
      reason: "MISSING_PATCH_TRANSPORT_KEY",
      requireEncryption,
    };
  }

  if (!hasGeminiApiKey) {
    return {
      shouldRun: false,
      channel,
      reason: "MISSING_GEMINI_API_KEY",
      requireEncryption,
    };
  }

  return {
    shouldRun: true,
    channel,
    reason: "OK",
    requireEncryption,
  };
}

export function createGithubApiClient({ token, apiBaseUrl = "https://api.github.com" }) {
  const baseUrl = apiBaseUrl.replace(/\/+$/, "");
  return async function githubApi(method, apiPath, body = undefined) {
    const cleanPath = apiPath.startsWith("/") ? apiPath : `/${apiPath}`;
    const headers = {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "TankWars-Weekly-Security",
    };
    if (typeof token === "string" && token.length > 0) {
      headers.Authorization = `Bearer ${token}`;
    }
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }

    const response = await fetch(`${baseUrl}${cleanPath}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });

    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      const error = new Error(`GITHUB_API_HTTP_${response.status}`);
      error.status = response.status;
      throw error;
    }

    const text = await response.text();
    let parsed = null;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }

    return { status: response.status, data: parsed };
  };
}

export function createExecGit({ cwd, token = "" }) {
  return async function runGit(args, options = {}) {
    const useAuth = options.withAuth === true && typeof token === "string" && token.length > 0;
    let askPassDir = null;
    try {
      const env = {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
      };
      if (useAuth) {
        askPassDir = await mkdtemp(join(tmpdir(), "tw-askpass-"));
        const askPassPath = join(askPassDir, "askpass.sh");
        await writeFile(
          askPassPath,
          [
            "#!/usr/bin/env bash",
            "case \"$1\" in",
            "  *Username*) printf '%s\\n' \"x-access-token\" ;;",
            "  *Password*) printf '%s\\n' \"${TW_GIT_TOKEN}\" ;;",
            "esac",
            "",
          ].join("\n"),
          "utf8",
        );
        await chmod(askPassPath, 0o700);
        env.GIT_ASKPASS = askPassPath;
        env.TW_GIT_TOKEN = token;
      }
      const result = await execFileAsync(
        "git",
        ["-c", "core.hooksPath=/dev/null", ...args],
        { cwd, env, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
      );
      return {
        stdout: result.stdout,
        stderr: result.stderr,
      };
    } finally {
      if (askPassDir !== null) {
        await rm(askPassDir, { recursive: true, force: true });
      }
    }
  };
}

export async function verifyTargetRepoIsPrivate({ repoSlug, githubApi }) {
  if (!isValidRepoSlug(repoSlug)) {
    throw new Error("INVALID_TARGET_REPOSITORY_SLUG");
  }
  const res = await githubApi("GET", `/repos/${repoSlug}`);
  if (!isPlainObject(res.data) || res.data.private !== true) {
    throw new Error("TARGET_REPOSITORY_NOT_PRIVATE");
  }
  return res.data;
}

export async function ensureIdempotentBranchAndPr({
  targetRepo,
  remoteUrl,
  baseBranch = "main",
  baseSha,
  branchName,
  localTreeOid,
  localCommitOid,
  prTitle,
  prBody,
  singleOpenPrLimit = false,
  runGit,
  githubApi,
}) {
  if (!isValidRepoSlug(targetRepo)) {
    throw new Error("INVALID_TARGET_REPOSITORY_SLUG");
  }
  if (!isSafeBranchRef(branchName) || !isSafeBranchRef(baseBranch)) {
    throw new Error("INVALID_GIT_BRANCH_NAME");
  }
  if (typeof remoteUrl !== "string" || remoteUrl.length === 0 || remoteUrl.startsWith("-")) {
    throw new Error("INVALID_GIT_REMOTE_URL");
  }
  if (!SHA40_PATTERN.test(baseSha) || !SHA40_PATTERN.test(localTreeOid) || !SHA40_PATTERN.test(localCommitOid)) {
    throw new Error("INVALID_GIT_OID");
  }

  await verifyTargetRepoIsPrivate({ repoSlug: targetRepo, githubApi });

  const lsRemote = await runGit(
    ["ls-remote", "--heads", "--", remoteUrl, `refs/heads/${branchName}`],
    { withAuth: true },
  );
  const remoteRefLine = lsRemote.stdout.trim();

  let branchReused = false;
  let remoteTipOid = localCommitOid;

  if (remoteRefLine.length === 0) {
    await runGit(
      ["push", "--", remoteUrl, `${localCommitOid}:refs/heads/${branchName}`],
      { withAuth: true },
    );
  } else {
    const fetchedRef = `refs/remotes/publish-check/${branchName}`;
    await runGit(
      ["fetch", "--no-tags", "--", remoteUrl, `+refs/heads/${branchName}:${fetchedRef}`],
      { withAuth: true },
    );
    const parentsRes = await runGit(["rev-list", "--parents", "-n", "1", fetchedRef]);
    const parentTokens = parentsRes.stdout.trim().split(/\s+/).filter(Boolean);
    const treeRes = await runGit(["rev-parse", `${fetchedRef}^{tree}`]);
    const remoteTreeOid = treeRes.stdout.trim();

    if (parentTokens.length !== 2 || parentTokens[1] !== baseSha || remoteTreeOid !== localTreeOid) {
      throw new Error("REMOTE_BRANCH_CONTENT_MISMATCH");
    }

    remoteTipOid = parentTokens[0];
    branchReused = true;
  }

  const targetOwner = targetRepo.split("/")[0];
  const pullsQuery = singleOpenPrLimit
    ? `state=open&base=${encodeURIComponent(baseBranch)}&per_page=100`
    : `state=open&head=${encodeURIComponent(`${targetOwner}:${branchName}`)}&base=${encodeURIComponent(baseBranch)}&per_page=100`;
  const openPullsRes = await githubApi(
    "GET",
    `/repos/${targetRepo}/pulls?${pullsQuery}`,
  );
  if (!Array.isArray(openPullsRes.data)) {
    throw new Error("INVALID_OPEN_PULLS_RESPONSE");
  }

  const matchingPr = openPullsRes.data.find(
    (pr) =>
      isPlainObject(pr) &&
      isPlainObject(pr.head) &&
      isPlainObject(pr.base) &&
      pr.head.ref === branchName &&
      pr.base.ref === baseBranch,
  );

  if (matchingPr) {
    if (isPlainObject(matchingPr.head) && matchingPr.head.sha !== remoteTipOid) {
      throw new Error("EXISTING_PR_HEAD_SHA_MISMATCH");
    }
    return {
      status: "reused_pr",
      branchReused,
      prNumber: typeof matchingPr.number === "number" ? matchingPr.number : null,
      prUrl: typeof matchingPr.html_url === "string" ? matchingPr.html_url : null,
    };
  }

  if (singleOpenPrLimit) {
    const conflictingPr = openPullsRes.data.find(
      (pr) => isPlainObject(pr) && isPlainObject(pr.base) && pr.base.ref === baseBranch,
    );
    if (conflictingPr) {
      throw new Error("TEMPORARY_FORK_ALREADY_HAS_OPEN_PR");
    }
  }

  const createdPrRes = await githubApi("POST", `/repos/${targetRepo}/pulls`, {
    title: prTitle,
    body: prBody,
    head: branchName,
    base: baseBranch,
  });
  if (!isPlainObject(createdPrRes.data)) {
    throw new Error("INVALID_CREATED_PR_RESPONSE");
  }

  return {
    status: "created_pr",
    branchReused,
    prNumber: typeof createdPrRes.data.number === "number" ? createdPrRes.data.number : null,
    prUrl: typeof createdPrRes.data.html_url === "string" ? createdPrRes.data.html_url : null,
  };
}

export async function publishToSecurityAdvisory({
  ownerRepo,
  baseBranch = "main",
  baseSha,
  branchName,
  localTreeOid,
  localCommitOid,
  advisorySummary,
  advisoryDescription,
  severity,
  trackingId,
  prTitle,
  prBody,
  runGit,
  githubApi,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  forkPollAttempts = 12,
  forkPollIntervalMs = 5000,
}) {
  if (!isValidRepoSlug(ownerRepo)) {
    throw new Error("INVALID_OWNER_REPO_SLUG");
  }
  const marker = `<!-- weekly-security-id: ${trackingId} -->`;

  let advisory = null;
  let advisoryReused = false;
  for (const state of ["draft", "triage"]) {
    const listRes = await githubApi(
      "GET",
      `/repos/${ownerRepo}/security-advisories?state=${state}&per_page=50`,
    );
    if (Array.isArray(listRes.data)) {
      const match = listRes.data.find(
        (item) =>
          isPlainObject(item) &&
          typeof item.description === "string" &&
          item.description.includes(marker),
      );
      if (match) {
        advisory = match;
        advisoryReused = true;
        break;
      }
    }
  }

  if (!advisory) {
    const createRes = await githubApi("POST", `/repos/${ownerRepo}/security-advisories`, {
      summary: advisorySummary,
      description: advisoryDescription,
      severity,
    });
    if (!isPlainObject(createRes.data) || typeof createRes.data.ghsa_id !== "string") {
      throw new Error("INVALID_CREATED_ADVISORY_RESPONSE");
    }
    advisory = createRes.data;
  }

  const ghsaId = advisory.ghsa_id;
  if (typeof ghsaId !== "string" || ghsaId.length === 0) {
    throw new Error("MISSING_ADVISORY_GHSA_ID");
  }

  let privateFork = isPlainObject(advisory.private_fork) ? advisory.private_fork : null;
  if (!privateFork) {
    await githubApi("POST", `/repos/${ownerRepo}/security-advisories/${ghsaId}/forks`);
    for (let attempt = 0; attempt < forkPollAttempts; attempt += 1) {
      const refreshed = await githubApi("GET", `/repos/${ownerRepo}/security-advisories/${ghsaId}`);
      if (isPlainObject(refreshed.data) && isPlainObject(refreshed.data.private_fork)) {
        privateFork = refreshed.data.private_fork;
        break;
      }
      if (attempt + 1 < forkPollAttempts) {
        await sleep(forkPollIntervalMs);
      }
    }
  }

  if (
    !isPlainObject(privateFork) ||
    privateFork.private !== true ||
    !isValidRepoSlug(privateFork.full_name)
  ) {
    throw new Error("TEMPORARY_PRIVATE_FORK_UNAVAILABLE");
  }

  const forkRepo = privateFork.full_name;
  const prResult = await ensureIdempotentBranchAndPr({
    targetRepo: forkRepo,
    remoteUrl: `https://github.com/${forkRepo}.git`,
    baseBranch,
    baseSha,
    branchName,
    localTreeOid,
    localCommitOid,
    prTitle,
    prBody,
    singleOpenPrLimit: true,
    runGit,
    githubApi,
  });

  return {
    channel: "security-advisory",
    advisoryReused,
    ghsaId,
    ...prResult,
  };
}

async function readRegularFileBounded(filePath, maxBytes) {
  const handle = await open(filePath, fsFlags.O_RDONLY | (fsFlags.O_NONBLOCK ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new Error("NOT_A_REGULAR_FILE");
    }
    if (stat.size > maxBytes) {
      throw new Error("FILE_TOO_LARGE");
    }
    const content = await handle.readFile({ encoding: "utf8" });
    if (Buffer.byteLength(content, "utf8") > maxBytes) {
      throw new Error("FILE_TOO_LARGE");
    }
    return content;
  } finally {
    await handle.close();
  }
}

function parseCliArgs(argv) {
  const allowed = new Set([
    "--mode",
    "--payload-file",
    "--repo",
    "--base-branch",
    "--local-commit-oid",
    "--local-tree-oid",
    "--private-repo",
    "--repo-private",
    "--has-gemini-key",
    "--has-advisory-token",
    "--has-private-repo-token",
    "--has-patch-private-key",
  ]);
  const options = new Map();
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (!allowed.has(flag) || options.has(flag)) {
      throw new Error(`INVALID_CLI_ARGUMENT:${flag}`);
    }
    const value = argv[++i];
    if (typeof value !== "string" || value.startsWith("--")) {
      throw new Error(`MISSING_CLI_VALUE:${flag}`);
    }
    options.set(flag, value);
  }
  return options;
}

export async function runPublishCli(argv = process.argv.slice(2)) {
  const options = parseCliArgs(argv);
  const mode = options.get("--mode");

  if (mode === "check-channel") {
    const decision = evaluateDisclosureChannel({
      repoPrivate: options.get("--repo-private") === "true",
      hasGeminiApiKey: options.get("--has-gemini-key") === "true",
      hasSecurityAdvisoryToken: options.get("--has-advisory-token") === "true",
      privateSecurityRepo: options.get("--private-repo") ?? "",
      hasPrivateSecurityToken: options.get("--has-private-repo-token") === "true",
      hasPatchPrivateKey: options.get("--has-patch-private-key") === "true",
    });
    process.stdout.write(`${JSON.stringify(decision)}\n`);
    return 0;
  }

  if (mode === "publish") {
    const payloadFile = options.get("--payload-file");
    const ownerRepo = options.get("--repo") ?? "";
    const baseBranch = options.get("--base-branch") ?? "main";
    const localCommitOid = options.get("--local-commit-oid") ?? "";
    const localTreeOid = options.get("--local-tree-oid") ?? "";
    const privateRepo = (options.get("--private-repo") ?? "").trim();

    if (!payloadFile || !isValidRepoSlug(ownerRepo)) {
      throw new Error("INVALID_PUBLISH_ARGUMENTS");
    }

    const payloadRaw = await readRegularFileBounded(resolve(payloadFile), MAX_PAYLOAD_BYTES);
    const payload = JSON.parse(payloadRaw);
    if (!isPlainObject(payload)) {
      throw new Error("INVALID_PRIVATE_PAYLOAD");
    }

    const advisoryToken = process.env.SECURITY_ADVISORY_TOKEN ?? "";
    const privateRepoToken = process.env.PRIVATE_SECURITY_TOKEN ?? "";
    const selfRepoToken = process.env.SELF_REPO_TOKEN ?? "";

    let result;
    if (privateRepo.length > 0 && privateRepoToken.length > 0) {
      const githubApi = createGithubApiClient({ token: privateRepoToken });
      const runGit = createExecGit({ cwd: process.cwd(), token: privateRepoToken });
      const prResult = await ensureIdempotentBranchAndPr({
        targetRepo: privateRepo,
        remoteUrl: `https://github.com/${privateRepo}.git`,
        baseBranch,
        baseSha: payload.baseSha,
        branchName: payload.branchName,
        localTreeOid,
        localCommitOid,
        prTitle: payload.prTitle,
        prBody: payload.prBody,
        singleOpenPrLimit: false,
        runGit,
        githubApi,
      });
      result = { channel: "private-repo", ...prResult };
    } else if (advisoryToken.length > 0) {
      const githubApi = createGithubApiClient({ token: advisoryToken });
      const runGit = createExecGit({ cwd: process.cwd(), token: advisoryToken });
      result = await publishToSecurityAdvisory({
        ownerRepo,
        baseBranch,
        baseSha: payload.baseSha,
        branchName: payload.branchName,
        localTreeOid,
        localCommitOid,
        advisorySummary: payload.advisorySummary,
        advisoryDescription: payload.advisoryDescription,
        severity: payload.severity,
        trackingId: payload.trackingId,
        prTitle: payload.prTitle,
        prBody: payload.prBody,
        runGit,
        githubApi,
      });
    } else if (selfRepoToken.length > 0) {
      const githubApi = createGithubApiClient({ token: selfRepoToken });
      const runGit = createExecGit({ cwd: process.cwd(), token: selfRepoToken });
      const prResult = await ensureIdempotentBranchAndPr({
        targetRepo: ownerRepo,
        remoteUrl: `https://github.com/${ownerRepo}.git`,
        baseBranch,
        baseSha: payload.baseSha,
        branchName: payload.branchName,
        localTreeOid,
        localCommitOid,
        prTitle: payload.prTitle,
        prBody: payload.prBody,
        singleOpenPrLimit: false,
        runGit,
        githubApi,
      });
      result = { channel: "self-repo", ...prResult };
    } else {
      throw new Error("NO_PRIVATE_DISCLOSURE_CHANNEL");
    }

    // Print strictly generic status without leaking GHSA ID, PR title, branch, or repo details.
    process.stdout.write(`${JSON.stringify({
      channel: result.channel,
      status: result.status,
      branchReused: result.branchReused,
    })}\n`);
    return 0;
  }

  throw new Error("USAGE: node Scripts/weekly-security-publish.mjs --mode <check-channel|publish> ...");
}

const isMainModule = Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMainModule) {
  runPublishCli().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      const safeCode = error instanceof Error ? error.message.split(":")[0] : "PUBLISH_ERROR";
      console.error(safeCode);
      process.exitCode = 1;
    },
  );
}
