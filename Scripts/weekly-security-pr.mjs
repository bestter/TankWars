import { constants as fsFlags } from "node:fs";
import { mkdir, open, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { Buffer } from "node:buffer";
import {
  constants as cryptoConstants,
  createHash,
  createPrivateKey,
  createPublicKey,
  createCipheriv,
  createDecipheriv,
  privateDecrypt,
  publicEncrypt,
  randomBytes,
} from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";

const MAX_STATUS_BYTES = 1024 * 1024;
const MAX_PATCH_BYTES = 4 * 1024 * 1024;
const MAX_SUMMARY_BYTES = 64 * 1024;
const MAX_STDOUT_BYTES = 2 * 1024 * 1024;
const MAX_BUNDLE_BYTES = 8 * 1024 * 1024;
const MAX_PEM_BYTES = 64 * 1024;
const BUNDLE_VERSION = 1;

export const DEFAULT_COMMIT_TITLE = "fix(security): applique un correctif de sécurité hebdomadaire";
export const DEFAULT_VULNERABILITY_SUMMARY = "Correctif issu de l'audit de sécurité hebdomadaire.";
export const DEFAULT_FIX_SUMMARY = "Durcissement ciblé et ajout de tests de régression.";
export const DEFAULT_TESTS_SUMMARY = "Tests de régression ajoutés ou mis à jour et validés en isolation.";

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
  "vite.config.ts",
  "vitest.config.ts",
  "worker/tsconfig.json",
  "worker/wrangler.toml",
  "deploy-cloudflare.ps1",
  "deploy-staging.ps1",
  ".geminiignore",
  "results.sarif",
]);

export const FORBIDDEN_PREFIXES = [
  ".git",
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

const ALLOWED_GIT_FILE_MODES = new Set(["100644"]);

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

export function isValidSha40(value) {
  return typeof value === "string" && /^[0-9a-f]{40}$/.test(value);
}

export function sha256Hex(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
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
  if (/^scripts\/(?:__tests__\/)?weekly-security-[^/]+$/.test(lower)) {
    return true;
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
    return { changedFiles: [], untrackedFiles: [], entries: [] };
  }

  const tokens = rawText.split("\0");
  const changedFiles = [];
  const untrackedFiles = [];
  const seenFiles = new Set();
  const seenUntracked = new Set();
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
      if (xy === "??" && !seenUntracked.has(filePath)) {
        seenUntracked.add(filePath);
        untrackedFiles.push(filePath);
      }
    }
  }

  return { changedFiles, untrackedFiles, entries };
}

function unquoteGitPath(rawToken) {
  const trimmed = rawToken.trim();
  if (!(trimmed.startsWith('"') && trimmed.endsWith('"'))) {
    return trimmed;
  }
  const inner = trimmed.slice(1, -1);
  let out = "";
  for (let i = 0; i < inner.length; i += 1) {
    if (inner[i] !== "\\") {
      out += inner[i];
      continue;
    }
    i += 1;
    if (i >= inner.length) {
      throw new Error("INVALID_QUOTED_GIT_PATH");
    }
    const ch = inner[i];
    if (ch === "n") out += "\n";
    else if (ch === "r") out += "\r";
    else if (ch === "t") out += "\t";
    else if (ch === "\\") out += "\\";
    else if (ch === '"') out += '"';
    else if (/[0-7]{3}/.test(inner.slice(i, i + 3))) {
      out += String.fromCharCode(Number.parseInt(inner.slice(i, i + 3), 8));
      i += 2;
    } else {
      out += ch;
    }
  }
  return out;
}

function stripDiffSidePrefix(rawPath, expectedPrefix) {
  const unquoted = unquoteGitPath(rawPath);
  if (unquoted === "/dev/null") {
    return null;
  }
  if (!unquoted.startsWith(expectedPrefix)) {
    throw new Error(`UNEXPECTED_DIFF_PREFIX:${unquoted}`);
  }
  return normalizeRepoPath(unquoted.slice(expectedPrefix.length));
}

function parseDiffGitPair(rest) {
  const trimmed = rest.trim();
  if (trimmed.startsWith('"')) {
    const firstEnd = trimmed.indexOf('" "');
    if (firstEnd === -1) {
      throw new Error("INVALID_QUOTED_DIFF_GIT_HEADER");
    }
    const left = unquoteGitPath(trimmed.slice(0, firstEnd + 1));
    const right = unquoteGitPath(trimmed.slice(firstEnd + 2));
    return [stripDiffSidePrefix(left, "a/"), stripDiffSidePrefix(right, "b/")];
  }
  const parts = trimmed.split(" ");
  if (parts.length !== 2) {
    throw new Error(`AMBIGUOUS_DIFF_GIT_HEADER:${trimmed}`);
  }
  return [stripDiffSidePrefix(parts[0], "a/"), stripDiffSidePrefix(parts[1], "b/")];
}

export function validatePatchText(patchText) {
  if (typeof patchText !== "string" || patchText.trim().length === 0) {
    throw new Error("EMPTY_PATCH_TEXT");
  }
  const lines = patchText.replaceAll("\r\n", "\n").split("\n");
  const paths = [];
  const seenPaths = new Set();
  const forbiddenFiles = [];
  const seenForbidden = new Set();
  const unsafeModes = [];
  let inDiffHeader = false;
  let diffSections = 0;

  const recordPath = (candidate) => {
    if (candidate === null) {
      return;
    }
    const normalized = normalizeRepoPath(candidate);
    if (!seenPaths.has(normalized)) {
      seenPaths.add(normalized);
      paths.push(normalized);
    }
    if (isForbiddenPath(normalized) && !seenForbidden.has(normalized)) {
      seenForbidden.add(normalized);
      forbiddenFiles.push(normalized);
    }
  };

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      inDiffHeader = true;
      diffSections += 1;
      const [leftPath, rightPath] = parseDiffGitPair(line.slice("diff --git ".length));
      recordPath(leftPath);
      recordPath(rightPath);
      continue;
    }

    if (!inDiffHeader) {
      continue;
    }

    if (line.startsWith("@@ ") || line === "GIT binary patch") {
      inDiffHeader = false;
      continue;
    }

    const modePrefixes = ["old mode ", "new mode ", "new file mode ", "deleted file mode "];
    let matchedMode = false;
    for (const prefix of modePrefixes) {
      if (line.startsWith(prefix)) {
        const mode = line.slice(prefix.length).trim();
        if (!ALLOWED_GIT_FILE_MODES.has(mode)) {
          unsafeModes.push(`${prefix.trim()}:${mode}`);
        }
        matchedMode = true;
        break;
      }
    }
    if (matchedMode) {
      continue;
    }

    if (line.startsWith("rename from ")) {
      recordPath(normalizeRepoPath(unquoteGitPath(line.slice("rename from ".length))));
      continue;
    }
    if (line.startsWith("rename to ")) {
      recordPath(normalizeRepoPath(unquoteGitPath(line.slice("rename to ".length))));
      continue;
    }
    if (line.startsWith("copy from ")) {
      recordPath(normalizeRepoPath(unquoteGitPath(line.slice("copy from ".length))));
      continue;
    }
    if (line.startsWith("copy to ")) {
      recordPath(normalizeRepoPath(unquoteGitPath(line.slice("copy to ".length))));
      continue;
    }
    if (line.startsWith("--- ")) {
      recordPath(stripDiffSidePrefix(line.slice(4), "a/"));
      continue;
    }
    if (line.startsWith("+++ ")) {
      recordPath(stripDiffSidePrefix(line.slice(4), "b/"));
    }
  }

  if (diffSections === 0 || paths.length === 0) {
    throw new Error("NO_DIFF_SECTIONS_IN_PATCH");
  }
  if (unsafeModes.length > 0) {
    throw new Error(`UNSAFE_PATCH_FILE_MODE:${unsafeModes.join(",")}`);
  }
  if (forbiddenFiles.length > 0) {
    throw new Error(`FORBIDDEN_FILES_IN_PATCH:${forbiddenFiles.join(",")}`);
  }

  return { paths, forbiddenFiles, unsafeModes };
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
    vulnerability: DEFAULT_VULNERABILITY_SUMMARY,
    fixSummary: DEFAULT_FIX_SUMMARY,
    testsSummary: DEFAULT_TESTS_SUMMARY,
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
    return { models: [] };
  }
  let parsed;
  try {
    parsed = JSON.parse(rawStdoutText);
  } catch {
    return { models: [] };
  }
  if (!isPlainObject(parsed)) {
    return { models: [] };
  }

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
  return { models };
}

export function buildWeeklyTrackingId({ baseSha, patchSha256 }) {
  if (!isValidSha40(baseSha)) {
    throw new Error("INVALID_BASE_SHA");
  }
  if (typeof patchSha256 !== "string" || !/^[0-9a-f]{64}$/.test(patchSha256)) {
    throw new Error("INVALID_PATCH_SHA256");
  }
  return `${baseSha.slice(0, 7)}-${patchSha256.slice(0, 10)}`;
}

export function buildWeeklyBranchName({ baseSha, patchSha256 }) {
  const trackingId = buildWeeklyTrackingId({ baseSha, patchSha256 });
  return `security/weekly-${trackingId}`;
}

export function derivePublicKeySpkiB64(privateKeyPem) {
  if (typeof privateKeyPem !== "string" || privateKeyPem.trim().length === 0) {
    throw new Error("EMPTY_PRIVATE_KEY_PEM");
  }
  const privateKey = createPrivateKey(privateKeyPem);
  if (privateKey.asymmetricKeyType !== "rsa") {
    throw new Error(`UNSUPPORTED_PRIVATE_KEY_TYPE:${privateKey.asymmetricKeyType ?? "unknown"}`);
  }
  const publicKey = createPublicKey(privateKey);
  return publicKey.export({ type: "spki", format: "der" }).toString("base64");
}

function parseBundleAad(baseSha) {
  return Buffer.from(`tankwars-weekly-security-v1:${baseSha}`, "utf8");
}

export function sealAuditBundle({
  baseSha,
  patchText,
  summaryJsonText = null,
  modelsUsed = [],
  publicKeySpkiB64 = null,
  requireEncryption = true,
}) {
  if (!isValidSha40(baseSha)) {
    throw new Error("INVALID_BASE_SHA");
  }
  validatePatchText(patchText);

  const cleanModels = Array.isArray(modelsUsed)
    ? modelsUsed.map((m) => sanitizeSingleLine(m, 80)).filter(Boolean).slice(0, 8)
    : [];
  const patchSha256 = sha256Hex(patchText);
  const payload = JSON.stringify({
    version: BUNDLE_VERSION,
    baseSha,
    patchSha256,
    patchText,
    summaryJsonText: typeof summaryJsonText === "string" ? summaryJsonText : null,
    modelsUsed: cleanModels,
  });

  if (typeof publicKeySpkiB64 === "string" && publicKeySpkiB64.trim().length > 0) {
    const publicKey = createPublicKey({
      key: Buffer.from(publicKeySpkiB64.trim(), "base64"),
      format: "der",
      type: "spki",
    });
    const aesKey = randomBytes(32);
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", aesKey, iv);
    cipher.setAAD(parseBundleAad(baseSha));
    const ciphertext = Buffer.concat([cipher.update(payload, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    const wrappedKey = publicEncrypt(
      {
        key: publicKey,
        padding: cryptoConstants.RSA_PKCS1_OAEP_PADDING,
        oaepHash: "sha256",
      },
      aesKey,
    );

    return `${JSON.stringify({
      version: BUNDLE_VERSION,
      encrypted: true,
      baseSha,
      wrappedKeyB64: wrappedKey.toString("base64"),
      ivB64: iv.toString("base64"),
      tagB64: tag.toString("base64"),
      ciphertextB64: ciphertext.toString("base64"),
    }, null, 2)}\n`;
  }

  if (requireEncryption) {
    throw new Error("ENCRYPTION_REQUIRED_MISSING_PUBLIC_KEY");
  }

  return `${JSON.stringify({
    version: BUNDLE_VERSION,
    encrypted: false,
    baseSha,
    payloadSha256: sha256Hex(payload),
    payloadB64: Buffer.from(payload, "utf8").toString("base64"),
  }, null, 2)}\n`;
}

export function unsealAuditBundle({
  bundleJsonText,
  expectedBaseSha,
  privateKeyPem = null,
  requireEncryption = true,
}) {
  if (!isValidSha40(expectedBaseSha)) {
    throw new Error("INVALID_EXPECTED_BASE_SHA");
  }
  if (typeof bundleJsonText !== "string" || bundleJsonText.trim().length === 0) {
    throw new Error("EMPTY_AUDIT_BUNDLE");
  }

  let envelope;
  try {
    envelope = JSON.parse(bundleJsonText);
  } catch {
    throw new Error("INVALID_AUDIT_BUNDLE_JSON");
  }
  if (!isPlainObject(envelope) || envelope.version !== BUNDLE_VERSION) {
    throw new Error("UNSUPPORTED_AUDIT_BUNDLE_VERSION");
  }
  if (envelope.baseSha !== expectedBaseSha) {
    throw new Error("AUDIT_BUNDLE_BASE_SHA_MISMATCH");
  }

  let payloadText;
  if (envelope.encrypted === true) {
    if (typeof privateKeyPem !== "string" || privateKeyPem.trim().length === 0) {
      throw new Error("MISSING_DECRYPTION_PRIVATE_KEY");
    }
    if (
      typeof envelope.wrappedKeyB64 !== "string" ||
      typeof envelope.ivB64 !== "string" ||
      typeof envelope.tagB64 !== "string" ||
      typeof envelope.ciphertextB64 !== "string"
    ) {
      throw new Error("MALFORMED_ENCRYPTED_BUNDLE");
    }
    const privateKey = createPrivateKey(privateKeyPem);
    const aesKey = privateDecrypt(
      {
        key: privateKey,
        padding: cryptoConstants.RSA_PKCS1_OAEP_PADDING,
        oaepHash: "sha256",
      },
      Buffer.from(envelope.wrappedKeyB64, "base64"),
    );
    const iv = Buffer.from(envelope.ivB64, "base64");
    const tag = Buffer.from(envelope.tagB64, "base64");
    const ciphertext = Buffer.from(envelope.ciphertextB64, "base64");
    if (aesKey.length !== 32 || iv.length !== 12 || tag.length !== 16) {
      throw new Error("INVALID_CIPHER_PARAMETERS");
    }
    const decipher = createDecipheriv("aes-256-gcm", aesKey, iv);
    decipher.setAAD(parseBundleAad(expectedBaseSha));
    decipher.setAuthTag(tag);
    payloadText = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } else if (envelope.encrypted === false) {
    if (requireEncryption) {
      throw new Error("UNENCRYPTED_BUNDLE_REJECTED");
    }
    if (typeof envelope.payloadB64 !== "string" || typeof envelope.payloadSha256 !== "string") {
      throw new Error("MALFORMED_PLAINTEXT_BUNDLE");
    }
    payloadText = Buffer.from(envelope.payloadB64, "base64").toString("utf8");
    if (sha256Hex(payloadText) !== envelope.payloadSha256) {
      throw new Error("BUNDLE_INTEGRITY_MISMATCH");
    }
  } else {
    throw new Error("INVALID_BUNDLE_ENCRYPTION_FLAG");
  }

  let payload;
  try {
    payload = JSON.parse(payloadText);
  } catch {
    throw new Error("INVALID_INNER_BUNDLE_JSON");
  }
  if (
    !isPlainObject(payload) ||
    payload.version !== BUNDLE_VERSION ||
    payload.baseSha !== expectedBaseSha ||
    typeof payload.patchText !== "string" ||
    typeof payload.patchSha256 !== "string"
  ) {
    throw new Error("MALFORMED_INNER_BUNDLE_PAYLOAD");
  }
  if (sha256Hex(payload.patchText) !== payload.patchSha256) {
    throw new Error("PATCH_DIGEST_MISMATCH");
  }

  validatePatchText(payload.patchText);

  return {
    baseSha: payload.baseSha,
    patchSha256: payload.patchSha256,
    patchText: payload.patchText,
    summaryJsonText: typeof payload.summaryJsonText === "string" ? payload.summaryJsonText : null,
    modelsUsed: Array.isArray(payload.modelsUsed)
      ? payload.modelsUsed.map((m) => sanitizeSingleLine(m, 80)).filter(Boolean).slice(0, 8)
      : [],
  };
}

export function buildWeeklyPrArtifacts({
  statusText,
  patchText = null,
  baseSha,
  summaryJsonText = null,
  geminiStdoutText = null,
  modelsUsed = null,
}) {
  if (!isValidSha40(baseSha)) {
    throw new Error("INVALID_BASE_SHA");
  }

  const { changedFiles, untrackedFiles } = parsePorcelainZStatus(statusText);
  if (changedFiles.length === 0) {
    return {
      hasChanges: false,
      changedFiles: [],
      untrackedFiles: [],
      forbiddenFiles: [],
      publicStatus: {
        hasChanges: false,
        safeToPublish: false,
        blockedReason: null,
        statusMessage: "Aucune modification détectée.",
      },
      privatePayload: null,
    };
  }

  const forbiddenFiles = changedFiles.filter((filePath) => isForbiddenPath(filePath));
  if (forbiddenFiles.length > 0) {
    return {
      hasChanges: true,
      changedFiles,
      untrackedFiles,
      forbiddenFiles,
      publicStatus: {
        hasChanges: true,
        safeToPublish: false,
        blockedReason: "forbidden_paths",
        statusMessage: "Correctif rejeté : des chemins protégés ou exécutables ont été modifiés.",
      },
      privatePayload: null,
    };
  }

  const effectivePatchText = typeof patchText === "string" && patchText.length > 0
    ? patchText
    : `files:${changedFiles.join("\n")}\n`;
  if (typeof patchText === "string" && patchText.length > 0) {
    validatePatchText(patchText);
  }

  const patchSha256 = sha256Hex(effectivePatchText);
  const trackingId = buildWeeklyTrackingId({ baseSha, patchSha256 });
  const branchName = buildWeeklyBranchName({ baseSha, patchSha256 });

  const summary = parsePrSummary(summaryJsonText);
  const extracted = extractGeminiMetadata(geminiStdoutText);
  const resolvedModels = Array.isArray(modelsUsed) && modelsUsed.length > 0
    ? modelsUsed.map((m) => sanitizeSingleLine(m, 80)).filter(Boolean).slice(0, 8)
    : extracted.models;

  const commitLines = [
    summary.commitTitle,
    "",
    summary.vulnerability,
    "",
    `Correctif : ${summary.fixSummary}`,
    `Tests : ${summary.testsSummary}`,
    "",
    `Base: ${baseSha}`,
    "Agent: GitHub Actions (gemini-cli)",
  ];
  if (resolvedModels.length > 0) {
    commitLines.push(`Modèle: ${resolvedModels.join(", ")}`);
  }
  const commitMessage = `${commitLines.join("\n")}\n`;

  const severityLabel = SEVERITY_LABELS.get(summary.severity) ?? "Moyenne";
  const filesBulletList = changedFiles.map((filePath) => `- \`${filePath}\``).join("\n");

  const bodySections = [
    "## Audit de sécurité hebdomadaire",
    "",
    `Correctif préparé par le workflow hebdomadaire \`weekly-security-fix\` (criticité estimée : **${severityLabel}**).`,
    "",
    "### Problème / faille identifiée",
    "",
    summary.vulnerability,
    "",
    "### Correctif appliqué",
    "",
    summary.fixSummary,
    "",
    "### Fichiers modifiés",
    "",
    filesBulletList,
    "",
    "### Tests et validations exécutés en isolation",
    "",
    summary.testsSummary,
    "",
    `- Base SHA : \`${baseSha}\``,
    "- `npm run lint` : réussi",
    "- `npm run build` : réussi",
    "- `npm run test` : réussi",
    "- `react-doctor` (`--scope changed --blocking warning`) : réussi",
    "- `git diff --check` : réussi",
    "",
    "### Attribution",
    "",
    "- Workflow : `.github/workflows/weekly-security-fix.yml` (`@google/gemini-cli`)",
  ];
  if (resolvedModels.length > 0) {
    bodySections.push(`- Modèle(s) Gemini : \`${resolvedModels.join("`, `")}\``);
  }
  const prBody = `${bodySections.join("\n")}\n`;

  const advisorySummary = truncateCodePoints(
    summary.prTitle.replace(/^fix\([a-z0-9_-]+\):\s*/i, ""),
    1024,
  ).trim() || DEFAULT_COMMIT_TITLE;
  const advisoryDescription = truncateCodePoints(
    [
      "### Problème / faille identifiée",
      "",
      summary.vulnerability,
      "",
      "### Correctif vérifié",
      "",
      summary.fixSummary,
      "",
      "### Fichiers touchés",
      "",
      filesBulletList,
      "",
      "### Validation isolée",
      "",
      summary.testsSummary,
      "",
      `- Base SHA : \`${baseSha}\``,
      `- Branche de correctif : \`${branchName}\``,
      "",
      `<!-- weekly-security-id: ${trackingId} -->`,
    ].join("\n"),
    65535,
  );

  return {
    hasChanges: true,
    changedFiles,
    untrackedFiles,
    forbiddenFiles: [],
    publicStatus: {
      hasChanges: true,
      safeToPublish: true,
      blockedReason: null,
      statusMessage: "Correctif validé structurellement.",
    },
    privatePayload: {
      baseSha,
      patchSha256,
      trackingId,
      branchName,
      commitTitle: summary.commitTitle,
      commitMessage,
      prTitle: summary.prTitle,
      prBody,
      advisorySummary,
      advisoryDescription,
      severity: summary.severity,
      changedFiles,
      modelsUsed: resolvedModels,
      usedFallbackSummary: !summary.validJson,
    },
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
    "--mode",
    "--status-z-file",
    "--patch-file",
    "--summary-json-file",
    "--gemini-stdout-file",
    "--bundle-file",
    "--out-dir",
    "--base-sha",
    "--public-key-b64",
    "--private-key-file",
    "--require-encryption",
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
  return options;
}

export async function runCli(argv = process.argv.slice(2)) {
  const options = parseCliArgs(argv);
  const mode = options.get("--mode");
  const requireEncryption = options.get("--require-encryption") !== "false";

  if (mode === "derive-public-key") {
    const keyFile = options.get("--private-key-file");
    if (!keyFile) {
      throw new Error("MISSING_PRIVATE_KEY_FILE");
    }
    const pem = await readRequiredRegularFile(resolve(keyFile), MAX_PEM_BYTES);
    process.stdout.write(`${derivePublicKeySpkiB64(pem)}\n`);
    return 0;
  }

  if (mode === "audit-check") {
    const statusFile = options.get("--status-z-file");
    const outDir = options.get("--out-dir");
    const baseSha = options.get("--base-sha");
    if (!statusFile || !outDir || !baseSha) {
      throw new Error("USAGE: --mode audit-check --status-z-file <f> --out-dir <d> --base-sha <sha>");
    }
    const statusText = await readRequiredRegularFile(resolve(statusFile), MAX_STATUS_BYTES);
    const artifacts = buildWeeklyPrArtifacts({ statusText, baseSha });
    const resolvedOut = resolve(outDir);
    await mkdir(resolvedOut, { recursive: true });
    await writeFile(join(resolvedOut, "public-status.json"), `${JSON.stringify(artifacts.publicStatus, null, 2)}\n`, "utf8");
    const nulUntracked = artifacts.untrackedFiles.length > 0
      ? `${artifacts.untrackedFiles.join("\0")}\0`
      : "";
    await writeFile(join(resolvedOut, "untracked-paths.z"), nulUntracked, "utf8");
    if (artifacts.forbiddenFiles.length > 0) {
      console.error("FORBIDDEN_FILES_MODIFIED");
      return 2;
    }
    return 0;
  }

  if (mode === "seal") {
    const patchFile = options.get("--patch-file");
    const outDir = options.get("--out-dir");
    const baseSha = options.get("--base-sha");
    if (!patchFile || !outDir || !baseSha) {
      throw new Error("USAGE: --mode seal --patch-file <f> --out-dir <d> --base-sha <sha>");
    }
    const patchText = await readRequiredRegularFile(resolve(patchFile), MAX_PATCH_BYTES);
    const summaryPath = options.get("--summary-json-file");
    const stdoutPath = options.get("--gemini-stdout-file");
    const summaryJsonText = summaryPath ? await readOptionalRegularFile(resolve(summaryPath), MAX_SUMMARY_BYTES) : null;
    const geminiStdoutText = stdoutPath ? await readOptionalRegularFile(resolve(stdoutPath), MAX_STDOUT_BYTES) : null;
    const { models } = extractGeminiMetadata(geminiStdoutText);
    const sealed = sealAuditBundle({
      baseSha,
      patchText,
      summaryJsonText,
      modelsUsed: models,
      publicKeySpkiB64: options.get("--public-key-b64") ?? null,
      requireEncryption,
    });
    const resolvedOut = resolve(outDir);
    await mkdir(resolvedOut, { recursive: true });
    await writeFile(join(resolvedOut, "audit-bundle.enc"), sealed, "utf8");
    return 0;
  }

  if (mode === "unseal-verify") {
    const bundleFile = options.get("--bundle-file");
    const outDir = options.get("--out-dir");
    const baseSha = options.get("--base-sha");
    if (!bundleFile || !outDir || !baseSha) {
      throw new Error("USAGE: --mode unseal-verify --bundle-file <f> --out-dir <d> --base-sha <sha>");
    }
    const bundleJsonText = await readRequiredRegularFile(resolve(bundleFile), MAX_BUNDLE_BYTES);
    const privateKeyPath = options.get("--private-key-file");
    const privateKeyPem = privateKeyPath ? await readOptionalRegularFile(resolve(privateKeyPath), MAX_PEM_BYTES) : null;
    const unsealed = unsealAuditBundle({
      bundleJsonText,
      expectedBaseSha: baseSha,
      privateKeyPem,
      requireEncryption,
    });
    const resolvedOut = resolve(outDir);
    await mkdir(resolvedOut, { recursive: true });
    await writeFile(join(resolvedOut, "fix.patch"), unsealed.patchText, "utf8");
    return 0;
  }

  if (mode === "verify-status") {
    const statusFile = options.get("--status-z-file");
    const baseSha = options.get("--base-sha");
    if (!statusFile || !baseSha) {
      throw new Error("USAGE: --mode verify-status --status-z-file <f> --base-sha <sha>");
    }
    const statusText = await readRequiredRegularFile(resolve(statusFile), MAX_STATUS_BYTES);
    const artifacts = buildWeeklyPrArtifacts({ statusText, baseSha });
    if (!artifacts.hasChanges || artifacts.forbiddenFiles.length > 0) {
      console.error("VERIFICATION_STATUS_INVALID");
      return 2;
    }
    return 0;
  }

  if (mode === "unseal-publish") {
    const bundleFile = options.get("--bundle-file");
    const outDir = options.get("--out-dir");
    const baseSha = options.get("--base-sha");
    if (!bundleFile || !outDir || !baseSha) {
      throw new Error("USAGE: --mode unseal-publish --bundle-file <f> --out-dir <d> --base-sha <sha>");
    }
    const bundleJsonText = await readRequiredRegularFile(resolve(bundleFile), MAX_BUNDLE_BYTES);
    const privateKeyPath = options.get("--private-key-file");
    const privateKeyPem = privateKeyPath ? await readOptionalRegularFile(resolve(privateKeyPath), MAX_PEM_BYTES) : null;
    const unsealed = unsealAuditBundle({
      bundleJsonText,
      expectedBaseSha: baseSha,
      privateKeyPem,
      requireEncryption,
    });
    const resolvedOut = resolve(outDir);
    await mkdir(resolvedOut, { recursive: true });
    await writeFile(join(resolvedOut, "fix.patch"), unsealed.patchText, "utf8");
    if (unsealed.summaryJsonText !== null) {
      await writeFile(join(resolvedOut, "summary.json"), unsealed.summaryJsonText, "utf8");
    }
    await writeFile(join(resolvedOut, "models.json"), `${JSON.stringify(unsealed.modelsUsed)}\n`, "utf8");
    return 0;
  }

  if (mode === "build-private-payload") {
    const statusFile = options.get("--status-z-file");
    const patchFile = options.get("--patch-file");
    const outDir = options.get("--out-dir");
    const baseSha = options.get("--base-sha");
    if (!statusFile || !patchFile || !outDir || !baseSha) {
      throw new Error("USAGE: --mode build-private-payload --status-z-file <f> --patch-file <f> --out-dir <d> --base-sha <sha>");
    }
    const statusText = await readRequiredRegularFile(resolve(statusFile), MAX_STATUS_BYTES);
    const patchText = await readRequiredRegularFile(resolve(patchFile), MAX_PATCH_BYTES);
    const summaryPath = options.get("--summary-json-file");
    const stdoutPath = options.get("--gemini-stdout-file");
    const summaryJsonText = summaryPath ? await readOptionalRegularFile(resolve(summaryPath), MAX_SUMMARY_BYTES) : null;
    let modelsUsed = [];
    if (stdoutPath) {
      const modelsRaw = await readOptionalRegularFile(resolve(stdoutPath), MAX_SUMMARY_BYTES);
      if (modelsRaw) {
        const parsedModels = JSON.parse(modelsRaw);
        if (Array.isArray(parsedModels)) {
          modelsUsed = parsedModels;
        }
      }
    }
    const artifacts = buildWeeklyPrArtifacts({
      statusText,
      patchText,
      baseSha,
      summaryJsonText,
      modelsUsed,
    });
    const resolvedOut = resolve(outDir);
    await mkdir(resolvedOut, { recursive: true });
    await writeFile(join(resolvedOut, "public-status.json"), `${JSON.stringify(artifacts.publicStatus, null, 2)}\n`, "utf8");
    if (!artifacts.hasChanges || artifacts.forbiddenFiles.length > 0 || !artifacts.privatePayload) {
      console.error("PUBLISH_PAYLOAD_REJECTED");
      return 2;
    }
    await writeFile(join(resolvedOut, "private-payload.json"), `${JSON.stringify(artifacts.privatePayload, null, 2)}\n`, "utf8");
    await writeFile(join(resolvedOut, "commit-message.txt"), artifacts.privatePayload.commitMessage, "utf8");
    return 0;
  }

  throw new Error("USAGE: node Scripts/weekly-security-pr.mjs --mode <derive-public-key|audit-check|seal|unseal-verify|verify-status|unseal-publish|build-private-payload> ...");
}

const isMainModule = Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMainModule) {
  runCli().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      const safeCode = error instanceof Error ? error.message.split(":")[0] : "EXECUTION_ERROR";
      console.error(safeCode);
      process.exitCode = 1;
    },
  );
}
