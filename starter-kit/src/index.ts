// v1 public surface (preserved 100% unchanged)
export * from './types.js';
export * from './assertions.js';
export * from './statistics.js';
export * from './failure-ingestion.js';
export * from './curation-parser.js';
export * from './fault-injection.js';
export * from './cassette.js';

// v2 runtime guardrails, stats, paired evaluation, fault harness, pipeline & adapters
export * from './guardrails.js';
export * from './stats.js';
export * from './compare.js';
export * from './faults.js';
export * from './pipeline.js';
export * from './adapters.js';
export * from './report.js';
export * from './mutations.js';
export * from './llm-replay.js';
export * from './judge.js';
export * from './agent-under-test.js';
export * from './language-detect.js';
export * from './tiered-grader.js';
export * from './history-and-budgeting.js';
export * from './external-mutations.js';
export * from './rag-assertions.js';
export * from './framework-wrappers.js';
export * from './pr-diff.js';
export {
  createClarificationPersona,
  createPolicyPusherPersona,
  createMidFlightChangePersona,
  createLlmSimulatedUserPersona,
  runSimulatedDialogue,
  type DialogueTurn,
  type SimulatedUserContext,
  type SimulatedUserPersona,
  type DialogueAgentInput,
  type DialogueAgentOutput,
  type DialogueAgent,
  type SimulatedDialogueStopReason,
  type RunSimulatedDialogueOptions,
  type SimulatedDialogueResult,
  type ClarificationPersonaOptions,
  type PolicyPusherPersonaOptions,
  type MidFlightChangePersonaOptions,
  type LlmSimulatedUserPersonaOptions,
} from './simulator.js';
export { CLI_VERSION, runCli, type CliIo } from './cli.js';

// Namespace exports for schemas and harness + direct root exports with clear aliases
// for the 4 type names that overlap with v1 (FinishReason, ToolCallEvent, ModelTurnEvent, RecorderOptions).
export * as schemas from './schemas.js';
export * as harness from './harness.js';

export {
  SCHEMA_VERSION,
  CSV_COLUMNS,
  summarizeTrace,
  validateTestCase,
  validateTestCaseWarnings,
  validateGraderIndependence,
  validateSuite,
  validateTrace,
  testCaseFromCsvRow,
  testCaseFromCuratedCase,
  testCaseFromAnyCsvRow,
  type ISODate,
  type Snapshot,
  type ToolStatus,
  type FinishReason as TraceFinishReason,
  type FaultKind,
  type Priority,
  type FailureClass,
  type Split,
  type CaseStatus,
  type Provenance,
  type UserTurn,
  type ToolStub,
  type FaultSpec,
  type Environment,
  type RunLimits,
  type TraceAssertion,
  type OutputAssertion,
  type StateExpectation,
  type Gate,
  type Scoring,
  type TestCase,
  type UserTurnEvent,
  type ModelTurnEvent as TraceModelTurnEvent,
  type ToolCallEvent as TraceToolCallEvent,
  type GuardrailEvent,
  type TraceEvent,
  type StateDiff,
  type Trace,
  type RunVerdict,
  type TraceSummary,
  type CsvRow,
} from './schemas.js';

export {
  TraceRecorder,
  evaluateTraceAssertions,
  evaluateOutputAssertions,
  evaluateOutputAssertionsAsync,
  evaluateTestCase,
  evaluateTestCaseAsync,
  extractFinalOutputText,
  extractTurnOutputTexts,
  type RecorderOptions as TraceRecorderOptions,
  type WrapOptions,
  type EvalContext,
  type RubricEvalVerdict,
  type RubricOutputAssertion,
} from './harness.js';
