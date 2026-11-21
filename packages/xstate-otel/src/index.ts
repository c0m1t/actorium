export { XStateTracing, createXStateTracing } from './otel/xstate-tracing.js';
export { getTelemetryNames, DEFAULT_TELEMETRY_NAMESPACE } from './otel/attributes.js';
export type { TelemetryNames } from './otel/attributes.js';

export type {
  CommandEvent,
  CreateXStateTracingOptions,
  ErrorDetails,
  FromPromiseOptions,
  OperationAttributesArgs,
  OperationOutcome,
  OperationResult,
  OperationTrace,
  PromiseActorArgs,
  SendCommandOptions,
  ShouldTraceArgs,
  TelemetryDiagnostic,
  TimerPolicy,
  TimerPolicyArgs,
  WorkAttributesArgs,
  XStateTracingOptions,
} from './types.js';
