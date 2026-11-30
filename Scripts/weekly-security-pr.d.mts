export const DEFAULT_COMMIT_TITLE: string;
export const FORBIDDEN_EXACT_PATHS: ReadonlySet<string>;
export const FORBIDDEN_PREFIXES: readonly string[];

export interface PorcelainEntry {
  status: string;
  paths: string[];
}

export interface ParsedPorcelainStatus {
  changedFiles: string[];
  entries: PorcelainEntry[];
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
  response: string;
  models: string[];
}

export interface WeeklyPrArtifacts {
  hasChanges: boolean;
  changedFiles: string[];
  forbiddenFiles: string[];
  branchName: string;
  commitTitle: string;
  commitMessage: string;
  prTitle: string;
  prBody: string;
  modelsUsed: string[];
}

export function normalizeRepoPath(rawPath: string): string;
export function isForbiddenPath(repoPath: string): boolean;
export function parsePorcelainZStatus(rawText: string): ParsedPorcelainStatus;
export function sanitizeSingleLine(value: unknown, maxLength?: number): string;
export function sanitizeMultiline(value: unknown, maxLength?: number): string;
export function normalizeFixTitle(rawTitle: unknown, maxLength?: number): string;
export function parsePrSummary(rawJsonText: string | null): ParsedPrSummary;
export function extractGeminiMetadata(rawStdoutText: string | null): GeminiMetadata;
export function validateRunUrl(rawUrl: unknown): string | null;
export function buildWeeklyBranchName(options?: { dateUtc?: string; runId?: string }): string;
export function buildWeeklyPrArtifacts(options: {
  statusText: string;
  summaryJsonText?: string | null;
  geminiStdoutText?: string | null;
  dateUtc?: string;
  runId?: string;
  runUrl?: string | null;
}): WeeklyPrArtifacts;
export function runCli(argv?: string[]): Promise<number>;
