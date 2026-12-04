export const DEFAULT_COMMIT_TITLE: string;
export const DEFAULT_VULNERABILITY_SUMMARY: string;
export const DEFAULT_FIX_SUMMARY: string;
export const DEFAULT_TESTS_SUMMARY: string;
export const FORBIDDEN_EXACT_PATHS: ReadonlySet<string>;
export const FORBIDDEN_PREFIXES: readonly string[];

export interface PorcelainEntry {
  status: string;
  paths: string[];
}

export interface ParsedPorcelainStatus {
  changedFiles: string[];
  untrackedFiles: string[];
  entries: PorcelainEntry[];
}

export interface ValidatedPatchInfo {
  paths: string[];
  forbiddenFiles: string[];
  unsafeModes: string[];
}

export interface ParsedPrSummary {
  commitTitle: string;
  prTitle: string;
  severity: "critical" | "high" | "medium" | "low";
  vulnerability: string;
  fixSummary: string;
  testsSummary: string;
  validJson: boolean;
}

export interface GeminiMetadata {
  models: string[];
}

export interface UnsealedAuditBundle {
  baseSha: string;
  patchSha256: string;
  patchText: string;
  summaryJsonText: string | null;
  modelsUsed: string[];
}

export interface WeeklyPublicStatus {
  hasChanges: boolean;
  safeToPublish: boolean;
  blockedReason: string | null;
  statusMessage: string;
}

export interface WeeklyPrivatePayload {
  baseSha: string;
  patchSha256: string;
  trackingId: string;
  branchName: string;
  commitTitle: string;
  commitMessage: string;
  prTitle: string;
  prBody: string;
  advisorySummary: string;
  advisoryDescription: string;
  severity: "critical" | "high" | "medium" | "low";
  changedFiles: string[];
  modelsUsed: string[];
  usedFallbackSummary: boolean;
}

export interface WeeklyPrArtifacts {
  hasChanges: boolean;
  changedFiles: string[];
  untrackedFiles: string[];
  forbiddenFiles: string[];
  publicStatus: WeeklyPublicStatus;
  privatePayload: WeeklyPrivatePayload | null;
}

export function isValidSha40(value: unknown): value is string;
export function sha256Hex(value: string): string;
export function normalizeRepoPath(rawPath: string): string;
export function isForbiddenPath(repoPath: string): boolean;
export function parsePorcelainZStatus(rawText: string): ParsedPorcelainStatus;
export function validatePatchText(patchText: string): ValidatedPatchInfo;
export function sanitizeSingleLine(value: unknown, maxLength?: number): string;
export function sanitizeMultiline(value: unknown, maxLength?: number): string;
export function normalizeFixTitle(rawTitle: unknown, maxLength?: number): string;
export function parsePrSummary(rawJsonText: string | null): ParsedPrSummary;
export function extractGeminiMetadata(rawStdoutText: string | null): GeminiMetadata;
export function buildWeeklyTrackingId(options: { baseSha: string; patchSha256: string }): string;
export function buildWeeklyBranchName(options: { baseSha: string; patchSha256: string }): string;
export function derivePublicKeySpkiB64(privateKeyPem: string): string;
export function sealAuditBundle(options: {
  baseSha: string;
  patchText: string;
  summaryJsonText?: string | null;
  modelsUsed?: string[];
  publicKeySpkiB64?: string | null;
  requireEncryption?: boolean;
}): string;
export function unsealAuditBundle(options: {
  bundleJsonText: string;
  expectedBaseSha: string;
  privateKeyPem?: string | null;
  requireEncryption?: boolean;
}): UnsealedAuditBundle;
export function buildWeeklyPrArtifacts(options: {
  statusText: string;
  patchText?: string | null;
  baseSha: string;
  summaryJsonText?: string | null;
  geminiStdoutText?: string | null;
  modelsUsed?: string[] | null;
}): WeeklyPrArtifacts;
export function runCli(argv?: string[]): Promise<number>;
