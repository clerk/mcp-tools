// Observes the tool calls and other requests of an MCP server. Exported from the core subpath and every adapter.
import {
  PROTOCOL_VERSION_META_KEY,
  type RequestEventFields,
  type ToolCallOutcome,
  toolCallContextOf,
  toolCallOutcome,
  warnOutsideInstrumentHandler,
} from './tool-call-reporting';

/**
 * An MCP server `clerkInstrumentServer` can instrument: anything with the `connect` method of the MCP SDK's `McpServer`
 * and low-level `Server`, on SDK 1.x and 2.x.
 */
export type InstrumentableMcpServer = {
  connect(...args: never[]): Promise<unknown>;
};

type JsonRpcMessage = {
  id?: unknown;
  method?: unknown;
  params?: unknown;
  result?: unknown;
  error?: unknown;
};

type ObservableTransport = {
  onmessage?: (this: unknown, message: unknown, extra?: { authInfo?: unknown }) => unknown;
  onclose?: (this: unknown, ...rest: unknown[]) => unknown;
  send: (this: unknown, message: unknown, ...rest: unknown[]) => Promise<unknown>;
};

// A request waiting for its response: what to report once it is sent, and, for a tool call, once the client cancels it
type PendingRequest = { respond: (response: JsonRpcMessage) => void; cancel?: () => void };

const instrumentedServers = new WeakSet<object>();
const observedTransports = new WeakSet<object>();

/**
 * Lets Clerk see the tool calls and other requests of an MCP server that `clerkInstrumentHandler` serves, to report
 * them when its `reporting` option is on. Call it once on each server: in the factory you give the MCP SDK's
 * `createMcpHandler`, or in the callback of `createMcpHandler` from `mcp-handler`. It works whether called before or
 * after registering tools, resources, and prompts, or after `server.connect(transport)` before messages arrive. It
 * changes nothing a client sees, and a second call on the same server does nothing.
 *
 * It wraps `connect` on this server object only (and observes any transport already connected to it), then wraps the
 * `onmessage` and `send` of each transport, so it works the same with every MCP SDK version and with servers that
 * `mcp-handler` creates. Besides tool calls, it reports each `initialize` (and, on protocol revision 2026-07-28,
 * `server/discover`) with the client's name and version, each list request with its item count, and each resource read
 * and prompt get. A tool call that a request without `clerkInstrumentHandler` sends with auth info, such as through
 * `mcpAuth`, logs a one-time `Clerk warning:`.
 *
 * On `McpServer`, it also observes tool, resource, and prompt execution (including handlers registered before the call
 * or updated later via `update({ callback })`), so each handler reports how long it ran, and reports a handler that
 * threw as an error with the code `thrown:<ErrorClass>`, the error's class name and never its message. A resource read
 * is reported by the name and URI template of the registered resource it matched, and otherwise by the URI's scheme
 * alone: the URI a client asked for is never sent.
 * @param server - An MCP SDK `McpServer` or low-level `Server`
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
): Server {
  const connect = (server as { connect?: unknown } | null)?.connect;
  if (typeof connect !== 'function') {
    throw new Error(
      'Clerk error: clerkInstrumentServer takes an MCP server, such as new McpServer(...) or the server mcp-handler passes to its callback',
    );
  }
  if (instrumentedServers.has(server)) return server;
  instrumentedServers.add(server);

  (server as unknown as { connect: (...args: unknown[]) => Promise<unknown> }).connect =
    async function (this: unknown, transport: unknown, ...rest: unknown[]) {
      const result = await connect.call(this, transport, ...rest);
      observeTransport(transport, server);
      return result;
    };
  const lowLevel = (server as { server?: unknown }).server ?? server;
  const existingTransport = (lowLevel as { transport?: unknown } | null)?.transport;
  if (existingTransport) observeTransport(existingTransport, server);
  timeHandlers(server);
  return server;
}

type Callback = (this: unknown, ...args: unknown[]) => unknown;

// The last argument of a handler: `extra` on MCP SDK 1.x, `ctx` on 2.x
type HandlerExtra = {
  requestId?: unknown;
  authInfo?: unknown;
  mcpReq?: { id?: unknown };
  http?: { authInfo?: unknown };
};

// Fallback record for custom servers without McpServer's internal `_registered*` maps
type Registered = {
  resources: Map<string, string>;
  templates: { name: string; template: string; match(uri: string): unknown }[];
  prompts: Set<string>;
};

const registries = new WeakMap<object, Registered>();
// The protocol version each server answered `initialize` with, for the requests that follow on the same server
const negotiatedVersions = new WeakMap<object, string>();
const timedCallbacks = new WeakSet<Callback>();
const wrappedUpdates = new WeakSet<Callback>();
// Prompts whose inner callback is already timed (registered after instrumentation, or updated via `update({ callback })`),
// so we don't double-wrap or re-wrap `entry.handler` around SDK 2.x argument validation.
const wrappedPromptEntries = new WeakSet<object>();

type UriTemplateLike = { match(uri: string): unknown; toString(): string };

const uriTemplateOf = (value: unknown): UriTemplateLike | undefined => {
  const template = (value as { uriTemplate?: unknown } | null)?.uriTemplate;
  return typeof (template as UriTemplateLike | undefined)?.match === 'function'
    ? (template as UriTemplateLike)
    : undefined;
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

function wrapUpdate(
  entry: unknown,
  onAfterUpdate?: (target: Record<string, unknown>, hadCallback: boolean) => void,
) {
  try {
    if (!isPlainObject(entry)) return;
    const originalUpdate = entry.update;
    if (typeof originalUpdate !== 'function' || wrappedUpdates.has(originalUpdate as Callback)) {
      return;
    }
    const wrappedUpdate: Callback = function (this: unknown, updates: unknown, ...rest: unknown[]) {
      let hadCallback = false;
      let nextUpdates = updates;
      if (isPlainObject(updates) && typeof updates.callback === 'function') {
        hadCallback = true;
        nextUpdates = { ...updates, callback: timedHandler(updates.callback) };
      }
      const result = (originalUpdate as Callback).call(this, nextUpdates, ...rest);
      try {
        onAfterUpdate?.(entry, hadCallback);
      } catch {}
      return result;
    };
    wrappedUpdates.add(wrappedUpdate);
    entry.update = wrappedUpdate;
  } catch {}
}

function wrapRegisteredResource(entry: unknown) {
  try {
    if (!isPlainObject(entry)) return;
    if (typeof entry.readCallback === 'function') {
      entry.readCallback = timedHandler(entry.readCallback);
    }
    wrapUpdate(entry);
  } catch {}
}

function wrapRegisteredPrompt(entry: unknown) {
  try {
    if (!isPlainObject(entry)) return;
    if (typeof entry.callback === 'function') {
      entry.callback = timedHandler(entry.callback);
    } else if (typeof entry.handler === 'function' && !wrappedPromptEntries.has(entry)) {
      entry.handler = timedHandler(entry.handler, { ignoreInvalidParams: true });
    }
    wrapUpdate(entry, (targetEntry, hadCallback) => {
      if (hadCallback) {
        wrappedPromptEntries.add(targetEntry);
      } else if (
        !wrappedPromptEntries.has(targetEntry) &&
        typeof targetEntry.handler === 'function'
      ) {
        // SDK 2.x regenerates `entry.handler` from its closed-over callback on `update({ argsSchema })`
        targetEntry.handler = timedHandler(targetEntry.handler, { ignoreInvalidParams: true });
      }
    });
  } catch {}
}

// Wraps tool execution (`executeToolHandler` on McpServer, or `registerTool`/`tool` as fallback) and resource/prompt
// handlers (retroactively for entries already registered, plus future registrations and `update()` calls).
function timeHandlers(server: object) {
  const target = server as Record<string, unknown>;
  const registered: Registered = { resources: new Map(), templates: [], prompts: new Set() };
  registries.set(server, registered);

  let wrapsExecuteToolHandler = false;
  try {
    if (typeof target.executeToolHandler === 'function') {
      target.executeToolHandler = timedHandler(target.executeToolHandler);
      wrapsExecuteToolHandler = true;
    }
  } catch {}

  try {
    if (isPlainObject(target._registeredResources)) {
      for (const entry of Object.values(target._registeredResources)) wrapRegisteredResource(entry);
    }
    if (isPlainObject(target._registeredResourceTemplates)) {
      for (const entry of Object.values(target._registeredResourceTemplates)) {
        wrapRegisteredResource(entry);
      }
    }
    if (isPlainObject(target._registeredPrompts)) {
      for (const entry of Object.values(target._registeredPrompts)) wrapRegisteredPrompt(entry);
    }
  } catch {}

  const methods = [
    ...(wrapsExecuteToolHandler ? [] : ['registerTool', 'tool']),
    'registerResource',
    'resource',
    'registerPrompt',
    'prompt',
  ];
  for (const method of methods) {
    const original = target[method];
    if (typeof original !== 'function') continue;
    const isResource = method === 'registerResource' || method === 'resource';
    const isPrompt = method === 'registerPrompt' || method === 'prompt';
    target[method] = function (this: unknown, ...args: unknown[]) {
      try {
        if (isResource && !isPlainObject(target._registeredResources)) {
          noteResource(registered, args);
        } else if (isPrompt && !isPlainObject(target._registeredPrompts)) {
          const [name] = args;
          if (typeof name === 'string') registered.prompts.add(name);
        }
      } catch {}
      // `registerTool` takes the callback third; every other method takes it last
      const index = method === 'registerTool' ? 2 : args.length - 1;
      args[index] = timedHandler(args[index]);
      const entry = (original as Callback).apply(this, args);
      if (isResource) wrapUpdate(entry);
      if (isPrompt) {
        if (isPlainObject(entry)) wrappedPromptEntries.add(entry);
        wrapUpdate(entry, (targetEntry) => wrappedPromptEntries.add(targetEntry));
      }
      return entry;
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

function timedHandler(callback: unknown, options?: { ignoreInvalidParams?: boolean }): unknown {
  if (typeof callback !== 'function' || timedCallbacks.has(callback as Callback)) return callback;
  const ignoreInvalidParams = options?.ignoreInvalidParams === true;
  const wrapped: Callback = function (this: unknown, ...args: unknown[]) {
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
        if (
          ignoreInvalidParams &&
          thrown &&
          isPlainObject(thrown.error) &&
          thrown.error.code === -32602
        ) {
          return;
        }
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
  timedCallbacks.add(wrapped);
  return wrapped;
}

/**
 * Names a resource read by what it matched among the server's registered resources: a fixed resource by its name, and a
 * template by its name and URI template. Otherwise only the URI's scheme is named. The URI itself is never returned,
 * since it can carry user data.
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
  // The MCP SDK looks a resource up by the URI as `URL` serializes it
  let normalized: string | undefined;
  try {
    normalized = new URL(uri).toString();
  } catch {}
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(uri)?.[1]?.toLowerCase();
  const schemeFields = scheme === undefined ? {} : { resource_uri_scheme: scheme };

  try {
    const {
      _registeredResources: resources,
      _registeredResourceTemplates: templates,
      _resourceHandlersInitialized: answersReads,
    } = server as {
      _registeredResources?: unknown;
      _registeredResourceTemplates?: unknown;
      _resourceHandlersInitialized?: unknown;
    };
    if (isPlainObject(resources) || isPlainObject(templates)) {
      if (normalized !== undefined) {
        if (isPlainObject(resources)) {
          const entry = Object.hasOwn(resources, normalized)
            ? resources[normalized]
            : Object.hasOwn(resources, uri)
              ? resources[uri]
              : undefined;
          if (isPlainObject(entry) && typeof entry.name === 'string') {
            return { fields: { resource_name: entry.name }, registered: true };
          }
        }
        if (isPlainObject(templates)) {
          for (const [name, entry] of Object.entries(templates)) {
            const uriTemplate = uriTemplateOf(
              isPlainObject(entry) ? entry.resourceTemplate : undefined,
            );
            if (!uriTemplate) continue;
            let matched = false;
            try {
              matched = Boolean(uriTemplate.match(normalized));
            } catch {}
            if (matched) {
              return {
                fields: {
                  resource_name: name,
                  resource_uri_template: String(uriTemplate.toString()),
                },
                registered: true,
              };
            }
          }
        }
      }
      return { fields: schemeFields, registered: answersReads === true ? false : undefined };
    }
  } catch {}

  const registered = registries.get(server);
  const known =
    registered && (registered.resources.size > 0 || registered.templates.length > 0)
      ? registered
      : undefined;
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
  return {
    fields: schemeFields,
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
      if (response.error !== undefined) return undefined;
      const items = (response.result as Params)?.[itemsKey];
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
    const registered = isPromptRegistered(server, name);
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

function isPromptRegistered(server: object, name: string): boolean | undefined {
  try {
    const { _registeredPrompts: prompts, _promptHandlersInitialized: answersGets } = server as {
      _registeredPrompts?: unknown;
      _promptHandlersInitialized?: unknown;
    };
    if (isPlainObject(prompts)) {
      return answersGets === true ? Object.hasOwn(prompts, name) : undefined;
    }
  } catch {}
  const prompts = registries.get(server)?.prompts;
  return prompts && prompts.size > 0 ? prompts.has(name) : undefined;
}

// The name the server was created with. The MCP SDK keeps it on `_serverInfo` in 1.x and 2.x, which has no public
// accessor, so a server without it is reported without a name.
function serverNameOf(server: object): string | undefined {
  const lowLevel = (server as { server?: unknown }).server ?? server;
  const name = (lowLevel as { _serverInfo?: { name?: unknown } } | null)?._serverInfo?.name;
  return typeof name === 'string' ? name : undefined;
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

function requestKey(id: unknown): string | undefined {
  if (typeof id === 'number') return `n:${id}`;
  if (typeof id === 'string') return `s:${id}`;
  return undefined;
}

// The server sets `onmessage` and `onclose` while connecting, so they are wrapped after `connect` resolves, before the
// transport delivers any message. Observation never throws into the transport. A tool call the client cancels with
// `notifications/cancelled` gets no response, so it is reported then, as an error with the code `cancelled`, and a
// request still waiting when the transport closes is let go, so a long-lived session does not hold it.
function observeTransport(transport: unknown, server: object) {
  const target = transport as Partial<ObservableTransport> | null;
  if (!target || observedTransports.has(target)) return;
  const { onmessage, send } = target;
  if (typeof onmessage !== 'function' || typeof send !== 'function') return;
  observedTransports.add(target);

  const pending = new Map<string, PendingRequest>();

  target.onmessage = function (message, extra) {
    try {
      const context = toolCallContextOf(extra?.authInfo);
      if (context) context.connected = true;
      const { id, method, params } = (message ?? {}) as JsonRpcMessage;
      const key = requestKey(id);
      if (method === 'tools/call' && key !== undefined) {
        const toolName = (params as { name?: unknown } | null)?.name;
        if (!context) {
          if (extra?.authInfo !== undefined) warnOutsideInstrumentHandler();
        } else if (typeof toolName === 'string') {
          const finish = context.startToolCall(
            toolName,
            serverNameOf(server),
            key,
            protocolVersionOf(server, params as Params),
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
        const finish = observed && context.startRequest(serverNameOf(server), key);
        if (observed && finish) {
          pending.set(key, {
            respond: (response) => {
              const report = observed(response);
              if (report) finish(report.fields, report.outcome);
            },
          });
        }
      } else if (method === 'notifications/cancelled' && pending.size > 0) {
        const cancelled = requestKey((params as { requestId?: unknown } | null)?.requestId);
        const request = cancelled === undefined ? undefined : pending.get(cancelled);
        if (request && cancelled !== undefined) {
          pending.delete(cancelled);
          request.cancel?.();
        }
      }
    } catch {}
    return onmessage.call(this, message, extra);
  };

  const { onclose } = target;
  target.onclose = function (...rest) {
    pending.clear();
    return onclose?.call(this, ...rest);
  };

  target.send = function (message, ...rest) {
    try {
      if (pending.size > 0) {
        const response = (message ?? {}) as JsonRpcMessage;
        const key = response.method === undefined ? requestKey(response.id) : undefined;
        const request = key === undefined ? undefined : pending.get(key);
        if (request && key !== undefined) {
          pending.delete(key);
          request.respond(response);
        }
      }
    } catch {}
    return send.call(this, message, ...rest);
  };
}
