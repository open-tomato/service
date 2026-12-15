// Public exports for @open-tomato/service

export { createDependency } from './dependency.js';
export type { CreateDependencyOpts, CreateTypedDependencyOpts } from './dependency.js';
export type { Dependency, DependencyStatus, TypedDependency, InferInstance, DepsMap } from './types.js';

export { createHttpClient } from './http-client.js';
export { CircuitBreaker, CircuitOpenError } from './circuit-breaker.js';
export type { CircuitState } from './circuit-breaker.js';
export { withRetry } from './retry.js';
export type { TypedClient, ClientsMap, HttpClientOpts, RetryConfig, CircuitBreakerConfig } from './types.js';

export { createRuntime } from './runtime.js';
export type { DependencyRecord, Runtime, RuntimeHealthOptions, RuntimeOptions, RuntimeState, StopResult } from './runtime.js';

export {
  controlStatus,
  listDependencies,
  pauseDependency,
  resetClient,
  restartDependency,
  resumeDependency,
  verifyControlToken,
} from './control.js';
export type {
  ClientControlStatus,
  ControlActionBody,
  ControlResult,
  ControlStatusBody,
  ControlStatusOptions,
  ControlTarget,
  DependencyControlStatus,
} from './control.js';

export {
  AppError,
  BadRequestError,
  ConflictError,
  ForbiddenError,
  InternalError,
  NotFoundError,
  UnauthorizedError,
  ValidationError,
} from './errors.js';
export type { ErrorBody, FieldError } from './errors.js';
export { isEscalated } from './escalation.js';
export { toErrorResponse, zodToValidationError } from './error-response.js';
export type { ErrorFormatter, ErrorResponse } from './error-response.js';
export { reportError } from './report-error.js';
export type { ErrorContext, ErrorsConfig, ReportOutcome } from './report-error.js';
export { isErrorBody, parseApiError } from './error-client.js';
export type { ApiError } from './error-client.js';

export { BaseServiceConfigSchema, ControlConfigSchema, ErrorsConfigSchema } from './schema.js';
export type { BaseServiceConfig, ControlConfig, ResolvedBaseServiceConfig } from './schema.js';

export { pickPort, PORT_FALLBACK_RANGE, PortInUseError } from './ports.js';
export type { PickedPort, PickPortOptions, PortRange } from './ports.js';

export { logStarted, STARTED_MESSAGE } from './banner.js';
export type { BannerFeatureValue, StartupBanner } from './banner.js';

export { resolveIdentity } from './identity.js';
export type {
  IdentityConfig,
  IdentityDetector,
  IdentityFields,
  ResolveIdentityOptions,
  ServiceIdentity,
} from './identity.js';

export { aggregateHealth, HEALTH_HTTP_STATUS } from './health.js';
export type { AggregateHealthOptions, HealthEntry, HealthReport, HealthStatus } from './health.js';
export { createHealthCheck } from './health-check.js';
export type { HealthCheck, HealthCheckEntry, HealthCheckKind, HealthCheckOptions } from './health-check.js';

export {
  createConsoleLogger,
  DOMAIN_FIELD,
  ENTRY_AT_FIELD,
  inDomain,
  isTraceId,
  SCOPE_FIELD,
  scoped,
  STEP_FIELD,
  TRACE_ID_FIELD,
  TRACE_ID_PATTERN,
} from './logger.js';
export type { ConsoleLoggerOptions, LogBreadcrumb, Logger, LogLevel, LogSink } from './logger.js';

export {
  applyFilter,
  applyToMessage,
  compileFilter,
  explainFilter,
  REDACTED,
  stackFilters,
  withFilter,
} from './log-filter.js';
export type { CompiledFilter, FilterAction, FilterRule, LogFilter } from './log-filter.js';

export {
  CREDENTIAL_HEADERS,
  DEFAULT_REQUEST_HEADER_ALLOW,
  RequestLogConfigSchema,
  requestHeaderFilter,
} from './request-log.js';
export type { RequestLogConfig } from './request-log.js';
export type { ServicePlugin } from './types.js';
