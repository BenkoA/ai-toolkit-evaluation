import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  generateEvalSuiteReport as runGenericEvalSuiteReport,
  parseReportCliArgs,
  runReportCli as runGenericReportCli,
  type EvalReportConfig,
  type GeneratedEvalSuiteReport,
  type GoldenCaseRunner,
  type ReportCliIo,
  type ReportCliOptions,
} from 'production-agent-testing-kit/ci';

export { parseReportCliArgs };
export type { EvalReportConfig, GeneratedEvalSuiteReport, GoldenCaseRunner, ReportCliIo, ReportCliOptions };

export const DEFAULT_REFERENCE_CONFIG_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../examples/reference-suite/eval.config.ts',
);

export async function generateEvalSuiteReport(
  options: ReportCliOptions,
  cwd = process.cwd(),
  customGoldenRunner?: GoldenCaseRunner,
): Promise<GeneratedEvalSuiteReport> {
  const effectiveOptions: ReportCliOptions = options.configPath
    ? options
    : { ...options, configPath: DEFAULT_REFERENCE_CONFIG_PATH };
  return runGenericEvalSuiteReport(effectiveOptions, cwd, customGoldenRunner);
}

export async function runReportCli(
  argv: string[],
  cwd = process.cwd(),
  io?: ReportCliIo,
): Promise<number> {
  const hasConfig = argv.some((arg) => arg.startsWith('--config='));
  const effectiveArgv = hasConfig ? argv : [`--config=${DEFAULT_REFERENCE_CONFIG_PATH}`, ...argv];
  return runGenericReportCli(effectiveArgv, cwd, io);
}

const isMain =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
  runReportCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      console.error('[report] Fatal error:', err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    },
  );
}
