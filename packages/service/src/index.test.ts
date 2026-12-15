import type { HealthCheck, HealthCheckEntry, HealthCheckKind, HealthCheckOptions } from './health-check.js';
import type { HealthEntry } from './health.js';
import type {
  IdentityConfig,
  IdentityDetector,
  IdentityFields,
  ResolveIdentityOptions,
  ServiceIdentity,
} from './identity.js';
import type { CircuitState } from './index.js';
import type { CompiledFilter, FilterAction, FilterRule, LogFilter } from './log-filter.js';
import type { ErrorContext, ErrorsConfig, ReportOutcome } from './report-error.js';
import type { RequestLogConfig } from './request-log.js';
import type { RuntimeHealthOptions } from './runtime.js';

import { describe, expect, expectTypeOf, it } from 'vitest';

import { logStarted, STARTED_MESSAGE } from './banner.js';
import { CircuitBreaker } from './circuit-breaker.js';
import * as control from './control.js';
import * as errorClient from './error-client.js';
import * as errorResponse from './error-response.js';
import * as errors from './errors.js';
import { isEscalated } from './escalation.js';
import { createHealthCheck } from './health-check.js';
import { aggregateHealth, HEALTH_HTTP_STATUS } from './health.js';
import { resolveIdentity } from './identity.js';
import {
  applyFilter,
  applyToMessage,
  compileFilter,
  explainFilter,
  REDACTED,
  stackFilters,
  withFilter,
} from './log-filter.js';
import { DOMAIN_FIELD, ENTRY_AT_FIELD, inDomain, isTraceId, SCOPE_FIELD, scoped, STEP_FIELD, TRACE_ID_FIELD, TRACE_ID_PATTERN } from './logger.js';
import { pickPort, PORT_FALLBACK_RANGE, PortInUseError } from './ports.js';
import { reportError } from './report-error.js';
import {
  CREDENTIAL_HEADERS,
  DEFAULT_REQUEST_HEADER_ALLOW,
  requestHeaderFilter,
  RequestLogConfigSchema,
} from './request-log.js';
import { withRetry } from './retry.js';
import { createRuntime } from './runtime.js';
import { BaseServiceConfigSchema, ControlConfigSchema, ErrorsConfigSchema } from './schema.js';

import * as core from './index.js';

describe('public exports', () => {
  it('exports withRetry', () => {
    expect(core.withRetry).toBe(withRetry);
  });

  it('exports CircuitBreaker', () => {
    expect(core.CircuitBreaker).toBe(CircuitBreaker);
  });

  it('exports aggregateHealth and HEALTH_HTTP_STATUS', () => {
    expect(core.aggregateHealth).toBe(aggregateHealth);
    expect(core.HEALTH_HTTP_STATUS).toBe(HEALTH_HTTP_STATUS);
  });

  it('exports createHealthCheck and its types', () => {
    expect(core.createHealthCheck).toBe(createHealthCheck);
    expectTypeOf<core.HealthCheck>().toEqualTypeOf<HealthCheck>();
    expectTypeOf<core.HealthCheckEntry>().toEqualTypeOf<HealthCheckEntry>();
    expectTypeOf<core.HealthCheckKind>().toEqualTypeOf<HealthCheckKind>();
    expectTypeOf<core.HealthCheckOptions>().toEqualTypeOf<HealthCheckOptions>();
    expectTypeOf<core.HealthEntry>().toEqualTypeOf<HealthEntry>();
  });

  it('exports createRuntime and its health options type', () => {
    expect(core.createRuntime).toBe(createRuntime);
    expectTypeOf<core.RuntimeHealthOptions>().toEqualTypeOf<RuntimeHealthOptions>();
  });

  it('exports the control operations', () => {
    expect(core.controlStatus).toBe(control.controlStatus);
    expect(core.listDependencies).toBe(control.listDependencies);
    expect(core.pauseDependency).toBe(control.pauseDependency);
    expect(core.resumeDependency).toBe(control.resumeDependency);
    expect(core.restartDependency).toBe(control.restartDependency);
    expect(core.resetClient).toBe(control.resetClient);
    expect(core.verifyControlToken).toBe(control.verifyControlToken);
  });

  it('exports the base config schema and the control config schema', () => {
    expect(core.BaseServiceConfigSchema).toBe(BaseServiceConfigSchema);
    expect(core.ControlConfigSchema).toBe(ControlConfigSchema);
  });

  it('exports the errors config schema', () => {
    expect(core.ErrorsConfigSchema).toBe(ErrorsConfigSchema);
  });

  it('exports the error classes, the default formatter and the client helpers', () => {
    const coreExports: Record<string, unknown> = core;
    const classes = Object.entries(errors);
    for (const [name, value] of classes) {
      expect(coreExports[name]).toBe(value);
    }
    expect(classes).toHaveLength(8);
    expect(core.toErrorResponse).toBe(errorResponse.toErrorResponse);
    expect(core.zodToValidationError).toBe(errorResponse.zodToValidationError);
    expect(core.isErrorBody).toBe(errorClient.isErrorBody);
    expect(core.parseApiError).toBe(errorClient.parseApiError);
  });

  it('exports isEscalated', () => {
    expect(core.isEscalated).toBe(isEscalated);
  });

  it('exports reportError', () => {
    expect(core.reportError).toBe(reportError);
  });

  it('exports the error reporting types', () => {
    expectTypeOf<core.ErrorsConfig>().toEqualTypeOf<ErrorsConfig>();
    expectTypeOf<core.ErrorContext>().toEqualTypeOf<ErrorContext>();
    expectTypeOf<core.ReportOutcome>().toEqualTypeOf<ReportOutcome>();
  });

  it('exports the port rule and its error', () => {
    expect(core.pickPort).toBe(pickPort);
    expect(core.PORT_FALLBACK_RANGE).toBe(PORT_FALLBACK_RANGE);
    expect(core.PortInUseError).toBe(PortInUseError);
  });

  it('exports the startup banner', () => {
    expect(core.logStarted).toBe(logStarted);
    expect(core.STARTED_MESSAGE).toBe(STARTED_MESSAGE);
  });

  it('exports resolveIdentity', () => {
    expect(core.resolveIdentity).toBe(resolveIdentity);
  });

  it('exports the identity types', () => {
    expectTypeOf<core.ServiceIdentity>().toEqualTypeOf<ServiceIdentity>();
    expectTypeOf<core.IdentityFields>().toEqualTypeOf<IdentityFields>();
    expectTypeOf<core.IdentityConfig>().toEqualTypeOf<IdentityConfig>();
    expectTypeOf<core.IdentityDetector>().toEqualTypeOf<IdentityDetector>();
    expectTypeOf<core.ResolveIdentityOptions>().toEqualTypeOf<ResolveIdentityOptions>();
  });

  it('exports the log breadcrumbs', () => {
    expect(core.scoped).toBe(scoped);
    expect(core.SCOPE_FIELD).toBe(SCOPE_FIELD);
    expect(core.TRACE_ID_FIELD).toBe(TRACE_ID_FIELD);
    expect(core.inDomain).toBe(inDomain);
    expect(core.DOMAIN_FIELD).toBe(DOMAIN_FIELD);
    expect(core.STEP_FIELD).toBe(STEP_FIELD);
    expect(core.ENTRY_AT_FIELD).toBe(ENTRY_AT_FIELD);
    expect(core.TRACE_ID_PATTERN).toBe(TRACE_ID_PATTERN);
    expect(core.isTraceId).toBe(isTraceId);
  });

  it('exports the log filter engine', () => {
    expect(core.compileFilter).toBe(compileFilter);
    expect(core.stackFilters).toBe(stackFilters);
    expect(core.applyFilter).toBe(applyFilter);
    expect(core.applyToMessage).toBe(applyToMessage);
    expect(core.REDACTED).toBe(REDACTED);
    expect(core.withFilter).toBe(withFilter);
    expect(core.explainFilter).toBe(explainFilter);
  });

  it('exports the log filter types', () => {
    expectTypeOf<core.FilterAction>().toEqualTypeOf<FilterAction>();
    expectTypeOf<core.FilterRule>().toEqualTypeOf<FilterRule>();
    expectTypeOf<core.LogFilter>().toEqualTypeOf<LogFilter>();
    expectTypeOf<core.CompiledFilter>().toEqualTypeOf<CompiledFilter>();
  });

  it('exports the request log config and header filter', () => {
    expect(core.RequestLogConfigSchema).toBe(RequestLogConfigSchema);
    expect(core.requestHeaderFilter).toBe(requestHeaderFilter);
    expect(core.DEFAULT_REQUEST_HEADER_ALLOW).toBe(DEFAULT_REQUEST_HEADER_ALLOW);
    expect(core.CREDENTIAL_HEADERS).toBe(CREDENTIAL_HEADERS);
  });

  it('exports the RequestLogConfig type', () => {
    expectTypeOf<core.RequestLogConfig>().toEqualTypeOf<RequestLogConfig>();
  });

  it('exports the CircuitState type', () => {
    expectTypeOf<CircuitState>().toEqualTypeOf<'closed' | 'open' | 'half-open'>();
  });
});
