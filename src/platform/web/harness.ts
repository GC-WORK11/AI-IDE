// Web-mode harness surface. Remote sessions use the connections feature and do
// not need provider CLIs in the browser; local harness process spawning is the
// one desktop capability intentionally left to the server-side command bridge.
export {
  applyHarnessEvent,
  applyHarnessEvents,
  appendUser,
  appendSteerUser,
  promoteLastAssistantToPlan,
  stopStreaming,
} from "../../integrations/harness/core/apply";
export {
  getHarness,
  requireHarness,
  isLiveHarness,
  sendHarnessTurn,
  compactHarnessContext,
  canCompactHarnessContext,
  steerHarnessTurn,
  canSteerHarness,
  canRewindHarnessLastTurn,
  rewindHarnessLastTurn,
  cancelHarnessTurn,
  respondHarnessApproval,
  respondHarnessQuestion,
  keepHarnessQuestionOpen,
  stopHarnessSession,
  configureHarnessIdlePark,
  enforceHarnessIdleLimit,
  forgetHarnessSession,
  bindHarnessSession,
  transferHarnessSessionAccount,
  refreshHarnessCatalogs,
  generateHarnessCommitMessage,
  generateHarnessPrContent,
  canRunHarnessTextPrompt,
  runHarnessTextPrompt,
  stopHarnessTextPrompts,
} from "../../integrations/harness/core/registry";
export {
  getHarnessAvailabilitySnapshot,
  hasProbedHarnessAvailability,
  harnessUnavailableHint,
  isHarnessAvailable,
  probeHarnessAvailability,
  subscribeHarnessAvailability,
} from "../../integrations/harness/core/availability";
export type {
  ApprovalDecision,
  CompactContextInput,
  HarnessEvent,
  SteerTurnInput,
} from "../../integrations/harness/core/types";
export { TurnNotReadyError } from "../../integrations/harness/core/types";
export type {
  UserQuestion,
  UserQuestionPrompt,
  UserQuestionReply,
} from "../../features/sessions/model/userQuestion";
export type {
  HarnessAdapter,
  TextPromptInput,
} from "../../integrations/harness/core/registry";

export {
  harnessLoginArgs,
  isHarnessAuthError,
  latestTurnNeedsHarnessLogin,
  loginHarness,
  supportsHarnessLogin,
} from "../../integrations/harness/core/auth";

import {
  describeRemoteMachine,
  remoteMachineFor,
  remoteRequest,
} from "../../features/connections/model/connections";
import { parseRemotePath } from "../../features/connections/model/remoteProjects";
import type { RemoteMachine, RemoteProvider } from "../../features/connections/model/protocol";
import type { HarnessId } from "../../features/sessions/model/session";
import {
  buildBranchNamePrompt,
  buildCommitMessagePrompt,
  buildPrContentPrompt,
  formatCommitMessage,
  parseBranchName,
  parseCommitMessage,
  parsePrContent,
  type PrContent,
} from "../../features/source-control/model/gitText";
import {
  buildThreadTitlePrompt,
  parseGeneratedSessionTitle,
  type GeneratedSessionTitle,
} from "../../features/sessions/model/sessionTitle";
import {
  gitRangeContext,
  gitStagedContext,
} from "../tauri/fs";

const TEXT_PROVIDERS = ["claude", "cursor", "codex", "grok", "opencode"] as const;
type TextProvider = (typeof TEXT_PROVIDERS)[number];
const TEXT_TIMEOUT_MS = 90_000;

function isTextProvider(value: string): value is TextProvider {
  return (TEXT_PROVIDERS as readonly string[]).includes(value);
}

async function remoteTextMachine(cwd: string) {
  const remote = parseRemotePath(cwd);
  if (!remote)
    throw new Error("AI-IDE browser sessions run on a connected machine.");
  const machine = await remoteMachineFor(remote.environmentId);
  if (!machine)
    throw new Error("This project’s machine isn’t connected on this server.");
  return { machine, hostCwd: remote.hostPath };
}

async function textProviderFor(
  preferred: HarnessId | undefined,
  machine: RemoteMachine,
): Promise<TextProvider> {
  const descriptor = await describeRemoteMachine(machine.id);
  const available = new Set(descriptor.providers);
  if (preferred && isTextProvider(preferred) && available.has(preferred as RemoteProvider))
    return preferred;
  for (const provider of TEXT_PROVIDERS) {
    if (available.has(provider)) return provider;
  }
  throw new Error("No text-generation provider is available on this machine.");
}

async function runRemoteTextPrompt(input: {
  harness?: HarnessId;
  cwd: string;
  prompt: string;
  timeoutMs?: number;
}): Promise<string> {
  const { machine, hostCwd } = await remoteTextMachine(input.cwd);
  const provider = await textProviderFor(input.harness, machine);
  return remoteRequest<string>(machine.id, "text.prompt", {
    provider,
    cwd: hostCwd,
    prompt: input.prompt,
    timeoutMs: input.timeoutMs ?? TEXT_TIMEOUT_MS,
  });
}

/** Pick the harness used for titles, commit messages, and PR text. */
export function pickTextHarness(preferred?: HarnessId): HarnessId {
  return preferred && isTextProvider(preferred) ? preferred : "claude";
}

export function warmupText(_cwd: string, _preferred?: HarnessId): Promise<void> {
  return Promise.resolve();
}

export async function generateCommitMessage(
  cwd: string,
  preferred?: HarnessId,
  signal?: AbortSignal,
  paths?: readonly string[],
): Promise<string> {
  signal?.throwIfAborted();
  const context = await gitStagedContext(cwd, paths);
  signal?.throwIfAborted();
  const output = await runRemoteTextPrompt({
    harness: preferred,
    cwd,
    prompt: buildCommitMessagePrompt({
      branch: context.branch,
      stagedSummary: context.summary,
      stagedPatch: context.patch,
    }),
    timeoutMs: TEXT_TIMEOUT_MS,
  });
  signal?.throwIfAborted();
  const parsed = parseCommitMessage(output);
  if (parsed) return formatCommitMessage(parsed);
  const snippet = output.trim().replace(/\s+/g, " ").slice(0, 240);
  throw new Error(
    snippet
      ? `Could not generate a commit message. Model replied: ${snippet}`
      : "Could not generate a commit message. The provider returned no text.",
  );
}

export async function generatePrContent(
  cwd: string,
  preferred?: HarnessId,
): Promise<(PrContent & { base: string; head: string }) | null> {
  const range = await gitRangeContext(cwd);
  let parsed: PrContent | null = null;
  try {
    const output = await runRemoteTextPrompt({
      harness: preferred,
      cwd,
      prompt: buildPrContentPrompt({
        baseBranch: range.base,
        headBranch: range.head,
        commitSummary: range.commitSummary,
        diffSummary: range.diffSummary,
        diffPatch: range.diffPatch,
      }),
      timeoutMs: TEXT_TIMEOUT_MS,
    });
    parsed = parsePrContent(output);
  } catch (error) {
    console.debug("[ai-ide] pr content", error);
  }
  const title =
    parsed?.title ||
    range.commitSummary.split(/\r?\n/)[0]?.trim() ||
    `Update ${range.head}`;
  return {
    title,
    body: parsed?.body || range.commitSummary.trim(),
    base: range.base,
    head: range.head,
  };
}

export async function generateHarnessBranchName(
  harness: HarnessId,
  cwd: string,
  message: string,
): Promise<string | null> {
  try {
    const output = await runRemoteTextPrompt({
      harness,
      cwd,
      prompt: buildBranchNamePrompt(message),
      timeoutMs: TEXT_TIMEOUT_MS,
    });
    return parseBranchName(output);
  } catch (error) {
    console.debug("[ai-ide] branch name", error);
    return null;
  }
}

export async function generateHarnessTitle(
  harness: HarnessId,
  input: {
    sessionId: string;
    cwd: string;
    message: string;
    providerAccountId?: string;
  },
): Promise<GeneratedSessionTitle | null> {
  try {
    const output = await runRemoteTextPrompt({
      harness,
      cwd: input.cwd,
      prompt: buildThreadTitlePrompt(input.message),
      timeoutMs: 45_000,
    });
    return parseGeneratedSessionTitle(output, input.message);
  } catch (error) {
    console.debug("[ai-ide] session title", error);
    return null;
  }
}

const unavailable = (name: string) =>
  Promise.reject(
    new Error(
      `${name} is unavailable in AI-IDE web. Use a connected remote machine for agent sessions.`,
    ),
  );
const resolveUnavailable = () => Promise.resolve();
const nullUnavailable = () => Promise.resolve(null);
const falseUnavailable = () => false;

export function registerBuiltinHarnesses(): void {
  // Local provider adapters are intentionally not registered in the browser.
}

export function startHarnessBridge(): () => void {
  return () => undefined;
}

export function killAllChildren(): Promise<void> {
  return Promise.resolve();
}

const providerOperation = () =>
  unavailable("Local provider sessions");
const providerBind = () => undefined;
const providerVoid = () => undefined;

export const sendCursorTurn = providerOperation;
export const cancelCursorTurn = providerOperation;
export const respondCursorApproval = providerVoid;
export const stopCursorSession = providerOperation;
export const forgetCursorSession = providerOperation;
export const bindCursorSession = providerBind;
export const sendCodexTurn = providerOperation;
export const compactCodexContext = providerOperation;
export const rewindCodexLastTurn = providerOperation;
export const cancelCodexTurn = providerOperation;
export const respondCodexApproval = providerVoid;
export const stopCodexSession = providerOperation;
export const forgetCodexSession = providerOperation;
export const bindCodexSession = providerBind;
export const hasLiveCodexSession = falseUnavailable;
export const migrateMonoCodexSession = providerOperation;
export const sendOpenCodeTurn = providerOperation;
export const compactOpenCodeContext = providerOperation;
export const rewindOpenCodeLastTurn = providerOperation;
export const cancelOpenCodeTurn = providerOperation;
export const respondOpenCodeApproval = providerVoid;
export const respondOpenCodeQuestion = providerVoid;
export const stopOpenCodeSession = providerOperation;
export const forgetOpenCodeSession = providerOperation;
export const bindOpenCodeSession = providerBind;
export const sendClaudeTurn = providerOperation;
export const compactClaudeContext = providerOperation;
export const cancelClaudeTurn = providerOperation;
export const respondClaudeApproval = providerVoid;
export const stopClaudeSession = providerOperation;
export const forgetClaudeSession = providerOperation;
export const bindClaudeSession = providerBind;
export const sendPiTurn = providerOperation;
export const compactPiContext = providerOperation;
export const rewindPiLastTurn = providerOperation;
export const cancelPiTurn = providerOperation;
export const respondPiApproval = providerVoid;
export const stopPiSession = providerOperation;
export const forgetPiSession = providerOperation;
export const bindPiSession = providerBind;
export const sendOmpTurn = providerOperation;
export const compactOmpContext = providerOperation;
export const rewindOmpLastTurn = providerOperation;
export const cancelOmpTurn = providerOperation;
export const respondOmpApproval = providerVoid;
export const stopOmpSession = providerOperation;
export const forgetOmpSession = providerOperation;
export const bindOmpSession = providerBind;
export const sendFxTurn = providerOperation;
export const cancelFxTurn = providerOperation;
export const respondFxApproval = providerVoid;
export const stopFxSession = providerOperation;
export const forgetFxSession = providerOperation;
export const bindFxSession = providerBind;
export const sendGrokTurn = providerOperation;
export const compactGrokContext = providerOperation;
export const cancelGrokTurn = providerOperation;
export const respondGrokApproval = providerVoid;
export const stopGrokSession = providerOperation;
export const forgetGrokSession = providerOperation;
export const bindGrokSession = providerBind;
export const sendHermesTurn = providerOperation;
export const cancelHermesTurn = providerOperation;
export const respondHermesApproval = providerVoid;
export const stopHermesSession = providerOperation;
export const forgetHermesSession = providerOperation;
export const bindHermesSession = providerBind;
export const sendAntigravityTurn = providerOperation;
export const steerAntigravityTurn = providerOperation;
export const cancelAntigravityTurn = providerOperation;
export const stopAntigravitySession = providerOperation;
export const forgetAntigravitySession = providerOperation;
export const respondAntigravityApproval = providerVoid;
export const bindAntigravitySession = providerBind;

export const generateCursorSessionTitle = nullUnavailable;
export const generateCodexSessionTitle = nullUnavailable;
export const generateOpenCodeSessionTitle = nullUnavailable;
export const generateClaudeSessionTitle = nullUnavailable;
export const generatePiSessionTitle = nullUnavailable;
export const generateOmpSessionTitle = nullUnavailable;
export const generateGrokSessionTitle = nullUnavailable;
export const generateCursorCommitMessage = providerOperation;
export const generateCursorPrContent = nullUnavailable;
export const stopCursorGitText = resolveUnavailable;
export const generateCodexCommitMessage = providerOperation;
export const generateCodexPrContent = nullUnavailable;
export const generateOpenCodeCommitMessage = providerOperation;
export const generateOpenCodePrContent = nullUnavailable;
export const generateClaudeCommitMessage = providerOperation;
export const generateClaudePrContent = nullUnavailable;
export const generateGrokCommitMessage = providerOperation;
export const generateGrokPrContent = nullUnavailable;
export const warmupCursorText = resolveUnavailable;
export const warmupOpenCodeText = resolveUnavailable;
export const warmupClaudeText = resolveUnavailable;
export const warmupPiText = resolveUnavailable;
export const warmupOmpText = resolveUnavailable;
export const warmupGrokText = resolveUnavailable;
export const refreshCursorCatalog = resolveUnavailable;
export const refreshCodexCatalog = resolveUnavailable;
export const refreshOpenCodeCatalog = resolveUnavailable;
export const refreshClaudeCatalog = resolveUnavailable;
export const refreshPiCatalog = resolveUnavailable;
export const refreshOmpCatalog = resolveUnavailable;
export const refreshFxCatalog = resolveUnavailable;
export const refreshGrokCatalog = resolveUnavailable;
export const refreshHermesCatalog = resolveUnavailable;
export const refreshAntigravityCatalog = resolveUnavailable;
