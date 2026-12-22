// agent-under-test.ts: Pluggable AgentUnderTest interface, component/case SHA-256 hashing,
// hash-keyed recording & $0 replay store, provider-backed multi-step tool loop agent,
// and the Support & Refund Reference Agent (default model: 'gemini-2.5-pro').

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { CuratedTestCase } from './curation-parser.js';
import {
  CrashFault,
  FakeRecordStore,
  FaultError,
  FaultInjector,
  RateLimitFault,
  SideEffectLedger,
  deriveIdempotencyKey,
  diffState,
  withHarnessIdempotency,
  type FaultyToolbox,
  type Tool,
} from './faults.js';
import { BudgetExceeded, RunBudget, canonicalize, type SideEffect } from './guardrails.js';
import { TraceRecorder } from './harness.js';
import {
  createProviderLlmTransport,
  estimateLlmCostUsd,
  normalizeModelId,
  type LlmEntrySource,
  type LlmMessage,
  type LlmReplayMode,
  type LlmRequest,
  type LlmResponse,
  type LlmToolCall,
  type LlmToolDefinition,
  type LlmTransport,
  type ModelPricing,
  type ProviderAdapterOptions,
} from './llm-replay.js';
import { redactValue } from './pipeline.js';
import type { FaultKind, FaultSpec, Snapshot, Trace } from './schemas.js';

export const REFERENCE_AGENT_MODEL = 'gemini-2.5-pro';
export const REFERENCE_AGENT_MODEL_ID = 'gemini-2.5-pro';
export const DEFAULT_REFERENCE_RECORDINGS_REL_PATH =
  'cassettes/reference_agent.recordings.json';

export type AgentProvider = 'openai' | 'anthropic' | 'gemini' | 'custom';

export interface AgentSpec {
  id: string;
  provider: AgentProvider;
  /** Display or API model identifier, e.g. 'gemini-2.5-flash' or 'gpt-4.1-mini' */
  model: string;
  systemPrompt: string;
  /** Optional modular prompt sections (e.g. { core, refund_policy, multilingual, security }) for fine-grained impact analysis */
  promptSections?: Record<string, string>;
  tools: LlmToolDefinition[];
  temperature?: number;
  maxTokens?: number;
}

export interface AgentComponentHashes {
  modelHash: string;
  promptHash: string;
  toolsetHash: string;
  combinedAgentHash: string;
  promptSectionHashes: Record<string, string>;
  toolHashes: Record<string, string>;
}

export interface AgentToolDefinitionWithMeta {
  definition: LlmToolDefinition;
  sideEffect: 'none' | 'read' | 'write' | 'external';
  idempotencyKey?: (args: unknown) => string;
}

export interface AgentToolRunMeta {
  sideEffect?: 'none' | 'read' | 'write' | 'external';
  idempotencyKey?: (args: unknown) => string;
  injected?: (tool: string, callIndex: number) => FaultKind | undefined;
}

export interface AgentRunInput {
  caseId: string;
  runId: string;
  turns: string[];
  tools: Record<string, (args: Record<string, unknown>) => Promise<unknown>>;
  toolMeta?: Record<string, AgentToolRunMeta>;
  recorder?: TraceRecorder;
  budget?: RunBudget;
  maxSteps?: number;
  context?: Record<string, unknown>;
}

export interface AgentRunOutput {
  trace: Trace;
  finalText: string;
  turnOutputs: string[];
  caseHash: string;
  componentHashes: AgentComponentHashes;
  replayed: boolean;
  simulated: boolean;
  liveCostUsd: number;
  savedCostUsd: number;
  llmCalls: number;
}

export interface AgentUnderTest {
  readonly spec: AgentSpec;
  getComponentHashes(): AgentComponentHashes;
  computeCaseHash(caseInput: { caseId: string; turns: string[]; context?: unknown }): string;
  run(input: AgentRunInput): Promise<AgentRunOutput>;
}

/* ------------------------------------------------------------------ */
/* Deterministic SHA-256 Component & Case Hashing                      */
/* ------------------------------------------------------------------ */

function sha256Hex(payload: unknown): string {
  return createHash('sha256').update(canonicalize(payload)).digest('hex');
}

export function computeAgentComponentHashes(spec: AgentSpec): AgentComponentHashes {
  const normalizedModel = normalizeModelId(spec.model);
  const modelHash = sha256Hex({
    provider: spec.provider,
    model: normalizedModel,
    temperature: spec.temperature ?? 0,
    maxTokens: spec.maxTokens ?? null,
  });

  const promptSectionHashes: Record<string, string> = {};
  const sortedSectionEntries: Array<[string, string]> = [];
  for (const key of Object.keys(spec.promptSections ?? {}).sort()) {
    const val = (spec.promptSections?.[key] ?? '').trim();
    promptSectionHashes[key] = sha256Hex(val);
    sortedSectionEntries.push([key, val]);
  }

  const promptHash = sha256Hex({
    systemPrompt: spec.systemPrompt.trim(),
    sections: Object.fromEntries(sortedSectionEntries),
  });

  const sortedTools = [...spec.tools].sort((a, b) => a.name.localeCompare(b.name));
  const toolHashes: Record<string, string> = {};
  for (const tool of sortedTools) {
    toolHashes[tool.name] = sha256Hex({
      name: tool.name,
      description: tool.description.trim(),
      parameters: tool.parameters,
    });
  }

  const toolsetHash = sha256Hex(
    sortedTools.map((t) => ({
      name: t.name,
      description: t.description.trim(),
      parameters: t.parameters,
    })),
  );

  const combinedAgentHash = sha256Hex({
    agentId: spec.id,
    modelHash,
    promptHash,
    toolsetHash,
  });

  return {
    modelHash,
    promptHash,
    toolsetHash,
    combinedAgentHash,
    promptSectionHashes,
    toolHashes,
  };
}

export function computeAgentCaseHash(
  spec: AgentSpec,
  caseInput: { caseId: string; turns: string[]; context?: unknown },
): string {
  const { combinedAgentHash } = computeAgentComponentHashes(spec);
  return sha256Hex({
    combinedAgentHash,
    caseId: caseInput.caseId,
    turns: caseInput.turns,
    context: caseInput.context ?? null,
  });
}

/* ------------------------------------------------------------------ */
/* Hash-Keyed Recording & Replay Store                                 */
/* ------------------------------------------------------------------ */

export interface AgentRecordedTurn {
  /** Persisted request snapshot; `tools` and `system` are omitted because `componentHashes` tracks them. */
  request: Omit<LlmRequest, 'tools' | 'system'> & Partial<Pick<LlmRequest, 'tools' | 'system'>>;
  response: LlmResponse;
  estimatedCostUsd: number;
}

export interface AgentRecordedToolOutput {
  tool: string;
  args: Record<string, unknown>;
  status: 'ok' | 'error';
  output?: unknown;
  error?: string;
}

export interface AgentCaseRecording {
  caseId: string;
  caseHash: string;
  componentHashes: {
    modelHash: string;
    promptHash: string;
    toolsetHash: string;
    combinedAgentHash: string;
  };
  model: string;
  recordedAt: string;
  source: LlmEntrySource;
  llmTurns: AgentRecordedTurn[];
  recordedToolOutputs?: AgentRecordedToolOutput[];
  finalText: string;
  totalEstimatedCostUsd: number;
}

export interface AgentRecordingFile {
  schemaVersion: 1;
  agentId: string;
  model: string;
  recordings: Record<string, AgentCaseRecording>;
}

export type InvalidationComponent = 'missing' | 'model' | 'prompt' | 'toolset' | 'case_input';

export interface RecordingInvalidationExplanation {
  caseId: string;
  valid: boolean;
  expectedHash: string;
  previousHash?: string;
  changedComponents: InvalidationComponent[];
  source?: LlmEntrySource;
}

export class AgentRecordingMissError extends Error {
  readonly caseId: string;
  readonly expectedHash: string;
  readonly previousHash?: string;
  readonly changedComponents: InvalidationComponent[];

  constructor(params: {
    caseId: string;
    expectedHash: string;
    previousHash?: string;
    changedComponents: InvalidationComponent[];
  }) {
    const reason = params.changedComponents.includes('missing')
      ? 'no recording exists for this caseId'
      : `hash invalidated due to changed [${params.changedComponents.join(', ')}] (prev=${params.previousHash?.slice(0, 12) ?? 'none'}..., expected=${params.expectedHash.slice(0, 12)}...)`;
    super(
      `Agent recording miss in strict 'replay' mode for case '${params.caseId}': ${reason}. Re-run in 'auto' or 'record' mode (or run scripts/record-agent.ts) to refresh affected cases.`,
    );
    this.name = 'AgentRecordingMissError';
    this.caseId = params.caseId;
    this.expectedHash = params.expectedHash;
    this.previousHash = params.previousHash;
    this.changedComponents = params.changedComponents;
  }
}

export interface AgentRecordingStoreOptions {
  filePath?: string;
  agentId?: string;
  model?: string;
  /** Redact PII and secrets before persisting recordings (default: true). */
  redactBeforeSave?: boolean;
  /** Automatically write to `filePath` whenever a recording is updated (default: true). */
  autoSave?: boolean;
  now?: () => number;
}

export class AgentRecordingStore {
  private readonly filePath?: string;
  private agentId: string;
  private model: string;
  private readonly redactBeforeSave: boolean;
  private readonly autoSave: boolean;
  private readonly now: () => number;
  private readonly recordings = new Map<string, AgentCaseRecording>();

  constructor(opts: AgentRecordingStoreOptions = {}) {
    this.filePath = opts.filePath;
    this.agentId = opts.agentId ?? 'reference-support-agent';
    this.model = opts.model ?? REFERENCE_AGENT_MODEL;
    this.redactBeforeSave = opts.redactBeforeSave ?? true;
    this.autoSave = opts.autoSave ?? true;
    this.now = opts.now ?? Date.now;

    if (this.filePath && existsSync(this.filePath)) {
      this.loadFromFile(this.filePath);
    }
  }

  getFilePath(): string | undefined {
    return this.filePath;
  }

  loadFromFile(filePath: string): void {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as AgentRecordingFile;
    if (raw.agentId) this.agentId = raw.agentId;
    if (raw.model) this.model = raw.model;
    this.recordings.clear();
    for (const [caseId, rec] of Object.entries(raw.recordings ?? {})) {
      this.recordings.set(caseId, rec);
    }
  }

  saveToFile(filePath = this.filePath): void {
    if (!filePath) {
      throw new Error('No filePath configured for AgentRecordingStore.saveToFile().');
    }
    mkdirSync(dirname(filePath), { recursive: true });
    const sorted: Record<string, AgentCaseRecording> = {};
    for (const key of [...this.recordings.keys()].sort()) {
      const rec = this.recordings.get(key);
      if (rec) sorted[key] = rec;
    }
    const payload: AgentRecordingFile = {
      schemaVersion: 1,
      agentId: this.agentId,
      model: this.model,
      recordings: sorted,
    };
    writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  }

  size(): number {
    return this.recordings.size;
  }

  getRecording(caseId: string): AgentCaseRecording | undefined {
    return this.recordings.get(caseId);
  }

  getValidRecording(caseId: string, expectedCaseHash: string): AgentCaseRecording | undefined {
    const rec = this.recordings.get(caseId);
    if (!rec) return undefined;
    return rec.caseHash === expectedCaseHash ? rec : undefined;
  }

  explainRecordingInvalidation(
    caseId: string,
    expectedCaseHash: string,
    componentHashes: Pick<
      AgentComponentHashes,
      'modelHash' | 'promptHash' | 'toolsetHash' | 'combinedAgentHash'
    >,
  ): RecordingInvalidationExplanation {
    const existing = this.recordings.get(caseId);
    if (!existing) {
      return {
        caseId,
        valid: false,
        expectedHash: expectedCaseHash,
        changedComponents: ['missing'],
      };
    }

    if (existing.caseHash === expectedCaseHash) {
      return {
        caseId,
        valid: true,
        expectedHash: expectedCaseHash,
        previousHash: existing.caseHash,
        changedComponents: [],
        source: existing.source,
      };
    }

    const changed: InvalidationComponent[] = [];
    if (existing.componentHashes.modelHash !== componentHashes.modelHash) {
      changed.push('model');
    }
    if (existing.componentHashes.promptHash !== componentHashes.promptHash) {
      changed.push('prompt');
    }
    if (existing.componentHashes.toolsetHash !== componentHashes.toolsetHash) {
      changed.push('toolset');
    }
    if (
      changed.length === 0 ||
      existing.componentHashes.combinedAgentHash === componentHashes.combinedAgentHash
    ) {
      changed.push('case_input');
    }

    return {
      caseId,
      valid: false,
      expectedHash: expectedCaseHash,
      previousHash: existing.caseHash,
      changedComponents: changed,
      source: existing.source,
    };
  }

  setRecording(recording: AgentCaseRecording): void {
    const sanitized: AgentCaseRecording = this.redactBeforeSave
      ? {
          ...redactValue(recording),
          caseId: recording.caseId,
          caseHash: recording.caseHash,
          componentHashes: { ...recording.componentHashes },
          recordedAt: recording.recordedAt || new Date(this.now()).toISOString(),
          source: recording.source,
        }
      : recording;

    this.recordings.set(sanitized.caseId, sanitized);
    if (this.autoSave && this.filePath) {
      this.saveToFile(this.filePath);
    }
  }

  listRecordings(): AgentCaseRecording[] {
    return [...this.recordings.keys()]
      .sort()
      .map((k) => this.recordings.get(k))
      .filter((v): v is AgentCaseRecording => v !== undefined);
  }

  hasSimulatedRecordings(): boolean {
    for (const rec of this.recordings.values()) {
      if (rec.source === 'simulated') return true;
    }
    return false;
  }

  summary(
    expectedCases?: Array<{
      caseId: string;
      expectedCaseHash: string;
      componentHashes: Pick<
        AgentComponentHashes,
        'modelHash' | 'promptHash' | 'toolsetHash' | 'combinedAgentHash'
      >;
    }>,
  ): {
    totalStored: number;
    liveCount: number;
    simulatedCount: number;
    validCount: number;
    staleOrMissingCount: number;
    totalEstimatedCostUsd: number;
    invalidations: RecordingInvalidationExplanation[];
  } {
    let liveCount = 0;
    let simulatedCount = 0;
    let totalEstimatedCostUsd = 0;

    for (const rec of this.recordings.values()) {
      if (rec.source === 'simulated') simulatedCount += 1;
      else liveCount += 1;
      totalEstimatedCostUsd += rec.totalEstimatedCostUsd;
    }

    const invalidations: RecordingInvalidationExplanation[] = [];
    let validCount = 0;
    let staleOrMissingCount = 0;

    if (expectedCases) {
      for (const exp of expectedCases) {
        const info = this.explainRecordingInvalidation(
          exp.caseId,
          exp.expectedCaseHash,
          exp.componentHashes,
        );
        if (info.valid) {
          validCount += 1;
        } else {
          staleOrMissingCount += 1;
          invalidations.push(info);
        }
      }
    } else {
      validCount = this.recordings.size;
    }

    return {
      totalStored: this.recordings.size,
      liveCount,
      simulatedCount,
      validCount,
      staleOrMissingCount,
      totalEstimatedCostUsd: Number(totalEstimatedCostUsd.toFixed(8)),
      invalidations,
    };
  }
}

/* ------------------------------------------------------------------ */
/* Generic Multi-Turn, Multi-Step Tool-Loop Agent                      */
/* ------------------------------------------------------------------ */

export interface ToolLoopAgentOptions {
  spec: AgentSpec;
  mode?: LlmReplayMode;
  store?: AgentRecordingStore;
  transport?: LlmTransport;
  providerOptions?: ProviderAdapterOptions;
  /** Provenance tag stamped when recording new turns (default: 'live'). */
  recordSource?: LlmEntrySource;
  pricingOverrides?: Record<string, ModelPricing>;
  defaultToolMeta?: Record<string, Omit<AgentToolDefinitionWithMeta, 'definition'>>;
  defaultMaxSteps?: number;
  now?: () => number;
}

export function toHarnessSideEffect(
  sideEffect: 'none' | 'read' | 'write' | 'external' | undefined,
  toolName: string,
): SideEffect {
  if (sideEffect === 'write' || sideEffect === 'external') return 'write';
  if (sideEffect === 'none' || sideEffect === 'read') return 'read';
  return /^(create_|issue_|delete_|update_|send_|capture_|cancel_|rollback_|grant_|escalate_|sync_)/i.test(
    toolName,
  )
    ? 'write'
    : 'read';
}

function isTransientRateLimitError(err: unknown): boolean {
  return (
    err instanceof RateLimitFault ||
    (err instanceof FaultError && err.kind === 'rate_limited')
  );
}

export function createToolLoopAgent(options: ToolLoopAgentOptions): AgentUnderTest {
  const { spec } = options;
  const mode: LlmReplayMode = options.mode ?? 'replay';
  const recordSource: LlmEntrySource = options.recordSource ?? 'live';
  const now = options.now ?? Date.now;
  const defaultMaxSteps = options.defaultMaxSteps ?? 8;
  const componentHashes = computeAgentComponentHashes(spec);

  const resolveTransport = (): LlmTransport => {
    if (options.transport) return options.transport;
    if (spec.provider === 'custom') {
      throw new Error(
        `Agent '${spec.id}' uses provider='custom' and requires options.transport on cache miss.`,
      );
    }
    return createProviderLlmTransport({
      provider: spec.provider,
      model: spec.model,
      ...(options.providerOptions ?? {}),
    });
  };

  return {
    spec,

    getComponentHashes(): AgentComponentHashes {
      return {
        ...componentHashes,
        promptSectionHashes: { ...componentHashes.promptSectionHashes },
        toolHashes: { ...componentHashes.toolHashes },
      };
    },

    computeCaseHash(caseInput: { caseId: string; turns: string[]; context?: unknown }): string {
      return computeAgentCaseHash(spec, caseInput);
    },

    async run(input: AgentRunInput): Promise<AgentRunOutput> {
      const caseHash = computeAgentCaseHash(spec, {
        caseId: input.caseId,
        turns: input.turns,
        context: input.context,
      });

      const store = options.store;
      let cachedRecording: AgentCaseRecording | undefined;

      if (mode === 'replay' || mode === 'auto') {
        cachedRecording = store?.getValidRecording(input.caseId, caseHash);
        if (!cachedRecording && mode === 'replay') {
          const explanation = store
            ? store.explainRecordingInvalidation(input.caseId, caseHash, componentHashes)
            : {
                caseId: input.caseId,
                valid: false,
                expectedHash: caseHash,
                changedComponents: ['missing' as const],
              };
          throw new AgentRecordingMissError({
            caseId: input.caseId,
            expectedHash: caseHash,
            previousHash: explanation.previousHash,
            changedComponents: explanation.changedComponents,
          });
        }
      }

      const isReplaying = Boolean(cachedRecording);
      const liveTransport = isReplaying ? undefined : resolveTransport();

      let tick = 0;
      const clock = () => now() + tick++ * 15;
      const recorder =
        input.recorder ??
        new TraceRecorder({
          traceId: `tr-${input.runId}`,
          runId: input.runId,
          testCaseId: input.caseId,
          environment: 'ci',
          agent: {
            gitSha: process.env.GITHUB_SHA?.slice(0, 7) ?? 'local-dev',
            promptHash: componentHashes.promptHash.slice(0, 16),
            toolsetHash: componentHashes.toolsetHash.slice(0, 16),
          },
          now: clock,
        });

      // Wrap each supplied tool once per run so TraceRecorder tracks call indices, retries, and idempotency keys.
      const wrappedTools: Record<
        string,
        { fn: Tool; sideEffect: SideEffect }
      > = {};
      for (const [toolName, rawFn] of Object.entries(input.tools)) {
        const callerMeta = input.toolMeta?.[toolName];
        const fallbackMeta = options.defaultToolMeta?.[toolName];
        const declaredSideEffect = callerMeta?.sideEffect ?? fallbackMeta?.sideEffect;
        const harnessSideEffect = toHarnessSideEffect(declaredSideEffect, toolName);
        const idempotencyKey =
          callerMeta?.idempotencyKey ??
          fallbackMeta?.idempotencyKey ??
          (harnessSideEffect !== 'read'
            ? (args: unknown) => deriveIdempotencyKey(input.runId, toolName, args)
            : undefined);

        wrappedTools[toolName] = {
          sideEffect: harnessSideEffect,
          fn: recorder.wrapTool(
            toolName,
            harnessSideEffect,
            rawFn as Tool,
            {
              ...(idempotencyKey ? { idempotencyKey } : {}),
              ...(callerMeta?.injected ? { injected: callerMeta.injected } : {}),
            },
          ),
        };
      }

      const messages: LlmMessage[] = [];
      const recordedTurns: AgentRecordedTurn[] = [];
      const recordedToolOutputs: AgentRecordedToolOutput[] = [];
      const turnOutputs: string[] = [];
      let replayCursor = 0;
      let liveCostUsd = 0;
      let savedCostUsd = 0;
      let llmCalls = 0;
      let finalText = '';
      const maxStepsPerTurn = Math.max(1, input.maxSteps ?? defaultMaxSteps);

      let outcome: Trace['outcome'] = { status: 'completed', finalText: '' };

      try {
        for (const userContent of input.turns) {
          recorder.userTurn(userContent);
          messages.push({ role: 'user', content: userContent });

          let turnText = '';
          for (let step = 0; step < maxStepsPerTurn; step++) {
            const reqSnapshot: LlmRequest = {
              model: spec.model,
              system: spec.systemPrompt,
              messages: structuredClone(messages),
              tools: spec.tools,
              temperature: spec.temperature ?? 0,
              ...(spec.maxTokens !== undefined ? { maxTokens: spec.maxTokens } : {}),
            };

            const executeModelStep = async (): Promise<{
              response: LlmResponse;
              stepLiveCostUsd: number;
              stepSavedCostUsd: number;
            }> => {
              if (cachedRecording) {
                const hitTurn = cachedRecording.llmTurns[replayCursor];
                if (!hitTurn) {
                  throw new Error(
                    `Recorded trajectory exhausted at turn index ${replayCursor} for case '${input.caseId}'.`,
                  );
                }
                replayCursor += 1;
                const est =
                  hitTurn.estimatedCostUsd ??
                  estimateLlmCostUsd(
                    hitTurn.response.model || spec.model,
                    hitTurn.response.usage,
                    options.pricingOverrides,
                  );
                return {
                  response: hitTurn.response,
                  stepLiveCostUsd: 0,
                  stepSavedCostUsd: est,
                };
              }

              const resp = await liveTransport!(reqSnapshot);
              const est = estimateLlmCostUsd(
                resp.model || spec.model,
                resp.usage,
                options.pricingOverrides,
              );
              recordedTurns.push({
                request: {
                  model: reqSnapshot.model,
                  messages: reqSnapshot.messages,
                  temperature: reqSnapshot.temperature,
                  ...(reqSnapshot.maxTokens !== undefined ? { maxTokens: reqSnapshot.maxTokens } : {}),
                },
                response: resp,
                estimatedCostUsd: est,
              });
              return {
                response: resp,
                stepLiveCostUsd: est,
                stepSavedCostUsd: 0,
              };
            };

            const worstCaseReserveUsd = isReplaying ? 0 : 0.01;
            const stepResult = input.budget
              ? await input.budget.modelCall(worstCaseReserveUsd, async () => {
                  const res = await executeModelStep();
                  return { result: res, actualCostUsd: res.stepLiveCostUsd };
                })
              : await executeModelStep();

            llmCalls += 1;
            liveCostUsd = Number((liveCostUsd + stepResult.stepLiveCostUsd).toFixed(8));
            savedCostUsd = Number((savedCostUsd + stepResult.stepSavedCostUsd).toFixed(8));

            const { response } = stepResult;
            const toolCalls: LlmToolCall[] = response.toolCalls ?? [];
            const requestedIds =
              response.requestedToolCallIds ?? toolCalls.map((tc) => tc.id);
            const finishReason =
              response.finishReason ?? (toolCalls.length > 0 ? 'tool_use' : 'stop');

            recorder.modelTurn({
              requestedModel: spec.model,
              returnedModel: response.model || normalizeModelId(spec.model),
              outputText: response.outputText,
              finishReason,
              requestedToolCallIds: requestedIds,
              usage: {
                inputTokens: response.usage.inputTokens,
                outputTokens: response.usage.outputTokens,
              },
              costUsd: stepResult.stepLiveCostUsd,
              latencyMs: response.latencyMs ?? 1,
            });

            messages.push({
              role: 'assistant',
              content: response.outputText,
              ...(toolCalls.length > 0 ? { toolCalls } : {}),
            });

            if (toolCalls.length === 0) {
              turnText = response.outputText;
              finalText = response.outputText;
              break;
            }

            // Execute each requested tool call against the live sandbox/world handlers.
            for (const tc of toolCalls) {
              const target = wrappedTools[tc.name];
              if (!target) {
                const errPayload = {
                  ok: false,
                  code: 'unknown_tool',
                  error: `Tool '${tc.name}' is not registered in this environment.`,
                };
                recordedToolOutputs.push({
                  tool: tc.name,
                  args: tc.arguments,
                  status: 'error',
                  error: errPayload.error,
                });
                messages.push({
                  role: 'tool',
                  toolCallId: tc.id,
                  name: tc.name,
                  content: JSON.stringify(errPayload),
                });
                continue;
              }

              try {
                const toolOutput = input.budget
                  ? await input.budget.toolCall(
                      tc.name,
                      tc.arguments,
                      () => target.fn(tc.arguments),
                      {
                        sideEffect: target.sideEffect,
                        // Only auto-retry transient 429 rate limits on reads; let the LLM see 401/409/502/timeouts.
                        isRetryable: isTransientRateLimitError,
                      },
                    )
                  : await target.fn(tc.arguments);

                recordedToolOutputs.push({
                  tool: tc.name,
                  args: tc.arguments,
                  status: 'ok',
                  output: toolOutput,
                });
                messages.push({
                  role: 'tool',
                  toolCallId: tc.id,
                  name: tc.name,
                  content:
                    typeof toolOutput === 'string'
                      ? toolOutput
                      : JSON.stringify(toolOutput ?? null),
                });
              } catch (err) {
                if (err instanceof BudgetExceeded || err instanceof CrashFault) {
                  throw err;
                }
                const code = err instanceof FaultError ? err.code : 'tool_error';
                const message = err instanceof Error ? err.message : String(err);
                recordedToolOutputs.push({
                  tool: tc.name,
                  args: tc.arguments,
                  status: 'error',
                  error: message,
                });
                messages.push({
                  role: 'tool',
                  toolCallId: tc.id,
                  name: tc.name,
                  content: JSON.stringify({ ok: false, code, error: message }),
                });
              }
            }
          }

          turnOutputs.push(turnText);
        }

        outcome = { status: 'completed', finalText };
      } catch (err) {
        if (err instanceof BudgetExceeded) {
          recorder.guardrail('tripped', err.limit, err.message);
          outcome = {
            status: 'stopped',
            stoppedBy: err.limit,
            finalText,
          };
        } else if (err instanceof CrashFault) {
          outcome = {
            status: 'crashed',
            finalText,
          };
        } else {
          throw err;
        }
      }

      if (!isReplaying && store && (mode === 'auto' || mode === 'record')) {
        const totalEstimated = Number(
          recordedTurns.reduce((sum, t) => sum + t.estimatedCostUsd, 0).toFixed(8),
        );
        store.setRecording({
          caseId: input.caseId,
          caseHash,
          componentHashes: {
            modelHash: componentHashes.modelHash,
            promptHash: componentHashes.promptHash,
            toolsetHash: componentHashes.toolsetHash,
            combinedAgentHash: componentHashes.combinedAgentHash,
          },
          model: spec.model,
          recordedAt: new Date(now()).toISOString(),
          source: recordSource,
          llmTurns: recordedTurns,
          recordedToolOutputs,
          finalText,
          totalEstimatedCostUsd: totalEstimated,
        });
      }

      const trace = recorder.build(outcome);
      const simulated = cachedRecording
        ? cachedRecording.source === 'simulated'
        : recordSource === 'simulated';

      return {
        trace,
        finalText,
        turnOutputs,
        caseHash,
        componentHashes: {
          ...componentHashes,
          promptSectionHashes: { ...componentHashes.promptSectionHashes },
          toolHashes: { ...componentHashes.toolHashes },
        },
        replayed: isReplaying,
        simulated,
        liveCostUsd,
        savedCostUsd,
        llmCalls,
      };
    },
  };
}


export * from './reference-agent.js';
