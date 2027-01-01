// Root entrypoint: curated essentials for recording traces, asserting behavior,
// injecting faults, gating releases, enforcing budgets, and redacting PII.
// For the full domain APIs, import from the subpath entrypoints:
//   /schemas, /faults, /stats, /grading, /integrations, /ci

export {
  TraceRecorder,
  evaluateTraceAssertions,
  evaluateOutputAssertions,
  evaluateOutputAssertionsAsync,
  evaluateTestCase,
  evaluateTestCaseAsync,
  extractFinalOutputText,
  type RecorderOptions,
  type WrapOptions,
  type EvalContext,
} from './harness.js';

export {
  SCHEMA_VERSION,
  validateTrace,
  validateTestCase,
  summarizeTrace,
  type Trace,
  type TestCase,
  type TraceAssertion,
  type OutputAssertion,
  type StateExpectation,
  type FaultSpec,
  type RunVerdict,
  type ToolCallEvent,
  type ModelTurnEvent,
  type FinishReason,
  type TraceSummary,
} from './schemas.js';

export {
  FaultInjector,
  withFaults,
  FakeRecordStore,
  SideEffectLedger,
  checkStateExpectation,
  type Tool,
  type FaultyToolbox,
} from './faults.js';

export {
  wilson,
  evaluateSequential,
  type Interval,
  type SequentialRunReport,
} from './stats.js';

export {
  releaseGate,
  comparePaired,
  type TaskRuns,
  type Comparison,
} from './compare.js';

export {
  RunBudget,
  BudgetExceeded,
  type Limits,
  type BudgetReport,
} from './guardrails.js';

export {
  redactTrace,
  scanForPii,
  draftCaseFromTrace,
  type PiiFinding,
} from './pipeline.js';

export {
  getUnfiredFaults,
  createOpenAiAgentsRunHooks,
  createLangChainCallbackHandler,
} from './framework-wrappers.js';

export {
  pushOtelReport,
  pushLangfuseReport,
} from './adapters.js';

export {
  registerAgentEvalMatchers,
  type AgentEvalMatchers,
} from './vitest-matchers.js';
