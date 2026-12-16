// Observes the tool calls and other requests of an MCP server. Exported from the core subpath and every adapter.
import { safeErrorName } from './backend-api';
import { submitFeedbackTool } from './feedback';
import { SUBMIT_FEEDBACK_TOOL_NAME } from './mcp-tool';
import {
  PROTOCOL_VERSION_META_KEY,
  type RequestEventFields,
  type ToolCallOutcome,
  toolCallContextOf,
  toolCallOutcome,
  warnOutsideInstrumentHandler,
} from './tool-call-reporting';
import {
  type SelectedTrace,
  prepareMcpTraceContext,
  currentHttpTraceparent,
  runWithMcpTrace,
  selectMcpTrace,
} from './trace-context';

/**
 * An MCP server `clerkInstrumentServer` can instrument: anything with the `connect` method of the MCP SDK's `McpServer`
 * and low-level `Server`, on SDK 1.x and 2.x.
 */
export type InstrumentableMcpServer = {
  connect(...args: never[]): Promise<unknown>;
};

/**
 * Options for `clerkInstrumentServer`.
 */
export type ClerkInstrumentServerOptions = {
  /** The secret key the `submit_feedback` tool sends feedback with. Defaults to the `CLERK_SECRET_KEY` environment variable. */
  secretKey?: string;
  /** The Backend API URL the `submit_feedback` tool sends feedback to. Defaults to the `CLERK_API_URL` environment variable. */
  apiUrl?: string;
  /**
   * The tools `clerkInstrumentServer` registers on an `McpServer` when it connects. Omitted, `{}` and
   * `{ feedback: true }` register `submit_feedback`, if there is a secret key and the server has no tool of that
   * name. `false` registers no tools, and `{ feedback: false }` leaves out `submit_feedback`.
   */
  tools?: false | { feedback?: boolean };
};

type JsonRpcMessage = {
  id?: unknown;
  method?: unknown;
  params?: unknown;
  result?: unknown;
  error?: unknown;
};

type TransportExtra = {
  authInfo?: unknown;
  request?: { headers?: Headers | Record<string, unknown> };
  requestInfo?: { headers?: Record<string, unknown> };
};

type ObservableTransport = {
  onmessage?: (this: unknown, message: unknown, extra?: TransportExtra) => unknown;
  onclose?: (this: unknown, ...rest: unknown[]) => unknown;
  start?: (this: unknown, ...rest: unknown[]) => unknown;
  send: (this: unknown, message: unknown, ...rest: unknown[]) => Promise<unknown>;
};

// A request waiting for its response: what to report once it is sent, and, for a tool call, once the client cancels it
type PendingRequest = { respond: (response: JsonRpcMessage) => void; cancel?: () => void };

// Presence marks the server as instrumented; the value controls automatic feedback at connect.
const feedbackEnabledForServer = new WeakMap<object, boolean>();
const observedTransports = new WeakSet<object>();

type RegisteredFeedbackTool = { remove?: () => void };

let warnedNoFeedbackKey = false;
// The servers `submit_feedback` was already attempted on, so it happens at most once per server
// The secretKey and apiUrl each server was instrumented with, for registering submit_feedback
const feedbackOptions = new WeakMap<
  object,
  Pick<ClerkInstrumentServerOptions, 'secretKey' | 'apiUrl'>
>();
const feedbackAttempted = new WeakSet<object>();
// The tool `clerkInstrumentServer` registered, so one the app registers later replaces it
const autoRegisteredFeedback = new WeakMap<object, RegisteredFeedbackTool>();

/**
 * Lets Clerk see the tool calls and other requests of an MCP server that `clerkInstrumentHandler` serves, to report
 * them unless its `reporting` option is `false`. Call it once on each server where it is created, before the server
 * connects: in the factory you give the MCP SDK's `createMcpHandler`, or in the callback of `createMcpHandler` from
 * `mcp-handler`. A second call on the same server does nothing.
 *
 * It replaces `connect` on this server object only, then wraps the `onmessage` and `send` of each transport the server
 * connects to, so it works the same with every MCP SDK version and with servers that `mcp-handler` creates. Besides
 * tool calls, it reports each `initialize` (and, on protocol revision 2026-07-28, `server/discover`) with the client's
 * name and version, each list request with an item count on success, and each resource read and prompt get. A tool
 * call that a request without `clerkInstrumentHandler` sends with auth info, such as through `mcpAuth`, logs a one-time
 * `Clerk warning:`. Handlers can read the message's trace using `getMcpTraceContext()`, whether reporting is on or off.
 *
 * It also wraps `registerTool`, `registerResource` and `registerPrompt`, and `tool`, `resource` and `prompt` on MCP
 * SDK 1.x, on this server object, so each handler registered after it reports how long it ran, and reports a handler
 * that threw as an error with the code `thrown:<ErrorClass>`, the error's class name and never its message. A resource
 * read is reported by the name and URI template of the resource registered after it that it matched, and otherwise by
 * the URI's scheme alone: the URI a client asked for is never sent. Anything registered before the call, or whose
 * callback is replaced with `update({ callback })`, is still reported, without the handler's time, and a throw looks
 * like a returned `isError` result or a JSON-RPC error.
 *
 * When it connects an `McpServer`, it also registers the `submit_feedback` tool from `submitFeedbackTool`, named
 * after the server, so agents can report gaps in your tools to your Clerk instance, before the MCP SDK connects. It
 * needs a secret key from `options.secretKey` or the `CLERK_SECRET_KEY` environment variable (with
 * `options.apiUrl` or `CLERK_API_URL`); without a key it skips the tool and logs one `Clerk warning:`. A blank `secretKey` counts as none. It skips the tool too when the server
 * already has one named `submit_feedback`, and a `submit_feedback` you register later replaces it. Pass
 * `{ tools: false }` or `{ tools: { feedback: false } }` to leave it out.
 * @param server - An MCP SDK `McpServer` or low-level `Server`
 * @param options - See `ClerkInstrumentServerOptions`
 * @returns The same server
 * @example
 * ```ts
 * const mcp = createMcpHandler(() => {
 *   const server = new McpServer({ name: 'acme-mcp', version: '1.0.0' });
 *   clerkInstrumentServer(server);
 *   // register tools, resources and prompts
 *   return server;
 * });
 * ```
 */
export function clerkInstrumentServer<Server extends InstrumentableMcpServer>(
  server: Server,
  options: ClerkInstrumentServerOptions = {},
): Server {
  const connect = (server as { connect?: unknown } | null)?.connect;
  if (typeof connect !== 'function') {
    throw new Error(
      'Clerk error: clerkInstrumentServer takes an MCP server, such as new McpServer(...) or the server mcp-handler passes to its callback',
    );
  }
  if (feedbackEnabledForServer.has(server)) return server;
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('Clerk error: clerkInstrumentServer options must be an object');
  }
  const { secretKey, apiUrl, tools } = options;
  if (secretKey !== undefined && typeof secretKey !== 'string')
    throw new TypeError('Clerk error: secretKey must be a string');
  if (apiUrl !== undefined && typeof apiUrl !== 'string')
    throw new TypeError('Clerk error: apiUrl must be a string');
  feedbackEnabledForServer.set(server, isFeedbackEnabled(tools));
  feedbackOptions.set(server, { secretKey, apiUrl });

  (server as unknown as { connect: (...args: unknown[]) => Promise<unknown> }).connect =
    async function (this: unknown, transport: unknown, ...rest: unknown[]) {
      const preparation = prepareMcpTraceContext();
      if (feedbackEnabledForServer.get(server)) registerFeedback(server);
      const target = transport as Partial<ObservableTransport> | null;
      const start = target?.start;
      let connectionTransport = transport;
      let restoreStart: (() => void) | undefined;
      if (target && typeof start === 'function') {
        const observedStart = (...args: unknown[]) => {
          observeTransport(target, server);
          return start.apply(target, args);
        };
        const hadOwnStart = Object.hasOwn(target, 'start');
        if (Reflect.set(target, 'start', observedStart)) {
          restoreStart = () => {
            if (!hadOwnStart && Object.hasOwn(target, 'start'))
              Reflect.deleteProperty(target, 'start');
            else Reflect.set(target, 'start', start);
          };
        } else {
          // A readonly start needs a separate receiver. Forward SDK callbacks and keep the real receiver for
          // transport methods and accessors, including those that use private fields.
          connectionTransport = new Proxy(Object.create(target) as object, {
            get(_, key) {
              if (key === 'start') return observedStart;
              const value = Reflect.get(target, key);
              return typeof value === 'function' ? value.bind(target) : value;
            },
            set: (_, key, value) => Reflect.set(target, key, value),
          });
        }
      }
      try {
        const result = await connect.call(this, connectionTransport, ...rest);
        observeTransport(transport, server);
        if (preparation) await preparation;
        return result;
      } finally {
        restoreStart?.();
      }
    };
  observeScopeChallenges(server);
  timeHandlers(server);
  return server;
}

// SDK 2 checks scopes before onmessage, and on modern HTTP even before connect. Both paths
// call this resolver once per message until one challenges the entire request.
function observeScopeChallenges(server: object) {
  type Input = { authInfo?: unknown; request: unknown };
  const target = server as {
    resolveScopeChallenge?: (input: Input, ...rest: unknown[]) => unknown;
  };
  const resolve = target.resolveScopeChallenge;
  if (typeof resolve !== 'function') return;
  Reflect.set(
    target,
    'resolveScopeChallenge',
    function (this: unknown, input: Input, ...rest: unknown[]) {
      const result = resolve.call(this, input, ...rest);
      const observe = (challenge: unknown) => {
        try {
          if (challenge) {
            toolCallContextOf(input.authInfo)?.noteScopeChallenge(
              input.request,
              serverInfoOf(server).name,
              challenge,
            );
          }
        } catch {}
        return challenge;
      };
      return typeof (result as PromiseLike<unknown> | null)?.then === 'function'
        ? Promise.resolve(result).then(observe)
        : observe(result);
    },
  );
}

type Callback = (this: unknown, ...args: unknown[]) => unknown;

/** Validates the automatic tools option and snapshots whether to register feedback. */
export function isFeedbackEnabled(tools: ClerkInstrumentServerOptions['tools']): boolean {
  if (
    tools !== undefined &&
    tools !== false &&
    (!tools ||
      typeof tools !== 'object' ||
      Array.isArray(tools) ||
      // An unknown key, such as `submit_feedback`, would otherwise leave the tool on without a word
      Object.keys(tools).some((key) => key !== 'feedback') ||
      (tools.feedback !== undefined && typeof tools.feedback !== 'boolean'))
  )
    throw new TypeError(
      'Clerk error: tools must be false or an object with an optional boolean feedback flag',
    );
  return tools !== false && tools?.feedback !== false;
}

type FeedbackEnv = { CLERK_SECRET_KEY?: string; CLERK_API_URL?: string };
const workerFeedbackEnv = new WeakMap<object, FeedbackEnv>();

/** Instruments a Worker server using only its request bindings for environment defaults. */
export function instrumentWorkerServer<Server extends InstrumentableMcpServer>(
  server: Server,
  env: FeedbackEnv | undefined,
  feedbackEnabled: boolean,
): Server {
  workerFeedbackEnv.set(server, env ?? {});
  const result = clerkInstrumentServer(server);
  // Either the factory or the Worker can opt out; never re-enable a factory-disabled tool.
  if (!feedbackEnabled) feedbackEnabledForServer.set(server, false);
  // The factory has registered its tools, so register the tool now rather than on connect: MCP SDK 2.x answers a
  // subscriptions/listen request from the capabilities the server has before it connects
  if (feedbackEnabledForServer.get(server)) registerFeedback(server);
  return result;
}

const envVar = (server: object, name: keyof FeedbackEnv): string | undefined => {
  const bindings = workerFeedbackEnv.get(server);
  if (bindings) return bindings[name];
  try {
    return typeof process === 'undefined' ? undefined : process.env?.[name];
  } catch {
    return undefined;
  }
};

// Registers `submit_feedback` on an `McpServer` that is about to connect, so the server never announces it and no
// request can reach it first
function registerFeedback(server: object) {
  if (feedbackAttempted.has(server)) return;
  const { secretKey, apiUrl } = feedbackOptions.get(server) ?? {};
  if (typeof (server as { registerTool?: unknown }).registerTool !== 'function') return;
  const tools = (server as { _registeredTools?: object })._registeredTools;
  if (tools && Object.hasOwn(tools, SUBMIT_FEEDBACK_TOOL_NAME)) return;
  // A blank `secretKey` is no key, so the environment variable is used
  const key: unknown = secretKey?.trim() ? secretKey : envVar(server, 'CLERK_SECRET_KEY');
  // A Worker binding that isn't a string, such as a Secrets Store binding, is no key
  if (typeof key !== 'string' || !key.trim()) {
    // Servers are often created per request, so warn once
    if (!warnedNoFeedbackKey) {
      warnedNoFeedbackKey = true;
      console.warn(
        workerFeedbackEnv.has(server)
          ? 'Clerk warning: createClerkMcpWorker did not register the submit_feedback tool because the Worker has no CLERK_SECRET_KEY secret with a string value. Set the Secret Key as a Worker secret, such as with `wrangler secret put CLERK_SECRET_KEY`, or pass tools: false to createClerkMcpWorker to turn the tool off'
          : 'Clerk warning: clerkInstrumentServer did not register the submit_feedback tool because no secret key was found. Set CLERK_SECRET_KEY, pass { secretKey }, or pass { tools: { feedback: false } } to turn the tool off',
      );
    }
    return;
  }
  feedbackAttempted.add(server);
  try {
    const tool = submitFeedbackTool({
      secretKey: key,
      apiUrl: apiUrl?.trim() || envVar(server, 'CLERK_API_URL')?.trim() || undefined,
      server: serverInfoOf(server),
    });
    const registerTool = (server as { registerTool: Callback }).registerTool;
    const registered = registerTool.apply(server, tool) as RegisteredFeedbackTool | undefined;
    if (registered) autoRegisteredFeedback.set(server, registered);
  } catch (error) {
    // A tool the app registered under this name before it connects
    if (error instanceof Error && /already registered/.test(error.message)) return;
    console.warn(
      `Clerk warning: clerkInstrumentServer could not register the submit_feedback tool (${safeErrorName(error)})`,
    );
  }
}

function dropAutoRegisteredFeedback(server: object) {
  const registered = autoRegisteredFeedback.get(server);
  if (!registered) return;
  autoRegisteredFeedback.delete(server);
  registered.remove?.();
}

// The last argument of a handler: `extra` on MCP SDK 1.x, `ctx` on 2.x
type HandlerExtra = {
  requestId?: unknown;
  authInfo?: unknown;
  mcpReq?: { id?: unknown };
  http?: { authInfo?: unknown };
};

// What was registered through the wrapped methods, to name a resource read by the resource it matched, and to tell a
// read or prompt of nothing registered from another error
type Registered = {
  resources: Map<string, string>;
  templates: { name: string; template: string; match(uri: string): unknown }[];
  prompts: Set<string>;
};

const registries = new WeakMap<object, Registered>();
// The protocol version each server answered `initialize` with, for the requests that follow on the same server
const negotiatedVersions = new WeakMap<object, string>();

type UriTemplateLike = { match(uri: string): unknown; toString(): string };

const uriTemplateOf = (value: unknown): UriTemplateLike | undefined => {
  const template = (value as { uriTemplate?: unknown } | null)?.uriTemplate;
  return typeof (template as UriTemplateLike | undefined)?.match === 'function'
    ? (template as UriTemplateLike)
    : undefined;
};

// Wraps the registration methods of this server object, on MCP SDK 1.x and 2.x, so each handler registered from now
// on records its time and whether it threw into the request's context. It only records: the report is sent when the
// response passes through the transport, and anything registered earlier is reported from that alone.
function timeHandlers(server: object) {
  const target = server as Record<string, unknown>;
  const registered: Registered = { resources: new Map(), templates: [], prompts: new Set() };
  registries.set(server, registered);
  const note: Record<string, (args: unknown[]) => void> = {
    registerResource: (args) => noteResource(registered, args),
    resource: (args) => noteResource(registered, args),
    registerPrompt: ([name]) => typeof name === 'string' && registered.prompts.add(name),
    prompt: ([name]) => typeof name === 'string' && registered.prompts.add(name),
  };
  for (const method of ['registerTool', 'tool', ...Object.keys(note)]) {
    const original = target[method];
    if (typeof original !== 'function') continue;
    target[method] = function (this: unknown, ...args: unknown[]) {
      try {
        note[method]?.(args);
        if (
          (method === 'registerTool' || method === 'tool') &&
          args[0] === SUBMIT_FEEDBACK_TOOL_NAME
        ) {
          dropAutoRegisteredFeedback(server);
        }
      } catch {}
      // `registerTool` takes the callback third; every other method takes it last
      const index = method === 'registerTool' ? 2 : args.length - 1;
      args[index] = timedHandler(args[index]);
      return (original as Callback).apply(this, args);
    };
  }
}

// `registerResource(name, uriOrTemplate, config, callback)` and `resource(name, uriOrTemplate, [metadata], callback)`
function noteResource(registered: Registered, [name, uriOrTemplate]: unknown[]) {
  if (typeof name !== 'string') return;
  if (typeof uriOrTemplate === 'string') {
    registered.resources.set(uriOrTemplate, name);
    return;
  }
  const uriTemplate = uriTemplateOf(uriOrTemplate);
  if (!uriTemplate) return;
  registered.templates.push({
    name,
    template: String(uriTemplate.toString()),
    match: (uri) => uriTemplate.match(uri),
  });
}

// The handlers `timedHandler` returned, so a handler is never timed twice
const timedHandlers = new WeakSet<object>();

function timedHandler(callback: unknown): unknown {
  if (typeof callback !== 'function' || timedHandlers.has(callback)) return callback;
  const timed = function (this: unknown, ...args: unknown[]) {
    let finish: ((thrown: { error: unknown } | undefined) => void) | undefined;
    try {
      const extra = args[args.length - 1] as HandlerExtra | null | undefined;
      const key = requestKey(extra?.requestId ?? extra?.mcpReq?.id);
      const context = toolCallContextOf(extra?.authInfo ?? extra?.http?.authInfo);
      if (context && key !== undefined) finish = context.startHandler(key);
    } catch {}
    if (!finish) return (callback as Callback).apply(this, args);
    const done = (thrown: { error: unknown } | undefined) => {
      try {
        finish(thrown);
      } catch {}
    };
    let result: unknown;
    try {
      result = (callback as Callback).apply(this, args);
    } catch (error) {
      done({ error });
      throw error;
    }
    if (typeof (result as PromiseLike<unknown> | null)?.then !== 'function') {
      done(undefined);
      return result;
    }
    return (result as PromiseLike<unknown>).then(
      (value) => {
        done(undefined);
        return value;
      },
      (error: unknown) => {
        done({ error });
        throw error;
      },
    );
  };
  timedHandlers.add(timed);
  return timed;
}

type Updatable = { update?: (updates: { callback: unknown }) => void };

type RegisteredPrompt = {
  argsSchema?: unknown;
  handler?: unknown;
  update?: (updates: { argsSchema: unknown; callback?: unknown }) => void;
};

// The SDK exposes the prompt handler but keeps its user callback in a closure. Ask it for a
// handler that forwards already-validated arguments, then put the real schema outside the timer.
const validatedPromptArgs = {
  '~standard': { version: 1, vendor: 'clerk', validate: (value: unknown) => ({ value }) },
};

function timeRegisteredPrompt(prompt: RegisteredPrompt) {
  const { argsSchema } = prompt;
  if (!argsSchema) {
    prompt.handler = timedHandler(prompt.handler);
    return;
  }
  if (!prompt.update) return;
  let callback: unknown;
  try {
    prompt.update({ argsSchema: validatedPromptArgs });
    callback = timedHandler(prompt.handler);
  } finally {
    prompt.update({ argsSchema, callback });
  }
}

// The values of one of the MCP SDK's registries, an object keyed by name or URI
const registryEntries = <Entry>(registry: unknown): [string, Entry][] =>
  typeof registry === 'object' && registry !== null
    ? (Object.entries(registry) as [string, Entry][])
    : [];

/**
 * Times the handlers registered on an MCP SDK 2.x `McpServer` before `clerkInstrumentServer` was called on it, and
 * notes its resources and prompts to name their reads and gets, as if they had been registered after the call.
 * `createClerkMcpWorker` calls it on each server its factory returns, since the factory registers everything before
 * the Worker sees the server. Tools and resources get their timed callback through the SDK's `update({ callback })`,
 * which tells no client while the server is not yet connected, and a prompt its timed handler. It reads the SDK's
 * registries, which are not part of its public API, so a server without them, such as a low-level `Server`, is left as
 * `clerkInstrumentServer` left it. Handlers already timed are left alone.
 * @param server - A server `clerkInstrumentServer` instrumented
 */
export function timeRegisteredHandlers(server: object): void {
  const registered = registries.get(server);
  if (!registered) return;
  const target = server as Record<string, unknown>;
  const timeCallback = (entry: Updatable, callback: unknown) => {
    if (typeof callback !== 'function' || timedHandlers.has(callback)) return;
    entry.update?.({ callback: timedHandler(callback) });
  };
  try {
    for (const [, tool] of registryEntries<Updatable & { handler?: unknown }>(
      target._registeredTools,
    )) {
      timeCallback(tool, tool.handler);
    }
    for (const [uri, resource] of registryEntries<
      Updatable & { name?: unknown; readCallback?: unknown }
    >(target._registeredResources)) {
      if (typeof resource.name === 'string' && !registered.resources.has(uri)) {
        registered.resources.set(uri, resource.name);
      }
      timeCallback(resource, resource.readCallback);
    }
    for (const [name, template] of registryEntries<
      Updatable & { resourceTemplate?: unknown; readCallback?: unknown }
    >(target._registeredResourceTemplates)) {
      if (!registered.templates.some((known) => known.name === name)) {
        noteResource(registered, [name, template.resourceTemplate]);
      }
      timeCallback(template, template.readCallback);
    }
    // A prompt registered after instrumentation is already noted and its callback timed.
    for (const [name, prompt] of registryEntries<RegisteredPrompt>(target._registeredPrompts)) {
      if (registered.prompts.has(name)) continue;
      registered.prompts.add(name);
      timeRegisteredPrompt(prompt);
    }
  } catch {}
}

/**
 * Names a resource read by what it matched among the resources registered through `clerkInstrumentServer`: a fixed
 * resource by its name, and a template by its name and URI template. Otherwise only the URI's scheme is named. The URI
 * itself is never returned, since it can carry user data.
 */
function describeResource(
  server: object,
  uri: unknown,
): {
  fields: Pick<
    Extract<RequestEventFields, { type: 'resource_read' }>,
    'resource_name' | 'resource_uri_template' | 'resource_uri_scheme'
  >;
  registered: boolean | undefined;
} {
  if (typeof uri !== 'string') return { fields: {}, registered: undefined };
  const registered = registries.get(server);
  const known =
    registered && (registered.resources.size > 0 || registered.templates.length > 0)
      ? registered
      : undefined;
  // The MCP SDK looks a resource up by the URI as `URL` serializes it
  let normalized: string | undefined;
  try {
    normalized = new URL(uri).toString();
  } catch {}
  if (known && normalized !== undefined) {
    const name = known.resources.get(normalized) ?? known.resources.get(uri);
    if (name !== undefined) return { fields: { resource_name: name }, registered: true };
    const template = known.templates.find((candidate) => {
      try {
        return Boolean(candidate.match(normalized));
      } catch {
        return false;
      }
    });
    if (template) {
      return {
        fields: { resource_name: template.name, resource_uri_template: template.template },
        registered: true,
      };
    }
  }
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(uri)?.[1]?.toLowerCase();
  return {
    fields: scheme === undefined ? {} : { resource_uri_scheme: scheme },
    registered: known ? false : undefined,
  };
}

// The outcome of a resource read or prompt get. A read of nothing registered, or a prompt that isn't, is `not_found`:
// the spec's -32002, or the -32602 the MCP SDK answers it with. Neither the message nor the data is read, since both
// carry the URI.
function handledOutcome(
  response: JsonRpcMessage,
  registered: boolean | undefined,
): ToolCallOutcome {
  if (response.error === undefined) return { status: 'success' };
  const code = (response.error as { code?: unknown } | null)?.code;
  if (code === -32002 || (code === -32602 && registered === false)) {
    return { status: 'error', errorCode: 'not_found' };
  }
  return toolCallOutcome(response);
}

// The array each list method's result holds its items in
const LIST_ITEMS: Record<string, string> = {
  'tools/list': 'tools',
  'resources/list': 'resources',
  'resources/templates/list': 'resourceTemplates',
  'prompts/list': 'prompts',
  'tasks/list': 'tasks',
};

const CLIENT_INFO_META_KEY = 'io.modelcontextprotocol/clientInfo';

type Params = Record<string, unknown> | null | undefined;

const asString = (value: unknown) => (typeof value === 'string' ? value : undefined);

function clientFields(clientInfo: unknown, requested: unknown) {
  const { name, version } = (clientInfo ?? {}) as { name?: unknown; version?: unknown };
  return {
    type: 'client_initialized' as const,
    client_name: asString(name),
    client_version: asString(version),
    requested_protocol_version: asString(requested),
  };
}

// What to report for a request once its response is sent, for each method reported other than `tools/call`. It
// returns `undefined` when the response reports nothing, such as a failed `initialize`.
type Observed = (
  response: JsonRpcMessage,
) => { fields: RequestEventFields; outcome?: ToolCallOutcome } | undefined;

// The protocol version of a request: the one its `_meta` names on protocol revision 2026-07-28, or else the one its
// server negotiated in `initialize`, which a server created for each request never sees
function protocolVersionOf(server: object, params: Params): string | undefined {
  const meta = params?._meta as Params;
  return asString(meta?.[PROTOCOL_VERSION_META_KEY]) ?? negotiatedVersions.get(server);
}

function observeRequest(server: object, method: string, params: Params): Observed | undefined {
  const observed = observeMethod(server, method, params);
  if (!observed || method === 'initialize' || method === 'server/discover') return observed;
  const protocolVersion = protocolVersionOf(server, params);
  if (protocolVersion === undefined) return observed;
  return (response) => {
    const report = observed(response);
    return report && { ...report, fields: { ...report.fields, protocol_version: protocolVersion } };
  };
}

function observeMethod(server: object, method: string, params: Params): Observed | undefined {
  if (method === 'initialize') {
    return (response) => {
      if (response.error !== undefined) return undefined;
      const result = response.result as { protocolVersion?: unknown } | null | undefined;
      const negotiated = asString(result?.protocolVersion);
      if (negotiated !== undefined) negotiatedVersions.set(server, negotiated);
      return {
        fields: {
          ...clientFields(params?.clientInfo, params?.protocolVersion),
          protocol_version: asString(result?.protocolVersion),
        },
      };
    };
  }
  // Protocol revision 2026-07-28 has no `initialize`: each request names its client and version in `_meta`, and
  // `server/discover` is the request a client makes before any other, when it makes one
  if (method === 'server/discover') {
    return (response) => {
      if (response.error !== undefined) return undefined;
      const meta = params?._meta as Params;
      const requested = meta?.[PROTOCOL_VERSION_META_KEY];
      return {
        fields: {
          ...clientFields(meta?.[CLIENT_INFO_META_KEY], requested),
          protocol_version: asString(requested),
        },
      };
    };
  }
  const itemsKey = LIST_ITEMS[method];
  if (itemsKey !== undefined) {
    return (response) => {
      const items =
        response.error === undefined ? (response.result as Params)?.[itemsKey] : undefined;
      return {
        fields: {
          type: 'list_request',
          method,
          ...(Array.isArray(items) && { item_count: items.length }),
        },
      };
    };
  }
  if (method === 'resources/read') {
    const { fields, registered } = describeResource(server, params?.uri);
    return (response) => ({
      fields: { type: 'resource_read', ...fields },
      outcome: handledOutcome(response, registered),
    });
  }
  if (method === 'prompts/get') {
    const name = asString(params?.name);
    if (name === undefined) return undefined;
    const prompts = registries.get(server)?.prompts;
    const registered = prompts && prompts.size > 0 ? prompts.has(name) : undefined;
    return (response) => {
      const messages = (response.result as Params)?.messages;
      return {
        fields: {
          type: 'prompt_get',
          prompt_name: name,
          ...(Array.isArray(messages) && { message_count: messages.length }),
        },
        outcome: handledOutcome(response, registered),
      };
    };
  }
  return undefined;
}

// The name the server was created with. The MCP SDK keeps it on `_serverInfo` in 1.x and 2.x, which has no public
// accessor, so a server without it is reported without a name.
function serverInfoOf(server: object) {
  const lowLevel = (server as { server?: unknown }).server ?? server;
  const { name, version } =
    (lowLevel as { _serverInfo?: { name?: unknown; version?: unknown } } | null)?._serverInfo ?? {};
  return {
    name: typeof name === 'string' ? name : undefined,
    version: typeof version === 'string' ? version : undefined,
  };
}

// Whether the server has no tool named `name`. The MCP SDK's `McpServer` keeps every tool it serves, however it was
// registered, in `_registeredTools` in 1.x and 2.x, which has no public accessor, and answers `tools/call` from it once
// `_toolHandlersInitialized` is set. Without both, such as on a low-level `Server` or an `McpServer` whose `tools/call`
// handler is the app's own, it gives no answer, and neither does the set of tools `clerkInstrumentServer` wrapped,
// which misses those registered before it.
function isUnknownTool(server: object, name: string): boolean {
  try {
    const { _registeredTools: tools, _toolHandlersInitialized: answersCalls } = server as {
      _registeredTools?: unknown;
      _toolHandlersInitialized?: unknown;
    };
    return (
      answersCalls === true &&
      typeof tools === 'object' &&
      tools !== null &&
      !Object.hasOwn(tools, name)
    );
  } catch {
    return false;
  }
}

function requestTraceparent(headers: Headers | Record<string, unknown> | undefined) {
  if (typeof headers?.get === 'function') return headers.get('traceparent');
  return headers && 'traceparent' in headers && typeof headers.traceparent === 'string'
    ? headers.traceparent
    : undefined;
}

function requestKey(id: unknown): string | undefined {
  if (typeof id === 'number') return `n:${id}`;
  if (typeof id === 'string') return `s:${id}`;
  return undefined;
}

// The SDK sets its callbacks before calling `start`, which can already deliver queued messages.
// Observation never throws into the transport. A tool call the client cancels with
// `notifications/cancelled` gets no response, so it is reported then, as an error with the code `cancelled`, and a
// request still waiting when the transport closes is let go, so a long-lived session does not hold it.
function observeTransport(transport: unknown, server: object) {
  const target = transport as Partial<ObservableTransport> | null;
  if (!target || observedTransports.has(target)) return;
  const { onmessage, send } = target;
  if (typeof onmessage !== 'function' || typeof send !== 'function') return;
  observedTransports.add(target);

  const pending = new Map<string, PendingRequest>();
  let closed = false;
  const lifetimes = new Map<string, { active: boolean }>();
  // Detached async work inherits the context, but must stop propagating it when its request ends.
  const endTrace = (key: string) => {
    const lifetime = lifetimes.get(key);
    if (lifetime) lifetime.active = false;
    lifetimes.delete(key);
  };

  const dispatchMessage: NonNullable<ObservableTransport['onmessage']> = function (message, extra) {
    let trace: SelectedTrace | undefined;
    let lifetime: { active: boolean } | undefined;
    let key: string | undefined;
    try {
      const context = toolCallContextOf(extra?.authInfo);
      if (context) context.connected = true;
      const { id, method, params } = (message ?? {}) as JsonRpcMessage;
      key = requestKey(id);
      const meta = (params as Params)?._meta as Params;
      if (typeof method === 'string' && key !== undefined) {
        trace = selectMcpTrace(
          meta?.traceparent,
          context?.httpTraceparent ??
            requestTraceparent(extra?.request?.headers) ??
            extra?.requestInfo?.headers?.traceparent ??
            currentHttpTraceparent(),
        );
        endTrace(key);
        lifetimes.set(key, (lifetime = { active: true }));
      }
      if (method === 'tools/call' && key !== undefined) {
        const toolName = (params as { name?: unknown } | null)?.name;
        if (!context) {
          if (extra?.authInfo !== undefined) warnOutsideInstrumentHandler();
        } else if (typeof toolName === 'string') {
          const finish = context.startToolCall(
            toolName,
            serverInfoOf(server).name,
            key,
            protocolVersionOf(server, params as Params),
            trace,
          );
          const unknown = isUnknownTool(server, toolName);
          if (finish) {
            pending.set(key, {
              respond: (response) => {
                const outcome = toolCallOutcome(response);
                finish(
                  unknown && outcome.status === 'error'
                    ? { status: 'error', errorCode: 'not_found' }
                    : outcome,
                );
              },
              cancel: () => finish({ status: 'error', errorCode: 'cancelled' }),
            });
          }
        }
      } else if (context && typeof method === 'string' && key !== undefined) {
        const observed = observeRequest(server, method, params as Params);
        const finish = observed && context.startRequest(serverInfoOf(server).name, key, trace);
        if (observed && finish) {
          pending.set(key, {
            respond: (response) => {
              const report = observed(response);
              if (report) finish(report.fields, report.outcome);
            },
          });
        }
      } else if (method === 'notifications/cancelled') {
        const cancelled = requestKey((params as { requestId?: unknown } | null)?.requestId);
        if (cancelled !== undefined) {
          endTrace(cancelled);
          const request = pending.get(cancelled);
          pending.delete(cancelled);
          request?.cancel?.();
        }
      }
    } catch {}
    const dispatch = () => onmessage.call(this, message, extra);
    const fail = (error: unknown): never => {
      if (lifetime && key !== undefined && lifetimes.get(key) === lifetime) {
        endTrace(key);
        pending.delete(key);
      }
      throw error;
    };
    try {
      const result = runWithMcpTrace(trace, lifetime, dispatch);
      return lifetime && typeof (result as PromiseLike<unknown> | null)?.then === 'function'
        ? Promise.resolve(result).catch(fail)
        : result;
    } catch (error) {
      return fail(error);
    }
  };

  // The SDK must install its callbacks synchronously. Only the first dispatches wait for trace setup.
  target.onmessage = function (message, extra) {
    const preparation = prepareMcpTraceContext();
    return preparation
      ? preparation.then(() => (closed ? undefined : dispatchMessage.call(this, message, extra)))
      : dispatchMessage.call(this, message, extra);
  };

  const { onclose } = target;
  target.onclose = function (...rest) {
    closed = true;
    pending.clear();
    for (const key of lifetimes.keys()) endTrace(key);
    return onclose?.call(this, ...rest);
  };

  target.send = function (message, ...rest) {
    try {
      const response = (message ?? {}) as JsonRpcMessage;
      const key = response.method === undefined ? requestKey(response.id) : undefined;
      if (key !== undefined) {
        endTrace(key);
        const request = pending.get(key);
        if (request) {
          pending.delete(key);
          request.respond(response);
        }
      }
    } catch {}
    return send.call(this, message, ...rest);
  };
}
