/**
 * Clerk-hosted MCP events, the `io.modelcontextprotocol/events` extension: `clerkEvents` answers `events/list`,
 * `events/subscribe`, `events/unsubscribe`, and `events/poll` for an MCP server, and publishes events to Clerk, which
 * stores them, delivers them to webhook subscribers with retries, and serves them to pollers.
 *
 * @module
 */
import { z } from 'zod/v4';

import { type BackendApiClient, createBackendApiClient, safeErrorName } from './backend-api';
import type { InstrumentableMcpServer } from './instrument-server';
import type { AuthInfo } from './mcp-types';
import { type ClerkAuthInfo, isClerkAuthInfo } from './server';

/**
 * The extension identifier `clerkEvents` advertises in the server's capabilities.
 */
export const MCP_EVENTS_EXTENSION = 'io.modelcontextprotocol/events';

/**
 * How a client can receive an event type: by polling with `events/poll`, or by webhook with `events/subscribe`.
 */
export type McpEventDeliveryMode = 'poll' | 'webhook';

/**
 * A value a subscription argument can hold.
 */
export type McpEventScalar = string | number | boolean;

/**
 * One allowed value of a field in an `McpEventFilter`: a value the field must equal, or a test it must pass.
 */
export type McpEventMatcher =
  | string
  | number
  | boolean
  | null
  | { readonly prefix: string }
  | {
      readonly numeric:
        | readonly [McpEventNumericOp, number]
        | readonly [McpEventNumericOp, number, McpEventNumericOp, number];
    }
  | { readonly exists: boolean }
  | { readonly 'anything-but': McpEventScalar | null | readonly (McpEventScalar | null)[] };

/**
 * A comparison in a `numeric` matcher.
 */
export type McpEventNumericOp = '<' | '<=' | '=' | '>=' | '>';

/**
 * Exact values an event's `data` must have. Each key names a field and gives one value or a list of values, and a
 * nested object reaches into a nested field. A field matches when its value, or any element of an array, equals one of
 * them, and every field must match. A field set to `undefined` or `[]` has no value to match, so its pattern matches
 * nothing and is left out.
 */
export type McpEventEquals = {
  readonly [field: string]: McpEventScalar | readonly McpEventScalar[] | McpEventEquals | undefined;
};

/**
 * Which published events a user receives, usually by their own ID, such as `{ ownerId: userId }`. List up to 4 patterns
 * to accept events matching any of them. Clerk indexes subscriptions by these values.
 */
export type McpEventMatch = McpEventEquals | readonly McpEventEquals[];

/**
 * Narrows a `match` with any matcher, against each event's `data`. Each key names a field, and a nested object reaches
 * into a nested field. A field matches when its value, or any element of an array, satisfies one of the listed
 * matchers, and every field must match. A top-level `$or` lists alternative patterns, each combined with the fields
 * beside it. Leave a field out rather than setting it to `undefined`, which is refused.
 */
export type McpEventFilter = {
  readonly [field: string]:
    | readonly McpEventMatcher[]
    | McpEventFilter
    | readonly McpEventFilter[]
    | undefined;
};

/**
 * Reshapes each matched event's `data` before delivery. Matching uses the original `data`.
 */
export type McpEventTransform = {
  /**
   * The language of `expression` and its major version: `jmespath@1` is JMESPath Community Edition 1.x.
   */
  syntax: 'jmespath@1';
  /**
   * Builds the delivered `data` from the event's `data`, such as `{ id: messageId, subject: subject }`. It must produce
   * an object: an event it does not shape into one is not delivered. At most 1,024 characters.
   */
  expression: string;
};

/**
 * An event type `listEvents` offers to one user.
 */
export type McpEventType = {
  /**
   * The event type name, matching the `name` the events are published with. 1 to 128 letters, digits, and `_.:/-`.
   */
  name: string;
  /**
   * What the event means, shown to clients in `events/list`.
   */
  description?: string | undefined;
  /**
   * Which of the published events of this type this user receives, by exact values. Fields in one object are ANDed,
   * objects in a list are ORed. It stays on the server: clients never see or send it. A field with an empty list of
   * values leaves the type out of this user's list.
   */
  match: McpEventMatch;
  /**
   * Narrows `match` with any matcher, such as `{ priority: [{ numeric: ['>', 2] }] }`. Together with `match`, at most 4
   * combinations of its patterns and `$or` branches. It stays on the server.
   */
  filter?: McpEventFilter | undefined;
  /**
   * Reshapes each matched event before it is delivered. It stays on the server.
   */
  transform?: McpEventTransform | undefined;
  /**
   * What the client can narrow the subscription by, as a Zod object shape of strings, numbers, booleans, and enums.
   * Each argument the client gives adds an equality on the field of the same name in the event's `data`. Clients see
   * it as the event type's `inputSchema`. No arguments by default.
   */
  arguments?: Record<string, z.ZodType<McpEventScalar | undefined>> | undefined;
  /**
   * A JSON Schema of the event's `data`, shown to clients in `events/list`.
   */
  payloadSchema?: Record<string, unknown> | undefined;
  /**
   * The delivery modes clients can use. Defaults to both.
   */
  delivery?: readonly McpEventDeliveryMode[] | undefined;
};

/**
 * Options for `clerkEvents`.
 */
export type ClerkEventsOptions = {
  /**
   * Returns the event types this user may subscribe to, each with the match and filter that decide which events they receive.
   * Called for `events/list`, `events/subscribe`, and `events/poll`, and again on each refresh, so a lost permission
   * takes effect within a subscription's lifetime.
   */
  listEvents: (request: {
    authInfo: ClerkAuthInfo;
  }) => readonly McpEventType[] | Promise<readonly McpEventType[]>;
  /**
   * How long to reuse a `listEvents` result for the same access token, in milliseconds. Defaults to 60 seconds; 0
   * calls it for every request.
   */
  listCacheMs?: number | undefined;
  /**
   * The secret key of the Clerk instance. Defaults to the `CLERK_SECRET_KEY` environment variable.
   */
  secretKey?: string | undefined;
  /**
   * The origin of the Clerk Backend API. Defaults to the `CLERK_API_URL` environment variable, then
   * `https://api.clerk.com`.
   */
  apiUrl?: string | undefined;
  /**
   * Used for requests to Clerk. Defaults to the global `fetch`.
   */
  fetch?: typeof fetch | undefined;
};

/**
 * An event to publish.
 */
export type PublishedMcpEvent = {
  /**
   * The event type name.
   */
  name: string;
  /**
   * Your stable ID for the event, such as the upstream's. Publishing an ID again for the same name within a day is
   * ignored, so a failed publish can be retried.
   */
  id: string;
  /**
   * The payload that subscription filters match against and subscribers receive. At most 256 KiB as JSON.
   */
  data: unknown;
  /**
   * When the event happened. Defaults to when Clerk receives it.
   */
  occurredAt?: Date | number | undefined;
};

/**
 * What Clerk did with a publish.
 */
export type McpEventPublication = {
  /** Events stored and queued for matching. */
  accepted: number;
  /** Events ignored because their ID was already published. */
  duplicates: number;
};

/**
 * What `clerkEvents` returns.
 */
export type ClerkEvents = {
  /**
   * Answers the `events/*` methods on this MCP server and advertises the extension, for clients that Clerk
   * authenticated through `clerkInstrumentHandler` or `mcpAuth`. Call it where the server is created, before it
   * connects. It returns the same server, and a second call on it does nothing.
   */
  mount<Server extends InstrumentableMcpServer>(server: Server): Server;
  /**
   * Publishes up to 100 events. Publish every event as it happens, whether or not anyone subscribes: Clerk matches it
   * against each subscription's filter. It retries when Clerk is briefly unavailable and throws
   * `McpEventPublishError` when Clerk rejects the events or stays unavailable.
   */
  publish(events: PublishedMcpEvent | readonly PublishedMcpEvent[]): Promise<McpEventPublication>;
};

/**
 * Thrown by `publish` when Clerk rejects the events or cannot be reached.
 */
export class McpEventPublishError extends Error {
  /**
   * @param status - The HTTP status of Clerk's last response, or `undefined` when none arrived
   * @param code - The code of Clerk's first error, such as `form_param_invalid`
   * @param detail - Clerk's description of the first error
   */
  constructor(
    readonly status: number | undefined,
    readonly code: string | undefined,
    detail: string | undefined,
  ) {
    super(
      status === undefined
        ? 'Clerk could not be reached to publish the events'
        : `Clerk rejected the events with status ${status}${detail ? `: ${detail}` : ''}`,
    );
    this.name = 'McpEventPublishError';
  }
}

const EVENT_NAME_PATTERN = /^[A-Za-z0-9_.:/-]{1,128}$/;
const EVENT_ID_PATTERN = /^[A-Za-z0-9_.:~-]{1,128}$/;
const CLIENT_ID_PATTERN = /^[A-Za-z0-9_.:~-]{1,128}$/;
const MAX_EVENTS_PER_PUBLISH = 100;
const PUBLISH_ATTEMPTS = 3;
const MAX_RETRY_DELAY_MS = 5_000;
const DEFAULT_LIST_CACHE_MS = 60_000;
const MAX_CACHED_LISTS = 1_000;
const DELIVERY_MODES: readonly McpEventDeliveryMode[] = ['poll', 'webhook'];

const ErrorCode = {
  InvalidParams: -32602,
  InternalError: -32603,
  NotFound: -32023,
  Forbidden: -32024,
  ResourceExhausted: -32025,
  Unsupported: -32026,
  CallbackEndpointError: -32027,
} as const;

class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: Record<string, unknown>,
  ) {
    super(message);
  }
}

type EventType = {
  name: string;
  match: McpEventMatch;
  filter: McpEventFilter | undefined;
  transform: McpEventTransform | undefined;
  delivery: readonly McpEventDeliveryMode[];
  schema: z.ZodObject;
  listed: Record<string, unknown>;
};

type JsonRpcMessage = {
  id?: unknown;
  method?: unknown;
  params?: unknown;
  result?: unknown;
  error?: unknown;
};

type InterceptableTransport = {
  onmessage?: (this: unknown, message: unknown, extra?: { authInfo?: unknown }) => unknown;
  send: (this: unknown, message: unknown, ...rest: unknown[]) => Promise<unknown>;
};

type BackendError = { code?: unknown; long_message?: unknown; meta?: Record<string, unknown> };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const envVar = (name: string): string | undefined =>
  (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.[name] ||
  undefined;

const isScalar = (value: unknown): value is McpEventScalar =>
  typeof value === 'string' ||
  typeof value === 'boolean' ||
  (typeof value === 'number' && Number.isFinite(value));

type EqualsOutcome = 'ok' | 'empty' | 'invalid';

function equalsOutcome(pattern: unknown): EqualsOutcome {
  if (!isRecord(pattern) || Object.keys(pattern).length === 0) return 'invalid';
  let outcome: EqualsOutcome = 'ok';
  for (const value of Object.values(pattern)) {
    const field = fieldOutcome(value);
    if (field === 'invalid') return 'invalid';
    if (field === 'empty') outcome = 'empty';
  }
  return outcome;
}

function fieldOutcome(value: unknown): EqualsOutcome {
  if (value === undefined) return 'empty';
  if (isRecord(value)) return equalsOutcome(value);
  const values = Array.isArray(value) ? value : [value];
  if (values.length === 0) return 'empty';
  return values.every(isScalar) ? 'ok' : 'invalid';
}

const holdsUndefined = (value: unknown): boolean =>
  value === undefined ||
  (Array.isArray(value)
    ? value.some(holdsUndefined)
    : isRecord(value) && Object.values(value).some(holdsUndefined));

function eventTypes(listed: unknown): Map<string, EventType> {
  if (!Array.isArray(listed)) {
    throw new Error('Clerk error: clerkEvents listEvents must return an array of event types');
  }
  const types = new Map<string, EventType>();
  const seen = new Set<string>();
  for (const definition of listed as unknown[]) {
    if (!isRecord(definition)) {
      throw new Error(
        'Clerk error: clerkEvents listEvents returned an event type that is not an object',
      );
    }
    const { name, description, match, filter, transform, payloadSchema } =
      definition as McpEventType;
    const { delivery = DELIVERY_MODES, arguments: shape = {} } = definition as McpEventType;
    const label = JSON.stringify(name);
    if (typeof name !== 'string' || !EVENT_NAME_PATTERN.test(name)) {
      throw new Error(
        `Clerk error: clerkEvents listEvents returned the name ${label}, which must be 1 to 128 letters, digits, and _.:/-`,
      );
    }
    if (seen.has(name)) {
      throw new Error(`Clerk error: clerkEvents listEvents returned ${label} more than once`);
    }
    seen.add(name);
    const patterns: unknown[] = Array.isArray(match) ? match : [match];
    const outcomes = patterns.map(equalsOutcome);
    if (patterns.length === 0 || outcomes.includes('invalid')) {
      throw new Error(
        `Clerk error: clerkEvents listEvents event ${label} needs a match of exact values, such as { ownerId: userId }`,
      );
    }
    if (filter !== undefined && (!isRecord(filter) || holdsUndefined(filter))) {
      throw new Error(
        `Clerk error: clerkEvents listEvents event ${label} filter must be an object with no undefined fields`,
      );
    }
    if (
      transform !== undefined &&
      (!isRecord(transform) ||
        transform.syntax !== 'jmespath@1' ||
        typeof transform.expression !== 'string' ||
        transform.expression.length === 0)
    ) {
      throw new Error(
        `Clerk error: clerkEvents listEvents event ${label} transform must be { syntax: 'jmespath@1', expression }`,
      );
    }
    if (
      !Array.isArray(delivery) ||
      delivery.length === 0 ||
      delivery.some((mode) => !DELIVERY_MODES.includes(mode))
    ) {
      throw new Error(
        `Clerk error: clerkEvents listEvents event ${label} delivery must list 'poll', 'webhook', or both`,
      );
    }
    if (!isRecord(shape) || Object.values(shape).some((schema) => !(schema instanceof z.ZodType))) {
      throw new Error(
        `Clerk error: clerkEvents listEvents event ${label} arguments must be an object of Zod schemas`,
      );
    }
    const kept = patterns.filter((_, index) => outcomes[index] === 'ok') as McpEventEquals[];
    if (kept.length === 0) continue;
    const schema = z.object(shape as Record<string, z.ZodType>).strict();
    const { $schema: _dialect, ...inputSchema } = z.toJSONSchema(schema, { io: 'input' });
    types.set(name, {
      name,
      match: Array.isArray(match) ? kept : kept[0]!,
      filter,
      transform,
      delivery,
      schema,
      listed: {
        name,
        ...(description !== undefined && { description }),
        delivery: [...delivery],
        inputSchema,
        ...(payloadSchema !== undefined && { payloadSchema }),
      },
    });
  }
  return types;
}

const scalarArguments = (value: unknown): Record<string, McpEventScalar> | undefined =>
  isRecord(value) &&
  Object.values(value).every((item) => ['string', 'number', 'boolean'].includes(typeof item))
    ? (value as Record<string, McpEventScalar>)
    : undefined;

/**
 * Sets up Clerk-hosted MCP events. `listEvents` decides, for each user, which event types they may subscribe to and
 * which events of each they receive. Mount the result on each MCP server with `mount`, and publish every event with
 * `publish` from anywhere that has the secret key: Clerk matches each against the subscriptions' filters.
 * @example
 * ```ts
 * const events = clerkEvents({
 *   listEvents: ({ authInfo }) => [
 *     {
 *       name: 'email.received',
 *       description: 'A new email arrived in your mailbox',
 *       match: { ownerId: authInfo.extra.userId },
 *       arguments: { mailbox: z.enum(['inbox', 'archive']) },
 *     },
 *   ],
 * });
 *
 * const mcp = createMcpHandler(() => events.mount(new McpServer({ name: 'acme-mcp', version: '1.0.0' })));
 *
 * await events.publish({ name: 'email.received', id: message.id, data: message });
 * ```
 */
export function clerkEvents(options: ClerkEventsOptions): ClerkEvents {
  if (!isRecord(options)) throw new Error('Clerk error: clerkEvents takes an options object');
  if (typeof options.listEvents !== 'function') {
    throw new Error(
      'Clerk error: clerkEvents requires listEvents, a function returning the event types a user may subscribe to',
    );
  }
  const listEvents = options.listEvents;
  const listCacheMs = options.listCacheMs ?? DEFAULT_LIST_CACHE_MS;
  const lists = new Map<string, { expiresAt: number; types: Promise<Map<string, EventType>> }>();

  function typesFor(authInfo: ClerkAuthInfo): Promise<Map<string, EventType>> {
    const key = `${authInfo.extra.userId}|${authInfo.token}`;
    const now = Date.now();
    const cached = lists.get(key);
    if (cached && cached.expiresAt > now) return cached.types;
    const types = Promise.resolve()
      .then(() => listEvents({ authInfo }))
      .then(eventTypes);
    if (listCacheMs > 0) {
      if (lists.size >= MAX_CACHED_LISTS) lists.clear();
      lists.set(key, { expiresAt: now + listCacheMs, types });
      types.catch(() => lists.delete(key));
    }
    return types;
  }

  let backend: BackendApiClient | undefined;
  const client = () =>
    (backend ??= createBackendApiClient('clerkEvents', {
      secretKey: options.secretKey ?? envVar('CLERK_SECRET_KEY') ?? '',
      apiUrl: options.apiUrl ?? envVar('CLERK_API_URL'),
      fetch: options.fetch,
    }));
  const mounted = new WeakSet<object>();
  const intercepted = new WeakSet<object>();

  async function request(path: string, body: unknown): Promise<Record<string, unknown>> {
    let response: Response;
    try {
      response = await client().post(path, body);
    } catch (error) {
      console.error(`Clerk error: clerkEvents could not reach Clerk (${safeErrorName(error)})`);
      throw new RpcError(ErrorCode.InternalError, 'Internal error');
    }
    const json: unknown = await response.json().catch(() => undefined);
    if (response.ok && isRecord(json)) return json;
    throw backendRpcError(response.status, json);
  }

  function clerkAuthOf(authInfo: unknown): ClerkAuthInfo {
    if (!isClerkAuthInfo(authInfo as AuthInfo | undefined)) {
      throw new RpcError(ErrorCode.Forbidden, 'Forbidden', {
        reason: 'Requires a Clerk-authenticated user',
      });
    }
    return authInfo as ClerkAuthInfo;
  }

  async function prepare(method: string, params: Record<string, unknown>, authInfo: unknown) {
    if (typeof params.name !== 'string') {
      throw new RpcError(ErrorCode.InvalidParams, 'Invalid params: name must be a string');
    }
    const clerkAuth = clerkAuthOf(authInfo);
    const identity = {
      principal: clerkAuth.extra.userId,
      ...(CLIENT_ID_PATTERN.test(clerkAuth.clientId) && { client_id: clerkAuth.clientId }),
    };
    const type = (await typesFor(clerkAuth)).get(params.name);
    if (method === 'events/unsubscribe') {
      const parsed = type?.schema.safeParse(params.arguments ?? {});
      const args = parsed?.success ? parsed.data : scalarArguments(params.arguments ?? {});
      if (!args) throw new RpcError(ErrorCode.InvalidParams, 'Invalid params: arguments');
      return { ...identity, name: params.name, arguments: args };
    }
    if (!type) throw new RpcError(ErrorCode.NotFound, 'Event not found', { kind: 'event' });
    const mode: McpEventDeliveryMode = method === 'events/poll' ? 'poll' : 'webhook';
    if (!type.delivery.includes(mode)) {
      throw new RpcError(ErrorCode.Unsupported, 'Unsupported delivery mode', {
        feature: 'delivery',
        value: mode,
      });
    }
    const parsed = type.schema.safeParse(params.arguments ?? {});
    if (!parsed.success) {
      throw new RpcError(
        ErrorCode.InvalidParams,
        `Invalid params: ${z.prettifyError(parsed.error)}`,
      );
    }
    return {
      ...identity,
      name: type.name,
      arguments: parsed.data as Record<string, McpEventScalar>,
      match: type.match,
      ...(type.filter !== undefined && { filter: type.filter }),
      ...(type.transform !== undefined && { transform: type.transform }),
    };
  }

  async function handle(
    method: string,
    params: Record<string, unknown>,
    authInfo: unknown,
  ): Promise<unknown> {
    if (method === 'events/list') {
      const types = await typesFor(clerkAuthOf(authInfo));
      return { events: [...types.values()].map((type) => type.listed) };
    }
    if (method === 'events/stream') {
      throw new RpcError(ErrorCode.Unsupported, 'Unsupported delivery mode', {
        feature: 'delivery',
        value: 'push',
      });
    }
    const delivery = isRecord(params.delivery) ? params.delivery : {};
    if (method === 'events/subscribe' && delivery.mode !== 'webhook') {
      throw new RpcError(ErrorCode.Unsupported, 'Unsupported delivery mode', {
        feature: 'delivery',
        value: typeof delivery.mode === 'string' ? delivery.mode : null,
      });
    }
    const base = await prepare(method, params, authInfo);

    if (method === 'events/subscribe') {
      const result = await request('/v1/mcp_event_subscriptions', {
        ...base,
        delivery: { url: delivery.url, secret: delivery.secret },
        ...(params.cursor !== undefined && { cursor: params.cursor }),
        ...(params.maxAgeMs !== undefined && { max_age_ms: params.maxAgeMs }),
        ...(params.ttlMs !== undefined && { ttl_ms: params.ttlMs }),
      });
      const status = isRecord(result.delivery_status) ? result.delivery_status : {};
      return {
        resultType: 'complete',
        id: result.id,
        refreshBefore: result.refresh_before,
        cursor: result.cursor,
        truncated: result.truncated,
        deliveryStatus: {
          active: status.active,
          lastDeliveryAt: status.last_delivery_at,
          lastError: status.last_error,
          failedSince: status.failed_since,
        },
      };
    }
    if (method === 'events/unsubscribe') {
      await request('/v1/mcp_event_subscriptions/unsubscribe', {
        principal: base.principal,
        ...('client_id' in base && { client_id: base.client_id }),
        name: base.name,
        arguments: base.arguments,
        delivery: { url: delivery.url },
      });
      return {};
    }
    const result = await request('/v1/mcp_server_events/poll', {
      ...base,
      cursor: params.cursor ?? null,
      ...(params.maxAgeMs !== undefined && { max_age_ms: params.maxAgeMs }),
      ...(params.maxEvents !== undefined && { max_events: params.maxEvents }),
    });
    const events = Array.isArray(result.events) ? (result.events as Record<string, unknown>[]) : [];
    return {
      resultType: 'complete',
      events: events.map((event) => ({
        eventId: event.event_id,
        name: event.name,
        timestamp: event.timestamp,
        data: event.data,
      })),
      cursor: result.cursor,
      truncated: result.truncated,
      hasMore: result.has_more,
      nextPollMs: result.next_poll_ms,
    };
  }

  function intercept(transport: unknown) {
    const target = transport as Partial<InterceptableTransport> | null;
    if (!target || intercepted.has(target)) return;
    const { onmessage, send } = target;
    if (typeof onmessage !== 'function' || typeof send !== 'function') return;
    intercepted.add(target);
    const advertising = new Set<unknown>();

    target.onmessage = function (message, extra) {
      const { id, method, params } = (message ?? {}) as JsonRpcMessage;
      if (typeof method === 'string' && (typeof id === 'string' || typeof id === 'number')) {
        if (method === 'initialize' || method === 'server/discover') advertising.add(id);
        if (HANDLED_METHODS.has(method)) {
          handle(method, isRecord(params) ? params : {}, extra?.authInfo)
            .then(
              (result) => send.call(target, { jsonrpc: '2.0', id, result }),
              (error: unknown) =>
                send.call(target, { jsonrpc: '2.0', id, error: toJsonRpcError(error) }),
            )
            .catch(() => {});
          return;
        }
      }
      return onmessage.call(this, message, extra);
    };

    target.send = function (message, ...rest) {
      const response = (message ?? {}) as JsonRpcMessage;
      if (
        response.method === undefined &&
        advertising.delete(response.id) &&
        isRecord(response.result)
      ) {
        message = withEventsCapability(response, response.result);
      }
      return send.call(this, message, ...rest);
    };
  }

  return {
    mount(server) {
      const connect = (server as { connect?: unknown } | null)?.connect;
      if (typeof connect !== 'function') {
        throw new Error(
          'Clerk error: clerkEvents mount takes an MCP server, such as new McpServer(...)',
        );
      }
      if (mounted.has(server)) return server;
      mounted.add(server);
      (server as unknown as { connect: (...args: unknown[]) => Promise<unknown> }).connect =
        async function (this: unknown, transport: unknown, ...rest: unknown[]) {
          const result = await connect.call(this, transport, ...rest);
          intercept(transport);
          return result;
        };
      return server;
    },

    async publish(input) {
      const list: readonly PublishedMcpEvent[] = Array.isArray(input)
        ? input
        : [input as PublishedMcpEvent];
      if (list.length === 0 || list.length > MAX_EVENTS_PER_PUBLISH) {
        throw new Error(
          `Clerk error: clerkEvents publish takes 1 to ${MAX_EVENTS_PER_PUBLISH} events`,
        );
      }
      const events = list.map((event, index) => {
        if (
          !isRecord(event) ||
          typeof event.name !== 'string' ||
          !EVENT_NAME_PATTERN.test(event.name)
        ) {
          throw new Error(
            `Clerk error: clerkEvents publish event ${index} needs a name of 1 to 128 letters, digits, and _.:/-`,
          );
        }
        if (typeof event.id !== 'string' || !EVENT_ID_PATTERN.test(event.id)) {
          throw new Error(
            `Clerk error: clerkEvents publish event ${index} needs an id of 1 to 128 letters, digits, and _.:~-`,
          );
        }
        if (event.data === undefined)
          throw new Error(`Clerk error: clerkEvents publish event ${index} needs data`);
        const occurredAt =
          event.occurredAt instanceof Date ? event.occurredAt.getTime() : event.occurredAt;
        return {
          name: event.name,
          id: event.id,
          data: event.data,
          ...(occurredAt !== undefined && { occurred_at: occurredAt }),
        };
      });
      return publishWithRetries(client(), events);
    },
  };
}

const HANDLED_METHODS: ReadonlySet<string> = new Set([
  'events/list',
  'events/subscribe',
  'events/unsubscribe',
  'events/poll',
  'events/stream',
]);

function withEventsCapability(response: JsonRpcMessage, result: Record<string, unknown>) {
  const capabilities = isRecord(result.capabilities) ? result.capabilities : {};
  const extensions = isRecord(capabilities.extensions) ? capabilities.extensions : {};
  return {
    ...response,
    result: {
      ...result,
      capabilities: { ...capabilities, extensions: { ...extensions, [MCP_EVENTS_EXTENSION]: {} } },
    },
  };
}

function toJsonRpcError(error: unknown) {
  if (error instanceof RpcError) {
    return {
      code: error.code,
      message: error.message,
      ...(error.data !== undefined && { data: error.data }),
    };
  }
  console.error(
    `Clerk error: clerkEvents failed to answer an events request (${safeErrorName(error)})`,
  );
  return { code: ErrorCode.InternalError, message: 'Internal error' };
}

function firstError(body: unknown): BackendError {
  const errors = isRecord(body) && Array.isArray(body.errors) ? body.errors : [];
  return isRecord(errors[0]) ? (errors[0] as BackendError) : {};
}

function backendRpcError(status: number, body: unknown): RpcError {
  const error = firstError(body);
  const meta = error.meta ?? {};
  if (status === 422 && error.code === 'mcp_event_callback_endpoint_error') {
    return new RpcError(ErrorCode.CallbackEndpointError, 'Callback endpoint error', {
      reason: meta.reason,
    });
  }
  if (status === 422) {
    const entries = (isRecord(body) && Array.isArray(body.errors) ? body.errors : []).filter(
      isRecord,
    );
    const details = entries
      .map((entry) => (typeof entry.long_message === 'string' ? entry.long_message : undefined))
      .filter((detail) => detail !== undefined);
    const fromServer = entries.some(
      (entry) =>
        isRecord(entry.meta) &&
        typeof entry.meta.param_name === 'string' &&
        /^(match|filter|transform)\b/.test(entry.meta.param_name),
    );
    if (fromServer) {
      console.error(
        `Clerk error: clerkEvents listEvents returned a match, filter, or transform Clerk rejected: ${details.join('; ')}`,
      );
      return new RpcError(ErrorCode.InternalError, 'Internal error');
    }
    return new RpcError(
      ErrorCode.InvalidParams,
      `Invalid params${details.length ? `: ${details.join('; ')}` : ''}`,
    );
  }
  if (status === 403 && error.code === 'mcp_event_subscription_quota_exceeded') {
    return new RpcError(ErrorCode.ResourceExhausted, 'Resource exhausted', {
      limit: meta.limit,
      max: meta.max,
    });
  }
  if (status === 403) return new RpcError(ErrorCode.Forbidden, 'Forbidden');
  if (status === 404)
    return new RpcError(ErrorCode.NotFound, 'Subscription not found', { kind: 'subscription' });
  console.error(`Clerk error: clerkEvents got status ${status} from Clerk`);
  return new RpcError(ErrorCode.InternalError, 'Internal error');
}

const retryable = (status: number) => status === 429 || status >= 500;

function retryDelay(response: Response | undefined, attempt: number) {
  const retryAfter = Number(response?.headers.get('retry-after'));
  const delay =
    Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 250 * 2 ** attempt;
  return Math.min(delay, MAX_RETRY_DELAY_MS);
}

async function publishWithRetries(
  client: BackendApiClient,
  events: unknown[],
): Promise<McpEventPublication> {
  let response: Response | undefined;
  for (let attempt = 0; attempt < PUBLISH_ATTEMPTS; attempt++) {
    if (attempt > 0)
      await new Promise((resolve) => setTimeout(resolve, retryDelay(response, attempt - 1)));
    response = await client.post('/v1/mcp_server_events', { events }).catch(() => undefined);
    if (response && !retryable(response.status)) break;
  }
  const body: unknown = await response?.json().catch(() => undefined);
  if (
    response?.ok &&
    isRecord(body) &&
    typeof body.accepted === 'number' &&
    typeof body.duplicates === 'number'
  ) {
    return { accepted: body.accepted, duplicates: body.duplicates };
  }
  const error = firstError(body);
  throw new McpEventPublishError(
    response?.status,
    typeof error.code === 'string' ? error.code : undefined,
    typeof error.long_message === 'string' ? error.long_message : undefined,
  );
}
