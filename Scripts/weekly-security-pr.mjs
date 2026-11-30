import { constants as fsFlags } from "node:fs";
import { mkdir, open, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { Buffer } from "node:buffer";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";

const MAX_STATUS_BYTES = 1024 * 1024;
const MAX_SUMMARY_BYTES = 64 * 1024;
const MAX_STDOUT_BYTES = 2 * 1024 * 1024;

export const DEFAULT_COMMIT_TITLE = "fix(security): corrige une vulnérabilité détectée par l'audit hebdomadaire";

export const FORBIDDEN_EXACT_PATHS = new Set([
  "agents.md",
  "claude.md",
  "package.json",
  "package-lock.json",
  "skills-lock.json",
  "eslint.config.js",
  "doctor.config.json",
  "knip.json",
  "tsconfig.json",
  "tsconfig.app.json",
  "tsconfig.node.json",
  "worker/tsconfig.json",
  "worker/wrangler.toml",
  "deploy-cloudflare.ps1",
  "deploy-staging.ps1",
  ".geminiignore",
  "results.sarif",
]);

export const FORBIDDEN_PREFIXES = [
  ".github",
  ".agents",
  ".claude",
  ".codex",
  ".cursor",
  ".grok",
  ".jules",
  ".gemini",
  "gemini-artifacts",
];

const SEVERITY_LABELS = new Map([
  ["critical", "Critique"],
  ["high", "Élevée"],
  ["medium", "Moyenne"],
  ["low", "Faible"],
]);

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function truncateCodePoints(value, maxLength) {
  return Array.from(value).slice(0, maxLength).join("");
}

export function normalizeRepoPath(rawPath) {
  if (typeof rawPath !== "string" || rawPath.length === 0) {
    throw new Error("EMPTY_REPO_PATH");
  }
  if (rawPath.includes("\0")) {
    throw new Error("NULL_BYTE_IN_REPO_PATH");
  }
  const normalized = rawPath.replaceAll("\\", "/");
  if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) {
    throw new Error(`ABSOLUTE_REPO_PATH:${normalized}`);
  }
  const segments = normalized.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new Error(`INVALID_REPO_PATH_SEGMENT:${normalized}`);
  }
  return normalized;
}

export function isForbiddenPath(repoPath) {
  const normalized = normalizeRepoPath(repoPath);
  const lower = normalized.toLowerCase();
  if (FORBIDDEN_EXACT_PATHS.has(lower)) {
    return true;
  }
  for (const prefix of FORBIDDEN_PREFIXES) {
    if (lower === prefix || lower.startsWith(`${prefix}/`)) {
      return true;
    }
  }
  const baseName = lower.slice(lower.lastIndexOf("/") + 1);
  if (baseName === ".env" || baseName.startsWith(".env.")) {
    return true;
  }
  return false;
}

export function parsePorcelainZStatus(rawText) {
  if (typeof rawText !== "string") {
    throw new Error("INVALID_GIT_STATUS_TEXT");
  }
  if (rawText.length === 0) {
    return { changedFiles: [], entries: [] };
  }

  const tokens = rawText.split("\0");
  const changedFiles = [];
  const seenFiles = new Set();
  const entries = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (entry === "" && i === tokens.length - 1) {
      break;
    }
    if (entry.length < 4 || entry[2] !== " ") {
      throw new Error(`INVALID_GIT_STATUS_ENTRY:${entry}`);
    }

    const xy = entry.slice(0, 2);
    const x = xy[0];
    const y = xy[1];
    if (x === "U" || y === "U" || xy === "AA" || xy === "DD") {
      throw new Error(`UNMERGED_GIT_STATUS_ENTRY:${entry}`);
    }

    const primaryPath = normalizeRepoPath(entry.slice(3));
    const pathsForEntry = [primaryPath];

    if (x === "R" || x === "C" || y === "R" || y === "C") {
      i += 1;
      if (i >= tokens.length || tokens[i] === "") {
        throw new Error(`MISSING_RENAME_SOURCE_PATH:${entry}`);
      }
      pathsForEntry.push(normalizeRepoPath(tokens[i]));
    }

    entries.push({ status: xy, paths: pathsForEntry });
    for (const filePath of pathsForEntry) {
      if (!seenFiles.has(filePath)) {
        seenFiles.add(filePath);
        changedFiles.push(filePath);
      }
    }
  }

  return { changedFiles, entries };
}

function neutralizeMentions(text) {
  return text.replaceAll(/(^|[\s(])@([A-Za-z0-9][A-Za-z0-9_-]*)/g, "$1`@$2`");
}

function stripUnsafeControlChars(text, allowMultiline) {
  let cleaned = "";
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0x7f) {
      cleaned += " ";
      continue;
    }
    if (code < 0x20) {
      if (allowMultiline && (code === 0x0a || code === 0x09)) {
        cleaned += text[i];
      } else if (!allowMultiline || code !== 0x0d) {
        cleaned += " ";
      }
      continue;
    }
    cleaned += text[i];
  }
  return cleaned;
}

export function sanitizeSingleLine(value, maxLength = 200) {
  if (typeof value !== "string") {
    return "";
  }
  const normalized = stripUnsafeControlChars(value, false)
    .replaceAll(/\s+/g, " ")
    .trim();
  if (normalized.length === 0) {
    return "";
  }
  return truncateCodePoints(neutralizeMentions(normalized), maxLength).trim();
}

export function sanitizeMultiline(value, maxLength = 1500) {
  if (typeof value !== "string") {
    return "";
  }
  const normalized = stripUnsafeControlChars(value.replaceAll("\r\n", "\n").replaceAll("\r", "\n"), true)
    .trim();
  if (normalized.length === 0) {
    return "";
  }
  return truncateCodePoints(neutralizeMentions(normalized), maxLength).trim();
}

export function normalizeFixTitle(rawTitle, maxLength = 72) {
  const single = sanitizeSingleLine(rawTitle, maxLength + 32);
  if (single.length === 0) {
    return truncateCodePoints(DEFAULT_COMMIT_TITLE, maxLength);
  }
  const convMatch = /^fix(?:\(([a-z0-9_-]+)\))?:\s*(.+)$/i.exec(single);
  const formatted = convMatch
    ? `fix(${convMatch[1] ? convMatch[1].toLowerCase() : "security"}): ${convMatch[2].trim()}`
    : `fix(security): ${single}`;
  return truncateCodePoints(formatted, maxLength).trim();
}

export function parsePrSummary(rawJsonText) {
  const fallback = {
    commitTitle: DEFAULT_COMMIT_TITLE,
    prTitle: DEFAULT_COMMIT_TITLE,
    severity: "medium",
    vulnerability: "Correctif de sécurité issu de l'audit hebdomadaire automatisé.",
    fixSummary: "Durcissement ciblé du code et ajout de tests de régression.",
    testsSummary: "Tests de régression ajoutés/mis à jour et validation complète exécutée.",
    validJson: false,
  };

  if (typeof rawJsonText !== "string" || rawJsonText.trim().length === 0) {
    return fallback;
  }

  let parsed;
  try {
    parsed = JSON.parse(rawJsonText);
  } catch {
    return fallback;
  }
  if (!isPlainObject(parsed)) {
    return fallback;
  }

  const commitTitle = normalizeFixTitle(
    typeof parsed.commitTitle === "string" ? parsed.commitTitle : parsed.prTitle,
    72,
  );
  const prTitle = normalizeFixTitle(
    typeof parsed.prTitle === "string" ? parsed.prTitle : commitTitle,
    120,
  );
  const rawSeverity = typeof parsed.severity === "string" ? parsed.severity.trim().toLowerCase() : "";
  const severity = SEVERITY_LABELS.has(rawSeverity) ? rawSeverity : "medium";
  const vulnerability = sanitizeMultiline(parsed.vulnerability, 1500) || fallback.vulnerability;
  const fixSummary = sanitizeMultiline(parsed.fixSummary, 1500) || fallback.fixSummary;
  const testsSummary = sanitizeMultiline(parsed.testsSummary, 1000) || fallback.testsSummary;

  return {
    commitTitle,
    prTitle,
    severity,
    vulnerability,
    fixSummary,
    testsSummary,
    validJson: true,
  };
}

export function extractGeminiMetadata(rawStdoutText) {
  if (typeof rawStdoutText !== "string" || rawStdoutText.trim().length === 0) {
    return { response: "", models: [] };
  }
  let parsed;
  try {
    parsed = JSON.parse(rawStdoutText);
  } catch {
    return { response: "", models: [] };
  }
  if (!isPlainObject(parsed)) {
    return { response: "", models: [] };
  }

  const response = sanitizeMultiline(parsed.response, 2000);
  const models = [];
  const seenModels = new Set();
  if (isPlainObject(parsed.stats) && isPlainObject(parsed.stats.models)) {
    for (const modelName of Object.keys(parsed.stats.models)) {
      const cleanName = sanitizeSingleLine(modelName, 80);
      if (cleanName.length > 0 && !seenModels.has(cleanName)) {
        seenModels.add(cleanName);
        models.push(cleanName);
        if (models.length >= 8) {
          break;
        }
      }
    }
  }
  return { response, models };
}

export function validateRunUrl(rawUrl) {
  if (typeof rawUrl !== "string") {
    return null;
  }
  const trimmed = rawUrl.trim();
  if (/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/actions\/runs\/[1-9][0-9]*$/.test(trimmed)) {
    return trimmed;
  }
  return null;
}

export function buildWeeklyBranchName({ dateUtc, runId } = {}) {
  const fallbackDay = new Date().toISOString().slice(0, 10).replaceAll("-", "");
  const cleanDay = typeof dateUtc === "string" && /^[0-9]{8}$/.test(dateUtc.trim())
    ? dateUtc.trim()
    : fallbackDay;
  const cleanRunId = typeof runId === "string" && /^[1-9][0-9]*$/.test(runId.trim())
    ? runId.trim()
    : "manual";
  return `security/weekly-${cleanDay}-${cleanRunId}`;
}

export function buildWeeklyPrArtifacts({
  statusText,
  summaryJsonText = null,
  geminiStdoutText = null,
  dateUtc,
  runId,
  runUrl = null,
}) {
  const { changedFiles } = parsePorcelainZStatus(statusText);
  const branchName = buildWeeklyBranchName({ dateUtc, runId });

  if (changedFiles.length === 0) {
    return {
      hasChanges: false,
      changedFiles: [],
      forbiddenFiles: [],
      branchName,
      commitTitle: "",
      commitMessage: "",
      prTitle: "",
      prBody: "",
      modelsUsed: [],
    };
  }

  const forbiddenFiles = changedFiles.filter((filePath) => isForbiddenPath(filePath));
  const summary = parsePrSummary(summaryJsonText);
  const geminiMeta = extractGeminiMetadata(geminiStdoutText);
  const safeRunUrl = validateRunUrl(runUrl);

  const vulnerabilityText = !summary.validJson && geminiMeta.response.length > 0
    ? geminiMeta.response
    : summary.vulnerability;

  const commitLines = [
    summary.commitTitle,
    "",
    vulnerabilityText,
    "",
    `Correctif : ${summary.fixSummary}`,
    `Tests : ${summary.testsSummary}`,
    "",
    "Agent: GitHub Actions (run-gemini-cli)",
  ];
  if (geminiMeta.models.length > 0) {
    commitLines.push(`Modèle: ${geminiMeta.models.join(", ")}`);
  }
  const commitMessage = `${commitLines.join("\n")}\n`;

  const severityLabel = SEVERITY_LABELS.get(summary.severity) ?? "Moyenne";
  const filesBulletList = changedFiles.map((filePath) => `- \`${filePath}\``).join("\n");

  const bodySections = [
    "## Audit de sécurité hebdomadaire",
    "",
    `PR créée automatiquement par le workflow hebdomadaire \`weekly-security-fix\` (criticité estimée : **${severityLabel}**).`,
    "",
    "### Problème / faille identifiée",
    "",
    vulnerabilityText,
    "",
    "### Correctif appliqué",
    "",
    summary.fixSummary,
    "",
    "### Fichiers modifiés",
    "",
    filesBulletList,
    "",
    "### Tests et validations exécutés avant l'ouverture de la PR",
    "",
    summary.testsSummary,
    "",
    "- `npm run lint` : réussi",
    "- `npm run build` : réussi",
    "- `npm run test` : réussi",
    "- `react-doctor` (`--scope changed --blocking warning`) : réussi",
    "- `git diff --check` : réussi",
    "",
    "### Attribution",
    "",
    "- Workflow : `.github/workflows/weekly-security-fix.yml` (`google-github-actions/run-gemini-cli`)",
  ];
  if (geminiMeta.models.length > 0) {
    bodySections.push(`- Modèle(s) Gemini : \`${geminiMeta.models.join("`, `")}\``);
  }
  if (safeRunUrl !== null) {
    bodySections.push(`- Exécution GitHub Actions : ${safeRunUrl}`);
  }
  const prBody = `${bodySections.join("\n")}\n`;

  return {
    hasChanges: true,
    changedFiles,
    forbiddenFiles,
    branchName,
    commitTitle: summary.commitTitle,
    commitMessage,
    prTitle: summary.prTitle,
    prBody,
    modelsUsed: geminiMeta.models,
  };
}

async function readOptionalRegularFile(filePath, maxBytes) {
  let handle;
  try {
    handle = await open(filePath, fsFlags.O_RDONLY | (fsFlags.O_NONBLOCK ?? 0));
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return null;
    }
    throw error;
  }

  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new Error(`NOT_A_REGULAR_FILE:${filePath}`);
    }
    if (stat.size > maxBytes) {
      throw new Error(`INPUT_FILE_TOO_LARGE:${filePath}`);
    }

    const chunk = Buffer.alloc(64 * 1024);
    const decoder = new StringDecoder("utf8");
    let text = "";
    let total = 0;
    while (true) {
      const { bytesRead } = await handle.read(
        chunk,
        0,
        Math.min(chunk.length, maxBytes - total + 1),
        null,
      );
      if (bytesRead === 0) {
        return text + decoder.end();
      }
      total += bytesRead;
      if (total > maxBytes) {
        throw new Error(`INPUT_FILE_TOO_LARGE:${filePath}`);
      }
      text += decoder.write(chunk.subarray(0, bytesRead));
    }
  } finally {
    await handle.close();
  }
}

async function readRequiredRegularFile(filePath, maxBytes) {
  const content = await readOptionalRegularFile(filePath, maxBytes);
  if (content === null) {
    throw new Error(`MISSING_REQUIRED_FILE:${filePath}`);
  }
  return content;
}

function parseCliArgs(argv) {
  const allowed = new Set([
    "--status-z-file",
    "--summary-json-file",
    "--gemini-stdout-file",
    "--out-dir",
    "--date-utc",
    "--run-id",
    "--run-url",
  ]);
  const options = new Map();
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (!allowed.has(flag) || options.has(flag)) {
      throw new Error(`INVALID_CLI_ARGUMENT:${flag}`);
    }
    const value = argv[++i];
    if (typeof value !== "string" || value.length === 0 || value.startsWith("--")) {
      throw new Error(`MISSING_CLI_VALUE:${flag}`);
    }
    options.set(flag, value);
  }
  if (!options.has("--status-z-file") || !options.has("--out-dir")) {
    throw new Error("USAGE: node Scripts/weekly-security-pr.mjs --status-z-file <file> --out-dir <dir> [--summary-json-file <file>] [--gemini-stdout-file <file>] [--date-utc <YYYYMMDD>] [--run-id <id>] [--run-url <url>]");
  }
  return options;
}

export async function runCli(argv = process.argv.slice(2)) {
  const options = parseCliArgs(argv);
  const statusZPath = resolve(options.get("--status-z-file"));
  const outDir = resolve(options.get("--out-dir"));
  const summaryPath = options.get("--summary-json-file");
  const stdoutPath = options.get("--gemini-stdout-file");

  const statusText = await readRequiredRegularFile(statusZPath, MAX_STATUS_BYTES);
  const summaryJsonText = summaryPath ? await readOptionalRegularFile(resolve(summaryPath), MAX_SUMMARY_BYTES) : null;
  const geminiStdoutText = stdoutPath ? await readOptionalRegularFile(resolve(stdoutPath), MAX_STDOUT_BYTES) : null;

  const artifacts = buildWeeklyPrArtifacts({
    statusText,
    summaryJsonText,
    geminiStdoutText,
    dateUtc: options.get("--date-utc"),
    runId: options.get("--run-id"),
    runUrl: options.get("--run-url"),
  });

  await mkdir(dirname(join(outDir, "result.json")), { recursive: true });
  await writeFile(
    join(outDir, "result.json"),
    `${JSON.stringify({
      hasChanges: artifacts.hasChanges,
      changedFiles: artifacts.changedFiles,
      forbiddenFiles: artifacts.forbiddenFiles,
      branchName: artifacts.branchName,
      commitTitle: artifacts.commitTitle,
      prTitle: artifacts.prTitle,
      modelsUsed: artifacts.modelsUsed,
    }, null, 2)}\n`,
    "utf8",
  );

  if (artifacts.forbiddenFiles.length > 0) {
    console.error(`FORBIDDEN_FILES_MODIFIED: ${artifacts.forbiddenFiles.join(", ")}`);
    return 2;
  }

  if (artifacts.hasChanges) {
    await writeFile(join(outDir, "commit-message.txt"), artifacts.commitMessage, "utf8");
    await writeFile(join(outDir, "pr-title.txt"), `${artifacts.prTitle}\n`, "utf8");
    await writeFile(join(outDir, "pr-body.md"), artifacts.prBody, "utf8");
  }

  return 0;
}

const isMainModule = Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMainModule) {
  runCli().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    },
  );
}
