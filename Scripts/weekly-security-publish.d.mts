export type DisclosureChannel = "private-repo" | "security-advisory" | "self-repo" | "none";

export interface DisclosureChannelDecision {
  shouldRun: boolean;
  channel: DisclosureChannel;
  reason: string;
  requireEncryption: boolean;
}

export interface GitRunResult {
  stdout: string;
  stderr: string;
}

export type RunGitFn = (args: string[], options?: { withAuth?: boolean }) => Promise<GitRunResult>;
export type GithubApiFn = (
  method: string,
  apiPath: string,
  body?: unknown,
) => Promise<{ status: number; data: unknown }>;

export interface IdempotentPrResult {
  status: "created_pr" | "reused_pr";
  branchReused: boolean;
  prNumber: number | null;
  prUrl: string | null;
}

export interface AdvisoryPublishResult extends IdempotentPrResult {
  channel: "security-advisory";
  advisoryReused: boolean;
  ghsaId: string;
}

export function isValidRepoSlug(value: unknown): value is string;

export function evaluateDisclosureChannel(options: {
  repoPrivate?: boolean;
  hasGeminiApiKey?: boolean;
  hasSecurityAdvisoryToken?: boolean;
  privateSecurityRepo?: string;
  hasPrivateSecurityToken?: boolean;
  hasPatchPrivateKey?: boolean;
}): DisclosureChannelDecision;

export function createGithubApiClient(options: {
  token: string;
  apiBaseUrl?: string;
}): GithubApiFn;

export function createExecGit(options: {
  cwd: string;
  token?: string;
}): RunGitFn;

export function verifyTargetRepoIsPrivate(options: {
  repoSlug: string;
  githubApi: GithubApiFn;
}): Promise<Record<string, unknown>>;

export function ensureIdempotentBranchAndPr(options: {
  targetRepo: string;
  remoteUrl: string;
  baseBranch?: string;
  baseSha: string;
  branchName: string;
  localTreeOid: string;
  localCommitOid: string;
  prTitle: string;
  prBody: string;
  singleOpenPrLimit?: boolean;
  runGit: RunGitFn;
  githubApi: GithubApiFn;
}): Promise<IdempotentPrResult>;

export function publishToSecurityAdvisory(options: {
  ownerRepo: string;
  baseBranch?: string;
  baseSha: string;
  branchName: string;
  localTreeOid: string;
  localCommitOid: string;
  advisorySummary: string;
  advisoryDescription: string;
  severity: "critical" | "high" | "medium" | "low";
  trackingId: string;
  prTitle: string;
  prBody: string;
  runGit: RunGitFn;
  githubApi: GithubApiFn;
  sleep?: (ms: number) => Promise<void>;
  forkPollAttempts?: number;
  forkPollIntervalMs?: number;
}): Promise<AdvisoryPublishResult>;

export function runPublishCli(argv?: string[]): Promise<number>;
