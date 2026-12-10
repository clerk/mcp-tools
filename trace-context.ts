import type { AsyncLocalStorage } from 'node:async_hooks';
import { suppressTracing } from '@opentelemetry/core';

/**
 * Trace correlation for the current MCP request. These values are not authorization or identity.
 */
export type McpTraceContext = Readonly<{ traceId: string; traceparent: string }>;

type TraceFields = { traceId: string; traceIdSource: 'caller' | 'generated' };
export type SelectedTrace = {
  context: McpTraceContext;
  source: TraceFields['traceIdSource'];
  fromActiveSpan: boolean;
};

type TraceLifetime = { active: boolean };
type TraceScope =
  | { trace: SelectedTrace; lifetime: TraceLifetime }
  | { httpTraceparent: string | undefined };

let storage: AsyncLocalStorage<TraceScope | undefined> | undefined;
let preparation: Promise<void> | true | undefined;
let telemetry: typeof import('@opentelemetry/api') | undefined;
let telemetryReady: Promise<unknown> | undefined;

export function loadOpenTelemetry() {
  return (telemetryReady ??= readOpenTelemetry());
}

async function readOpenTelemetry() {
  try {
    telemetry = await import('@opentelemetry/api');
  } catch {
    // The application need not install the optional peer.
  }
}

/**
 * Starts trace setup once. Returns its pending promise, or nothing if dispatch can proceed synchronously.
 */
export function prepareMcpTraceContext(): Promise<void> | undefined {
  if (preparation === true) return undefined;
  if (preparation) return preparation;
  const pending = Promise.all([loadOpenTelemetry(), loadStorage()]).then(() => {
    preparation = true;
  });
  preparation = pending;
  return pending;
}

async function loadStorage() {
  try {
    // Next.js Edge provides AsyncLocalStorage globally. Workers exposes it with nodejs_als or nodejs_compat.
    const builtin = (globalThis as { AsyncLocalStorage?: typeof AsyncLocalStorage })
      .AsyncLocalStorage;
    const Storage = builtin ?? (await import('node:async_hooks')).AsyncLocalStorage;
    storage = new Storage<TraceScope | undefined>();
  } catch {
    // Runtimes without async context can still report trace IDs; never use a shared mutable context as a fallback.
  }
}

/**
 * Reads the current instrumented MCP request's trace ID and W3C traceparent, even without activity reporting.
 * @returns The frozen trace context, or `undefined` outside an instrumented request or without async context support.
 */
export function getMcpTraceContext(): McpTraceContext | undefined {
  return currentMcpTrace()?.context;
}

function currentMcpTrace(): SelectedTrace | undefined {
  const scope = storage?.getStore();
  return scope && 'trace' in scope && scope.lifetime.active ? scope.trace : undefined;
}

/**
 * Returns HTTP propagation options for a direct Clerk call, if there's an active MCP request.
 * Leave injection to the application's propagator when the MCP trace came from its active span.
 * Traced requests inspect redirects rather than following them automatically across origins.
 * @returns The Clerk request options, or `undefined` outside an active MCP trace.
 */
function clerkRequestTraceOptions():
  | { headers?: { traceparent: string }; redirect: 'manual' }
  | undefined {
  const trace = currentMcpTrace();
  return (
    trace && {
      redirect: 'manual',
      ...(!trace.fromActiveSpan && { headers: { traceparent: trace.context.traceparent } }),
    }
  );
}

/**
 * Runs a direct Clerk fetch with one propagation owner: OpenTelemetry for app spans, or the SDK otherwise.
 * @param run - The Clerk fetch, including any same-origin redirect hops.
 * @param propagate - False for shared requests that do not belong to the current trace.
 * @returns The fetch result.
 */
export function withClerkRequestTrace<T>(
  run: (options: ReturnType<typeof clerkRequestTraceOptions>) => T,
  propagate = true,
): T {
  const options = propagate ? clerkRequestTraceOptions() : undefined;
  if (!options?.headers || !telemetry) return run(options);
  return telemetry.context.with(suppressTracing(telemetry.context.active()), () => run(options));
}

/**
 * Carries the adapter's HTTP header to dispatch without exposing an MCP context before a message exists.
 * @param header - HTTP traceparent from the adapter
 * @param run - The adapter's handler, which calls the supplied cleanup when its response ends
 * @returns The handler's result
 */
export async function withHttpTraceparent<T>(
  header: string | null | undefined,
  run: (end?: () => void) => T,
): Promise<Awaited<T>> {
  if (!header && !storage?.getStore()) return await run();
  await prepareMcpTraceContext();
  if (!storage) return await run();
  const scope = { httpTraceparent: header ?? undefined };
  const end = () => {
    scope.httpTraceparent = undefined;
  };
  try {
    return await storage.run(scope, run, header ? end : undefined);
  } catch (error) {
    end();
    throw error;
  }
}

/**
 * Reads the adapter header only during its dispatch, when the transport didn't supply one.
 * @returns The request's header, or `undefined` outside the adapter
 */
export function currentHttpTraceparent(): string | undefined {
  const scope = storage?.getStore();
  return scope && 'httpTraceparent' in scope ? scope.httpTraceparent : undefined;
}

export function runWithMcpTrace<T>(
  trace: SelectedTrace | undefined,
  lifetime: TraceLifetime | undefined,
  run: () => T,
): T {
  return storage ? storage.run(trace && lifetime && { trace, lifetime }, run) : run();
}

const nonzeroTraceId = /^(?!0{32})[0-9a-f]{32}$/;
const nonzeroSpanId = /^(?!0{16})[0-9a-f]{16}$/;

function version00(traceId: string, spanId: string, flags: number) {
  return `00-${traceId}-${spanId}-${(flags & 1).toString(16).padStart(2, '0')}`;
}

// W3C Trace Context §§3.2.2 and 3.2.4: v00 is fixed width; for later versions, use only the known fields.
function fromTraceparent(value: unknown, fromActiveSpan = false): SelectedTrace | undefined {
  if (typeof value !== 'string' || value.length < 55) return undefined;
  const parts = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/.exec(
    value.slice(0, 55),
  );
  if (!parts) return undefined;
  const [, version, traceId = '', parentId = '', flags = ''] = parts;
  if (
    version === 'ff' ||
    (value.length > 55 && (version === '00' || value[55] !== '-')) ||
    !nonzeroTraceId.test(traceId) ||
    !nonzeroSpanId.test(parentId)
  )
    return undefined;
  const traceparent = version === '00' ? value : version00(traceId, parentId, parseInt(flags, 16));
  return { context: Object.freeze({ traceId, traceparent }), source: 'caller', fromActiveSpan };
}

function activeTrace(): SelectedTrace | undefined {
  try {
    const span = telemetry?.trace.getActiveSpan()?.spanContext();
    if (
      span &&
      Number.isInteger(span.traceFlags) &&
      span.traceFlags >= 0 &&
      span.traceFlags <= 0xff
    ) {
      return fromTraceparent(
        version00(span.traceId.toLowerCase(), span.spanId.toLowerCase(), span.traceFlags),
        true,
      );
    }
  } catch {
    // A broken telemetry provider must not break MCP requests.
  }
  return undefined;
}

function randomId(length: number): string {
  const bytes = new Uint8Array(length);
  do {
    crypto.getRandomValues(bytes);
  } while (bytes.every((byte) => byte === 0));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function generateTrace(): SelectedTrace {
  const traceId = randomId(16);
  const traceparent = version00(traceId, randomId(8), 0);
  return {
    context: Object.freeze({ traceId, traceparent }),
    source: 'generated',
    fromActiveSpan: false,
  };
}

export function selectMcpTrace(metaTraceparent: unknown, httpTraceparent: unknown): SelectedTrace {
  return (
    activeTrace() ??
    fromTraceparent(metaTraceparent) ??
    // HTTP adapters may coalesce repeated headers into a comma-separated value.
    fromTraceparent(
      typeof httpTraceparent === 'string' && !httpTraceparent.includes(',')
        ? httpTraceparent
        : undefined,
    ) ??
    generateTrace()
  );
}

export function traceFields(trace: SelectedTrace): TraceFields {
  return { traceId: trace.context.traceId, traceIdSource: trace.source };
}
