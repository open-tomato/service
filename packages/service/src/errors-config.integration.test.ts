import { describe, expect, it, vi } from 'vitest';

import { isEscalated } from './escalation.js';
import { createConsoleLogger } from './logger.js';
import { reportError } from './report-error.js';
import { BaseServiceConfigSchema } from './schema.js';

describe('errors config through reportError', () => {
  it('escalates a parsed throwOnError config, logs one line and calls onError once', () => {
    const lines: unknown[][] = [];
    const record = (...d: unknown[]): void => void lines.push(d);
    const sink = { debug: record, info: record, warn: record, error: record };
    const onError = vi.fn();
    const config = BaseServiceConfigSchema.parse({
      serviceId: 'notes',
      errors: { onError, throwOnError: true },
    });
    const thrown = new TypeError('boom');

    const outcome = reportError(thrown, {
      logger: createConsoleLogger('notes', { sink }),
      errors: config.errors,
      context: { transport: 'mcp', entry: { tool: 'notes.search' } },
    });

    expect(outcome.kind).toBe('escalated');
    if (outcome.kind !== 'escalated') return;
    expect(outcome.error).toBe(thrown);
    expect(isEscalated(thrown)).toBe(true);
    expect(lines).toHaveLength(1);
    expect(lines[0]![0]).toBe('escalating as configured');
    expect(onError).toHaveBeenCalledTimes(1);
    const ctx = onError.mock.calls[0]![1] as { status: number; entry: { tool?: string } };
    expect(ctx.status).toBe(500);
    expect(ctx.entry.tool).toBe('notes.search');
  });
});
