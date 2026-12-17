// Reports MCP activity to the Clerk Backend API: tool calls, auth challenges and failures, and initialize, list, resource read and
// prompt get requests. Not a package entry point.
import { missingScopes, isScopeToken } from './scope-challenge';
import { version } from './package.json';
import type { AuthInfo } from './mcp-types';
import type { McpAuthFailure } from './server';
import {
  IDENTIFIER_PATTERN,
  createBackendApiClient,
  parseAllowedUrl,
  safeErrorName,
} from './backend-api';
import { hasClerkVerification } from './clerk-auth-info';
import { ERROR_CODE_META_KEY } from './mcp-tool';
import {
  type SelectedTrace,
  loadOpenTelemetry,
  selectMcpTrace,
  traceFields,
} from './trace-context';

/**
 * What `reporting` sends to Clerk for each MCP event, and where. `reporting: true` is the same as `{}`: every field
 * below at its default. A tool call's report has the tool's name, the MCP server's name, whether the call succeeded,
 * the error code of a failed call, how long it took, and when it was made. Tool arguments and results are never sent.
 */
export type ReportingOptions = {
  /**
   * Whether to send the Clerk user ID, OAuth client ID, access token ID, and organization ID of a token Clerk
   * verified, as `toClerkAuthInfo` marks it. Defaults to `true`. They go to the instance of the reporting key
   * (`secretKey`, or else `CLERK_SECRET_KEY`), so if tokens may be verified by another Clerk instance than that key's,
   * such as with a `clerkClient` for another instance or `clerkMiddleware` choosing the instance per request, pass
   * `false`.
   */
  identity?: boolean | undefined;
  /**
   * Decides which tools are reported: a call to a tool it returns `false` for is not sent. Every tool is reported
   * without it.
   */
  tools?: ((toolName: string) => boolean) | undefined;
  /**
   * The server name to report. Defaults to the name the MCP server was created with.
   */
  serverName?: string | undefined;
  /**
   * The secret key of the Clerk instance the reports belong to. Defaults to the `CLERK_SECRET_KEY` environment
   * variable, which the fetch entry reads from the Worker `env`.
   */
  secretKey?: string | undefined;
  /**
   * The origin of the Clerk Backend API. Defaults to the `CLERK_API_URL` environment variable, read from the Worker
   * `env` in the fetch entry, then `https://api.clerk.com`.
   */
  apiUrl?: string | undefined;
  /**
   * Sends the reports. Defaults to the global `fetch`.
   */
  fetch?: typeof fetch | undefined;
};

/**
 * The `reporting` option every `clerkInstrumentHandler` takes.
 */
export type ReportingOption = {
  /**
   * Reports each tool call that `clerkInstrumentHandler` authenticated and a `clerkInstrumentServer` server answered
   * to Clerk, where it shows up in the instance's MCP analytics and audit log, along with that server's `initialize`,
   * list, resource read and prompt get requests, and each request it answered with a 401, 403 or 421. On by default,
   * with the defaults of `ReportingOptions`: pass `false` to turn reporting off, or an options object to turn
   * individual fields off. `true` is the same as leaving it out. Calls without a token, which `publicAccess` lets
   * through, are not reported.
   */
  reporting?: boolean | ReportingOptions | undefined;
};

export const reportingKey = 'reporting';

export type ToolCallReporting = {
  identity: boolean;
  tools: ((toolName: string) => boolean) | undefined;
  serverName: string | undefined;
  secretKey: string | undefined;
  apiUrl: string | undefined;
  fetch: typeof fetch | undefined;
};

const reportingKeys: ReadonlySet<string> = new Set<keyof ReportingOptions>([
  'identity',
  'tools',
  'serverName',
  'secretKey',
  'apiUrl',
  'fetch',
]);

// Each pattern and limit matches the validation of `POST /v1/mcp_events`, which strips an invalid optional field and
// keeps the event, but skips an event with an invalid required field and counts it out of `accepted`. A value that
// would fail it is left out here instead, so it is never sent, and an event without a valid required field is not sent.
const TOOL_NAME_PATTERN = /^[A-Za-z0-9_./-]{1,128}$/;
const SERVER_NAME_PATTERN = /^[A-Za-z0-9 _.:@/-]{1,128}$/;
const ERROR_CODE_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;
const METHOD_PATTERN = /^[A-Za-z0-9_./-]{1,64}$/;
const VERIFIER_CODE_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
// A client names itself, so its name and version are kept only in these shapes
const CLIENT_NAME_PATTERN = /^[A-Za-z0-9 _.:@()+/-]{1,128}$/;
const CLIENT_VERSION_PATTERN = /^[A-Za-z0-9 _.:@()+/-]{1,64}$/;
const PROTOCOL_VERSION_PATTERN = /^[A-Za-z0-9_.-]{1,32}$/;
export const PROTOCOL_VERSION_META_KEY = 'io.modelcontextprotocol/protocolVersion';
// A resource template is the server's own string, such as `users://{id}/profile`: printable ASCII without spaces
const URI_TEMPLATE_PATTERN = /^[!-~]{1,256}$/;
const URI_SCHEME_PATTERN = /^[a-z][a-z0-9+.-]{0,31}$/;
const MAX_ITEM_COUNT = 1_000_000;
const MAX_ERROR_CODE_LENGTH = 64;
const ID_PATTERN = /^[A-Za-z0-9_.:~-]{1,128}$/;
// A Client Identifier URL (draft-ietf-oauth-client-id-metadata-document-03, section 3): printable ASCII other than
// `'`, which the Backend API refuses, an https URL with a host and a path other than `/`, without userinfo, a
// fragment, or a `.` or `..` path segment. It is compared as a plain string, so it is sent as is, and its path is
// checked as sent, since `new URL` resolves dot segments.
const CLIENT_ID_URL_PATTERN = /^(?=[!-&(-~]{1,512}$)https:\/\/[^/?#@\\]+\/[^#\\]*$/;
const USER_ID_PATTERN = /^user_\w{27}$/;
const ORG_ID_PATTERN = /^org_\w{27}$/;
const MAX_DURATION_MS = 24 * 60 * 60 * 1000;

const EVENTS_PATH = '/v1/mcp_events';
const MAX_BATCH_SIZE = 100;
// `POST /v1/mcp_events` refuses a body over 128 KB, so a batch also ends before its JSON reaches this many bytes
const MAX_BATCH_BYTES = 120 * 1024;
const MAX_QUEUED = 1000;
// Auth failures come from requests without a valid token, so anyone can cause them. They wait in their own, smaller
// queue, so they never push out a tool call, and each reporter takes at most so many a minute.
const MAX_QUEUED_AUTH_FAILURES = 100;
const MAX_AUTH_FAILURES_PER_WINDOW = 100;
const AUTH_FAILURE_WINDOW_MS = 60 * 1000;
const MAX_IN_FLIGHT = 10;
// How long a reporter stops sending when the Backend API throttles it without saying for how long, and the longest it
// will stop when it does say
const DEFAULT_RETRY_AFTER_MS = 60 * 1000;
const MAX_RETRY_AFTER_MS = 60 * 60 * 1000;
// The ingest endpoint can refuse reports with a 403 or 404 when MCP analytics is not enabled for the instance
const INGEST_DENIAL_PAUSE_MS = 5 * 60 * 1000;
// Ends each warning a server can stop by not reporting, since reporting is on by default
const TURN_OFF_HINT = 'Set reporting: false to turn reporting off';
const STATUS_HINTS: Partial<Record<number, string>> = {
  401: '. Check the secret key',
  403: `. MCP analytics may not be enabled for this instance. ${TURN_OFF_HINT}`,
  404: `. The MCP events endpoint may be unavailable, or MCP analytics may not be enabled for this instance. ${TURN_OFF_HINT}`,
};
const FLUSH_DELAY_MS = 1000;
const SDK = { name: '@clerk/mcp-tools', version };
const encoder = new TextEncoder();
// The bytes of a batch's JSON body without its events
const ENVELOPE_BYTES = encoder.encode(JSON.stringify({ sdk: SDK, events: [] })).length;

// An event waiting to be sent, with the bytes it adds to a batch's body: its JSON and the comma before it
type QueuedEvent = { event: McpEvent; bytes: number };

// Whether a `reporting` option turns reporting on: anything but `false`, since reporting is on by default.
// `resolveReporting` checks the rest.
export function isReportingOn(value: unknown): boolean {
  return value !== false;
}

/**
 * Checks `reporting` when the handler is created.
 * @returns The settings with defaults filled in, or `undefined` when reporting is off. It throws a `Clerk error:`
 * naming the first option that is not valid.
 */
export function resolveReporting(caller: string, value: unknown): ToolCallReporting | undefined {
  if (!isReportingOn(value)) return undefined;
  if (value === true || value === undefined) value = {};
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`Clerk error: ${caller} reporting must be true, false, or an options object`);
  }
  const unknownKey = Object.keys(value).find((key) => !reportingKeys.has(key));
  if (unknownKey !== undefined) {
    throw new Error(
      `Clerk error: ${caller} reporting has no ${unknownKey} option. It takes any of ${[...reportingKeys].join(', ')}`,
    );
  }
  const options = value as ReportingOptions;
  const fail = (message: string): never => {
    throw new Error(`Clerk error: ${caller} reporting.${message}`);
  };
  const { identity, tools, serverName, secretKey, apiUrl, fetch: fetchImpl } = options;
  if (identity !== undefined && typeof identity !== 'boolean') fail('identity must be a boolean');
  if (tools !== undefined && typeof tools !== 'function') {
    fail('tools must be a function that returns whether to report a tool');
  }
  if (serverName !== undefined && !SERVER_NAME_PATTERN.test(String(serverName))) {
    fail('serverName must be 1 to 128 letters, digits, spaces, or any of _ . : @ / -');
  }
  if (secretKey !== undefined && (typeof secretKey !== 'string' || !secretKey.trim())) {
    fail('secretKey must be the secret key of a Clerk instance');
  }
  if (apiUrl !== undefined && (typeof apiUrl !== 'string' || !parseAllowedUrl(apiUrl))) {
    fail('apiUrl must use HTTPS or loopback HTTP');
  }
  if (fetchImpl !== undefined && typeof fetchImpl !== 'function') fail('fetch must be a function');
  return {
    identity: identity ?? true,
    tools,
    serverName,
    secretKey,
    apiUrl,
    fetch: fetchImpl,
  };
}

/**
 * Throws a `Clerk error:` when an entry point that cannot see tool calls is given `reporting`, and returns the
 * options without it.
 */
export function withoutReporting<T extends object>(caller: string, options: T): T {
  if (typeof options !== 'object' || options === null || !('reporting' in options)) {
    return options;
  }
  const { reporting, ...rest } = options as T & { reporting?: unknown };
  if (reporting !== undefined && reporting !== false) {
    throw new Error(
      `Clerk error: ${caller} cannot report tool calls. Serve the MCP route with clerkInstrumentHandler(handler, options), and call clerkInstrumentServer(server) where each server is created`,
    );
  }
  return rest as T;
}

// The fields every event type shares in `POST /v1/mcp_events`
type McpEventBase = ReturnType<typeof traceFields> & {
  occurred_at: number;
  server_name?: string;
  user_id?: string;
  client_id?: string;
  oauth_access_token_id?: string;
  org_id?: string;
  protocol_version?: string;
};

type ToolCallEvent = McpEventBase & {
  type: 'tool_call';
  tool_name: string;
  status: 'success' | 'error';
  error_code?: string;
  duration_ms: number;
  handler_ms?: number;
};

type AuthEvent = McpEventBase & {
  type: 'auth_failure' | 'auth_challenge';
  missing_scopes?: string[];
  reason: McpAuthFailure['reason'];
  http_status: number;
  verifier_code?: string;
  method?: string;
  tool_name?: string;
};

type ClientInitializedEvent = McpEventBase & {
  type: 'client_initialized';
  client_name?: string;
  client_version?: string;
  requested_protocol_version?: string;
};

type ListRequestEvent = McpEventBase & {
  type: 'list_request';
  method: string;
  item_count?: number;
};

type HandledRequestFields = {
  status: 'success' | 'error';
  error_code?: string;
  duration_ms: number;
  handler_ms?: number;
};

type ResourceReadEvent = McpEventBase &
  HandledRequestFields & {
    type: 'resource_read';
    resource_name?: string;
    resource_uri_template?: string;
    resource_uri_scheme?: string;
  };

type PromptGetEvent = McpEventBase &
  HandledRequestFields & {
    type: 'prompt_get';
    prompt_name: string;
    message_count?: number;
  };

type RequestEvent = ClientInitializedEvent | ListRequestEvent | ResourceReadEvent | PromptGetEvent;

type McpEvent = ToolCallEvent | AuthEvent | RequestEvent;

type WithoutBase<Event> = Event extends unknown
  ? Omit<Event, keyof McpEventBase | keyof HandledRequestFields> &
      Pick<McpEventBase, 'protocol_version'>
  : never;

/**
 * The fields of a request event that the transport observes, before `ToolCallContext.startRequest` adds the time,
 * outcome, server and caller. Each value is dropped unless it has the shape the Backend API accepts.
 */
export type RequestEventFields = WithoutBase<RequestEvent>;

// The shape each observed value must have to be sent, matching `POST /v1/mcp_events`
const REQUEST_FIELD_PATTERNS: Record<string, RegExp> = {
  client_name: CLIENT_NAME_PATTERN,
  client_version: CLIENT_VERSION_PATTERN,
  requested_protocol_version: PROTOCOL_VERSION_PATTERN,
  protocol_version: PROTOCOL_VERSION_PATTERN,
  method: METHOD_PATTERN,
  resource_name: SERVER_NAME_PATTERN,
  resource_uri_template: URI_TEMPLATE_PATTERN,
  resource_uri_scheme: URI_SCHEME_PATTERN,
  // The name a client asked for, which may match no registered prompt, so it is held to the shape of a tool name
  prompt_name: TOOL_NAME_PATTERN,
};

const protocolVersionField = (protocolVersion: unknown) =>
  typeof protocolVersion === 'string' && PROTOCOL_VERSION_PATTERN.test(protocolVersion)
    ? { protocol_version: protocolVersion }
    : {};

const isCount = (value: unknown) =>
  Number.isInteger(value) && (value as number) >= 0 && (value as number) <= MAX_ITEM_COUNT;

// The fields with the shape the Backend API accepts, or `undefined` when a required one is missing
function validRequestFields(fields: RequestEventFields): RequestEventFields | undefined {
  const valid = Object.fromEntries(
    Object.entries(fields).filter(([key, value]) => {
      if (key === 'type') return true;
      if (key === 'item_count' || key === 'message_count') return isCount(value);
      const pattern = REQUEST_FIELD_PATTERNS[key];
      return pattern !== undefined && typeof value === 'string' && pattern.test(value);
    }),
  ) as RequestEventFields;
  if (valid.type === 'list_request' && valid.method === undefined) return undefined;
  if (valid.type === 'prompt_get' && valid.prompt_name === undefined) return undefined;
  return valid;
}

type RequestDetails = Pick<
  McpEventBase,
  'user_id' | 'client_id' | 'oauth_access_token_id' | 'org_id'
>;

export type ToolCallOutcome = { status: 'success' | 'error'; errorCode?: string | undefined };

/**
 * One request's link between `clerkInstrumentHandler` and the servers `clerkInstrumentServer` instrumented, found from
 * the auth info the transport hands each message.
 */
export type ToolCallContext = {
  /**
   * Whether an instrumented server took a message of this request.
   */
  connected: boolean;
  /** SDK 2 checks scopes before dispatch. Report a candidate only if the response confirms the challenge. */
  noteScopeChallenge(request: unknown, serverName: string | undefined, challenge: unknown): void;
  reportScopeChallenge?: () => void;
  sdkWwwAuthenticate?: string | null;
  /**
   * HTTP traceparent supplied by the adapter, including for transports that omit request headers.
   */
  httpTraceparent: string | null | undefined;
  /**
   * Starts timing a call to `toolName`, or returns `undefined` when it is not reported.
   * @returns A function that reports the call once it has an outcome
   */
  startToolCall(
    toolName: string,
    serverName: string | undefined,
    requestKey?: string | undefined,
    protocolVersion?: string | undefined,
    trace?: SelectedTrace,
  ): ((outcome: ToolCallOutcome) => void) | undefined;
  /**
   * Starts timing a request that is not a tool call, such as `initialize` or `resources/read`, or returns `undefined`
   * when it is not reported.
   * @returns A function that reports the request once it has a response, with the fields observed from it, and the
   * outcome of a resource read or prompt get
   */
  startRequest(
    serverName: string | undefined,
    requestKey: string,
    trace?: SelectedTrace,
  ): ((fields: RequestEventFields, outcome?: ToolCallOutcome) => void) | undefined;
  /**
   * Starts timing the handler of the call with `requestKey`, for that call's report.
   * @returns A function to call once the handler returns, with the error it threw, if any. A thrown error makes the
   * call an error with the code `thrown:<ErrorClass>`, whatever the response says.
   */
  startHandler(requestKey: string): (thrown: { error: unknown } | undefined) => void;
  /**
   * Flushes reports at response end. Scope challenges use the auth failure batching delay.
   */
  flush(gatherMs?: number): Promise<void>;
};

const contexts = new WeakMap<AuthInfo, ToolCallContext>();

export function toolCallContextOf(authInfo: unknown): ToolCallContext | undefined {
  return typeof authInfo === 'object' && authInfo !== null
    ? contexts.get(authInfo as AuthInfo)
    : undefined;
}

const warned = new Set<string>();

function warnOnce(key: string, message: string) {
  if (warned.has(key)) return;
  warned.add(key);
  console.warn(message);
}

const now = () => globalThis.performance?.now() ?? Date.now();

const elapsedMs = (startedAt: number) =>
  Math.min(Math.max(Math.round(now() - startedAt), 0), MAX_DURATION_MS);

type HandlerRecord = { handlerMs: number; thrownErrorCode: string | undefined };

/**
 * The error code of a handler that threw `error`: `thrown:` and the error's class name, never its message. That is its
 * `name` when it is a plain identifier other than `Error`, and otherwise its constructor's name, so a subclass that
 * keeps the name `Error` still reports its own. A value that is not an `Error`, or has neither name as a plain
 * identifier, is `thrown:unknown`.
 */
function thrownErrorCode(error: unknown): string {
  if (!(error instanceof Error)) return 'thrown:unknown';
  const isIdentifier = (name: unknown): name is string =>
    typeof name === 'string' && IDENTIFIER_PATTERN.test(name);
  const constructorName = (error.constructor as { name?: unknown } | undefined)?.name;
  const name =
    isIdentifier(error.name) && error.name !== 'Error'
      ? error.name
      : isIdentifier(constructorName)
        ? constructorName
        : 'unknown';
  return `thrown:${name}`.slice(0, MAX_ERROR_CODE_LENGTH);
}

/**
 * Creates the request's context and links it to `authInfo`, the object the handler passes to the transport, so that
 * an instrumented server finds it on each message's `extra.authInfo`. A request without auth info has no context.
 */
export function beginToolCallContext({
  caller,
  reporting,
  authInfo,
  httpTraceparent,
  env,
}: {
  caller: string;
  reporting: ToolCallReporting | undefined;
  authInfo: AuthInfo | undefined;
  httpTraceparent?: string | null | undefined;
  env: { secretKey: string | undefined; apiUrl: string | undefined };
}): ToolCallContext | undefined {
  if (!authInfo) return undefined;
  const reporter = reporting && reporterFor(caller, reporting, env);
  const details = reporter && reporting && requestDetails(reporting, authInfo);
  const handlers = new Map<string, HandlerRecord>();
  const takeHandler = (requestKey: string | undefined) => {
    if (requestKey === undefined) return undefined;
    const handler = handlers.get(requestKey);
    handlers.delete(requestKey);
    return handler;
  };
  // The outcome, time and handler time of a handled request. A handler that threw makes it an error, whatever the
  // response says.
  const handledFields = (
    outcome: ToolCallOutcome,
    handler: HandlerRecord | undefined,
    startedAt: number,
  ): HandledRequestFields => {
    const status = handler?.thrownErrorCode === undefined ? outcome.status : 'error';
    const errorCode = handler?.thrownErrorCode ?? outcome.errorCode;
    return {
      status,
      ...(status === 'error' &&
        errorCode !== undefined &&
        ERROR_CODE_PATTERN.test(errorCode) && { error_code: errorCode }),
      duration_ms: elapsedMs(startedAt),
      ...(handler && { handler_ms: handler.handlerMs }),
    };
  };
  let challengeReport: Promise<void> | undefined;
  const context: ToolCallContext = {
    connected: false,
    httpTraceparent,
    noteScopeChallenge(request, serverName, challenge) {
      if (!reporter || !reporting || !details || context.reportScopeChallenge) return;
      // Resolve trace metadata in the resolver's async context, even before the first connect.
      // Keep the identity verified at admission. The handler can change authInfo before it returns.
      const occurredAt = Date.now();
      const scopes = scopeFields(challenge, authInfo);
      const fields = loadOpenTelemetry()
        .then(() => authRequestFields(caller, reporting, request, httpTraceparent))
        .catch(() => undefined);
      context.reportScopeChallenge = () => {
        challengeReport = fields.then((metadata) => {
          if (!metadata) return;
          reporter.enqueue({
            type: 'auth_challenge',
            ...scopes,
            occurred_at: occurredAt,
            ...serverNameField(reporting, serverName),
            reason: 'insufficient_scope',
            http_status: 403,
            ...metadata,
            ...details,
          });
        });
      };
    },
    startToolCall(toolName, serverName, requestKey, protocolVersion, trace) {
      if (!reporter || !reporting || !details) return undefined;
      const allowed = toolsAllow(
        caller,
        reporting,
        toolName,
        'tool-call',
        `the call to ${TOOL_NAME_PATTERN.test(toolName) ? toolName : 'a tool'} was not reported`,
      );
      if (!allowed) return undefined;
      if (!TOOL_NAME_PATTERN.test(toolName)) {
        warnOnce(
          'tool-name',
          `Clerk warning: ${caller} reports only tools named with 1 to 128 letters, digits, or any of _ . / -, so a call to a tool with another name was not reported`,
        );
        return undefined;
      }
      const occurredAt = Date.now();
      const startedAt = now();
      const fields = traceFields(trace ?? selectMcpTrace(undefined, httpTraceparent));
      return (outcome) => {
        reporter.enqueue({
          type: 'tool_call',
          occurred_at: occurredAt,
          tool_name: toolName,
          ...serverNameField(reporting, serverName),
          ...protocolVersionField(protocolVersion),
          ...fields,
          ...handledFields(outcome, takeHandler(requestKey), startedAt),
          ...details,
        });
      };
    },
    startRequest(serverName, requestKey, trace) {
      if (!reporter || !details) return undefined;
      const occurredAt = Date.now();
      const startedAt = now();
      const correlation = traceFields(trace ?? selectMcpTrace(undefined, httpTraceparent));
      return (observed, outcome) => {
        const handler = takeHandler(requestKey);
        const fields = validRequestFields(observed);
        if (!fields) return;
        const handled =
          fields.type === 'resource_read' || fields.type === 'prompt_get'
            ? handledFields(outcome ?? { status: 'success' }, handler, startedAt)
            : {};
        reporter.enqueue({
          ...fields,
          occurred_at: occurredAt,
          ...serverNameField(reporting, serverName),
          ...correlation,
          ...handled,
          ...details,
        } as McpEvent);
      };
    },
    startHandler(requestKey) {
      const startedAt = now();
      return (thrown) => {
        if (!reporter) return;
        handlers.set(requestKey, {
          handlerMs: elapsedMs(startedAt),
          thrownErrorCode: thrown && thrownErrorCode(thrown.error),
        });
      };
    },
    async flush(gatherMs) {
      if (!challengeReport) return reporter?.flush();
      await challengeReport;
      return reporter?.drainAuthFailures(gatherMs);
    },
  };
  contexts.set(authInfo, context);
  return context;
}

/**
 * The largest body, in bytes, read from a request that failed authentication for its JSON-RPC method and tool name. A
 * larger one is reported without them.
 */
export const AUTH_FAILURE_BODY_LIMIT = 64 * 1024;

// How long a refused request's answer waits for a small body to arrive, for its report
const AUTH_FAILURE_BODY_WAIT_MS = 500;

/**
 * Waits for the body of a refused request to be read, when its `Content-Length` says it is small enough to report, for at
 * most `AUTH_FAILURE_BODY_WAIT_MS`. Cloudflare Workers refuse to read a request's body once its response has been
 * sent, so a body read only afterwards would leave the report without its method and tool name. A body without a
 * `Content-Length`, or too large to report, is still read afterwards, where the runtime allows it, so the answer never
 * waits on a body that may never end.
 * @param contentLength - The request's `Content-Length` header
 * @param body - The body the adapter started reading for `reportAuthFailure`
 * @returns A promise for the adapter to await before it answers, or `undefined` when it should answer at once
 */
export function untilSmallBodyRead(
  contentLength: string | null | undefined,
  body: Promise<unknown>,
): Promise<void> | undefined {
  if (
    contentLength == null ||
    !/^\d+$/.test(contentLength) ||
    Number(contentLength) > AUTH_FAILURE_BODY_LIMIT
  ) {
    return undefined;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    body.then(
      () => undefined,
      () => undefined,
    ),
    new Promise<void>((resolve) => (timer = setTimeout(resolve, AUTH_FAILURE_BODY_WAIT_MS))),
  ]).finally(() => clearTimeout(timer));
}

// The challenge can repeat granted scopes. Omit the field if it cannot be reported in full.
function scopeFields(
  challenge: unknown,
  authInfo: AuthInfo | undefined,
): { missing_scopes?: string[] } {
  try {
    const scopes = (challenge as { scopes?: unknown } | undefined)?.scopes;
    if (authInfo && Array.isArray(scopes) && scopes.every(isScopeToken)) {
      const missing = [...new Set(missingScopes(scopes, authInfo))];
      if (missing.length && missing.length <= 16 && missing.every((scope) => scope.length <= 64)) {
        return { missing_scopes: missing };
      }
    }
  } catch {}
  return {};
}

/**
 * Why `clerkInstrumentHandler` answered a request with a 401, 403 or 421, and, for a 403, the auth info of the token
 * that lacked the scopes.
 */
export type AuthFailureAnswer = {
  requiredScopes?: readonly string[] | undefined;
  failure: McpAuthFailure;
  status: number;
  authInfo: AuthInfo | undefined;
};

/**
 * Reports a request that failed authentication, with the JSON-RPC method and tool name of its first message when
 * `body` has them. Identity is sent only for the token of a 403, and only when Clerk verified it. It never throws, and
 * the adapter answers the request without waiting for it, so the answer is the same with reporting on or off, and
 * just as fast.
 * @param body - The parsed JSON body, or a promise of it from a copy of the request that the adapter started reading
 * before it answered, up to `AUTH_FAILURE_BODY_LIMIT` bytes. The first message's trace context takes precedence
 * over the HTTP fallback when there is no valid active OpenTelemetry span.
 * @returns A function that sends the waiting auth failures, for the adapter to keep the runtime alive with, after the
 * `gatherMs` of `Reporter.drainAuthFailures`. It returns `undefined` when another request is already sending them,
 * so a burst of refused requests sends few batches. The whole result is `undefined` when nothing was reported.
 */
export async function reportAuthFailure({
  caller,
  reporting,
  answer,
  body: bodyOrPromise,
  httpTraceparent,
  env,
}: {
  caller: string;
  reporting: ToolCallReporting | undefined;
  answer: AuthFailureAnswer;
  body: unknown;
  httpTraceparent?: string | null | undefined;
  env: { secretKey: string | undefined; apiUrl: string | undefined };
}): Promise<((gatherMs?: number) => Promise<void> | undefined) | undefined> {
  // The adapter already started the read. Observe its rejection even when no reporter will use the body.
  const parsedBody = Promise.resolve(bodyOrPromise).catch(() => undefined);
  if (!reporting) return undefined;
  try {
    const reporter = reporterFor(caller, reporting, env);
    if (!reporter) return undefined;
    const occurredAt = Date.now();
    const { failure, status, authInfo } = answer;
    const [body] = await Promise.all([parsedBody, loadOpenTelemetry()]);
    const code = failure.cause?.code;
    reporter.enqueue({
      type:
        failure.reason === 'missing_token' || failure.reason === 'insufficient_scope'
          ? 'auth_challenge'
          : 'auth_failure',
      ...(failure.reason === 'insufficient_scope' &&
        scopeFields({ scopes: answer.requiredScopes }, authInfo)),
      occurred_at: occurredAt,
      ...serverNameField(reporting, undefined),
      reason: failure.reason,
      http_status: status,
      // A verifier's code is an identifier, such as `token-expired`, never its message
      ...(typeof code === 'string' && VERIFIER_CODE_PATTERN.test(code) && { verifier_code: code }),
      ...authRequestFields(
        caller,
        reporting,
        Array.isArray(body) ? body[0] : body,
        httpTraceparent,
      ),
      ...requestDetails(reporting, status === 403 ? authInfo : undefined),
    });
    return (gatherMs) => reporter.drainAuthFailures(gatherMs);
  } catch {
    return undefined;
  }
}

// Use the first message for a middleware rejection and the specific message the SDK challenged for a batch.
function authRequestFields(
  caller: string,
  reporting: ToolCallReporting,
  message: unknown,
  httpTraceparent: string | null | undefined,
) {
  const rpc = message as
    | { method?: unknown; params?: { name?: unknown; _meta?: Record<string, unknown> } | null }
    | null
    | undefined;
  const method = typeof rpc?.method === 'string' ? rpc.method : undefined;
  const toolName =
    method === 'tools/call' && typeof rpc?.params?.name === 'string' ? rpc.params.name : undefined;
  return {
    ...(method !== undefined && METHOD_PATTERN.test(method) && { method }),
    ...(toolName !== undefined &&
      isReportedTool(caller, reporting, toolName) && { tool_name: toolName }),
    ...protocolVersionField(rpc?.params?._meta?.[PROTOCOL_VERSION_META_KEY]),
    ...traceFields(selectMcpTrace(rpc?.params?._meta?.traceparent, httpTraceparent)),
  };
}

// Whether `reporting.tools` lets a tool's name be reported in an auth failure. A name the Backend API would refuse
// never is.
function isReportedTool(caller: string, reporting: ToolCallReporting, toolName: string) {
  return (
    TOOL_NAME_PATTERN.test(toolName) &&
    toolsAllow(
      caller,
      reporting,
      toolName,
      'auth-failure',
      `an auth event was reported without the name of ${toolName}`,
    )
  );
}

// Whether `reporting.tools` lets a tool be reported. One that throws does not, with a one-time warning of what was
// left out, kept apart for tool calls and auth failures so that neither warning hides the other.
function toolsAllow(
  caller: string,
  reporting: ToolCallReporting,
  toolName: string,
  kind: 'tool-call' | 'auth-failure',
  leftOut: string,
): boolean {
  if (!reporting.tools) return true;
  try {
    return reporting.tools(toolName);
  } catch (error) {
    warnOnce(
      `tools-threw-${kind}`,
      `Clerk warning: ${caller} reporting.tools threw ${safeErrorName(error)}, so ${leftOut}`,
    );
    return false;
  }
}

// The `server_name` of a report: the `serverName` option, or else the name the server was created with
function serverNameField(reporting: ToolCallReporting, serverName: string | undefined) {
  const name = reporting.serverName ?? serverName;
  return name !== undefined && SERVER_NAME_PATTERN.test(name) ? { server_name: name } : {};
}

// A proxy can add other schemes. A comma separates parameters or challenges only outside quotes.
function hasBearerScopeError(header: string): boolean {
  let bearer = false;
  let quoted = false;
  let start = 0;
  for (let i = 0; i <= header.length; i++) {
    if (quoted && header[i] === '\\') {
      i++;
      continue;
    }
    if (header[i] === '"') quoted = !quoted;
    if (quoted || (i < header.length && header[i] !== ',')) continue;

    let part = header.slice(start, i).trim();
    start = i + 1;
    // Whitespace before '=' belongs to a parameter, not a new scheme.
    const scheme = /^([^\s=]+)(?:[ \t]+(?=[^\s=])|$)/.exec(part);
    if (scheme) {
      bearer = scheme[1]!.toLowerCase() === 'bearer';
      part = part.slice(scheme[0].length);
    }
    if (bearer) {
      const value = /^error[ \t]*=[ \t]*(.*)$/i.exec(part)?.[1];
      if (value === 'insufficient_scope' || value === '"insufficient_scope"') return true;
    }
  }
  return false;
}

/**
 * Reports a confirmed SDK challenge before dispatch.
 * Warns once when a POST that reached the handler and succeeded never reached an instrumented server, the sign of a
 * server created without `clerkInstrumentServer`. A `subscriptions/listen` stream never connects a server.
 */
export function checkToolCallContext(
  caller: string,
  context: ToolCallContext | undefined,
  reporting: object | undefined,
  {
    method,
    status,
    mcpMethod,
    wwwAuthenticate,
  }: {
    method: string;
    status: number;
    mcpMethod: string | null | undefined;
    wwwAuthenticate: string | null;
  },
) {
  if (!context || !reporting || context.connected) return;
  // A malformed challenge can become a 500 that the app maps to a bare 403.
  if (status === 403 && wwwAuthenticate && hasBearerScopeError(wwwAuthenticate)) {
    context.reportScopeChallenge?.();
    delete context.reportScopeChallenge;
    return;
  }
  if (method !== 'POST' || status < 200 || status >= 300 || mcpMethod === 'subscriptions/listen')
    return;
  warnOnce(
    'not-instrumented',
    `Clerk warning: ${caller} reports tool calls only from servers passed to clerkInstrumentServer, and this request's server was not. Call clerkInstrumentServer(server) where each MCP server is created. ${TURN_OFF_HINT}`,
  );
}

/**
 * Warns once when an instrumented server gets a tool call with auth info that did not come from
 * `clerkInstrumentHandler`, such as from `mcpAuth`.
 */
export function warnOutsideInstrumentHandler() {
  warnOnce(
    'outside-handler',
    'Clerk warning: clerkInstrumentServer only sees tool calls that clerkInstrumentHandler authenticated. Serve this MCP server through clerkInstrumentHandler(handler, options) in place of mcpAuth or withClerkMcpAuth',
  );
}

function isReportableClientId(clientId: string): boolean {
  if (ID_PATTERN.test(clientId)) return true;
  if (!CLIENT_ID_URL_PATTERN.test(clientId)) return false;
  const path = clientId.slice(clientId.indexOf('/', 'https://'.length)).split('?', 1)[0]!;
  if (path === '/') return false;
  if (
    path.split('/').some((segment) => {
      const decoded = segment.replace(/%2e/gi, '.');
      return decoded === '.' || decoded === '..';
    })
  )
    return false;
  try {
    return new URL(clientId).protocol === 'https:';
  } catch {
    return false;
  }
}

function requestDetails(
  reporting: ToolCallReporting,
  authInfo: AuthInfo | undefined,
): RequestDetails {
  const details: RequestDetails = {};
  if (
    reporting.identity &&
    authInfo &&
    hasClerkVerification(authInfo) &&
    authInfo.extra?.verifiedBy === 'clerk'
  ) {
    const { userId, auth } = authInfo.extra as {
      userId?: unknown;
      auth?: { id?: unknown; orgId?: unknown };
    };
    if (typeof userId === 'string' && USER_ID_PATTERN.test(userId)) details.user_id = userId;
    if (isReportableClientId(authInfo.clientId)) details.client_id = authInfo.clientId;
    if (typeof auth?.id === 'string' && ID_PATTERN.test(auth.id)) {
      details.oauth_access_token_id = auth.id;
    }
    if (typeof auth?.orgId === 'string' && ORG_ID_PATTERN.test(auth.orgId)) {
      details.org_id = auth.orgId;
    }
  }
  return details;
}

// How long to stop sending after an answer, or `undefined` to keep sending. `Retry-After` is a number of seconds or an
// HTTP date (RFC 9110 section 10.2.3). The shape is checked first, since `Date.parse` reads a date in a value like
// `1.5`, and an asctime date, which names no zone, is in GMT.
function pauseMs(response: Response): number | undefined {
  if (response.status === 403 || response.status === 404) return INGEST_DENIAL_PAUSE_MS;
  const retryAfter = response.headers.get('retry-after')?.trim();
  if (response.status !== 429 && (response.status !== 503 || retryAfter === undefined)) {
    return undefined;
  }
  let ms = NaN;
  if (/^\d+$/.test(retryAfter ?? '')) {
    ms = Number(retryAfter) * 1000;
  } else if (/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*,? /.test(retryAfter ?? '')) {
    ms = Date.parse(retryAfter!.endsWith('GMT') ? retryAfter! : `${retryAfter} GMT`) - Date.now();
  }
  return Number.isNaN(ms) ? DEFAULT_RETRY_AFTER_MS : Math.min(ms, MAX_RETRY_AFTER_MS);
}

type Reporter = {
  enqueue(event: McpEvent): void;
  flush(): Promise<void>;
  /**
   * Sends the waiting auth failures after a short wait that gathers a burst into one batch, or returns `undefined`
   * when a call before it is already doing so.
   * @param gatherMs - How long to wait first, `FLUSH_DELAY_MS` by default. With `0` it sends at once, and the auth
   * failures that arrive while it sends go out together in its next batch.
   */
  drainAuthFailures(gatherMs?: number): Promise<void> | undefined;
  pending(): number;
};

const reporters = new Map<typeof fetch | undefined, Map<string, Reporter>>();

/**
 * The secret key reports are sent with, from `reporting.secretKey` or else the environment. Without one, logs a
 * one-time warning, since reporting is on by default, and returns `undefined`. Adapters check it before reading a
 * refused request's body, so a server that can't report never waits for one.
 */
export function reportingSecretKey(
  caller: string,
  reporting: ToolCallReporting,
  env: { secretKey: string | undefined },
): string | undefined {
  const secretKey: unknown = reporting.secretKey ?? env.secretKey;
  // A Worker binding that isn't a string, such as a Secrets Store binding, is no key
  if (typeof secretKey === 'string' && secretKey.trim()) return secretKey;
  warnOnce(
    'secret-key',
    `Clerk warning: ${caller} needs the CLERK_SECRET_KEY environment variable or reporting.secretKey to report MCP activity, so nothing is reported. ${
      // A Worker reads it from its env, where a binding that is not a string, such as a Secrets Store binding, is no key
      caller === 'createClerkMcpWorker'
        ? 'Set the Secret Key as a Worker secret with a string value, such as with `wrangler secret put CLERK_SECRET_KEY`. '
        : ''
    }${TURN_OFF_HINT}`,
  );
  return undefined;
}

function reporterFor(
  caller: string,
  reporting: ToolCallReporting,
  env: { secretKey: string | undefined; apiUrl: string | undefined },
): Reporter | undefined {
  const secretKey = reportingSecretKey(caller, reporting, env);
  if (!secretKey) return undefined;
  const apiUrl = reporting.apiUrl ?? (env.apiUrl || undefined);
  const byKey = reporters.get(reporting.fetch) ?? new Map<string, Reporter>();
  reporters.set(reporting.fetch, byKey);
  const cacheKey = JSON.stringify([secretKey, apiUrl ?? null]);
  const cached = byKey.get(cacheKey);
  if (cached) return cached;
  let client: ReturnType<typeof createBackendApiClient>;
  try {
    client = createBackendApiClient(caller, { secretKey, apiUrl, fetch: reporting.fetch });
  } catch {
    warnOnce(
      'api-url',
      `Clerk warning: ${caller} cannot report MCP activity because CLERK_API_URL does not use HTTPS or loopback HTTP`,
    );
    return undefined;
  }
  const reporter = createReporter(caller, client);
  byKey.set(cacheKey, reporter);
  return reporter;
}

export function createReporter(
  caller: string,
  client: ReturnType<typeof createBackendApiClient>,
): Reporter {
  const queue: QueuedEvent[] = [];
  const authFailures: QueuedEvent[] = [];
  let queueBytes = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight = 0;
  let authWindowStart = 0;
  let authWindowCount = 0;
  let draining: Promise<void> | undefined;
  let pausedUntil = 0;
  const pending = () => queue.length + authFailures.length;
  const paused = () => Date.now() < pausedUntil;

  // Drops what is waiting, and `enqueue` drops what comes until the time is up: events held until then would all be
  // sent at once, to an API that asked for less
  function pause(ms: number) {
    pausedUntil = Math.max(pausedUntil, Date.now() + ms);
    if (!paused()) return;
    queue.length = 0;
    authFailures.length = 0;
    queueBytes = 0;
  }

  async function send(batch: McpEvent[]) {
    try {
      // A flush can include events from other requests, even if it starts inside an active request.
      const response = await client.post(
        EVENTS_PATH,
        { sdk: SDK, events: batch },
        { propagateTrace: false },
      );
      if (!response.ok) {
        const ms = pauseMs(response);
        if (ms !== undefined) pause(ms);
        await response.body?.cancel().catch(() => undefined);
        warnOnce(
          `status-${response.status}`,
          `Clerk warning: ${caller} could not report ${batch.length} MCP events to Clerk, which answered with status ${response.status}${STATUS_HINTS[response.status] ?? ''}`,
        );
        return;
      }
      const accepted = await acceptedCount(response);
      if (accepted !== undefined && accepted < batch.length) {
        warnOnce(
          'partially-accepted',
          `Clerk warning: ${caller} sent ${batch.length} MCP events to Clerk, which accepted ${accepted}. Clerk may drop events with timestamps outside the accepted window or with invalid or unsupported fields. Check the server clock and whether an SDK update is available`,
        );
      }
    } catch (error) {
      warnOnce(
        `send-${safeErrorName(error)}`,
        `Clerk warning: ${caller} could not report ${batch.length} MCP events to Clerk: ${safeErrorName(error)}`,
      );
    }
  }

  function schedule() {
    if (timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      void flush();
    }, FLUSH_DELAY_MS);
    (timer as { unref?: () => void }).unref?.();
  }

  // The next batch: at most MAX_BATCH_SIZE events whose body stays within MAX_BATCH_BYTES, from the queue first and
  // then the auth failures. Each event fits a batch on its own, so a batch is never empty.
  function takeBatch(includeAuthFailures: boolean): McpEvent[] {
    let bytes = ENVELOPE_BYTES;
    const take = (source: QueuedEvent[], room: number) => {
      let count = 0;
      while (
        count < Math.min(source.length, room) &&
        bytes + source[count]!.bytes <= MAX_BATCH_BYTES
      ) {
        bytes += source[count]!.bytes;
        count++;
      }
      return source.splice(0, count);
    };
    const fromQueue = take(queue, MAX_BATCH_SIZE);
    queueBytes -= bytes - ENVELOPE_BYTES;
    const fromAuthFailures = includeAuthFailures
      ? take(authFailures, MAX_BATCH_SIZE - fromQueue.length)
      : [];
    return [...fromQueue, ...fromAuthFailures].map(({ event }) => event);
  }

  // Each call takes its own batches and awaits only its own requests: on Cloudflare Workers, a request must not wait
  // on I/O that another request started. While MAX_IN_FLIGHT batches are being sent, events wait in the queue, which
  // drops its oldest once full, so a Backend API that stops answering cannot grow memory without bound.
  async function flush(ownsAuthDrain = false) {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    // A registered drain must send its own auth batches so its keep-alive promise covers the POSTs.
    const canSendAuthFailures = () => ownsAuthDrain || !draining;
    const hasEvents = () => queue.length > 0 || (canSendAuthFailures() && authFailures.length > 0);
    while (hasEvents() && inFlight < MAX_IN_FLIGHT) {
      inFlight++;
      try {
        await send(takeBatch(canSendAuthFailures()));
      } finally {
        inFlight--;
      }
    }
    if (hasEvents()) schedule();
  }

  function enqueueAuthFailure(event: QueuedEvent) {
    const enqueuedAt = Date.now();
    if (enqueuedAt - authWindowStart >= AUTH_FAILURE_WINDOW_MS) {
      authWindowStart = enqueuedAt;
      authWindowCount = 0;
    }
    if (authWindowCount >= MAX_AUTH_FAILURES_PER_WINDOW) {
      warnOnce(
        'auth-failure-rate',
        `Clerk warning: ${caller} reports at most ${MAX_AUTH_FAILURES_PER_WINDOW} auth challenges and failures a minute, so it dropped some`,
      );
      return;
    }
    authWindowCount++;
    if (authFailures.length >= MAX_QUEUED_AUTH_FAILURES) authFailures.shift();
    authFailures.push(event);
    schedule();
  }

  const reporter: Reporter = {
    enqueue(event) {
      if (paused()) return;
      const queued = { event, bytes: encoder.encode(JSON.stringify(event)).length + 1 };
      // Every field is held to a length the Backend API accepts, so no event should get here, but one that would make a
      // body too large alone is dropped, since the Backend API would refuse its batch whole
      if (ENVELOPE_BYTES + queued.bytes > MAX_BATCH_BYTES) {
        warnOnce(
          'event-too-large',
          `Clerk warning: ${caller} dropped an MCP event larger than the ${MAX_BATCH_BYTES} bytes a report to Clerk can carry`,
        );
        return;
      }
      if (event.type === 'auth_failure' || event.type === 'auth_challenge') {
        enqueueAuthFailure(queued);
        return;
      }
      if (queue.length >= MAX_QUEUED) {
        queueBytes -= queue.shift()!.bytes;
        warnOnce(
          'queue-full',
          `Clerk warning: ${caller} dropped the oldest MCP events waiting to be sent, because ${MAX_QUEUED} were already waiting`,
        );
      }
      queue.push(queued);
      queueBytes += queued.bytes;
      const batchReady =
        queue.length >= MAX_BATCH_SIZE || ENVELOPE_BYTES + queueBytes >= MAX_BATCH_BYTES;
      if (batchReady && inFlight < MAX_IN_FLIGHT) {
        void flush();
        return;
      }
      schedule();
    },
    flush,
    // One caller at a time waits, then sends until no auth failure is left, all from its own context: on Cloudflare
    // Workers its `waitUntil` keeps the timer and the requests alive, and no request waits on another's I/O. It stops
    // draining in the same step as its last look at the queue, so an auth failure that arrives after it starts a drain
    // of its own, and never waits for a timer that may not run.
    drainAuthFailures(gatherMs = FLUSH_DELAY_MS) {
      if (draining) return undefined;
      draining = (async () => {
        try {
          await new Promise((resolve) => setTimeout(resolve, gatherMs));
          while (authFailures.length > 0 && inFlight < MAX_IN_FLIGHT) await flush(true);
        } finally {
          draining = undefined;
          if (authFailures.length > 0) schedule();
        }
      })();
      return draining;
    },
    pending,
  };
  flushBeforeExit(reporter);
  return reporter;
}

const exitingReporters = new Set<Reporter>();

// The flush timer does not keep Node.js running, so reports still waiting when the event loop empties are sent then.
// The Next.js Edge runtime has no exit to wait for, and its `process` has an `on` that throws, so it is skipped
// there, and a runtime whose `process.on` throws anyway still reports, without the flush on exit.
function flushBeforeExit(reporter: Reporter) {
  if (typeof (globalThis as { EdgeRuntime?: unknown }).EdgeRuntime === 'string') return;
  if (typeof process === 'undefined' || typeof process.on !== 'function') return;
  if (exitingReporters.size === 0) {
    try {
      process.on('beforeExit', () => {
        for (const waiting of exitingReporters) if (waiting.pending() > 0) void waiting.flush();
      });
    } catch {
      return;
    }
  }
  exitingReporters.add(reporter);
}

/**
 * The outcome of a JSON-RPC response to `tools/call`: an error response, a result with `isError`, which reports the
 * code in `_meta[ERROR_CODE_META_KEY]` when it has one, or a success.
 */
export function toolCallOutcome(message: { result?: unknown; error?: unknown }): ToolCallOutcome {
  if (message.error !== undefined) {
    const code = (message.error as { code?: unknown } | null)?.code;
    return {
      status: 'error',
      errorCode: Number.isInteger(code) ? `jsonrpc:${code as number}` : undefined,
    };
  }
  const result = message.result as { isError?: unknown; _meta?: Record<string, unknown> } | null;
  if (result?.isError !== true) return { status: 'success' };
  const code = result._meta?.[ERROR_CODE_META_KEY];
  return { status: 'error', errorCode: typeof code === 'string' ? code : undefined };
}

async function acceptedCount(response: Response): Promise<number | undefined> {
  try {
    const body: unknown = await response.json();
    if (typeof body !== 'object' || body === null) return undefined;
    const { accepted } = body as { accepted?: unknown };
    return typeof accepted === 'number' ? accepted : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Calls `onEnd` once the response's body has been sent or abandoned, or right away for a response without one.
 * @returns The response to send in place of `response`
 */
export function onResponseEnd(response: Response, onEnd: () => void): Response {
  if (!response.body) {
    onEnd();
    return response;
  }
  const { readable, writable } = new TransformStream();
  void response.body
    .pipeTo(writable)
    .catch(() => undefined)
    .then(() => {
      try {
        onEnd();
      } catch {}
    });
  return new Response(readable, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/**
 * Sends the request's reports once `response` is over, with `keepAlive`, such as `ctx.waitUntil`, holding the runtime
 * open for them, and warns once if the request never reached an instrumented server. `keepAlive` calls `start` for
 * the work to keep alive; one that throws before calling it, as where the runtime has no `waitUntil`, sends no reports
 * at the end, leaving them to the reporter's own timer. `keepAlive` may return a promise, which is awaited, and may
 * throw or reject: the response is sent either way.
 * @returns The response to send in place of `response`
 */
export async function flushAfterResponse(
  response: Response,
  {
    caller,
    context,
    reporting,
    request,
  }: { caller: string; context: ToolCallContext; reporting: object; request: Request },
  keepAlive: (start: () => Promise<void>) => unknown,
): Promise<Response> {
  let ended!: () => void;
  const end = new Promise<void>((resolve) => (ended = resolve));
  try {
    await keepAlive(() => end.then(() => context.flush()));
  } catch {}
  return onResponseEnd(response, () => {
    checkToolCallContext(caller, context, reporting, {
      method: request.method,
      status: response.status,
      mcpMethod: request.headers.get('mcp-method'),
      wwwAuthenticate: response.headers.get('www-authenticate'),
    });
    ended();
  });
}
