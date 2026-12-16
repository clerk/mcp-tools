import { AsyncLocalStorage } from 'node:async_hooks';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import {
  McpServer as McpServerV2,
  ResourceTemplate as ResourceTemplateV2,
  createMcpHandler,
} from '@modelcontextprotocol/server';
import { type Context, ROOT_CONTEXT, context, trace } from '@opentelemetry/api';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import express from 'express';
import { Hono } from 'hono';
import { createMcpHandler as createVercelMcpHandler } from 'mcp-handler';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { z } from 'zod/v4';
import { createBackendApiClient } from '../backend-api';
import * as expressAdapter from '../express';
import { FeedbackSubmissionError, submitFeedback } from '../feedback';
import * as fetchEntry from '../fetch';
import { fetchFrontendApi } from '../frontend-api';
import * as honoAdapter from '../hono';
import { ERROR_CODE_META_KEY } from '../mcp-tool';
import * as nextAdapter from '../next';
import {
  clerkInstrumentServer,
  fetchAuthorizationServerMetadata,
  getMcpTraceContext,
  requireAdditionalScopes,
} from '../server';
import {
  beginToolCallContext,
  createReporter,
  reportAuthFailure,
  resolveReporting,
  toolCallOutcome,
} from '../tool-call-reporting';
import golden from './fixtures/mcp-events.golden.json';
import { connectOAuthClient, withListening } from './mcp-harness';

vi.mock('../frontend-api');

const RESOURCE_URL = 'https://mcp.example.com/mcp';
const USER_ID = 'user_2xhFjEI5X2qWRvtV13BzSj8H6Dk';
const TOKEN_ID = 'oat_2xhFjEI5X2qWRvtV13BzSj8H6Dk';
const CLIENT_ID = 'Ab12Cd34Ef56Gh78';
const ORG_ID = 'org_2xhFjEI5X2qWRvtV13BzSj8H6Dk';
const USER_AGENT = 'claude-code/2.1.0';
const SECRET_KEY = 'sk_test_reporting';
const PUBLISHABLE_KEY = 'pk_test_Y2xlcmsuZXhhbXBsZS5jb20k';
const SESSION_ID = '3f1c9a2e-6b7d-4e8f-9a0b-1c2d3e4f5a6b';
const META_TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const HEADER_TRACE_ID = 'a0892f3577b34da6a3ce929d0e0e4700';
const META_TRACEPARENT = `00-${META_TRACE_ID}-00f067aa0ba902b7-01`;
const HEADER_TRACEPARENT = `00-${HEADER_TRACE_ID}-00f067aa0ba902b7-00`;
const ZERO_TRACEPARENT = `00-${'0'.repeat(32)}-00f067aa0ba902b7-01`;
const HEADER_TRACE = { traceId: HEADER_TRACE_ID, traceIdSource: 'caller' };
const META_TRACE = { traceId: META_TRACE_ID, traceIdSource: 'caller' };
const GENERATED_TRACE = {
  traceId: expect.stringMatching(/^(?!0{32})[a-f0-9]{32}$/),
  traceIdSource: 'generated',
};

const clerkClient = {
  authenticateRequest: async () => ({
    isAuthenticated: true as const,
    toAuth: () => ({
      isAuthenticated: true,
      tokenType: 'oauth_token',
      id: TOKEN_ID,
      subject: USER_ID,
      userId: USER_ID,
      clientId: CLIENT_ID,
      orgId: ORG_ID,
      scopes: ['profile'],
      getToken: async () => 'token',
    }),
  }),
};

const IDENTITY = {
  user_id: USER_ID,
  client_id: CLIENT_ID,
  oauth_access_token_id: TOKEN_ID,
  org_id: ORG_ID,
};

type ReportBody = { events: Record<string, unknown>[]; sdk: { name: string; version: string } };

function reportSink(status = 202, accepted?: number) {
  const bodies: ReportBody[] = [];
  const requests: { url: string; authorization: string | null }[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    requests.push({
      url: String(input),
      authorization: new Headers(init?.headers).get('authorization'),
    });
    const body = JSON.parse(String(init?.body)) as ReportBody;
    bodies.push(body);
    return Response.json(
      { object: 'mcp_event_ingestion', accepted: accepted ?? body.events.length },
      { status },
    );
  });
  const events = (type?: string) =>
    bodies
      .flatMap((body) => body.events)
      .filter((event) => type === undefined || event.type === type);
  return { fetch, bodies, requests, events, calls: () => events('tool_call') };
}

const typesOf = (value: object) =>
  Object.fromEntries(Object.entries(value).map(([key, field]) => [key, typeof field]));

const REQUIRED_FIELDS: Record<string, string[]> = {
  tool_call: ['type', 'occurred_at', 'tool_name', 'status', 'duration_ms'],
  auth_challenge: ['type', 'occurred_at', 'reason', 'http_status'],
  auth_failure: ['type', 'occurred_at', 'reason', 'http_status'],
  client_initialized: ['type', 'occurred_at'],
  list_request: ['type', 'occurred_at', 'method'],
  resource_read: ['type', 'occurred_at', 'status', 'duration_ms'],
  prompt_get: ['type', 'occurred_at', 'prompt_name', 'status', 'duration_ms'],
};

/**
 * Checks each batch against the golden batch that the bapi-proxy suite in clerk/cloudflare-workers posts to
 * `POST /v1/mcp_events`: every field an event sends is in a golden event of its type (and, for an event with a
 * status, its status), with the same type, and the required fields are there. `exact` requires a golden event with
 * exactly the event's fields.
 */
function expectGoldenShape(bodies: ReportBody[], { exact = false } = {}) {
  expect(bodies.length).toBeGreaterThan(0);
  for (const body of bodies) {
    expect(Object.keys(body).sort()).toEqual(Object.keys(golden).sort());
    expect(typesOf(body.sdk)).toEqual(typesOf(golden.sdk));
    for (const event of body.events) {
      expect(event.traceId).toMatch(/^(?!0{32})[a-f0-9]{32}$/);
      expect(['caller', 'generated']).toContain(event.traceIdSource);
      const keys = Object.keys(event);
      const match = (golden.events as Record<string, unknown>[]).find(
        (candidate) =>
          candidate.type === event.type &&
          (event.status === undefined || candidate.status === event.status) &&
          (exact
            ? Object.keys(candidate).sort().join() === [...keys].sort().join()
            : keys.every((key) => key in candidate)),
      );
      expect(match, `a golden event with the fields of ${JSON.stringify(event)}`).toBeDefined();
      expect(typesOf(match!)).toMatchObject(typesOf(event));
      expect(keys).toEqual(
        expect.arrayContaining(REQUIRED_FIELDS[String(event.type)] ?? ['unknown type']),
      );
    }
  }
}

function registerTools(
  server: Pick<McpServer, 'registerTool'> | Pick<McpServerV2, 'registerTool'>,
) {
  const register = server.registerTool.bind(server) as McpServer['registerTool'];
  register('ping', { description: 'Replies with pong' }, async () => ({
    content: [{ type: 'text', text: 'pong' }],
  }));
  register('fail', { description: 'Fails with a code' }, async () => ({
    isError: true,
    content: [{ type: 'text', text: 'The upstream timed out' }],
    _meta: { [ERROR_CODE_META_KEY]: 'upstream_timeout' },
  }));
}

function sdkV2Handler(instrument = true, setup: (server: McpServerV2) => void = registerTools) {
  return createMcpHandler(() => {
    const server = new McpServerV2({ name: 'acme-mcp', version: '1.0.0' });
    if (instrument) clerkInstrumentServer(server);
    setup(server);
    return server;
  });
}

function withTraceparent(init?: RequestInit): RequestInit {
  const headers = new Headers(init?.headers);
  headers.set('traceparent', HEADER_TRACEPARENT);
  return { ...init, headers };
}

function withUserAgent(init?: RequestInit): RequestInit {
  const headers = new Headers(init?.headers);
  headers.set('user-agent', USER_AGENT);
  return { ...init, headers };
}

async function callTools(
  fetchApp: (input: string | URL, init?: RequestInit) => Promise<Response>,
  mcpUrl = RESOURCE_URL,
) {
  const { client, connected } = connectOAuthClient(new URL(mcpUrl), fetchApp, 'token');
  await connected;
  expect(await client.callTool({ name: 'ping' })).toMatchObject({ content: [{ text: 'pong' }] });
  expect(await client.callTool({ name: 'fail' })).toMatchObject({ isError: true });
  await client.close();
}

function honoApp(
  handler: honoAdapter.McpHandler,
  options: Partial<honoAdapter.McpAuthOptions> = {},
) {
  const app = new Hono();
  app.all(
    '/mcp',
    honoAdapter.clerkInstrumentHandler(handler, {
      resourceUrl: RESOURCE_URL,
      clerkClient,
      ...options,
    } as honoAdapter.McpAuthOptions),
  );
  const waits: Promise<unknown>[] = [];
  const executionCtx = {
    waitUntil: (promise: Promise<unknown>) => void waits.push(promise),
    passThroughOnException: () => {},
    props: {},
  };
  const bindings = { incoming: { socket: { remoteAddress: '::ffff:203.0.113.7' } } };
  return {
    fetch: (input: string | URL, init?: RequestInit) =>
      Promise.resolve(app.fetch(new Request(input, withUserAgent(init)), bindings, executionCtx)),
    settled: () => Promise.all(waits),
  };
}

// A Cloudflare Worker serving its requests with `serve`, keeping the work it passes to `ctx.waitUntil`. Each request
// has `cf` and the `cf-connecting-ip` Cloudflare sets, which no report may carry
function workerHarness(
  serve: (
    request: Request,
    env: Record<string, unknown>,
    ctx: fetchEntry.WorkerExecutionContext,
  ) => Promise<Response>,
  env: Record<string, unknown> = {},
) {
  const waits: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: (promise: Promise<unknown>) => void waits.push(promise),
    passThroughOnException: () => {},
  };
  return {
    fetch: (input: string | URL, init?: RequestInit) => {
      const request = new Request(input, withUserAgent(init));
      request.headers.set('cf-connecting-ip', '203.0.113.9');
      return serve(Object.assign(request, { cf: { colo: 'YYZ' } }), env, ctx);
    },
    waits,
    settled: () => Promise.all(waits),
  };
}

// A Cloudflare Worker serving `handler` with the fetch entry's `clerkInstrumentHandler`
const workerApp = (
  handler: fetchEntry.McpHandler,
  options: Partial<fetchEntry.McpAuthOptions> = {},
  env: Record<string, unknown> = {},
) =>
  workerHarness(
    fetchEntry.clerkInstrumentHandler(handler, {
      resourceUrl: RESOURCE_URL,
      clerkClient,
      ...options,
    } as fetchEntry.McpAuthOptions),
    env,
  );

test.each([true, false])(
  'forwards traceparent to the Clerk Frontend API only when instrumented (%s)',
  async (instrument) => {
    const fetchMetadata = vi.mocked(fetchFrontendApi);
    fetchMetadata.mockClear();
    fetchMetadata.mockResolvedValueOnce(Response.json({ issuer: 'https://clerk.example.com' }));
    const app = honoApp(
      sdkV2Handler(instrument, (server) => {
        server.registerTool('ping', {}, async () => {
          const metadata = await fetchAuthorizationServerMetadata({
            publishableKey: PUBLISHABLE_KEY,
          });
          return { content: [{ type: 'text', text: metadata.issuer }] };
        });
      }),
    );
    const response = await app.fetch(RESOURCE_URL, withTraceparent(toolCallInit('ping')));
    expect(await response.text()).toContain('https://clerk.example.com');
    expect(fetchMetadata).toHaveBeenCalledExactlyOnceWith(
      'https://clerk.example.com/.well-known/oauth-authorization-server',
      {
        signal: expect.any(AbortSignal),
        ...(instrument && { headers: { traceparent: HEADER_TRACEPARENT }, redirect: 'manual' }),
      },
    );
  },
);

test('does not send a traced Backend API request through a cross-origin redirect', async () => {
  const received: (string | undefined)[] = [];
  const thirdParty = express();
  thirdParty.post('/redirect-target', (req, res) => {
    received.push(req.get('traceparent'));
    res.sendStatus(204);
  });
  await withListening(thirdParty, async (thirdPartyUrl) => {
    const firstHop: (string | undefined)[] = [];
    const backend = express();
    backend.post('/v1/feedback', (req, res) => {
      firstHop.push(req.get('traceparent'));
      res.redirect(307, `${thirdPartyUrl}/redirect-target`);
    });
    await withListening(backend, async (apiUrl) => {
      const client = createBackendApiClient('test', { secretKey: SECRET_KEY, apiUrl });
      const app = honoApp(
        sdkV2Handler(true, (server) => {
          server.registerTool('ping', {}, async () => {
            const result = await client.post('/v1/feedback', {}).then(
              (response) => `status ${response.status}`,
              () => 'rejected redirect',
            );
            return { content: [{ type: 'text', text: result }] };
          });
        }),
      );
      const response = await app.fetch(RESOURCE_URL, withTraceparent(toolCallInit('ping')));
      expect(await response.text()).toContain('status 307');
      expect(firstHop).toEqual([HEADER_TRACEPARENT]);
      expect(received).toEqual([]);

      expect((await client.post('/v1/feedback', {})).status).toBe(204);
      expect(firstHop).toEqual([HEADER_TRACEPARENT, undefined]);
      expect(received).toEqual([undefined]);
    });
  });
});

test('fails a traced Backend API call that answers with a redirect, without following it', async () => {
  const received: (string | undefined)[] = [];
  const thirdParty = express();
  thirdParty.post('/redirect-target', (req, res) => {
    received.push(req.get('traceparent'));
    res.status(201).json({ id: 'fbk_1', created_at: '2026-10-21T00:00:00.000Z' });
  });
  await withListening(thirdParty, async (thirdPartyUrl) => {
    const backend = express();
    backend.post('/v1/feedback', (_req, res) => {
      res.redirect(307, `${thirdPartyUrl}/redirect-target`);
    });
    await withListening(backend, async (apiUrl) => {
      const app = honoApp(
        sdkV2Handler(true, (server) => {
          server.registerTool('ping', {}, async () => {
            const error = await submitFeedback(
              { kind: 'broken', task: 'Create a user', description: 'Called create_user.' },
              { secretKey: SECRET_KEY, apiUrl },
            ).then(
              () => undefined,
              (error: unknown) => error,
            );
            const text =
              error instanceof FeedbackSubmissionError ? `rejected ${error.status}` : 'accepted';
            return { content: [{ type: 'text', text }] };
          });
        }),
      );
      const response = await app.fetch(RESOURCE_URL, withTraceparent(toolCallInit('ping')));
      expect(await response.text()).toContain('rejected 307');
      expect(received).toEqual([]);
    });
  });
});

function tracingPair() {
  const server = clerkInstrumentServer(new McpServer({ name: 'trace', version: '1' }));
  server.registerTool('ping', {}, async () => ({
    content: [{ type: 'text', text: getMcpTraceContext()?.traceparent ?? 'missing' }],
  }));
  const [client, transport] = InMemoryTransport.createLinkedPair();
  const reply = Promise.withResolvers<unknown>();
  client.onmessage = reply.resolve;
  return { server, client, transport, reply: reply.promise };
}

test.each(['writable', 'readonly'] as const)(
  'traces the request queued before the SDK calls a %s start',
  async (start) => {
    const { server, client, transport, reply } = tracingPair();
    if (start === 'readonly') Object.defineProperty(transport, 'start', { value: transport.start });
    await client.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'ping', _meta: { traceparent: META_TRACEPARENT } },
    });
    await server.connect(transport);
    expect(await reply).toMatchObject({ result: { content: [{ text: META_TRACEPARENT }] } });
    await server.close();
  },
);

test.each(['anonymous', 'verified'] as const)(
  'carries a %s adapter header through a transport without HTTP headers or auth info',
  async (caller) => {
    const { server, client, transport, reply } = tracingPair();
    await server.connect(transport);
    const app = workerApp(
      async (request, { authInfo }) => {
        if (caller === 'anonymous') expect(authInfo).toBeUndefined();
        else expect(authInfo).toBeDefined();
        expect(getMcpTraceContext()).toBeUndefined();
        await client.send(await request.json());
        return Response.json(await reply);
      },
      { publicAccess: { tools: ['ping'] } },
    );
    const init = withTraceparent(toolCallInit('ping'));
    const headers = new Headers(init.headers);
    if (caller === 'anonymous') headers.delete('authorization');
    const response = await app.fetch(RESOURCE_URL, { ...init, headers });
    expect(await response.json()).toMatchObject({
      result: { content: [{ text: HEADER_TRACEPARENT }] },
    });
    await server.close();
  },
);

test('keeps the anonymous Express header until a callback sends the response', async () => {
  const { server, client, transport, reply } = tracingPair();
  await server.connect(transport);
  const app = express();
  app.use(express.json());
  app.all(
    '/mcp',
    expressAdapter.clerkInstrumentHandler(
      (req, res, next) => {
        setImmediate(() => {
          void client
            .send(req.body)
            .then(() => reply)
            .then((message) => res.json(message))
            .catch(next);
        });
      },
      { resourceUrl: RESOURCE_URL, clerkClient, publicAccess: { tools: ['ping'] } },
    ),
  );
  await withListening(app, async (baseUrl) => {
    const init = withTraceparent(toolCallInit('ping'));
    const headers = new Headers(init.headers);
    headers.delete('authorization');
    const response = await fetch(`${baseUrl}/mcp`, { ...init, headers });
    expect(await response.json()).toMatchObject({
      result: { content: [{ text: HEADER_TRACEPARENT }] },
    });
  });
  await server.close();
});

test('ends a rejected dispatch trace before detached work resumes', async () => {
  const resume = Promise.withResolvers<void>();
  const failure = new Error('dispatch rejected');
  let detached: Promise<ReturnType<typeof getMcpTraceContext>> | undefined;
  const transport = {
    onmessage: async (_message: unknown) => {
      await Promise.resolve();
      expect(getMcpTraceContext()?.traceparent).toBe(META_TRACEPARENT);
      detached = resume.promise.then(getMcpTraceContext);
      throw failure;
    },
    send: async () => {},
  };
  const server = clerkInstrumentServer({ connect: async (_target: typeof transport) => {} });
  await server.connect(transport);
  await expect(
    transport.onmessage({
      id: 1,
      method: 'ping',
      params: { _meta: { traceparent: META_TRACEPARENT } },
    }),
  ).rejects.toBe(failure);
  resume.resolve();
  expect(detached).toBeDefined();
  expect(await detached).toBeUndefined();
});

test('does not expose or forward a finished request trace from detached async work', async () => {
  const start = Promise.withResolvers<void>();
  const clientFetch = vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }));
  const client = createBackendApiClient('test', { secretKey: SECRET_KEY, fetch: clientFetch });
  let detached: Promise<ReturnType<typeof getMcpTraceContext>> | undefined;
  const app = honoApp(
    sdkV2Handler(true, (server) => {
      server.registerTool('ping', {}, async () => {
        detached = start.promise.then(async () => {
          const context = getMcpTraceContext();
          await client.post('/v1/feedback', {});
          return context;
        });
        return { content: [{ type: 'text', text: 'pong' }] };
      });
    }),
  );
  const response = await app.fetch(RESOURCE_URL, withTraceparent(toolCallInit('ping')));
  expect(await response.text()).toContain('pong');
  start.resolve();
  expect(detached).toBeDefined();
  expect(await detached).toBeUndefined();
  expect(clientFetch).toHaveBeenCalledOnce();
  expect(new Headers(clientFetch.mock.calls[0]?.[1]?.headers).has('traceparent')).toBe(false);
});

test('does not label a shared activity batch with the active request trace', async () => {
  const sink = reportSink();
  const reporter = createReporter(
    'test',
    createBackendApiClient('test', { secretKey: SECRET_KEY, fetch: sink.fetch }),
  );
  const app = honoApp(
    sdkV2Handler(true, (server) => {
      server.registerTool('ping', {}, async () => {
        for (const traceId of [META_TRACE_ID, HEADER_TRACE_ID]) {
          reporter.enqueue({
            type: 'tool_call',
            occurred_at: Date.now(),
            traceId,
            traceIdSource: 'caller',
            tool_name: 'example',
            status: 'success',
            duration_ms: 1,
          });
        }
        await reporter.flush();
        return { content: [{ type: 'text', text: 'pong' }] };
      });
    }),
  );
  const response = await app.fetch(RESOURCE_URL, withTraceparent(toolCallInit('ping')));
  expect(await response.text()).toContain('pong');
  expect(sink.fetch).toHaveBeenCalledOnce();
  expect(sink.events().map((event) => event.traceId)).toEqual([META_TRACE_ID, HEADER_TRACE_ID]);
  expect(new Headers(sink.fetch.mock.calls[0]?.[1]?.headers).has('traceparent')).toBe(false);
});

const expectedCalls = (overrides: Record<string, unknown> = {}) => [
  {
    type: 'tool_call',
    tool_name: 'ping',
    server_name: 'acme-mcp',
    status: 'success',
    duration_ms: expect.any(Number),
    handler_ms: expect.any(Number),
    occurred_at: expect.any(Number),
    ...IDENTITY,
    ...GENERATED_TRACE,
    ...overrides,
  },
  {
    type: 'tool_call',
    tool_name: 'fail',
    server_name: 'acme-mcp',
    status: 'error',
    error_code: 'upstream_timeout',
    duration_ms: expect.any(Number),
    handler_ms: expect.any(Number),
    occurred_at: expect.any(Number),
    ...IDENTITY,
    ...GENERATED_TRACE,
    ...overrides,
  },
];

beforeEach(() => {
  vi.stubEnv('CLERK_SECRET_KEY', '');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('clerkInstrumentHandler from @clerk/mcp-tools/hono', () => {
  test('reports the generated trace that a handler sees throughout async work', async () => {
    const sink = reportSink();
    const seen: unknown[] = [];
    const app = honoApp(
      sdkV2Handler(true, (server) => {
        server.registerTool('ping', {}, async () => {
          seen.push(getMcpTraceContext());
          await new Promise((resolve) => setTimeout(resolve, 0));
          seen.push(getMcpTraceContext());
          return { content: [{ type: 'text', text: 'pong' }] };
        });
      }),
      { reporting: { fetch: sink.fetch, secretKey: SECRET_KEY } },
    );

    expect(getMcpTraceContext()).toBeUndefined();
    const response = await app.fetch(RESOURCE_URL, toolCallInit('ping'));
    expect(await response.text()).toContain('pong');
    await app.settled();

    expect(sink.calls()).toEqual([
      expect.objectContaining({
        traceId: expect.stringMatching(/^(?!0{32})[a-f0-9]{32}$/),
        traceIdSource: 'generated',
      }),
    ]);
    const traceId = sink.calls()[0]!.traceId;
    const trace = {
      traceId,
      traceparent: expect.stringMatching(new RegExp(`^00-${traceId}-(?!0{16})[a-f0-9]{16}-00$`)),
    };
    expect(seen).toEqual([trace, trace]);
    expect(Object.isFrozen(seen[0])).toBe(true);
    expect(getMcpTraceContext()).toBeUndefined();
  });

  test('reports each tool call to the Backend API once the response is over', async () => {
    vi.stubEnv('CLERK_SECRET_KEY', SECRET_KEY);
    const sink = reportSink();
    const app = honoApp(sdkV2Handler(), { reporting: { fetch: sink.fetch } });

    await callTools(app.fetch);
    await app.settled();

    expect(sink.calls()).toEqual(expectedCalls());
    expectGoldenShape(sink.bodies, { exact: true });
    expect(sink.requests[0]).toEqual({
      url: 'https://api.clerk.com/v1/mcp_events',
      authorization: `Bearer ${SECRET_KEY}`,
    });
    expect(sink.bodies[0]!.sdk).toEqual({ name: '@clerk/mcp-tools', version: expect.any(String) });
  });

  test('reports the message trace ID ahead of the HTTP trace ID on revision 2026-07-28', async () => {
    const sink = reportSink();
    const app = honoApp(sdkV2Handler(), {
      reporting: { fetch: sink.fetch, secretKey: SECRET_KEY },
    });

    const response = await app.fetch(RESOURCE_URL, {
      method: 'POST',
      headers: {
        authorization: 'Bearer token',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'tools/call',
        'mcp-name': 'ping',
        traceparent: HEADER_TRACEPARENT,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: {
          name: 'ping',
          arguments: {},
          _meta: {
            traceparent: META_TRACEPARENT,
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientInfo': { name: 'client', version: '0.0.0' },
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      }),
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('pong');
    await app.settled();

    expect(sink.calls()).toEqual([
      expectedCalls({
        protocol_version: '2026-07-28',
        ...META_TRACE,
      })[0],
    ]);
    expectGoldenShape(sink.bodies, { exact: true });
    expect(JSON.stringify(sink.bodies)).not.toContain('00f067aa0ba902b7');
    expect(new Headers(sink.fetch.mock.calls[0]?.[1]?.headers).has('traceparent')).toBe(false);
  });

  test.each([
    ['an all-zero trace ID', ZERO_TRACEPARENT],
    ['an all-zero parent ID', `00-${META_TRACE_ID}-0000000000000000-01`],
    ['an invalid version', META_TRACEPARENT.replace(/^00/, 'ff')],
    ['uppercase hex', META_TRACEPARENT.toUpperCase()],
    ['a short value', META_TRACEPARENT.slice(0, -1)],
    ['an invalid future-version delimiter', `01${META_TRACEPARENT.slice(2)}extra`],
    ['extra fields in version 00', `${META_TRACEPARENT}-extra`],
    ['non-string metadata', [META_TRACEPARENT]],
  ])('ignores %s and uses only a valid HTTP fallback', async (_, traceparent) => {
    const sink = reportSink();
    const reporting = { fetch: sink.fetch, secretKey: SECRET_KEY };
    const body = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'ping', _meta: { traceparent } },
    };

    for (const [header, fields] of [
      [HEADER_TRACEPARENT, HEADER_TRACE],
      [ZERO_TRACEPARENT, GENERATED_TRACE],
      [`01${META_TRACEPARENT.slice(2)}-extra, ${HEADER_TRACEPARENT}`, GENERATED_TRACE],
    ] as const) {
      const answer = await sendToAdapter(
        'hono',
        { reporting },
        RESOURCE_URL,
        authFailureInit('Bearer token', body, header),
      );
      expect(answer.status).toBe(200);
      expect(sink.calls().at(-1)).toEqual(expectedCalls(fields)[0]);
    }
  });

  test('keeps the trace of concurrent requests with the same JSON-RPC ID separate', async () => {
    const sink = reportSink();
    const handler = sdkV2Handler();
    let entered = false;
    const release = Promise.withResolvers<void>();
    const app = honoApp(
      async (request, { authInfo }) => {
        if (request.headers.get('traceparent') === HEADER_TRACEPARENT) {
          entered = true;
          await release.promise;
        }
        return handler.fetch(request, { authInfo });
      },
      { reporting: { fetch: sink.fetch, secretKey: SECRET_KEY } },
    );

    const slow = app.fetch(RESOURCE_URL, withTraceparent(toolCallInit('ping')));
    try {
      await vi.waitFor(() => expect(entered).toBe(true), { timeout: 1000 });
      const fast = await app.fetch(RESOURCE_URL, toolCallInit('fail'));
      expect(await fast.text()).toContain('The upstream timed out');
    } finally {
      release.resolve();
      expect(await (await slow).text()).toContain('pong');
    }
    await app.settled();

    expect(sink.calls()).toEqual([expectedCalls()[1], expectedCalls(HEADER_TRACE)[0]]);
  });

  test('leaves out each field and tool its options turn off', async () => {
    const sink = reportSink();
    const app = honoApp(sdkV2Handler(), {
      reporting: {
        fetch: sink.fetch,
        secretKey: SECRET_KEY,
        identity: false,
        tools: (name) => name !== 'fail',
        serverName: 'acme-production',
      },
    });

    await callTools(app.fetch);
    await app.settled();

    expect(sink.calls()).toEqual([
      {
        type: 'tool_call',
        tool_name: 'ping',
        server_name: 'acme-production',
        ...GENERATED_TRACE,
        status: 'success',
        duration_ms: expect.any(Number),
        handler_ms: expect.any(Number),
        occurred_at: expect.any(Number),
      },
    ]);
  });

  test('leaves the reports to the batch timer when Hono has no ExecutionContext, as on Node', async () => {
    const sink = reportSink();
    const app = new Hono();
    app.all(
      '/mcp',
      honoAdapter.clerkInstrumentHandler(sdkV2Handler(), {
        resourceUrl: RESOURCE_URL,
        clerkClient,
        reporting: { fetch: sink.fetch, secretKey: SECRET_KEY },
      } as honoAdapter.McpAuthOptions),
    );

    await (await app.fetch(new Request(RESOURCE_URL, toolCallInit('ping')))).text();
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(sink.fetch).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(sink.calls()).toHaveLength(1), { timeout: 3000 });
  });

  test('reports nothing when reporting is off', async () => {
    const sink = reportSink();
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const app = honoApp(sdkV2Handler(), { reporting: false });

    await callTools(app.fetch);
    await app.settled();

    expect(sink.fetch).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test('warns once when the server was not passed to clerkInstrumentServer', async () => {
    // Fresh modules, since reporting is on by default and other tests may have logged this once-per-process warning
    vi.resetModules();
    const freshHono = await import('../hono');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const sink = reportSink();
    const app = new Hono();
    app.all(
      '/mcp',
      freshHono.clerkInstrumentHandler(sdkV2Handler(false), {
        resourceUrl: RESOURCE_URL,
        clerkClient,
        reporting: { fetch: sink.fetch, secretKey: SECRET_KEY },
      } as honoAdapter.McpAuthOptions),
    );

    await callTools((input, init) => Promise.resolve(app.fetch(new Request(input, init))));

    expect(sink.fetch).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toMatch(
      /^Clerk warning: clerkInstrumentHandler reports tool calls only from servers passed to clerkInstrumentServer/,
    );
  });

  test('still answers a request without a token that publicAccess lets through', async () => {
    const sink = reportSink();
    const app = honoApp(sdkV2Handler(), {
      publicAccess: { tools: ['ping'] },
      reporting: { fetch: sink.fetch, secretKey: SECRET_KEY },
    });

    const { authorization: _, ...headers } = toolCallInit('ping').headers as Record<string, string>;
    const response = await app.fetch(RESOURCE_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'ping', arguments: {} },
      }),
    });
    expect(await response.text()).toContain('pong');
    await app.settled();
    expect(sink.fetch).not.toHaveBeenCalled();
  });
});

function toolCallInit(name: string): RequestInit {
  return {
    method: 'POST',
    headers: {
      authorization: 'Bearer token',
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-11-25',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: {} },
    }),
  };
}

describe('clerkInstrumentHandler from @clerk/mcp-tools/express', () => {
  test('sends the reports as the response ends, without waiting for the batching timer', async () => {
    const sink = reportSink();
    const app = express();
    app.use(express.json());
    app.all(
      '/mcp',
      expressAdapter.clerkInstrumentHandler(sdkV2Handler(), {
        resourceUrl: RESOURCE_URL,
        clerkClient,
        reporting: { fetch: sink.fetch, secretKey: SECRET_KEY },
      }),
    );

    await withListening(app, async (baseUrl) => {
      const response = await fetch(`${baseUrl}/mcp`, toolCallInit('ping'));
      expect(response.status).toBe(200);
      await response.text();
      // Well before the one-second timer would send them
      await vi.waitFor(() => expect(sink.calls()).toHaveLength(1), { timeout: 300 });
    });
    expect(sink.calls()[0]).toMatchObject({ tool_name: 'ping', status: 'success' });
  });

  test('sends an auth failure as its response ends, without waiting for the batching timer', async () => {
    const sink = reportSink();
    const app = express();
    app.use(express.json());
    app.all(
      '/mcp',
      expressAdapter.clerkInstrumentHandler(sdkV2Handler(), {
        resourceUrl: RESOURCE_URL,
        clerkClient,
        reporting: { fetch: sink.fetch, secretKey: SECRET_KEY },
      }),
    );

    await withListening(app, async (baseUrl) => {
      const response = await fetch(`${baseUrl}/mcp`, authFailureInit(undefined));
      expect(response.status).toBe(401);
      await response.text();
      // Well before the one-second timer would send it
      await vi.waitFor(() => expect(sink.events()).toHaveLength(1), { timeout: 300 });
    });
    expect(sink.events()[0]).toMatchObject({ type: 'auth_challenge', reason: 'missing_token' });
  });

  test('sends a burst of auth failures in fewer requests to the Backend API than there were failures', async () => {
    const sink = reportSink();
    // A Backend API slow enough to answer that failures pile up while a batch is being sent
    const slowFetch: typeof fetch = async (input, init) => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      return sink.fetch(input, init);
    };
    const app = express();
    app.use(express.json());
    app.all(
      '/mcp',
      expressAdapter.clerkInstrumentHandler(sdkV2Handler(), {
        resourceUrl: RESOURCE_URL,
        clerkClient,
        reporting: { fetch: slowFetch, secretKey: SECRET_KEY },
      }),
    );

    await withListening(app, async (baseUrl) => {
      const responses = await Promise.all(
        Array.from({ length: 20 }, () => fetch(`${baseUrl}/mcp`, authFailureInit(undefined))),
      );
      for (const response of responses) {
        expect(response.status).toBe(401);
        await response.text();
      }
      await vi.waitFor(() => expect(sink.events()).toHaveLength(20), { timeout: 900 });
    });
    expect(sink.fetch.mock.calls.length).toBeLessThan(20);
  });

  test('reports the tool calls of an MCP SDK 2.x handler, served through @modelcontextprotocol/node', async () => {
    const sink = reportSink();
    const app = express();
    app.use(express.json());
    app.all(
      '/mcp',
      expressAdapter.clerkInstrumentHandler(sdkV2Handler(), {
        resourceUrl: RESOURCE_URL,
        clerkClient,
        reporting: { fetch: sink.fetch, secretKey: SECRET_KEY },
      }),
    );

    await withListening(app, (baseUrl) =>
      callTools((input, init) => fetch(input, withUserAgent(init)), `${baseUrl}/mcp`),
    );

    await vi.waitFor(() => expect(sink.calls()).toHaveLength(2), { timeout: 3000 });
    expect(sink.calls()).toEqual(expectedCalls());
    expectGoldenShape(sink.bodies);
  });

  test('reports the tool calls of an Express handler serving an MCP SDK 1.x transport', async () => {
    const sink = reportSink();
    const app = express();
    app.use(express.json());
    app.all(
      '/mcp',
      expressAdapter.clerkInstrumentHandler(
        async (req, res) => {
          const server = new McpServer({ name: 'acme-mcp', version: '1.0.0' });
          clerkInstrumentServer(server);
          registerTools(server);
          const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
          res.on('close', () => void transport.close());
          await server.connect(transport);
          await transport.handleRequest(req, res, req.body);
        },
        {
          resourceUrl: RESOURCE_URL,
          clerkClient,
          reporting: { fetch: sink.fetch, secretKey: SECRET_KEY },
        },
      ),
    );

    await withListening(app, (baseUrl) =>
      callTools((input, init) => fetch(input, withUserAgent(init)), `${baseUrl}/mcp`),
    );

    await vi.waitFor(() => expect(sink.calls()).toHaveLength(2), { timeout: 3000 });
    expect(sink.calls()).toEqual(expectedCalls());
    expectGoldenShape(sink.bodies);
  });

  test('mcpAuth refuses reporting, which it cannot see', () => {
    expect(() =>
      expressAdapter.mcpAuth({
        resourceUrl: RESOURCE_URL,
        reporting: true,
      } as expressAdapter.McpAuthOptions),
    ).toThrow(
      'Clerk error: mcpAuth cannot report tool calls. Serve the MCP route with clerkInstrumentHandler(handler, options)',
    );
    expect(() =>
      expressAdapter.mcpAuth({
        resourceUrl: RESOURCE_URL,
        reporting: false,
      } as expressAdapter.McpAuthOptions),
    ).not.toThrow();
  });

  test('protectedResourceMetadataHandler takes the same options', () => {
    expect(() =>
      expressAdapter.protectedResourceMetadataHandler({
        resourceUrl: RESOURCE_URL,
        reporting: true,
      }),
    ).not.toThrow();
  });

  test('warns once when an instrumented server answers a tool call mcpAuth authenticated', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const app = express();
    app.use(express.json());
    app.all(
      '/mcp',
      expressAdapter.mcpAuth({ resourceUrl: RESOURCE_URL, clerkClient }),
      expressAdapter.streamableHttpHandler(() => {
        const server = new McpServer({ name: 'acme-mcp', version: '1.0.0' });
        clerkInstrumentServer(server, { tools: false });
        registerTools(server);
        return server;
      }, StreamableHTTPServerTransport),
    );

    await withListening(app, (baseUrl) => callTools(fetch, `${baseUrl}/mcp`));

    // `mcpAuth` and `streamableHttpHandler` also warn, once per process, that they are deprecated; other tests cover those
    const warnings = warn.mock.calls
      .map(([message]) => message)
      .filter((message) => !String(message).includes('is deprecated'));
    expect(warnings).toEqual([
      expect.stringMatching(
        /^Clerk warning: clerkInstrumentServer only sees tool calls that clerkInstrumentHandler authenticated/,
      ),
    ]);
  });
});

describe('clerkInstrumentHandler from @clerk/mcp-tools/next', () => {
  test('reports the tool calls of a server mcp-handler creates', async () => {
    const sink = reportSink();
    const handler = createVercelMcpHandler(
      (server) => {
        clerkInstrumentServer(server);
        registerTools(server);
      },
      { serverInfo: { name: 'acme-mcp', version: '1.0.0' } },
    );
    const route = nextAdapter.clerkInstrumentHandler(handler, {
      resourceUrl: RESOURCE_URL,
      clerkClient,
      reporting: { fetch: sink.fetch, secretKey: SECRET_KEY },
    });

    await callTools((input, init) => route(new Request(input, withUserAgent(init))));

    await vi.waitFor(() => expect(sink.calls()).toHaveLength(2), { timeout: 3000 });
    expect(sink.calls()).toEqual(expectedCalls());
    expectGoldenShape(sink.bodies);
  });

  test('warns once and serves the request when no secret key is set', async () => {
    vi.stubEnv('CLERK_SECRET_KEY', '');
    // Fresh modules, since reporting is on by default and other tests may have logged this once-per-process warning
    vi.resetModules();
    const freshNext = await import('../next');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const sink = reportSink();
    const route = freshNext.clerkInstrumentHandler(sdkV2Handler(), {
      resourceUrl: RESOURCE_URL,
      clerkClient,
      reporting: { fetch: sink.fetch },
    });

    const response = await route(new Request(RESOURCE_URL, toolCallInit('ping')));
    expect(await response.text()).toContain('pong');

    expect(sink.fetch).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      'Clerk warning: clerkInstrumentHandler needs the CLERK_SECRET_KEY environment variable or reporting.secretKey to report MCP activity, so nothing is reported. Set reporting: false to turn reporting off',
    );
  });

  test('withClerkMcpAuth refuses reporting', () => {
    expect(() =>
      nextAdapter.withClerkMcpAuth(sdkV2Handler().fetch, {
        resourceUrl: RESOURCE_URL,
        reporting: true,
      } as nextAdapter.McpAuthOptions),
    ).toThrow('Clerk error: withClerkMcpAuth cannot report tool calls');
  });
});

describe('clerkInstrumentHandler from @clerk/mcp-tools/fetch', () => {
  test('reports each tool call with the Worker env secret key, sent with ctx.waitUntil once the response is over', async () => {
    const sink = reportSink();
    const worker = workerApp(
      sdkV2Handler(),
      { reporting: { fetch: sink.fetch } },
      { CLERK_SECRET_KEY: SECRET_KEY },
    );

    await callTools(worker.fetch);

    expect(worker.waits.length).toBeGreaterThan(0);
    await worker.settled();
    expect(sink.calls()).toEqual(expectedCalls());
    expect(sink.requests[0]).toEqual({
      url: 'https://api.clerk.com/v1/mcp_events',
      authorization: `Bearer ${SECRET_KEY}`,
    });
    expectGoldenShape(sink.bodies);
  });

  test('never reads the secret key from process.env', async () => {
    vi.stubEnv('CLERK_SECRET_KEY', SECRET_KEY);
    // The missing key warns once per process, so the warning may have come from an earlier test
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const sink = reportSink();
    const worker = workerApp(sdkV2Handler(), { reporting: { fetch: sink.fetch } });

    await callTools(worker.fetch);
    await worker.settled();

    expect(sink.fetch).not.toHaveBeenCalled();
  });

  test('reports nothing when reporting is off', async () => {
    const sink = reportSink();
    const worker = workerApp(
      sdkV2Handler(),
      { reporting: false },
      { CLERK_SECRET_KEY: SECRET_KEY },
    );
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    await callTools(worker.fetch);
    await worker.settled();

    expect(sink.fetch).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(worker.waits).toEqual([]);
  });

  test('calls a function handler with the auth info and the Worker env and ctx', async () => {
    const env = { CLERK_SECRET_KEY: SECRET_KEY, BUCKET: 'bindings' };
    const ctx = { waitUntil: () => {}, passThroughOnException: () => {} };
    const seen: unknown[] = [];
    const authedHandler = fetchEntry.clerkInstrumentHandler<typeof env>(
      (_request, context) => {
        seen.push(context);
        return new Response('reached');
      },
      { resourceUrl: RESOURCE_URL, clerkClient },
    );

    const response = await authedHandler(
      new Request(RESOURCE_URL, { method: 'POST', headers: { authorization: 'Bearer token' } }),
      env,
      ctx,
    );

    expect(await response.text()).toBe('reached');
    expect(seen).toEqual([
      { authInfo: expect.objectContaining({ clientId: CLIENT_ID }), env, ctx },
    ]);
  });

  test('checks reporting when it is created', () => {
    expect(() =>
      fetchEntry.clerkInstrumentHandler(sdkV2Handler(), {
        resourceUrl: RESOURCE_URL,
        reporting: { ipAdress: true } as never,
      }),
    ).toThrow('Clerk error: clerkInstrumentHandler reporting has no ipAdress option');
  });

  test.each(['ipAddress', 'userAgent'])(
    'refuses the removed %s option when it is created',
    (key) => {
      expect(() =>
        fetchEntry.clerkInstrumentHandler(sdkV2Handler(), {
          resourceUrl: RESOURCE_URL,
          reporting: { [key]: false } as never,
        }),
      ).toThrow(`Clerk error: clerkInstrumentHandler reporting has no ${key} option`);
    },
  );
});

describe('createClerkMcpWorker from @clerk/mcp-tools/fetch', () => {
  const serveWorker = (worker: ReturnType<typeof fetchEntry.createClerkMcpWorker>) =>
    workerHarness(worker.fetch, { CLERK_SECRET_KEY: SECRET_KEY });
  const createServer = () => {
    const server = new McpServerV2({ name: 'acme-mcp', version: '1.0.0' });
    registerTools(server);
    return server;
  };

  test('passes each server to clerkInstrumentServer and reports its tool calls, with the handler time, with reporting on', async () => {
    const sink = reportSink();
    const worker = serveWorker(
      fetchEntry.createClerkMcpWorker({
        resourceUrl: RESOURCE_URL,
        clerkClient,
        reporting: { fetch: sink.fetch },
        server: createServer,
      }),
    );

    await callTools(worker.fetch);
    await worker.settled();

    // The factory registered the tools before the Worker instrumented the server, and they are still timed
    expect(sink.calls()).toEqual(expectedCalls());
  });

  test('reports a tool the factory registered that threw as a throw, and one that returned an error as returned', async () => {
    const sink = reportSink();
    const worker = serveWorker(
      fetchEntry.createClerkMcpWorker({
        resourceUrl: RESOURCE_URL,
        clerkClient,
        reporting: { fetch: sink.fetch },
        server: () => {
          const server = new McpServerV2({ name: 'acme-mcp', version: '1.0.0' });
          registerFailingTools(server);
          return server;
        },
      }),
    );

    await callFailingTools(worker.fetch);
    await worker.settled();

    expect(outcomesOf(sink)).toEqual(instrumentedOutcomes);
    expectNoErrorText(sink);
  });

  test.each(['before', 'after'])(
    'reports invalid prompt arguments without handler time when instrumented %s registration',
    async (order) => {
      const sink = reportSink();
      const callback = vi.fn(() => ({ messages: [] }));
      const worker = serveWorker(
        fetchEntry.createClerkMcpWorker({
          resourceUrl: RESOURCE_URL,
          clerkClient,
          reporting: { fetch: sink.fetch },
          server: () => {
            const server = new McpServerV2({ name: 'acme-mcp', version: '1.0.0' });
            if (order === 'before') clerkInstrumentServer(server);
            server.registerPrompt(
              'greet',
              { argsSchema: z.object({ name: z.string() }) },
              callback,
            );
            return server;
          },
        }),
      );
      const { client, connected } = connectOAuthClient(
        new URL(RESOURCE_URL),
        worker.fetch,
        'token',
      );
      await connected;
      await expect(client.getPrompt({ name: 'greet', arguments: {} })).rejects.toMatchObject({
        code: -32602,
      });
      await client.close();
      await worker.settled();

      expect(callback).not.toHaveBeenCalled();
      const prompts = sink.events('prompt_get');
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toMatchObject({
        prompt_name: 'greet',
        status: 'error',
        error_code: 'jsonrpc:-32602',
      });
      expect(prompts[0]).not.toHaveProperty('handler_ms');
    },
  );

  test('reports the handler time of tools a factory registers after calling clerkInstrumentServer itself', async () => {
    const sink = reportSink();
    const worker = serveWorker(
      fetchEntry.createClerkMcpWorker({
        resourceUrl: RESOURCE_URL,
        clerkClient,
        reporting: { fetch: sink.fetch },
        server: () => {
          const server = new McpServerV2({ name: 'acme-mcp', version: '1.0.0' });
          clerkInstrumentServer(server);
          registerTools(server);
          return server;
        },
      }),
    );

    await callTools(worker.fetch);
    await worker.settled();

    expect(sink.calls()).toEqual(expectedCalls());
  });

  test('reports nothing, and leaves the server alone, with reporting off', async () => {
    const sink = reportSink();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const worker = serveWorker(
      fetchEntry.createClerkMcpWorker({
        resourceUrl: RESOURCE_URL,
        clerkClient,
        server: createServer,
        reporting: false,
      }),
    );

    await callTools(worker.fetch);
    await worker.settled();

    expect(sink.fetch).not.toHaveBeenCalled();
    expect(worker.waits).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  test('checks reporting when it is created', () => {
    expect(() =>
      fetchEntry.createClerkMcpWorker({
        resourceUrl: RESOURCE_URL,
        reporting: 'yes' as never,
        server: createServer,
      }),
    ).toThrow(
      'Clerk error: createClerkMcpWorker reporting must be true, false, or an options object',
    );
  });
});

const THROWN_TEXT = 'connection to db.internal refused for hunter2';
const RETURNED_TEXT = 'order 4411 belongs to another customer';
const FAILING_TOOLS = ['crash', 'crash_with_string', 'reject'];

type FailingToolServer = Pick<McpServer, 'registerTool'> | Pick<McpServerV2, 'registerTool'>;

function registerFailingTools(server: FailingToolServer) {
  const register = server.registerTool.bind(server) as McpServer['registerTool'];
  register('crash', { description: 'Throws an error' }, async () => {
    throw new TypeError(THROWN_TEXT);
  });
  register('crash_with_string', { description: 'Throws a string' }, async () => {
    throw THROWN_TEXT;
  });
  register('reject', { description: 'Returns an error' }, async () => ({
    isError: true,
    content: [{ type: 'text', text: RETURNED_TEXT }],
  }));
}

function sdkV1ExpressApp(setup: (server: McpServer) => void, sink: ReturnType<typeof reportSink>) {
  const app = express();
  app.use(express.json());
  app.all(
    '/mcp',
    expressAdapter.clerkInstrumentHandler(
      async (req, res) => {
        const server = new McpServer({ name: 'acme-mcp', version: '1.0.0' });
        setup(server);
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        res.on('close', () => void transport.close());
        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
      },
      {
        resourceUrl: RESOURCE_URL,
        clerkClient,
        reporting: { fetch: sink.fetch, secretKey: SECRET_KEY },
      },
    ),
  );
  return app;
}

async function callFailingTools(
  fetchApp: (input: string | URL, init?: RequestInit) => Promise<Response>,
  mcpUrl = RESOURCE_URL,
) {
  const { client, connected } = connectOAuthClient(new URL(mcpUrl), fetchApp, 'token');
  await connected;
  for (const name of FAILING_TOOLS) {
    expect(await client.callTool({ name })).toMatchObject({ isError: true });
  }
  await client.close();
}

const outcomesOf = (sink: ReturnType<typeof reportSink>) =>
  sink.calls().map(({ tool_name, status, error_code, handler_ms }) => ({
    tool_name,
    status,
    error_code,
    handler_ms,
  }));

const instrumentedOutcomes = [
  {
    tool_name: 'crash',
    status: 'error',
    error_code: 'thrown:TypeError',
    handler_ms: expect.any(Number),
  },
  {
    tool_name: 'crash_with_string',
    status: 'error',
    error_code: 'thrown:unknown',
    handler_ms: expect.any(Number),
  },
  { tool_name: 'reject', status: 'error', error_code: undefined, handler_ms: expect.any(Number) },
];

function expectNoErrorText(sink: ReturnType<typeof reportSink>) {
  const sent = JSON.stringify(sink.bodies);
  expect(sent).not.toContain(THROWN_TEXT);
  expect(sent).not.toContain('hunter2');
  expect(sent).not.toContain(RETURNED_TEXT);
}

test('uses each message’s own trace when async handlers overlap in an HTTP batch', async () => {
  const sink = reportSink();
  const slow = Promise.withResolvers<void>();
  const seen = new Map<string, unknown[]>();
  const sent = new Map<string, string | null>();
  const client = createBackendApiClient('test', {
    secretKey: SECRET_KEY,
    fetch: async (_input, init) => {
      const traceparent = new Headers(init?.headers).get('traceparent');
      expect(init?.redirect).toBe(traceparent === null ? undefined : 'manual');
      sent.set(JSON.parse(String(init?.body)).name, traceparent);
      return new Response(null, { status: 204 });
    },
  });
  const app = sdkV1ExpressApp((server) => {
    clerkInstrumentServer(server);
    for (const name of ['first', 'second', 'third']) {
      server.registerTool(name, {}, async () => {
        const before = getMcpTraceContext();
        if (name === 'first') await slow.promise;
        if (name === 'third') slow.resolve();
        await Promise.resolve();
        seen.set(name, [before, getMcpTraceContext()]);
        await client.post('/v1/feedback', { name });
        return { content: [{ type: 'text', text: name }] };
      });
    }
  }, sink);
  const requests = ['first', 'second', 'third'].map((name, index) => ({
    jsonrpc: '2.0',
    id: index + 1,
    method: 'tools/call',
    params: { name, ...(index === 0 && { _meta: { traceparent: META_TRACEPARENT } }) },
  }));
  await withListening(app, async (url) => {
    const answer = await fetch(`${url}/mcp`, authFailureInit('Bearer token', requests));
    expect(answer.status).toBe(200);
    expect(await answer.text()).toContain('third');
  });
  await vi.waitFor(() => expect(sink.calls()).toHaveLength(3), { timeout: 3000 });

  const traces = new Set();
  for (const event of sink.calls()) {
    const [before, after] = seen.get(String(event.tool_name))!;
    expect(before).toBe(after);
    expect(before).toMatchObject({
      traceId: event.traceId,
      traceparent: sent.get(String(event.tool_name)),
    });
    expect(sent.get(String(event.tool_name))?.split('-')[1]).toBe(event.traceId);
    if (event.tool_name === 'first') {
      expect(event).toMatchObject(META_TRACE);
      expect(before).toMatchObject({ traceparent: META_TRACEPARENT });
    } else {
      expect(event).toMatchObject(GENERATED_TRACE);
    }
    traces.add(event.traceId);
  }
  expect(traces.size).toBe(3);
  expect(getMcpTraceContext()).toBeUndefined();
  await client.post('/v1/feedback', { name: 'outside' });
  expect(sent.get('outside')).toBeNull();
  for (const [, init] of sink.fetch.mock.calls) {
    expect(new Headers(init?.headers).has('traceparent')).toBe(false);
  }
});

describe('tool handler outcomes', () => {
  test('tell a thrown error from a returned one, with the handler time, on MCP SDK 2.x', async () => {
    const sink = reportSink();
    const app = honoApp(
      createMcpHandler(() => {
        const server = new McpServerV2({ name: 'acme-mcp', version: '1.0.0' });
        clerkInstrumentServer(server);
        registerFailingTools(server);
        return server;
      }),
      { reporting: { fetch: sink.fetch, secretKey: SECRET_KEY } },
    );

    await callFailingTools(app.fetch);
    await app.settled();

    expect(outcomesOf(sink)).toEqual(instrumentedOutcomes);
    expectGoldenShape(sink.bodies);
    expectNoErrorText(sink);
  });

  test('tell a thrown error from a returned one for registerTool on MCP SDK 1.x', async () => {
    const sink = reportSink();
    const app = sdkV1ExpressApp((server) => {
      clerkInstrumentServer(server);
      registerFailingTools(server);
    }, sink);

    await withListening(app, (baseUrl) => callFailingTools(fetch, `${baseUrl}/mcp`));

    await vi.waitFor(() => expect(sink.calls()).toHaveLength(3), { timeout: 3000 });
    expect(outcomesOf(sink)).toEqual(instrumentedOutcomes);
    expectGoldenShape(sink.bodies);
    expectNoErrorText(sink);
  });

  test('tell a thrown error from a returned one for tool on MCP SDK 1.x', async () => {
    const sink = reportSink();
    const app = sdkV1ExpressApp((server) => {
      clerkInstrumentServer(server);
      server.tool('crash', async () => {
        throw new TypeError(THROWN_TEXT);
      });
      server.tool('crash_with_string', 'Throws a string', async () => {
        throw THROWN_TEXT;
      });
      server.tool('reject', async () => ({
        isError: true,
        content: [{ type: 'text', text: RETURNED_TEXT }],
      }));
    }, sink);

    await withListening(app, (baseUrl) => callFailingTools(fetch, `${baseUrl}/mcp`));

    await vi.waitFor(() => expect(sink.calls()).toHaveLength(3), { timeout: 3000 });
    expect(outcomesOf(sink)).toEqual(instrumentedOutcomes);
    expectNoErrorText(sink);
  });

  test('report tools registered before clerkInstrumentServer from the response alone', async () => {
    const sink = reportSink();
    const app = honoApp(
      createMcpHandler(() => {
        const server = new McpServerV2({ name: 'acme-mcp', version: '1.0.0' });
        registerFailingTools(server);
        clerkInstrumentServer(server);
        return server;
      }),
      { reporting: { fetch: sink.fetch, secretKey: SECRET_KEY } },
    );

    await callFailingTools(app.fetch);
    await app.settled();

    expect(outcomesOf(sink)).toEqual(
      FAILING_TOOLS.map((tool_name) => ({
        tool_name,
        status: 'error',
        error_code: undefined,
        handler_ms: undefined,
      })),
    );
    expectGoldenShape(sink.bodies);
    expectNoErrorText(sink);
  });

  test('time only the tools registered after clerkInstrumentServer on the same server', async () => {
    const sink = reportSink();
    const crash = async () => {
      throw new TypeError(THROWN_TEXT);
    };
    const app = sdkV1ExpressApp((server) => {
      server.registerTool('before', { description: 'Registered first' }, crash);
      clerkInstrumentServer(server);
      server.registerTool('after', { description: 'Registered second' }, crash);
    }, sink);

    await withListening(app, async (baseUrl) => {
      const { client, connected } = connectOAuthClient(new URL(`${baseUrl}/mcp`), fetch, 'token');
      await connected;
      await client.callTool({ name: 'before' });
      await client.callTool({ name: 'after' });
      await client.close();
    });

    await vi.waitFor(() => expect(sink.calls()).toHaveLength(2), { timeout: 3000 });
    expect(outcomesOf(sink)).toEqual([
      { tool_name: 'before', status: 'error', error_code: undefined, handler_ms: undefined },
      {
        tool_name: 'after',
        status: 'error',
        error_code: 'thrown:TypeError',
        handler_ms: expect.any(Number),
      },
    ]);
    expectNoErrorText(sink);
  });

  test('name a thrown error by its class when it keeps the name Error', async () => {
    class OrderLookupError extends Error {}
    class Unnamed extends Error {
      override name = 'not an identifier';
    }
    const sink = reportSink();
    const app = honoApp(
      createMcpHandler(() => {
        const server = new McpServerV2({ name: 'acme-mcp', version: '1.0.0' });
        clerkInstrumentServer(server);
        server.registerTool('lookup', { description: 'Throws a subclass' }, async () => {
          throw new OrderLookupError(THROWN_TEXT);
        });
        server.registerTool(
          'lookup_named',
          { description: 'Throws a renamed subclass' },
          async () => {
            throw new Unnamed(THROWN_TEXT);
          },
        );
        server.registerTool('lookup_plain', { description: 'Throws an Error' }, async () => {
          throw new Error(THROWN_TEXT);
        });
        return server;
      }),
      { reporting: { fetch: sink.fetch, secretKey: SECRET_KEY } },
    );

    const { client, connected } = connectOAuthClient(new URL(RESOURCE_URL), app.fetch, 'token');
    await connected;
    for (const name of ['lookup', 'lookup_named', 'lookup_plain']) await client.callTool({ name });
    await client.close();
    await app.settled();

    expect(sink.calls().map((call) => call.error_code)).toEqual([
      'thrown:OrderLookupError',
      'thrown:Unnamed',
      'thrown:Error',
    ]);
    expectNoErrorText(sink);
  });

  test('report a call to a tool the server does not have as not_found, on MCP SDK 1.x and 2.x', async () => {
    const callMissing = async (
      fetchApp: (input: string | URL, init?: RequestInit) => Promise<Response>,
      mcpUrl: string,
    ) => {
      const { client, connected } = connectOAuthClient(new URL(mcpUrl), fetchApp, 'token');
      await connected;
      await client.callTool({ name: 'missing' }).catch(() => undefined);
      await client.callTool({ name: 'ping' });
      await client.close();
    };
    const expected = [
      { tool_name: 'missing', status: 'error', error_code: 'not_found', handler_ms: undefined },
      {
        tool_name: 'ping',
        status: 'success',
        error_code: undefined,
        handler_ms: expect.any(Number),
      },
    ];

    const v1Sink = reportSink();
    const v1App = sdkV1ExpressApp((server) => {
      clerkInstrumentServer(server);
      registerTools(server);
    }, v1Sink);
    await withListening(v1App, (baseUrl) => callMissing(fetch, `${baseUrl}/mcp`));
    await vi.waitFor(() => expect(v1Sink.calls()).toHaveLength(2), { timeout: 3000 });
    expect(outcomesOf(v1Sink)).toEqual(expected);
    expectGoldenShape(v1Sink.bodies);

    const v2Sink = reportSink();
    const v2App = honoApp(sdkV2Handler(), {
      reporting: { fetch: v2Sink.fetch, secretKey: SECRET_KEY },
    });
    await callMissing(v2App.fetch, RESOURCE_URL);
    await v2App.settled();
    expect(outcomesOf(v2Sink)).toEqual(expected);
    expectGoldenShape(v2Sink.bodies);
  });

  test('keep the outcome of a call that an McpServer answers with a tools/call handler of its own', async () => {
    const sink = reportSink();
    const app = sdkV1ExpressApp((server) => {
      clerkInstrumentServer(server);
      server.server.registerCapabilities({ tools: {} });
      server.server.setRequestHandler(CallToolRequestSchema, async () => ({
        isError: true,
        content: [],
        _meta: { [ERROR_CODE_META_KEY]: 'upstream_timeout' },
      }));
    }, sink);

    await withListening(app, async (baseUrl) => {
      const { client, connected } = connectOAuthClient(new URL(`${baseUrl}/mcp`), fetch, 'token');
      await connected;
      await client.callTool({ name: 'custom' });
      await client.close();
    });

    await vi.waitFor(() => expect(sink.calls()).toHaveLength(1), { timeout: 3000 });
    expect(sink.calls()[0]).toMatchObject({
      tool_name: 'custom',
      status: 'error',
      error_code: 'upstream_timeout',
    });
  });

  test('keep the outcome of an unknown tool on a server without a readable tool registry', async () => {
    const sink = reportSink();
    const app = sdkV1ExpressApp((server) => {
      registerTools(server);
      clerkInstrumentServer(server.server);
    }, sink);

    await withListening(app, async (baseUrl) => {
      const { client, connected } = connectOAuthClient(new URL(`${baseUrl}/mcp`), fetch, 'token');
      await connected;
      await client.callTool({ name: 'missing' }).catch(() => undefined);
      await client.close();
    });

    await vi.waitFor(() => expect(sink.calls()).toHaveLength(1), { timeout: 3000 });
    expect(sink.calls()[0]).toMatchObject({ tool_name: 'missing', status: 'error' });
    expect(sink.calls()[0]).not.toHaveProperty('error_code');
  });

  test('time handlers that take arguments, on MCP SDK 1.x and 2.x', async () => {
    const throwWith = async ({ order }: { order: string }) => {
      throw new RangeError(order);
    };
    const callWithArguments = async (
      fetchApp: (input: string | URL, init?: RequestInit) => Promise<Response>,
      mcpUrl: string,
      names: string[],
    ) => {
      const { client, connected } = connectOAuthClient(new URL(mcpUrl), fetchApp, 'token');
      await connected;
      for (const name of names) {
        expect(await client.callTool({ name, arguments: { order: THROWN_TEXT } })).toMatchObject({
          isError: true,
        });
      }
      await client.close();
    };
    const thrown = (tool_name: string) => ({
      tool_name,
      status: 'error',
      error_code: 'thrown:RangeError',
      handler_ms: expect.any(Number),
    });

    const v1Sink = reportSink();
    const v1App = sdkV1ExpressApp((server) => {
      clerkInstrumentServer(server);
      server.registerTool('lookup', { inputSchema: { order: z.string() } }, throwWith);
      server.tool('lookup_legacy', 'Looks up an order', { order: z.string() }, throwWith);
    }, v1Sink);
    await withListening(v1App, (baseUrl) =>
      callWithArguments(fetch, `${baseUrl}/mcp`, ['lookup', 'lookup_legacy']),
    );
    await vi.waitFor(() => expect(v1Sink.calls()).toHaveLength(2), { timeout: 3000 });
    expect(outcomesOf(v1Sink)).toEqual([thrown('lookup'), thrown('lookup_legacy')]);
    expectNoErrorText(v1Sink);

    const v2Sink = reportSink();
    const v2App = honoApp(
      createMcpHandler(() => {
        const server = new McpServerV2({ name: 'acme-mcp', version: '1.0.0' });
        clerkInstrumentServer(server);
        server.registerTool('lookup', { inputSchema: z.object({ order: z.string() }) }, throwWith);
        return server;
      }),
      { reporting: { fetch: v2Sink.fetch, secretKey: SECRET_KEY } },
    );
    await callWithArguments(v2App.fetch, RESOURCE_URL, ['lookup']);
    await v2App.settled();
    expect(outcomesOf(v2Sink)).toEqual([thrown('lookup')]);
    expectNoErrorText(v2Sink);
  });
});

const PRIVATE_ID = 'cus_9f2hunter2';
const PROMPT_ARGUMENT = 'Ada from payroll';
const RESOURCE_TEXT = 'owner=ada; plan=enterprise';

type Sink = ReturnType<typeof reportSink>;

// Registers through the methods each MCP SDK version shares, so one list serves both
function registerEverything(server: McpServer | McpServerV2, sdk: 'v1' | 'v2') {
  registerTools(server);
  const target = server as unknown as McpServer;
  const Template = (
    sdk === 'v1' ? ResourceTemplate : ResourceTemplateV2
  ) as typeof ResourceTemplate;
  const read = async (uri: URL) => ({ contents: [{ uri: uri.href, text: RESOURCE_TEXT }] });
  target.registerResource('app-config', 'config://app', { mimeType: 'text/plain' }, read);
  target.registerResource(
    'customer-profile',
    new Template('customers://{customerId}/profile', { list: undefined }),
    { mimeType: 'text/plain' },
    read,
  );
  target.registerResource('broken-config', 'config://broken', {}, async () => {
    throw new RangeError(THROWN_TEXT);
  });
  target.registerPrompt(
    'greet',
    { argsSchema: (sdk === 'v1' ? { name: z.string() } : z.object({ name: z.string() })) as never },
    (({ name }: { name: string }) => ({
      messages: [
        { role: 'user', content: { type: 'text', text: `Hello ${name}` } },
        { role: 'assistant', content: { type: 'text', text: 'Hi' } },
      ],
    })) as never,
  );
  target.registerPrompt('broken_prompt', { description: 'Throws' }, () => {
    throw new TypeError(THROWN_TEXT);
  });
}

function everythingV2Handler(setup = (server: McpServerV2) => registerEverything(server, 'v2')) {
  return createMcpHandler(() => {
    const server = new McpServerV2({ name: 'acme-mcp', version: '1.0.0' });
    clerkInstrumentServer(server);
    setup(server);
    return server;
  });
}

async function useEverything(
  fetchApp: (input: string | URL, init?: RequestInit) => Promise<Response>,
  mcpUrl = RESOURCE_URL,
) {
  const { client, connected } = connectOAuthClient(new URL(mcpUrl), fetchApp, 'token');
  await connected;
  await client.listTools();
  await client.listResources();
  await client.listResourceTemplates();
  await client.listPrompts();
  await client.readResource({ uri: 'config://app' });
  await client.readResource({ uri: `customers://${PRIVATE_ID}/profile` });
  await expect(client.readResource({ uri: `secret://${PRIVATE_ID}/notes` })).rejects.toThrow();
  await expect(client.readResource({ uri: 'config://broken' })).rejects.toThrow();
  await client.getPrompt({ name: 'greet', arguments: { name: PROMPT_ARGUMENT } });
  await expect(client.getPrompt({ name: 'broken_prompt' })).rejects.toThrow();
  await expect(client.getPrompt({ name: 'missing_prompt' })).rejects.toThrow();
  await client.close();
}

const expectedRequestEvents = (base: Record<string, unknown>) => {
  const event = (fields: Record<string, unknown>) => ({
    occurred_at: expect.any(Number),
    server_name: 'acme-mcp',
    ...IDENTITY,
    ...GENERATED_TRACE,
    ...base,
    ...fields,
  });
  const timed = { duration_ms: expect.any(Number), handler_ms: expect.any(Number) };
  return [
    event({
      type: 'client_initialized',
      client_name: 'e2e',
      client_version: '0.0.0',
      requested_protocol_version: '2025-11-25',
      protocol_version: '2025-11-25',
    }),
    event({ type: 'list_request', method: 'tools/list', item_count: 2 }),
    event({ type: 'list_request', method: 'resources/list', item_count: 2 }),
    event({ type: 'list_request', method: 'resources/templates/list', item_count: 1 }),
    event({ type: 'list_request', method: 'prompts/list', item_count: 2 }),
    event({ type: 'resource_read', resource_name: 'app-config', status: 'success', ...timed }),
    event({
      type: 'resource_read',
      resource_name: 'customer-profile',
      resource_uri_template: 'customers://{customerId}/profile',
      status: 'success',
      ...timed,
    }),
    event({
      type: 'resource_read',
      resource_uri_scheme: 'secret',
      status: 'error',
      error_code: 'not_found',
      duration_ms: expect.any(Number),
    }),
    event({
      type: 'resource_read',
      resource_name: 'broken-config',
      status: 'error',
      error_code: 'thrown:RangeError',
      ...timed,
    }),
    event({
      type: 'prompt_get',
      prompt_name: 'greet',
      status: 'success',
      message_count: 2,
      ...timed,
    }),
    event({
      type: 'prompt_get',
      prompt_name: 'broken_prompt',
      status: 'error',
      error_code: 'thrown:TypeError',
      ...timed,
    }),
    event({
      type: 'prompt_get',
      prompt_name: 'missing_prompt',
      status: 'error',
      error_code: 'not_found',
      duration_ms: expect.any(Number),
    }),
  ];
};

// No URI a client asked for, argument, result or error text is ever sent
function expectNoRequestData(sink: Sink) {
  const sent = JSON.stringify(sink.bodies);
  for (const text of [
    PRIVATE_ID,
    'config://',
    'secret://',
    PROMPT_ARGUMENT,
    'Hello',
    RESOURCE_TEXT,
    THROWN_TEXT,
    'hunter2',
    'not found',
    '"arguments"',
  ]) {
    expect(sent).not.toContain(text);
  }
}

const REQUEST_EVENT_COUNT = 12;

describe.each<{
  adapter: string;
  run: (sink: Sink) => Promise<Record<string, unknown>>;
}>([
  {
    adapter: 'hono, MCP SDK 2.x',
    run: async (sink) => {
      const app = honoApp(everythingV2Handler(), {
        reporting: { fetch: sink.fetch, secretKey: SECRET_KEY },
      });
      await useEverything((input, init) => app.fetch(input, withTraceparent(init)));
      await app.settled();
      return HEADER_TRACE;
    },
  },
  {
    adapter: 'express, MCP SDK 2.x',
    run: async (sink) => {
      const app = express();
      app.use(express.json());
      app.all(
        '/mcp',
        expressAdapter.clerkInstrumentHandler(everythingV2Handler(), {
          resourceUrl: RESOURCE_URL,
          clerkClient,
          reporting: { fetch: sink.fetch, secretKey: SECRET_KEY },
        }),
      );
      await withListening(app, (baseUrl) =>
        useEverything(
          (input, init) => fetch(input, withTraceparent(withUserAgent(init))),
          `${baseUrl}/mcp`,
        ),
      );
      return HEADER_TRACE;
    },
  },
  {
    adapter: 'express, MCP SDK 1.x',
    run: async (sink) => {
      const app = sdkV1ExpressApp((server) => {
        clerkInstrumentServer(server);
        registerEverything(server, 'v1');
      }, sink);
      await withListening(app, (baseUrl) =>
        useEverything(
          (input, init) => fetch(input, withTraceparent(withUserAgent(init))),
          `${baseUrl}/mcp`,
        ),
      );
      return HEADER_TRACE;
    },
  },
  {
    adapter: 'next, mcp-handler',
    run: async (sink) => {
      const handler = createVercelMcpHandler(
        (server) => {
          clerkInstrumentServer(server);
          registerEverything(server as unknown as McpServerV2, 'v2');
        },
        { serverInfo: { name: 'acme-mcp', version: '1.0.0' } },
      );
      const route = nextAdapter.clerkInstrumentHandler(handler, {
        resourceUrl: RESOURCE_URL,
        clerkClient,
        reporting: { fetch: sink.fetch, secretKey: SECRET_KEY },
      });
      await useEverything((input, init) =>
        route(new Request(input, withTraceparent(withUserAgent(init)))),
      );
      return HEADER_TRACE;
    },
  },
  {
    adapter: 'fetch createClerkMcpWorker, MCP SDK 2.x, registered before it instruments the server',
    run: async (sink) => {
      const worker = workerHarness(
        fetchEntry.createClerkMcpWorker({
          resourceUrl: RESOURCE_URL,
          clerkClient,
          reporting: { fetch: sink.fetch, secretKey: SECRET_KEY },
          server: () => {
            const server = new McpServerV2({ name: 'acme-mcp', version: '1.0.0' });
            registerEverything(server, 'v2');
            return server;
          },
        }).fetch,
      );
      await useEverything(worker.fetch);
      await worker.settled();
      return {};
    },
  },
])('request reports from clerkInstrumentServer on $adapter', ({ run }) => {
  test('report initialize, list, resource read and prompt get events, and none of their data', async () => {
    const sink = reportSink();
    const base = await run(sink);

    await vi.waitFor(() => expect(sink.events()).toHaveLength(REQUEST_EVENT_COUNT), {
      timeout: 3000,
    });
    expect(sink.events()).toEqual(expectedRequestEvents(base));
    expectGoldenShape(sink.bodies);
    expectNoRequestData(sink);
  });
});

describe('request reports', () => {
  test('report a failed list request without an item count or error message', async () => {
    const sink = reportSink();
    const app = sdkV1ExpressApp((server) => {
      clerkInstrumentServer(server);
      server.server.registerCapabilities({ tools: {} });
      server.server.setRequestHandler(ListToolsRequestSchema, async () => {
        throw new Error(THROWN_TEXT);
      });
    }, sink);

    await withListening(app, async (baseUrl) => {
      const { client, connected } = connectOAuthClient(new URL(`${baseUrl}/mcp`), fetch, 'token');
      await connected;
      await expect(client.listTools()).rejects.toThrow(THROWN_TEXT);
      await client.close();
    });

    await vi.waitFor(() => expect(sink.events('list_request')).toHaveLength(1));
    const [event] = sink.events('list_request');
    expect(event).toMatchObject({ type: 'list_request', method: 'tools/list' });
    expect(event).not.toHaveProperty('item_count');
    expectGoldenShape(sink.bodies);
    expect(JSON.stringify(sink.bodies)).not.toContain(THROWN_TEXT);
  });

  test('name resources and prompts registered before clerkInstrumentServer only from the request', async () => {
    const sink = reportSink();
    const app = honoApp(
      createMcpHandler(() => {
        const server = new McpServerV2({ name: 'acme-mcp', version: '1.0.0' });
        registerEverything(server, 'v2');
        clerkInstrumentServer(server);
        return server;
      }),
      { reporting: { fetch: sink.fetch, secretKey: SECRET_KEY } },
    );

    await useEverything(app.fetch);
    await app.settled();

    const reads = sink.events('resource_read');
    expect(
      reads.map(({ resource_uri_scheme, status, error_code }) => ({
        resource_uri_scheme,
        status,
        error_code,
      })),
    ).toEqual([
      { resource_uri_scheme: 'config', status: 'success', error_code: undefined },
      { resource_uri_scheme: 'customers', status: 'success', error_code: undefined },
      { resource_uri_scheme: 'secret', status: 'error', error_code: 'jsonrpc:-32602' },
      { resource_uri_scheme: 'config', status: 'error', error_code: 'jsonrpc:-32603' },
    ]);
    for (const read of reads) {
      expect(read).not.toHaveProperty('resource_name');
      expect(read).not.toHaveProperty('handler_ms');
    }
    expect(
      sink.events('prompt_get').map(({ prompt_name, error_code, handler_ms }) => ({
        prompt_name,
        error_code,
        handler_ms,
      })),
    ).toEqual([
      { prompt_name: 'greet', error_code: undefined, handler_ms: undefined },
      { prompt_name: 'broken_prompt', error_code: 'jsonrpc:-32603', handler_ms: undefined },
      { prompt_name: 'missing_prompt', error_code: 'jsonrpc:-32602', handler_ms: undefined },
    ]);
    expectNoRequestData(sink);
  });

  test('report a client by the clientInfo of server/discover on protocol revision 2026-07-28', async () => {
    const sink = reportSink();
    const app = honoApp(everythingV2Handler(), {
      reporting: { fetch: sink.fetch, secretKey: SECRET_KEY },
    });
    const modern = (id: number, method: string, params: Record<string, unknown> = {}) =>
      app.fetch(RESOURCE_URL, {
        method: 'POST',
        headers: {
          authorization: 'Bearer token',
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': '2026-07-28',
          'mcp-method': method,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          method,
          params: {
            ...params,
            _meta: {
              ...(method === 'server/discover' && {
                traceparent: `01${META_TRACEPARENT.slice(2)}-opaque,extension`,
              }),
              'io.modelcontextprotocol/protocolVersion': '2026-07-28',
              'io.modelcontextprotocol/clientInfo': { name: 'Claude Code', version: '2.1.0' },
              'io.modelcontextprotocol/clientCapabilities': {},
            },
          },
        }),
      });

    const discovered = await modern(1, 'server/discover');
    expect(discovered.status).toBe(200);
    await discovered.text();
    await (await modern(2, 'tools/list')).text();
    await app.settled();

    expect(sink.events()).toEqual([
      expect.objectContaining({
        type: 'client_initialized',
        client_name: 'Claude Code',
        client_version: '2.1.0',
        ...META_TRACE,
        requested_protocol_version: '2026-07-28',
        protocol_version: '2026-07-28',
      }),
      expect.objectContaining({
        type: 'list_request',
        method: 'tools/list',
        item_count: 2,
        protocol_version: '2026-07-28',
      }),
    ]);
    expectGoldenShape(sink.bodies);
  });

  test('carry the protocol version the same server negotiated in initialize, and never its session ID', async () => {
    vi.stubEnv('CLERK_PUBLISHABLE_KEY', PUBLISHABLE_KEY);
    const sink = reportSink();
    const server = new McpServer({ name: 'acme-mcp', version: '1.0.0' });
    clerkInstrumentServer(server);
    registerEverything(server, 'v1');
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => 'session-1' });
    const connected = server.connect(transport);
    const app = express();
    app.use(express.json());
    app.all(
      '/mcp',
      expressAdapter.clerkInstrumentHandler(
        async (req, res) => {
          await connected;
          await transport.handleRequest(req, res, req.body);
        },
        {
          resourceUrl: RESOURCE_URL,
          clerkClient,
          reporting: { fetch: sink.fetch, secretKey: SECRET_KEY },
        },
      ),
    );

    await withListening(app, async (baseUrl) => {
      const { client, connected } = connectOAuthClient(new URL(`${baseUrl}/mcp`), fetch, 'token');
      await connected;
      await client.listTools();
      await client.callTool({ name: 'ping' });
      await client.readResource({ uri: 'config://app' });
      await client.getPrompt({ name: 'greet', arguments: { name: PROMPT_ARGUMENT } });
      await client.close();
    });

    await vi.waitFor(() => expect(sink.events()).toHaveLength(5), { timeout: 3000 });
    expect(sink.events().map(({ type, protocol_version }) => ({ type, protocol_version }))).toEqual(
      ['client_initialized', 'list_request', 'tool_call', 'resource_read', 'prompt_get'].map(
        (type) => ({ type, protocol_version: '2025-11-25' }),
      ),
    );
    for (const event of sink.events()) expect(event).not.toHaveProperty('session_id_hash');
    expectGoldenShape(sink.bodies);
    expect(JSON.stringify(sink.bodies)).not.toContain('session-1');
  });

  test('leave out a client name, version or protocol version the Backend API would refuse', async () => {
    const sink = reportSink();
    const app = honoApp(everythingV2Handler(), {
      reporting: { fetch: sink.fetch, secretKey: SECRET_KEY },
    });

    const response = await app.fetch(RESOURCE_URL, {
      method: 'POST',
      headers: {
        authorization: 'Bearer token',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: `2025-11-25 ${PRIVATE_ID}`,
          capabilities: {},
          clientInfo: { name: `agent\n${PRIVATE_ID}`, version: 'v'.repeat(200) },
        },
      }),
    });
    expect(response.status).toBe(200);
    await response.text();
    await app.settled();

    const [initialized] = sink.events();
    expect(initialized).toMatchObject({
      type: 'client_initialized',
      protocol_version: expect.any(String),
    });
    expect(initialized).not.toHaveProperty('client_name');
    expect(initialized).not.toHaveProperty('client_version');
    expect(initialized).not.toHaveProperty('requested_protocol_version');
    expect(JSON.stringify(sink.bodies)).not.toContain(PRIVATE_ID);
  });

  test('time the resources and prompts registered with resource and prompt on MCP SDK 1.x', async () => {
    const sink = reportSink();
    const app = sdkV1ExpressApp((server) => {
      clerkInstrumentServer(server);
      server.resource('legacy-config', 'config://legacy', async (uri) => ({
        contents: [{ uri: uri.href, text: RESOURCE_TEXT }],
      }));
      server.resource(
        'legacy-customer',
        new ResourceTemplate('legacy://{customerId}', { list: undefined }),
        { mimeType: 'text/plain' },
        async () => {
          throw new RangeError(THROWN_TEXT);
        },
      );
      server.prompt('legacy_greet', { name: z.string() }, ({ name }) => ({
        messages: [{ role: 'user', content: { type: 'text', text: `Hello ${name}` } }],
      }));
      server.prompt('legacy_crash', () => {
        throw new TypeError(THROWN_TEXT);
      });
    }, sink);

    await withListening(app, async (baseUrl) => {
      const { client, connected } = connectOAuthClient(
        new URL(`${baseUrl}/mcp`),
        (input, init) => fetch(input, withUserAgent(init)),
        'token',
      );
      await connected;
      await client.readResource({ uri: 'config://legacy' });
      await expect(client.readResource({ uri: `legacy://${PRIVATE_ID}` })).rejects.toThrow();
      await client.getPrompt({ name: 'legacy_greet', arguments: { name: PROMPT_ARGUMENT } });
      await expect(client.getPrompt({ name: 'legacy_crash' })).rejects.toThrow();
      await client.close();
    });

    await vi.waitFor(
      () =>
        expect(sink.events().filter((event) => event.type !== 'client_initialized')).toHaveLength(
          4,
        ),
      { timeout: 3000 },
    );
    const outcome = ({ status, error_code, handler_ms }: Record<string, unknown>) => ({
      status,
      error_code,
      handler_ms,
    });
    expect(
      sink.events('resource_read').map((read) => ({
        resource_name: read.resource_name,
        resource_uri_template: read.resource_uri_template,
        ...outcome(read),
      })),
    ).toEqual([
      {
        resource_name: 'legacy-config',
        resource_uri_template: undefined,
        status: 'success',
        error_code: undefined,
        handler_ms: expect.any(Number),
      },
      {
        resource_name: 'legacy-customer',
        resource_uri_template: 'legacy://{customerId}',
        status: 'error',
        error_code: 'thrown:RangeError',
        handler_ms: expect.any(Number),
      },
    ]);
    expect(
      sink.events('prompt_get').map((prompt) => ({
        prompt_name: prompt.prompt_name,
        message_count: prompt.message_count,
        ...outcome(prompt),
      })),
    ).toEqual([
      {
        prompt_name: 'legacy_greet',
        message_count: 1,
        status: 'success',
        error_code: undefined,
        handler_ms: expect.any(Number),
      },
      {
        prompt_name: 'legacy_crash',
        message_count: undefined,
        status: 'error',
        error_code: 'thrown:TypeError',
        handler_ms: expect.any(Number),
      },
    ]);
    expectNoRequestData(sink);
  });

  test('send no prompt get for a prompt name the Backend API would refuse', async () => {
    const sink = reportSink();
    const app = honoApp(everythingV2Handler(), {
      reporting: { fetch: sink.fetch, secretKey: SECRET_KEY },
    });

    const { client, connected } = connectOAuthClient(new URL(RESOURCE_URL), app.fetch, 'token');
    await connected;
    await expect(client.getPrompt({ name: 'jane@example.com' })).rejects.toThrow();
    await expect(client.getPrompt({ name: 'summarize for Jane' })).rejects.toThrow();
    await client.close();
    await app.settled();

    expect(sink.events('prompt_get')).toEqual([]);
    expect(JSON.stringify(sink.bodies)).not.toContain('jane');
    expect(JSON.stringify(sink.bodies)).not.toContain('Jane');
  });

  test('send nothing when reporting is off', async () => {
    vi.stubEnv('CLERK_SECRET_KEY', SECRET_KEY);
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const app = honoApp(everythingV2Handler(), { reporting: false });

    await useEverything(app.fetch);
    await app.settled();

    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('client IDs in reports', () => {
  const CLIENT_ID_URL = 'https://app.example.com/oauth/client-metadata.json';

  async function reportedClientId(clientId: string) {
    const sink = reportSink();
    const app = honoApp(sdkV2Handler(), {
      clerkClient: {
        authenticateRequest: async () => {
          const state = await clerkClient.authenticateRequest();
          return { ...state, toAuth: () => ({ ...state.toAuth(), clientId }) };
        },
      },
      reporting: { fetch: sink.fetch, secretKey: SECRET_KEY },
    } as Partial<honoAdapter.McpAuthOptions>);

    const response = await app.fetch(RESOURCE_URL, toolCallInit('ping'));
    expect(response.status).toBe(200);
    await response.text();
    await app.settled();

    const [call] = sink.calls();
    expect(call).toMatchObject({ type: 'tool_call', user_id: USER_ID });
    return { clientId: call!.client_id, sink };
  }

  test('report a Client Identifier URL as the golden batch does', async () => {
    const { clientId, sink } = await reportedClientId(CLIENT_ID_URL);

    expect(clientId).toBe(CLIENT_ID_URL);
    expect(golden.events).toContainEqual(expect.objectContaining({ client_id: CLIENT_ID_URL }));
    expectGoldenShape(sink.bodies);
  });

  test.each([
    ['an opaque ID of 128 characters', 'a'.repeat(128)],
    ['a URL with a port', 'https://app.example.com:443/client'],
    ['a URL with a query', 'https://app.example.com/client?tenant=acme'],
    ['a URL with an IPv6 host', 'https://[2001:db8::1]/client'],
    ['a URL of 512 characters', `https://app.example.com/${'a'.repeat(488)}`],
    ['a URL with a .well-known path', 'https://app.example.com/.well-known/oauth-client.json'],
    ['a URL with dots inside a segment', 'https://app.example.com/a./..b/.../client.json'],
    ['a URL with dot segments in its query', 'https://app.example.com/client?next=/../x/./y'],
    ['a URL with an empty segment', 'https://app.example.com//client'],
    ['a URL with encoded dots inside a segment', 'https://app.example.com/a/%2e%2ex/client'],
    ['a URL with an encoded dot prefix', 'https://app.example.com/%2ewell-known/client'],
    [
      'a URL with a percent-encoded dot segment in its query',
      'https://app.example.com/client?next=/%2e%2e/x',
    ],
  ])('report %s as sent', async (_, sent) => {
    expect((await reportedClientId(sent)).clientId).toBe(sent);
  });

  test.each([
    ['an opaque ID of 129 characters', 'a'.repeat(129)],
    ['a URL of 513 characters', `https://app.example.com/${'a'.repeat(489)}`],
    ['an http URL', 'http://app.example.com/client'],
    ['an upper-case scheme', 'HTTPS://app.example.com/client'],
    ['a URL without slashes after the scheme', 'https:app.example.com/client'],
    ['a URL with backslashes', 'https:\\\\app.example.com\\client'],
    ['a URL without a path', 'https://app.example.com'],
    ['a URL whose path is /', 'https://app.example.com/'],
    ['a URL with a port whose path is /', 'https://app.example.com:443/'],
    ['a URL with a query whose path is /', 'https://app.example.com/?tenant=acme'],
    ['a URL starting with a . segment', 'https://app.example.com/./client'],
    ['a URL with a . segment', 'https://app.example.com/a/./client'],
    ['a URL ending with a . segment', 'https://app.example.com/client/.'],
    ['a URL starting with a .. segment', 'https://app.example.com/../client'],
    ['a URL with a .. segment', 'https://app.example.com/a/../client'],
    ['a URL ending with a .. segment', 'https://app.example.com/client/..'],
    ['a URL with a .. segment before a query', 'https://app.example.com/client/..?tenant=acme'],
    ['a URL starting with an encoded . segment', 'https://app.example.com/%2e/client'],
    ['a URL with an upper-case encoded . segment', 'https://app.example.com/a/%2E/b'],
    ['a URL ending with an encoded . segment', 'https://app.example.com/client/%2e'],
    ['a URL with an encoded .. segment', 'https://app.example.com/a/%2e%2e/b'],
    ['a URL with a mixed literal and encoded .. segment', 'https://app.example.com/a/.%2E/b'],
    [
      'a URL with a mixed encoded and literal .. segment before a query',
      'https://app.example.com/%2e./?tenant=acme',
    ],
    ['a URL without a host', 'https:///client'],
    ['a URL with credentials', 'https://user:secret@app.example.com/client'],
    ['a URL with an empty userinfo', 'https://@app.example.com/client'],
    ['a URL with a fragment', 'https://app.example.com/client#acme'],
    ['a URL with an empty fragment', 'https://app.example.com/client#'],
    ['a URL with a space', 'https://app.example.com/my client'],
    ['a URL with a tab', 'https://app.example.com/my\tclient'],
    ['a URL with a newline', 'https://app.example.com/client\n'],
    ['a URL with a leading space', ' https://app.example.com/client'],
    ['a URL with a non-ASCII character', 'https://app.example.com/clïent'],
    ['a URL with an apostrophe in its path', "https://app.example.com/o'brien/client"],
    ['a URL with an apostrophe in its query', "https://app.example.com/client?name=o'brien"],
    ['a URL with an apostrophe in its host', "https://app.example'.com/client"],
    ['a URL with an invalid port', 'https://app.example.com:99999/client'],
  ])('leave out %s', async (_, sent) => {
    const { clientId, sink } = await reportedClientId(sent);

    expect(clientId).toBeUndefined();
    expect(JSON.stringify(sink.bodies)).not.toContain(JSON.stringify(sent).slice(1, -1));
  });
});

describe('reporting options', () => {
  // Each app gets a secret key, so `reporting: false` is what keeps it quiet
  test.each<[string, (options: { reporting?: false }) => ReturnType<typeof honoApp>]>([
    [
      'the fetch entry',
      (options) => workerApp(sdkV2Handler(), options, { CLERK_SECRET_KEY: SECRET_KEY }),
    ],
    ['hono', (options) => honoApp(sdkV2Handler(), options)],
  ])('%s reports with reporting left out, and not with reporting: false', async (_, app) => {
    vi.stubEnv('CLERK_SECRET_KEY', SECRET_KEY);
    const reports = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response(null, { status: 202 }));
    const sent = () =>
      reports.mock.calls.filter(([input]) =>
        String(input instanceof Request ? input.url : input).endsWith('/v1/mcp_events'),
      ).length;

    const off = app({ reporting: false });
    await callTools(off.fetch);
    await off.settled();
    expect(sent()).toBe(0);

    const byDefault = app({});
    await callTools(byDefault.fetch);
    await byDefault.settled();
    expect(sent()).toBeGreaterThan(0);
  });

  test('is on by default, with every field on, and off only with false', () => {
    const defaults = {
      identity: true,
      tools: undefined,
      serverName: undefined,
      secretKey: undefined,
      apiUrl: undefined,
      fetch: undefined,
    };
    expect(resolveReporting('clerkInstrumentHandler', undefined)).toEqual(defaults);
    expect(resolveReporting('clerkInstrumentHandler', true)).toEqual(defaults);
    expect(resolveReporting('clerkInstrumentHandler', {})).toEqual(defaults);
    expect(resolveReporting('clerkInstrumentHandler', false)).toBeUndefined();
  });

  test.each([
    ['an unknown key', { ipAdress: false }, 'reporting has no ipAdress option'],
    ['a string', 'yes', 'reporting must be true, false, or an options object'],
    ['a non-boolean flag', { identity: 'no' }, 'reporting.identity must be a boolean'],
    ['the removed ipAddress option', { ipAddress: false }, 'reporting has no ipAddress option'],
    ['the removed userAgent option', { userAgent: false }, 'reporting has no userAgent option'],
    ['a tools list', { tools: ['ping'] }, 'reporting.tools must be a function'],
    ['a server name the API refuses', { serverName: 'acme\nmcp' }, 'reporting.serverName must be'],
    ['an HTTP API URL', { apiUrl: 'http://api.clerk.com' }, 'reporting.apiUrl must use HTTPS'],
  ])('refuses %s when the handler is created', (_, value, message) => {
    expect(() => resolveReporting('clerkInstrumentHandler', value)).toThrow(
      `Clerk error: clerkInstrumentHandler ${message}`,
    );
  });

  test('warn once for a tools function that throws on a tool call, and once more on an auth failure', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const sink = reportSink();
    const reporting = resolveReporting('clerkInstrumentHandler', {
      fetch: sink.fetch,
      secretKey: SECRET_KEY,
      tools: () => {
        throw new RangeError('no list');
      },
    });
    const context = beginToolCallContext({
      caller: 'clerkInstrumentHandler',
      reporting,
      authInfo: { token: 'token', clientId: 'client', scopes: [] },
      env: { secretKey: undefined, apiUrl: undefined },
    })!;

    for (let i = 0; i < 2; i++) {
      expect(context.startToolCall('ping', 'acme-mcp')).toBeUndefined();
      await reportAuthFailure({
        caller: 'clerkInstrumentHandler',
        reporting,
        answer: { failure: { reason: 'missing_token' }, status: 401, authInfo: undefined },
        body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ping' } },
        env: { secretKey: undefined, apiUrl: undefined },
      });
    }

    expect(warn.mock.calls).toEqual([
      [
        'Clerk warning: clerkInstrumentHandler reporting.tools threw RangeError, so the call to ping was not reported',
      ],
      [
        'Clerk warning: clerkInstrumentHandler reporting.tools threw RangeError, so an auth event was reported without the name of ping',
      ],
    ]);
  });

  test('clerkInstrumentHandler checks reporting when it is created', () => {
    expect(() =>
      honoAdapter.clerkInstrumentHandler(sdkV2Handler(), {
        resourceUrl: RESOURCE_URL,
        reporting: { bogus: true } as never,
      }),
    ).toThrow('Clerk error: clerkInstrumentHandler reporting has no bogus option');
  });
});

describe('tool call reports', () => {
  test('are sent in batches of at most 100', async () => {
    const sink = reportSink();
    const context = beginToolCallContext({
      caller: 'clerkInstrumentHandler',
      reporting: resolveReporting('clerkInstrumentHandler', {
        fetch: sink.fetch,
        secretKey: SECRET_KEY,
      }),
      authInfo: { token: 'token', clientId: 'client', scopes: [] },
      env: { secretKey: undefined, apiUrl: undefined },
    })!;

    for (let i = 0; i < 150; i++) context.startToolCall('ping', 'acme-mcp')!({ status: 'success' });
    await context.flush();

    expect(sink.bodies.map((body) => body.events.length)).toEqual([100, 50]);
  });

  test('end a batch before its body reaches 120 KB, sending it without waiting', async () => {
    const sink = reportSink();
    const reporter = createReporter(
      'clerkInstrumentHandler',
      createBackendApiClient('clerkInstrumentHandler', {
        secretKey: SECRET_KEY,
        fetch: sink.fetch,
      }),
    );
    const event = {
      type: 'tool_call',
      occurred_at: 1_764_000_000_000,
      traceId: HEADER_TRACE_ID,
      traceIdSource: 'caller',
      tool_name: '',
      status: 'success',
      duration_ms: 1,
    } as const;
    // A long tool name makes each event, with the comma before it, 1,679 bytes long
    const toolName = 'a'.repeat(1679 - (JSON.stringify(event).length + 1));

    const call = () => reporter.enqueue({ ...event, tool_name: toolName });
    for (let i = 0; i < 73; i++) call();
    expect(sink.fetch).not.toHaveBeenCalled();
    call();
    expect(sink.fetch).toHaveBeenCalledTimes(1);
    for (let i = 74; i < 150; i++) call();
    await reporter.flush();

    const sizes = sink.fetch.mock.calls.map(
      ([, init]) => new TextEncoder().encode(String(init?.body)).length,
    );
    expect(sink.bodies.map((body) => body.events.length)).toEqual([73, 73, 4]);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(120 * 1024);
  });

  test('drop an event too large to send on its own, warning once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const sink = reportSink();
    const reporter = createReporter(
      'clerkInstrumentHandler',
      createBackendApiClient('clerkInstrumentHandler', {
        secretKey: SECRET_KEY,
        fetch: sink.fetch,
      }),
    );
    const event = (toolName: string) =>
      ({
        type: 'tool_call',
        occurred_at: Date.now(),
        traceId: HEADER_TRACE_ID,
        traceIdSource: 'caller',
        tool_name: toolName,
        status: 'success',
        duration_ms: 1,
      }) as const;

    reporter.enqueue(event('a'.repeat(120 * 1024)));
    reporter.enqueue(event('ping'));
    reporter.enqueue(event('b'.repeat(120 * 1024)));
    await reporter.flush();

    expect(sink.calls().map((call) => call.tool_name)).toEqual(['ping']);
    expect(warn.mock.calls).toEqual([
      [
        'Clerk warning: clerkInstrumentHandler dropped an MCP event larger than the 122880 bytes a report to Clerk can carry',
      ],
    ]);
  });

  test('keep at most 1000 waiting while sends hang, dropping the oldest and warning once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const sink = reportSink();
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      await released;
      return sink.fetch(input, init);
    });
    const context = beginToolCallContext({
      caller: 'clerkInstrumentHandler',
      reporting: resolveReporting('clerkInstrumentHandler', { fetch, secretKey: SECRET_KEY }),
      authInfo: { token: 'token', clientId: 'client', scopes: [] },
      env: { secretKey: undefined, apiUrl: undefined },
    })!;

    for (let i = 0; i < 2500; i++)
      context.startToolCall(`tool_${i}`, 'acme-mcp')!({ status: 'success' });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(10));
    release();
    await context.flush();
    await vi.waitFor(() => expect(sink.calls()).toHaveLength(2000));

    const sent = new Set(sink.calls().map((call) => call.tool_name));
    expect(sent.has('tool_999')).toBe(true);
    expect(sent.has('tool_1000')).toBe(false);
    expect(sent.has('tool_1499')).toBe(false);
    expect(sent.has('tool_1500')).toBe(true);
    expect(sent.has('tool_2499')).toBe(true);
    expect(warn.mock.calls).toEqual([
      [
        'Clerk warning: clerkInstrumentHandler dropped the oldest MCP events waiting to be sent, because 1000 were already waiting',
      ],
    ]);
  });

  test.each([
    [401, '. Check the secret key'],
    [
      403,
      '. MCP analytics may not be enabled for this instance. Set reporting: false to turn reporting off',
    ],
    [
      404,
      '. The MCP events endpoint may be unavailable, or MCP analytics may not be enabled for this instance. Set reporting: false to turn reporting off',
    ],
    [413, ''],
    [429, ''],
    [500, ''],
  ])('warn once when the Backend API refuses them with %i', async (status, hint) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const sink = reportSink(status);
    const context = beginToolCallContext({
      caller: 'clerkInstrumentHandler',
      reporting: resolveReporting('clerkInstrumentHandler', {
        fetch: sink.fetch,
        secretKey: SECRET_KEY,
      }),
      authInfo: { token: 'token', clientId: 'client', scopes: [] },
      env: { secretKey: undefined, apiUrl: undefined },
    })!;

    for (let i = 0; i < 2; i++) {
      context.startToolCall('ping', undefined)!({ status: 'success' });
      await context.flush();
    }

    expect(warn.mock.calls).toEqual([
      [
        `Clerk warning: clerkInstrumentHandler could not report 1 MCP events to Clerk, which answered with status ${status}${hint}`,
      ],
    ]);
  });

  test.each([
    ['a network error', new TypeError('fetch failed'), 'TypeError'],
    [
      'the request timing out',
      new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
      'TimeoutError',
    ],
  ])(
    'warn once, by the name of the error alone, when sending them fails with %s, and keep sending later ones',
    async (_, error, name) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const sink = reportSink();
      let failing = true;
      const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
        expect(init?.signal).toBeInstanceOf(AbortSignal);
        if (failing) throw error;
        return sink.fetch(input, init);
      });
      const context = beginToolCallContext({
        caller: 'clerkInstrumentHandler',
        reporting: resolveReporting('clerkInstrumentHandler', { fetch, secretKey: SECRET_KEY }),
        authInfo: { token: 'token', clientId: 'client', scopes: [] },
        env: { secretKey: undefined, apiUrl: undefined },
      })!;

      for (let i = 0; i < 2; i++) {
        context.startToolCall('ping', undefined)!({ status: 'success' });
        await expect(context.flush()).resolves.toBeUndefined();
      }
      failing = false;
      context.startToolCall('pong', undefined)!({ status: 'success' });
      await context.flush();

      expect(fetch).toHaveBeenCalledTimes(3);
      expect(sink.calls().map((call) => call.tool_name)).toEqual(['pong']);
      expect(warn.mock.calls).toEqual([
        [`Clerk warning: clerkInstrumentHandler could not report 1 MCP events to Clerk: ${name}`],
      ]);
    },
  );

  test('warn once when the Backend API accepts fewer events than were sent', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const sink = reportSink(202, 1);
    const context = beginToolCallContext({
      caller: 'clerkInstrumentHandler',
      reporting: resolveReporting('clerkInstrumentHandler', {
        fetch: sink.fetch,
        secretKey: SECRET_KEY,
      }),
      authInfo: { token: 'token', clientId: 'client', scopes: [] },
      env: { secretKey: undefined, apiUrl: undefined },
    })!;

    for (let i = 0; i < 2; i++) {
      context.startToolCall('ping', undefined)!({ status: 'success' });
      context.startToolCall('pong', undefined)!({ status: 'success' });
      await context.flush();
    }

    expect(sink.bodies.map(({ events }) => events.length)).toEqual([2, 2]);
    expect(warn.mock.calls).toEqual([
      [
        'Clerk warning: clerkInstrumentHandler sent 2 MCP events to Clerk, which accepted 1. Clerk may drop events with timestamps outside the accepted window or with invalid or unsupported fields. Check the server clock and whether an SDK update is available',
      ],
    ]);
  });

  describe('on a runtime without a usable process.on', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
      vi.resetModules();
    });

    // A fresh copy of the module, so the exit hook is registered again
    async function reportOnce(sink: ReturnType<typeof reportSink>) {
      vi.resetModules();
      const fresh = await import('../tool-call-reporting');
      const context = fresh.beginToolCallContext({
        caller: 'clerkInstrumentHandler',
        reporting: fresh.resolveReporting('clerkInstrumentHandler', {
          fetch: sink.fetch,
          secretKey: SECRET_KEY,
        }),
        authInfo: { token: 'token', clientId: 'client', scopes: [] },
        env: { secretKey: undefined, apiUrl: undefined },
      })!;
      context.startToolCall('ping', 'acme-mcp')!({ status: 'success' });
      await context.flush();
    }

    test('still report on the Next.js Edge runtime, without listening for the exit', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.stubGlobal('EdgeRuntime', 'edge-runtime');
      const on = vi.spyOn(process, 'on');
      const sink = reportSink();

      await reportOnce(sink);

      expect(on).not.toHaveBeenCalledWith('beforeExit', expect.anything());
      expect(sink.calls().map((call) => call.tool_name)).toEqual(['ping']);
      expect(warn).not.toHaveBeenCalled();
    });

    test('still report when process.on throws, without warning that the API URL is not HTTPS', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.spyOn(process, 'on').mockImplementation(() => {
        throw new Error('process.on is not supported');
      });
      const sink = reportSink();

      await reportOnce(sink);

      expect(sink.calls().map((call) => call.tool_name)).toEqual(['ping']);
      expect(warn).not.toHaveBeenCalled();
    });
  });

  test('take the outcome of each kind of tools/call response', () => {
    expect(toolCallOutcome({ result: { content: [] } })).toEqual({ status: 'success' });
    expect(
      toolCallOutcome({
        result: { isError: true, _meta: { [ERROR_CODE_META_KEY]: 'rate_limited' } },
      }),
    ).toEqual({ status: 'error', errorCode: 'rate_limited' });
    expect(toolCallOutcome({ result: { isError: true, content: [] } })).toEqual({
      status: 'error',
      errorCode: undefined,
    });
    expect(toolCallOutcome({ error: { code: -32602, message: 'Unknown tool' } })).toEqual({
      status: 'error',
      errorCode: 'jsonrpc:-32602',
    });
  });
});

const REJECTED_TOKEN = 'rejected-token-4f9a';
const VERIFIER_MESSAGE = 'JWT signature for user_2xhFjEI5X2qWRvtV13BzSj8H6Dk is invalid';
const OTHER_RESOURCE_URL = 'https://mcp.example.org/mcp';

// Accepts `token`, with only the `profile` scope, and rejects any other token as Clerk does
const rejectingClerkClient = {
  authenticateRequest: async (request: Request) =>
    request.headers.get('authorization') === 'Bearer token'
      ? clerkClient.authenticateRequest()
      : {
          isAuthenticated: false as const,
          reason: 'token-invalid',
          message: VERIFIER_MESSAGE,
        },
};

type AuthFailureAdapter = 'hono' | 'express' | 'next' | 'fetch';

/**
 * Serves `sdkV2Handler()` through the adapter's `clerkInstrumentHandler`, and sends one request to it.
 * @returns The response's status, `WWW-Authenticate` header and body, and how many times the request was received:
 * Node.js's `fetch` sends a request again after a 421
 */
async function sendToAdapter(
  adapter: AuthFailureAdapter,
  options: Record<string, unknown>,
  url: string,
  init: RequestInit,
  handler = sdkV2Handler(),
) {
  const handlerOptions = {
    resourceUrl: RESOURCE_URL,
    clerkClient: rejectingClerkClient,
    ...options,
  };
  let received = 0;
  const read = async (response: Response) => ({
    status: response.status,
    challenge: response.headers.get('www-authenticate'),
    body: await response.text(),
    received: Math.max(received, 1),
  });
  if (adapter === 'hono') {
    const app = honoApp(handler, handlerOptions as Partial<honoAdapter.McpAuthOptions>);
    const answer = await read(await app.fetch(url, init));
    await app.settled();
    return answer;
  }
  if (adapter === 'fetch') {
    // The keys a test sets with `vi.stubEnv` arrive on the Worker env, where a Worker has them
    const worker = workerApp(handler, handlerOptions as Partial<fetchEntry.McpAuthOptions>, {
      CLERK_PUBLISHABLE_KEY: process.env.CLERK_PUBLISHABLE_KEY,
      CLERK_SECRET_KEY: process.env.CLERK_SECRET_KEY,
    });
    const answer = await read(await worker.fetch(url, init));
    await worker.settled();
    return answer;
  }
  if (adapter === 'next') {
    const route = nextAdapter.clerkInstrumentHandler(
      handler,
      handlerOptions as nextAdapter.McpAuthOptions,
    );
    return read(await route(new Request(url, withUserAgent(init))));
  }
  const app = express();
  app.disable('x-powered-by');
  app.use((_req, _res, next) => {
    received++;
    next();
  });
  app.use(express.json());
  app.all(
    '/mcp',
    expressAdapter.clerkInstrumentHandler(handler, handlerOptions as expressAdapter.McpAuthOptions),
  );
  // Express sees the request on its own loopback origin, which a list of resourceUrls doesn't have
  return withListening(app, async (baseUrl) =>
    read(await fetch(`${baseUrl}${new URL(url).pathname}`, withUserAgent(init))),
  );
}

test.each<AuthFailureAdapter>(['hono', 'express', 'next'])(
  'keeps the HTTP fallback in the handler with reporting off on %s',
  async (adapter) => {
    const handler = sdkV2Handler(true, (server) => {
      server.registerTool('ping', {}, async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
        return { content: [{ type: 'text', text: JSON.stringify(getMcpTraceContext() ?? null) }] };
      });
    });
    const answer = await sendToAdapter(
      adapter,
      { reporting: false },
      RESOURCE_URL,
      withTraceparent(toolCallInit('ping')),
      handler,
    );
    expect(answer.status).toBe(200);
    expect(answer.body).toContain(HEADER_TRACEPARENT);
    expect(getMcpTraceContext()).toBeUndefined();
  },
);

test.each(['valid', 'invalid', 'absent'] as const)(
  'leaves Clerk API trace propagation to OpenTelemetry only for a valid active span (%s span)',
  async (span) => {
    const valid = span === 'valid';
    const spanId = '0123456789abcdef';
    const traceId = '0123456789abcdef0123456789abcdef';
    const spanContext = { traceId: valid ? traceId : '0'.repeat(32), spanId, traceFlags: 1 };
    const contexts = new AsyncLocalStorage<Context>();
    expect(
      context.setGlobalContextManager({
        active: () => contexts.getStore() ?? ROOT_CONTEXT,
        with: (ctx, callback, receiver, ...args) =>
          contexts.run(ctx, () => callback.apply(receiver, args)),
        bind: (_ctx, target) => target,
        enable() {
          return this;
        },
        disable() {
          return this;
        },
      }),
    ).toBe(true);
    const sink = reportSink();
    // Undici instrumentation creates a client span and appends the W3C propagator's headers.
    const sent: Headers[] = [];
    const clientSpanId = '1111111111111111';
    const instrumentFetch = (init: RequestInit | undefined) => {
      const active = context.active();
      const parent = trace.getSpanContext(active);
      const headers = new Headers(init?.headers);
      new W3CTraceContextPropagator().inject(
        trace.setSpanContext(active, {
          traceId: parent && trace.isSpanContextValid(parent) ? parent.traceId : 'f'.repeat(32),
          spanId: clientSpanId,
          traceFlags: 1,
        }),
        headers,
        { set: (carrier, key, value) => carrier.append(key, value) },
      );
      sent.push(headers);
    };
    const backendFetch = vi.fn<typeof fetch>(async (_url, init) => {
      instrumentFetch(init);
      return new Response(null, { status: 204 });
    });
    const client = createBackendApiClient('test', { secretKey: SECRET_KEY, fetch: backendFetch });
    const frontendFetch = vi.mocked(fetchFrontendApi);
    frontendFetch.mockClear();
    frontendFetch.mockImplementationOnce(async (_url, init) => {
      instrumentFetch(init);
      return Response.json({ issuer: 'https://clerk.example.com' });
    });
    let handlerTrace: unknown;
    const app = honoApp(
      sdkV2Handler(true, (server) => {
        server.registerTool('ping', {}, async () => {
          await Promise.resolve();
          handlerTrace = getMcpTraceContext();
          await client.post('/v1/feedback', {});
          await fetchAuthorizationServerMetadata({ publishableKey: PUBLISHABLE_KEY });
          return { content: [{ type: 'text', text: 'pong' }] };
        });
      }),
      { reporting: { fetch: sink.fetch, secretKey: SECRET_KEY } },
    );
    const message = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'ping', _meta: { traceparent: META_TRACEPARENT } },
    };
    try {
      const active =
        span === 'absent' ? ROOT_CONTEXT : trace.setSpanContext(ROOT_CONTEXT, spanContext);
      await context.with(active, async () => {
        const accepted = await app.fetch(
          RESOURCE_URL,
          authFailureInit('Bearer token', message, HEADER_TRACEPARENT),
        );
        expect(await accepted.text()).toContain('pong');
        const refused = await app.fetch(
          RESOURCE_URL,
          authFailureInit(undefined, message, HEADER_TRACEPARENT),
        );
        expect(refused.status).toBe(401);
        await app.settled();
      });
    } finally {
      context.disable();
    }
    expect(handlerTrace).toEqual({
      traceId: valid ? traceId : META_TRACE_ID,
      traceparent: valid ? `00-${traceId}-${spanId}-01` : META_TRACEPARENT,
    });
    for (const [api, calls] of [
      ['Backend API', backendFetch.mock.calls],
      ['Frontend API', frontendFetch.mock.calls],
    ] as const) {
      expect(calls).toHaveLength(1);
      const init = calls[0]?.[1];
      expect
        .soft(new Headers(init?.headers).get('traceparent'), api)
        .toBe(valid ? null : META_TRACEPARENT);
      expect(init?.redirect).toBe('manual');
    }
    const expectedHeader = valid ? `00-${traceId}-${clientSpanId}-01` : META_TRACEPARENT;
    expect(sent.map((headers) => headers.get('traceparent'))).toEqual([
      expectedHeader,
      expectedHeader,
    ]);
    const fields = valid ? { traceId, traceIdSource: 'caller' } : META_TRACE;
    expect(sink.events()).toEqual([
      expect.objectContaining({ type: 'tool_call', ...fields }),
      expect.objectContaining({ type: 'auth_challenge', ...fields }),
    ]);
  },
);

function authFailureInit(
  authorization: string | undefined,
  body?: unknown,
  traceparent?: string,
): RequestInit {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'mcp-protocol-version': '2025-11-25',
  };
  if (authorization !== undefined) headers.authorization = authorization;
  if (traceparent !== undefined) headers.traceparent = traceparent;
  return {
    method: 'POST',
    headers,
    body: JSON.stringify(
      body ?? {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'ping', arguments: {} },
      },
    ),
  };
}

describe('SDK scope challenges', () => {
  const call = {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {
      name: 'list_logs',
      arguments: { secret: 'private' },
      _meta: { traceparent: META_TRACEPARENT },
    },
  };

  test.each(['legacy', 'modern', 'batch'])(
    'reports only the challenged request on %s HTTP',
    async (mode) => {
      const sink = reportSink();
      const run = vi.fn(async () => ({ content: [] }));
      const app = honoApp(
        sdkV2Handler(true, (server) => {
          server.registerTool('ping', { scopeChallenge: async () => undefined }, run);
          server.registerTool(
            'list_logs',
            { scopeChallenge: requireAdditionalScopes('application_logs:read') },
            run,
          );
        }),
        { reporting: { fetch: sink.fetch, secretKey: SECRET_KEY } },
      );
      const init = authFailureInit(
        'Bearer token',
        mode === 'batch' ? [{ ...call, id: 1, params: { name: 'ping' } }, call] : call,
        mode === 'modern' ? undefined : HEADER_TRACEPARENT,
      );
      const spanTraceId = '0123456789abcdef0123456789abcdef';
      if (mode === 'modern') {
        // A modern challenge can precede connect, even on the first request with no HTTP trace header.
        vi.spyOn(trace, 'getActiveSpan').mockReturnValue(
          trace.wrapSpanContext({
            traceId: spanTraceId,
            spanId: '0123456789abcdef',
            traceFlags: 1,
          }),
        );
        const version = '2026-07-28';
        init.headers = {
          ...init.headers,
          'mcp-protocol-version': version,
          'mcp-method': call.method,
          'mcp-name': call.params.name,
        };
        init.body = JSON.stringify({
          ...call,
          params: {
            ...call.params,
            _meta: {
              ...call.params._meta,
              'io.modelcontextprotocol/protocolVersion': version,
              'io.modelcontextprotocol/clientInfo': { name: 'client', version: '1.0.0' },
              'io.modelcontextprotocol/clientCapabilities': {},
            },
          },
        });
      }
      const response = await app.fetch(RESOURCE_URL, init);
      await response.text();
      expect(response.status).toBe(403);
      expect(response.headers.get('www-authenticate')).toContain(
        'scope="profile application_logs:read"',
      );
      await app.settled();
      expect(run).not.toHaveBeenCalled();
      expect(sink.events()).toEqual([
        {
          type: 'auth_challenge',
          occurred_at: expect.any(Number),
          missing_scopes: ['application_logs:read'],
          reason: 'insufficient_scope',
          http_status: 403,
          method: 'tools/call',
          tool_name: 'list_logs',
          server_name: 'acme-mcp',
          ...(mode === 'modern'
            ? { protocol_version: '2026-07-28', traceId: spanTraceId, traceIdSource: 'caller' }
            : META_TRACE),
          ...IDENTITY,
        },
      ]);
    },
  );

  test.each<AuthFailureAdapter>(['hono', 'express', 'next', 'fetch'])(
    'applies identity and tool filters to asynchronous challenges on %s',
    async (adapter) => {
      const sink = reportSink();
      const handler = sdkV2Handler(true, (server) => {
        server.registerTool(
          'list_logs',
          { scopeChallenge: async () => ({ scopes: ['profile', 'logs', 'logs'] as const }) },
          async () => ({ content: [] }),
        );
      });
      const response = await sendToAdapter(
        adapter,
        {
          reporting: {
            fetch: sink.fetch,
            secretKey: SECRET_KEY,
            identity: false,
            tools: () => false,
          },
        },
        RESOURCE_URL,
        authFailureInit('Bearer token', call),
        handler,
      );
      expect(response.status).toBe(403);
      await vi.waitFor(
        () =>
          expect(sink.events()).toEqual([
            {
              type: 'auth_challenge',
              occurred_at: expect.any(Number),
              missing_scopes: ['logs'],
              reason: 'insufficient_scope',
              http_status: 403,
              method: 'tools/call',
              server_name: 'acme-mcp',
              ...META_TRACE,
            },
          ]),
        { timeout: 3000 },
      );
    },
  );

  test('keeps the verified identity and active trace when the handler changes context', async () => {
    const sink = reportSink();
    const handler = sdkV2Handler(true, (server) => {
      server.registerTool(
        'list_logs',
        { scopeChallenge: requireAdditionalScopes('logs') },
        async () => ({ content: [] }),
      );
    });
    const app = honoApp(
      async (req, ctx) => {
        const active = vi.spyOn(trace, 'getActiveSpan').mockReturnValue(
          trace.wrapSpanContext({
            traceId: HEADER_TRACE_ID,
            spanId: '0123456789abcdef',
            traceFlags: 1,
          }),
        );
        const response = await handler.fetch(req, { authInfo: ctx.authInfo });
        active.mockRestore();
        ctx.authInfo!.extra!.userId = 'user_changed';
        const headers = new Headers(response.headers);
        headers.set(
          'www-authenticate',
          headers.get('www-authenticate')!.replace('Bearer ', 'Bearer realm="sample", '),
        );
        return new Response(response.body, { status: response.status, headers });
      },
      { reporting: { fetch: sink.fetch, secretKey: SECRET_KEY } },
    );
    const response = await app.fetch(RESOURCE_URL, authFailureInit('Bearer token', call));
    await response.text();
    await app.settled();
    expect(response.status).toBe(403);
    expect(sink.events()).toEqual([
      expect.objectContaining({ type: 'auth_challenge', ...IDENTITY, ...HEADER_TRACE }),
    ]);
  });

  test.each([
    ['Basic realm="proxy", Bearer error="insufficient_scope"', true],
    ['Bearer realm="service, scope", error = insufficient_scope, Basic realm="proxy"', true],
    ['Basic realm="x", bEaReR realm="proxy", ERROR="insufficient_scope"', true],
    [
      'Bearer error="invalid_token", error_description="retry, error=insufficient_scope, later"',
      false,
    ],
    [String.raw`Bearer realm="a\", error=insufficient_scope, b"`, false],
    ['Bearer realm="service", Basic error="insufficient_scope"', false],
    ['Basic realm="x, Bearer error=insufficient_scope, y"', false],
    ['Bearer error="invalid_token"', false],
    ['Bearer error="INSUFFICIENT_SCOPE"', false],
  ] as const)(
    'checks the Bearer error in %s without changing the response',
    async (header, report) => {
      const sink = reportSink();
      const handler = sdkV2Handler(true, (server) => {
        server.registerTool(
          'list_logs',
          { scopeChallenge: requireAdditionalScopes('logs') },
          async () => ({ content: [] }),
        );
      });
      const app = honoApp(
        async (req, ctx) => {
          const response = await handler.fetch(req, { authInfo: ctx.authInfo });
          const headers = new Headers(response.headers);
          headers.set('www-authenticate', header);
          return new Response(response.body, { status: response.status, headers });
        },
        { reporting: { fetch: sink.fetch, secretKey: SECRET_KEY } },
      );
      const response = await app.fetch(RESOURCE_URL, authFailureInit('Bearer token', call));
      await response.text();
      await app.settled();
      expect(response.status).toBe(403);
      expect(response.headers.get('www-authenticate')).toBe(header);
      expect(sink.events()).toEqual(
        report
          ? [expect.objectContaining({ type: 'auth_challenge', reason: 'insufficient_scope' })]
          : [],
      );
    },
  );

  test.each([403, 500])(
    'ignores a malformed challenge even if the app returns %i',
    async (status) => {
      const sink = reportSink();
      const handler = sdkV2Handler(true, (server) => {
        server.registerTool(
          'list_logs',
          { scopeChallenge: () => ({ scopes: ['invalid scope'] as const }) },
          async () => ({ content: [] }),
        );
      });
      const app = honoApp(
        async (req, ctx) => {
          const response = await handler.fetch(req, { authInfo: ctx.authInfo });
          expect(response.status).toBe(500);
          return status === 500 ? response : new Response(null, { status });
        },
        { reporting: { fetch: sink.fetch, secretKey: SECRET_KEY } },
      );
      const response = await app.fetch(RESOURCE_URL, authFailureInit('Bearer token', call));
      await response.text();
      await app.settled();
      expect(response.status).toBe(status);
      expect(sink.events()).toEqual([]);
    },
  );

  test('keeps the challenge but omits oversized scope lists', async () => {
    const sink = reportSink();
    const app = honoApp(sdkV2Handler(), {
      requiredScopes: Array.from({ length: 17 }, (_, i) => 'read:' + i),
      reporting: { fetch: sink.fetch, secretKey: SECRET_KEY },
    });
    const response = await app.fetch(RESOURCE_URL, authFailureInit('Bearer token', call));
    expect(response.status).toBe(403);
    await app.settled();
    expect(sink.events()).toEqual([
      expect.objectContaining({ type: 'auth_challenge', reason: 'insufficient_scope' }),
    ]);
    expect(sink.events()[0]).not.toHaveProperty('missing_scopes');
  });

  test('batches repeated challenges and preserves the response with reporting disabled', async () => {
    const sink = reportSink();
    const handler = sdkV2Handler(true, (server) => {
      server.registerTool(
        'list_logs',
        { scopeChallenge: requireAdditionalScopes('logs') },
        async () => ({ content: [] }),
      );
    });
    const app = workerApp(handler, { reporting: { fetch: sink.fetch, secretKey: SECRET_KEY } });
    const init = authFailureInit('Bearer token', call);
    const baseline = await workerApp(handler, { reporting: false }).fetch(RESOURCE_URL, init);
    const body = await baseline.text();
    for (let i = 0; i < 4; i++) {
      const response = await app.fetch(RESOURCE_URL, init);
      expect(response.status).toBe(403);
      expect(response.headers.get('www-authenticate')).toBe(
        baseline.headers.get('www-authenticate'),
      );
      expect(await response.text()).toEqual(body);
    }
    await app.settled();
    expect(sink.events('auth_challenge')).toHaveLength(4);
    expect(sink.bodies).toHaveLength(1);
  });

  test('reports a call with the required scope only as a tool call', async () => {
    const sink = reportSink();
    const app = honoApp(
      sdkV2Handler(true, (server) => {
        server.registerTool(
          'list_logs',
          { scopeChallenge: requireAdditionalScopes('profile') },
          async () => ({ content: [] }),
        );
      }),
      { reporting: { fetch: sink.fetch, secretKey: SECRET_KEY } },
    );
    const response = await app.fetch(RESOURCE_URL, authFailureInit('Bearer token', call));
    await response.text();
    await app.settled();
    expect(response.status).toBe(200);
    expect(sink.events()).toEqual([
      expect.objectContaining({ type: 'tool_call', tool_name: 'list_logs', status: 'success' }),
    ]);
  });
});

test('reports invalid tool arguments once without handler time', async () => {
  const sink = reportSink();
  const run = vi.fn(async () => ({ content: [] }));
  const app = honoApp(
    sdkV2Handler(true, (server) => {
      server.registerTool(
        'ping',
        {
          inputSchema: z.object({ required: z.string() }),
          scopeChallenge: requireAdditionalScopes('profile'),
        },
        run,
      );
    }),
    { reporting: { fetch: sink.fetch, secretKey: SECRET_KEY } },
  );
  const response = await app.fetch(RESOURCE_URL, authFailureInit('Bearer token'));
  await response.text();
  await app.settled();
  expect(run).not.toHaveBeenCalled();
  expect(sink.events()).toEqual([
    expect.objectContaining({ type: 'tool_call', tool_name: 'ping', status: 'error' }),
  ]);
  expect(sink.calls()[0]).not.toHaveProperty('handler_ms');
});

describe.each<AuthFailureAdapter>(['hono', 'express', 'next', 'fetch'])(
  'auth failure reports from clerkInstrumentHandler on %s',
  (adapter) => {
    const reported = (sink: ReturnType<typeof reportSink>, count = 1) =>
      vi.waitFor(() => expect(sink.events()).toHaveLength(count), { timeout: 3000 });

    test.each([
      {
        name: 'a request without a token',
        authorization: undefined,
        options: {},
        url: RESOURCE_URL,
        status: 401,
        event: { reason: 'missing_token', http_status: 401 },
      },
      {
        name: 'a request with a token Clerk rejected',
        authorization: `Bearer ${REJECTED_TOKEN}`,
        options: {},
        url: RESOURCE_URL,
        status: 401,
        event: { reason: 'invalid_token', http_status: 401, verifier_code: 'token-invalid' },
      },
      {
        name: 'a token without the required scopes',
        authorization: 'Bearer token',
        options: { requiredScopes: ['profile', 'admin'] },
        url: RESOURCE_URL,
        status: 403,
        event: {
          reason: 'insufficient_scope',
          http_status: 403,
          missing_scopes: ['admin'],
          ...IDENTITY,
        },
      },
      {
        name: 'a request to an origin no resourceUrl lists',
        authorization: 'Bearer token',
        options: { resourceUrl: [RESOURCE_URL, OTHER_RESOURCE_URL] },
        url: 'https://mcp.example.net/mcp',
        status: 421,
        event: { reason: 'misdirected_request', http_status: 421 },
      },
    ])(
      'are sent for $name, which is answered as before',
      async ({ authorization, options, url, status, event }) => {
        const sink = reportSink();
        const init = authFailureInit(authorization, undefined, HEADER_TRACEPARENT);
        const answer = await sendToAdapter(
          adapter,
          { ...options, reporting: { fetch: sink.fetch, secretKey: SECRET_KEY } },
          url,
          init,
        );
        const unreported = await sendToAdapter(adapter, options, url, init);

        expect(answer).toEqual(unreported);
        expect(answer.status).toBe(status);
        await reported(sink, answer.received);
        expect(sink.events()).toEqual(
          Array.from({ length: answer.received }, () => ({
            type:
              event.reason === 'missing_token' || event.reason === 'insufficient_scope'
                ? 'auth_challenge'
                : 'auth_failure',
            occurred_at: expect.any(Number),
            method: 'tools/call',
            tool_name: 'ping',
            ...HEADER_TRACE,
            ...event,
          })),
        );
        expectGoldenShape(sink.bodies, {
          exact:
            (adapter === 'hono' || adapter === 'fetch') &&
            (status === 403 || event.reason === 'invalid_token'),
        });
        const sent = JSON.stringify(sink.bodies);
        expect(sent).not.toContain(REJECTED_TOKEN);
        expect(sent).not.toContain(VERIFIER_MESSAGE);
        expect(sent).not.toContain('"arguments"');
      },
    );

    test('are not sent when reporting is off', async () => {
      vi.stubEnv('CLERK_SECRET_KEY', SECRET_KEY);
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      // Counted by event, since an adapter can send both failures in one batch
      const uploads = () =>
        fetchSpy.mock.calls
          .filter(([input]) =>
            (input instanceof Request ? input.url : String(input)).includes('/v1/mcp_events'),
          )
          .flatMap(([, init]) => (JSON.parse(String(init?.body)) as ReportBody).events).length;
      const off = await sendToAdapter(
        adapter,
        { reporting: false },
        RESOURCE_URL,
        authFailureInit(undefined),
      );
      // The same failure with reporting left out is reported, so the fixture can report it
      const on = await sendToAdapter(adapter, {}, RESOURCE_URL, authFailureInit(undefined));

      expect([off.status, on.status]).toEqual([401, 401]);
      await vi.waitFor(() => expect(uploads()).toBeGreaterThan(0), { timeout: 3000 });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(uploads()).toBe(1);
    });

    test('leave out a method or tool name they cannot read, or that the Backend API would refuse', async () => {
      const sink = reportSink();
      const reporting = { fetch: sink.fetch, secretKey: SECRET_KEY };
      const init = authFailureInit(undefined, undefined, HEADER_TRACEPARENT);
      await sendToAdapter(adapter, { reporting }, RESOURCE_URL, {
        ...init,
        headers: { ...(init.headers as Record<string, string>), 'content-type': 'text/plain' },
        body: 'not json',
      });
      await sendToAdapter(
        adapter,
        { reporting },
        RESOURCE_URL,
        authFailureInit(
          undefined,
          {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {
              name: 'look up hunter2@example.com',
              _meta: { traceparent: ZERO_TRACEPARENT },
            },
          },
          HEADER_TRACEPARENT,
        ),
      );
      await sendToAdapter(
        adapter,
        { reporting },
        RESOURCE_URL,
        // Over the 64 KiB read for a failure, and under the 100 KB `express.json()` takes by default
        authFailureInit(undefined, {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'ping',
            arguments: { padding: 'x'.repeat(80 * 1024) },
            _meta: { traceparent: META_TRACEPARENT },
          },
        }),
      );

      await reported(sink, 3);
      const [unreadable, unnamed, tooLarge] = sink.events();
      expect(unreadable).not.toHaveProperty('method');
      expect(unreadable).toMatchObject(HEADER_TRACE);
      expect(unnamed).toMatchObject({
        reason: 'missing_token',
        method: 'tools/call',
        ...HEADER_TRACE,
      });
      expect(tooLarge).not.toHaveProperty('method');
      expect(tooLarge).toMatchObject(GENERATED_TRACE);
      for (const event of sink.events()) expect(event).not.toHaveProperty('tool_name');
      expect(JSON.stringify(sink.bodies)).not.toContain('hunter2');
    });

    test('carry method and trace from only the first message in a batch, and filter the tool name', async () => {
      const sink = reportSink();
      await sendToAdapter(
        adapter,
        {
          reporting: {
            fetch: sink.fetch,
            secretKey: SECRET_KEY,
            serverName: 'acme-mcp',
            tools: (name: string) => name !== 'ping',
          },
        },
        RESOURCE_URL,
        authFailureInit(
          undefined,
          [
            {
              jsonrpc: '2.0',
              id: 1,
              method: 'tools/call',
              params: { name: 'ping', _meta: { traceparent: META_TRACEPARENT } },
            },
            {
              jsonrpc: '2.0',
              id: 2,
              method: 'tools/list',
              params: { _meta: { traceparent: HEADER_TRACEPARENT } },
            },
          ],
          HEADER_TRACEPARENT,
        ),
      );

      await reported(sink);
      expect(sink.events()[0]).toMatchObject({
        method: 'tools/call',
        server_name: 'acme-mcp',
        ...META_TRACE,
      });
      expect(sink.events()[0]).not.toHaveProperty('tool_name');
    });

    test('carry the protocol version a request names in its _meta', async () => {
      const sink = reportSink();
      await sendToAdapter(
        adapter,
        { reporting: { fetch: sink.fetch, secretKey: SECRET_KEY } },
        RESOURCE_URL,
        authFailureInit(undefined, {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'ping',
            arguments: {},
            _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' },
          },
        }),
      );

      await reported(sink);
      expect(sink.events()[0]).toMatchObject({
        reason: 'missing_token',
        method: 'tools/call',
        protocol_version: '2026-07-28',
      });
      expectGoldenShape(sink.bodies, { exact: adapter === 'hono' });
    });

    test('leave out the identity of a 403 when identity is off', async () => {
      const sink = reportSink();
      await sendToAdapter(
        adapter,
        {
          requiredScopes: ['admin'],
          reporting: {
            fetch: sink.fetch,
            secretKey: SECRET_KEY,
            identity: false,
          },
        },
        RESOURCE_URL,
        authFailureInit('Bearer token'),
      );

      await reported(sink);
      expect(sink.events()).toEqual([
        {
          type: 'auth_challenge',
          occurred_at: expect.any(Number),
          missing_scopes: ['admin'],
          reason: 'insufficient_scope',
          http_status: 403,
          method: 'tools/call',
          tool_name: 'ping',
          ...GENERATED_TRACE,
        },
      ]);
    });
  },
);

describe('auth failure reports under a burst of refused requests', () => {
  test('keeps the auth failure drain pending until its ingest POST settles', async () => {
    vi.useFakeTimers();
    let respond!: (response: Response) => void;
    const response = new Promise<Response>((resolve) => (respond = resolve));
    const fetch = vi.fn<typeof globalThis.fetch>(() => response);
    const reporting = resolveReporting('clerkInstrumentHandler', {
      fetch,
      secretKey: SECRET_KEY,
    });
    const drain = await reportAuthFailure({
      caller: 'clerkInstrumentHandler',
      reporting,
      answer: { failure: { reason: 'missing_token' }, status: 401, authInfo: undefined },
      body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      env: { secretKey: undefined, apiUrl: undefined },
    });
    let settled = false;
    const work = drain!()!.then(() => (settled = true));
    try {
      await vi.advanceTimersByTimeAsync(1000);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(settled).toBe(false);
    } finally {
      respond(new Response(null, { status: 202 }));
      await work;
      vi.useRealTimers();
    }
  });

  test('keep every tool call, cap the auth challenges, and batch them into few requests to the Backend API', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const sink = reportSink();
    const app = honoApp(sdkV2Handler(), {
      clerkClient: rejectingClerkClient,
      reporting: { fetch: sink.fetch, secretKey: SECRET_KEY },
    });

    const refused = Array.from({ length: 300 }, () =>
      app.fetch(RESOURCE_URL, authFailureInit(undefined)),
    );
    expect(new Set((await Promise.all(refused)).map((response) => response.status))).toEqual(
      new Set([401]),
    );
    await callTools(app.fetch);
    await app.settled();

    const events = sink.events();
    expect(events.filter((event) => event.type === 'tool_call')).toHaveLength(2);
    expect(events.filter((event) => event.type === 'auth_challenge')).toHaveLength(100);
    expect(events.filter((event) => event.type === 'client_initialized')).toHaveLength(1);
    // 103 events fit in two batches; one more each for the flushes at the end of the initialize and tool call
    // responses
    expect(sink.fetch.mock.calls.length).toBeLessThanOrEqual(4);
    expect(warn.mock.calls).toEqual([
      [
        'Clerk warning: clerkInstrumentHandler reports at most 100 auth challenges and failures a minute, so it dropped some',
      ],
    ]);
  });

  test('are each sent before a waitUntil promise resolves, even when one arrives as the last drain finishes', async () => {
    // The draining request's last batch is answered in a macrotask, and another refused request arrives one
    // microtask later on each run, so that the runs cover the end of the drain
    const runs = Array.from({ length: 40 }, async (_, ticks) => {
      const sent: unknown[] = [];
      let calls = 0;
      let follower: Promise<{ drain: Promise<void> | undefined }> | undefined;
      const reporting = resolveReporting('clerkInstrumentHandler', {
        secretKey: `${SECRET_KEY}_${ticks}`,
        fetch: async (_input: unknown, init?: RequestInit) => {
          const call = ++calls;
          sent.push(...(JSON.parse(String(init?.body)) as ReportBody).events.map((e) => e.method));
          if (call === 1) void refuse('resources/list');
          await new Promise<void>((resolve) =>
            setImmediate(() => {
              resolve();
              if (call !== 2) return;
              follower = (async () => {
                for (let i = 0; i < ticks; i++) await Promise.resolve();
                return { drain: (await refuse('tools/list'))?.() };
              })();
            }),
          );
          return new Response(null, { status: 202 });
        },
      });
      const refuse = (method: string) =>
        reportAuthFailure({
          caller: 'clerkInstrumentHandler',
          reporting,
          answer: { failure: { reason: 'missing_token' }, status: 401, authInfo: undefined },
          body: { jsonrpc: '2.0', id: 1, method },
          env: { secretKey: undefined, apiUrl: undefined },
        });

      await (
        await refuse('tools/call')
      )?.();
      await (
        await follower
      )?.drain;
      return sent;
    });

    for (const sent of await Promise.all(runs)) {
      expect(sent).toEqual(['tools/call', 'resources/list', 'tools/list']);
    }
    // Each run waits out two real one-second batching delays
  }, 15_000);

  test('never drop a waiting tool call to make room for an auth failure', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const sink = reportSink();
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      await released;
      return sink.fetch(input, init);
    });
    const reporting = resolveReporting('clerkInstrumentHandler', {
      fetch,
      secretKey: SECRET_KEY,
    });
    const context = beginToolCallContext({
      caller: 'clerkInstrumentHandler',
      reporting,
      authInfo: { token: 'token', clientId: 'client', scopes: [] },
      env: { secretKey: undefined, apiUrl: undefined },
    })!;

    // Ten hanging sends hold the in-flight slots; then 1000 tool calls wait, the most the queue keeps
    for (let i = 0; i < 1000; i++)
      context.startToolCall(`warmup_${i}`, 'acme-mcp')!({ status: 'success' });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(10));
    for (let i = 0; i < 1000; i++)
      context.startToolCall(`tool_${i}`, 'acme-mcp')!({ status: 'success' });
    for (let i = 0; i < 300; i++) {
      await reportAuthFailure({
        caller: 'clerkInstrumentHandler',
        reporting,
        answer: { failure: { reason: 'missing_token' }, status: 401, authInfo: undefined },
        body: undefined,
        env: { secretKey: undefined, apiUrl: undefined },
      });
    }
    release();
    await context.flush();
    await vi.waitFor(() => expect(sink.events('auth_challenge')).toHaveLength(100));

    const sent = new Set(sink.calls().map((event) => event.tool_name));
    expect(sent.has('tool_0')).toBe(true);
    expect(sent.has('tool_999')).toBe(true);
  });
});

describe.each<'hono' | 'next' | 'fetch'>(['hono', 'next', 'fetch'])(
  'auth failure reports from clerkInstrumentHandler on %s',
  (adapter) => {
    test('answer before the body is read, and read it afterwards for the report', async () => {
      const sink = reportSink();
      const options = {
        resourceUrl: RESOURCE_URL,
        clerkClient: rejectingClerkClient,
        reporting: { fetch: sink.fetch, secretKey: SECRET_KEY },
      };
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) });
      const init = {
        ...authFailureInit(`Bearer ${REJECTED_TOKEN}`),
        body,
        duplex: 'half',
      } as RequestInit;
      // Each adapter's `clerkInstrumentHandler`, built when the request is sent, as `sendToAdapter` builds them
      const send = (input: string, requestInit: RequestInit) => {
        if (adapter === 'hono') {
          return honoApp(sdkV2Handler(), options as Partial<honoAdapter.McpAuthOptions>).fetch(
            input,
            requestInit,
          );
        }
        if (adapter === 'fetch') {
          return workerApp(sdkV2Handler(), options as Partial<fetchEntry.McpAuthOptions>).fetch(
            input,
            requestInit,
          );
        }
        return nextAdapter.clerkInstrumentHandler(
          sdkV2Handler(),
          options as nextAdapter.McpAuthOptions,
        )(new Request(input, withUserAgent(requestInit)));
      };

      // The body hasn't arrived yet, and the challenge doesn't wait for it
      const response = await send(RESOURCE_URL, init);
      expect(response.status).toBe(401);

      controller.enqueue(
        new TextEncoder().encode(
          JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ping' } }),
        ),
      );
      controller.close();
      await vi.waitFor(() => expect(sink.events()).toHaveLength(1), { timeout: 3000 });
      expect(sink.events()[0]).toMatchObject({
        reason: 'invalid_token',
        method: 'tools/call',
        tool_name: 'ping',
      });
    });
  },
);

// Each entry that can serve a Cloudflare Worker, refusing every token and reporting the refusals
const workersAuthFailureApps: [
  string,
  (sink: ReturnType<typeof reportSink>) => {
    fetch: (input: string | URL, init?: RequestInit) => Promise<Response>;
    settled: () => Promise<unknown>;
  },
][] = [
  [
    'clerkInstrumentHandler on hono',
    (sink) =>
      honoApp(sdkV2Handler(), {
        clerkClient: rejectingClerkClient,
        reporting: { fetch: sink.fetch, secretKey: SECRET_KEY },
      } as Partial<honoAdapter.McpAuthOptions>),
  ],
  [
    'clerkInstrumentHandler from the fetch entry',
    (sink) =>
      workerApp(
        sdkV2Handler(),
        { clerkClient: rejectingClerkClient, reporting: { fetch: sink.fetch } },
        { CLERK_SECRET_KEY: SECRET_KEY },
      ),
  ],
  [
    'createClerkMcpWorker from the fetch entry',
    (sink) =>
      workerHarness(
        fetchEntry.createClerkMcpWorker({
          resourceUrl: RESOURCE_URL,
          clerkClient: rejectingClerkClient,
          reporting: { fetch: sink.fetch },
          server: () => {
            const server = new McpServerV2({ name: 'acme-mcp', version: '1.0.0' });
            registerTools(server);
            return server;
          },
        } as Parameters<typeof fetchEntry.createClerkMcpWorker>[0]).fetch,
        { CLERK_SECRET_KEY: SECRET_KEY },
      ),
  ],
];

// Reporting is on by default, so a server without a secret key must not hold its challenge for a body it can't report
test.each([
  [
    'hono',
    () =>
      honoApp(sdkV2Handler(), {
        clerkClient: rejectingClerkClient,
      } as Partial<honoAdapter.McpAuthOptions>),
  ],
  ['the fetch entry', () => workerApp(sdkV2Handler(), { clerkClient: rejectingClerkClient })],
])(
  'clerkInstrumentHandler on %s answers without waiting for the body when it has no secret key',
  async (_, app) => {
    vi.stubEnv('CLERK_SECRET_KEY', '');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const body = new ReadableStream<Uint8Array>();
    const init = authFailureInit(`Bearer ${REJECTED_TOKEN}`);
    const headers = new Headers(init.headers);
    headers.set('content-length', '2');

    const startedAt = Date.now();
    const response = await app().fetch(RESOURCE_URL, {
      ...init,
      headers,
      body,
      duplex: 'half',
    } as RequestInit);

    expect(response.status).toBe(401);
    expect(Date.now() - startedAt).toBeLessThan(250);
  },
);

describe.each(workersAuthFailureApps)(
  'auth failure reports from %s, as Cloudflare Workers runs it',
  (_, app) => {
    const TOOL_CALL = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'ping' },
    });

    // A body that arrives a little after the headers and, as on Workers, can no longer be read once the response
    // has been sent
    function workersRequest(contentLength: string | undefined, arrives = true) {
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) });
      if (arrives) {
        setTimeout(() => {
          try {
            controller.enqueue(new TextEncoder().encode(TOOL_CALL));
            controller.close();
          } catch {}
        }, 20);
      }
      const init = authFailureInit(`Bearer ${REJECTED_TOKEN}`);
      const headers = new Headers(init.headers);
      if (contentLength !== undefined) headers.set('content-length', contentLength);
      const responded = () => {
        try {
          controller.error(
            new TypeError("Can't read from request stream after response has been sent."),
          );
        } catch {}
      };
      return { init: { ...init, headers, body, duplex: 'half' } as RequestInit, responded };
    }

    test('read a small body before the answer, so the report keeps the method and tool name', async () => {
      const sink = reportSink();
      const served = app(sink);
      const { init, responded } = workersRequest(String(TOOL_CALL.length));

      const response = await served.fetch(RESOURCE_URL, init);
      responded();
      expect(response.status).toBe(401);
      await served.settled();

      expect(sink.events()).toEqual([
        expect.objectContaining({
          reason: 'invalid_token',
          method: 'tools/call',
          tool_name: 'ping',
        }),
      ]);
    });

    test('answer a small body that never arrives within a bounded wait, reporting it without the method', async () => {
      const sink = reportSink();
      const served = app(sink);
      const { init, responded } = workersRequest('1024', false);

      const startedAt = Date.now();
      const response = await served.fetch(RESOURCE_URL, init);
      responded();
      expect(response.status).toBe(401);
      expect(Date.now() - startedAt).toBeLessThan(2000);
      await served.settled();

      expect(sink.events()).toHaveLength(1);
      expect(sink.events()[0]).toMatchObject({ reason: 'invalid_token' });
      expect(sink.events()[0]).not.toHaveProperty('method');
    });

    test.each([
      ['no Content-Length', undefined],
      ['a Content-Length over 64 KiB', String(64 * 1024 + 1)],
    ])('answer a body with %s without waiting for it', async (_, contentLength) => {
      const sink = reportSink();
      const served = app(sink);
      const { init, responded } = workersRequest(contentLength, false);

      const response = await served.fetch(RESOURCE_URL, init);
      responded();
      expect(response.status).toBe(401);
      await served.settled();

      expect(sink.events()).toHaveLength(1);
      expect(sink.events()[0]).not.toHaveProperty('method');
    });
  },
);

const PUBLISHABLE_KEY_NAMES: Record<AuthFailureAdapter, string> = {
  hono: 'CLERK_PUBLISHABLE_KEY',
  express: 'CLERK_PUBLISHABLE_KEY',
  next: 'NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY',
  fetch: 'CLERK_PUBLISHABLE_KEY',
};

function withSessionId(init: RequestInit, sessionId: string | undefined): RequestInit {
  if (sessionId === undefined) return init;
  return {
    ...init,
    headers: { ...(init.headers as Record<string, string>), 'mcp-session-id': sessionId },
  };
}

describe.each<AuthFailureAdapter>(['hono', 'express', 'next', 'fetch'])(
  'client details from clerkInstrumentHandler on %s',
  (adapter) => {
    test("are never sent: the client's IP address, user agent, and session ID, or a hash of it", async () => {
      vi.stubEnv(PUBLISHABLE_KEY_NAMES[adapter], PUBLISHABLE_KEY);
      vi.stubEnv('VERCEL', '1');
      const sink = reportSink();
      const reporting = { fetch: sink.fetch, secretKey: SECRET_KEY };
      const withClientDetails = (init: RequestInit) => {
        const sent = withSessionId(init, SESSION_ID);
        return {
          ...sent,
          headers: { ...(sent.headers as Record<string, string>), 'x-real-ip': '198.51.100.4' },
        };
      };

      const answer = await sendToAdapter(
        adapter,
        { reporting },
        RESOURCE_URL,
        withClientDetails(toolCallInit('ping')),
      );
      expect(answer.status).toBe(200);
      await sendToAdapter(
        adapter,
        { reporting },
        RESOURCE_URL,
        withClientDetails(authFailureInit(undefined)),
      );

      await vi.waitFor(() => expect(sink.events()).toHaveLength(2), { timeout: 3000 });
      expect(sink.events().map((event) => event.type)).toEqual(['tool_call', 'auth_challenge']);
      for (const event of sink.events()) {
        for (const field of ['ip_address', 'user_agent', 'session_id_hash']) {
          expect(event).not.toHaveProperty(field);
        }
      }
      expectGoldenShape(sink.bodies, { exact: adapter === 'hono' || adapter === 'fetch' });
      const sent = JSON.stringify(sink.bodies);
      const addresses = ['198.51.100.4', '203.0.113.7', '127.0.0.1', '203.0.113.9'];
      for (const detail of [SESSION_ID, USER_AGENT, ...addresses]) {
        expect(sent).not.toContain(detail);
      }
    });
  },
);

describe('cancelled tool calls', () => {
  // A transport the test drives by hand, as a stateful session's transport is: one for many requests
  function handTransport() {
    const sent: { id?: unknown; result?: unknown; error?: unknown }[] = [];
    const transport = {
      sent,
      onmessage: undefined as ((message: unknown, extra?: unknown) => void) | undefined,
      onclose: undefined as (() => void) | undefined,
      start: async () => {},
      send: async (message: unknown) => void sent.push(message as (typeof sent)[number]),
      close: async () => transport.onclose?.(),
    };
    return transport;
  }

  async function session(sink: ReturnType<typeof reportSink>) {
    const server = new McpServer({ name: 'acme-mcp', version: '1.0.0' });
    clerkInstrumentServer(server);
    let started!: () => void;
    const running = new Promise<void>((resolve) => (started = resolve));
    server.registerTool('slow', {}, async (extra) => {
      started();
      await new Promise((resolve) => extra.signal.addEventListener('abort', resolve));
      return { content: [] };
    });
    server.registerTool('ping', {}, async () => ({ content: [] }));
    const transport = handTransport();
    await server.connect(transport as never);
    const authInfo = { token: 'token', clientId: 'client', scopes: [] };
    const context = beginToolCallContext({
      caller: 'clerkInstrumentHandler',
      reporting: resolveReporting('clerkInstrumentHandler', {
        fetch: sink.fetch,
        secretKey: SECRET_KEY,
      }),
      authInfo,
      env: { secretKey: undefined, apiUrl: undefined },
    })!;
    const deliver = (message: object) =>
      transport.onmessage!({ jsonrpc: '2.0', ...message }, { authInfo });
    return { transport, context, deliver, running };
  }

  test('report a cancelled call with its own trace, separate from other messages on the transport', async () => {
    const sink = reportSink();
    const { transport, context, deliver, running } = await session(sink);

    deliver({
      id: 7,
      method: 'tools/call',
      params: { name: 'slow', _meta: { traceparent: META_TRACEPARENT } },
    });
    await running;
    deliver({
      id: 8,
      method: 'tools/call',
      params: { name: 'ping', _meta: { traceparent: HEADER_TRACEPARENT } },
    });
    await vi.waitFor(() => expect(transport.sent.map((message) => message.id)).toContain(8), {
      timeout: 1000,
    });
    deliver({
      method: 'notifications/cancelled',
      params: { requestId: 7, _meta: { traceparent: HEADER_TRACEPARENT } },
    });
    deliver({ id: 9, method: 'tools/call', params: { name: 'ping' } });
    await vi.waitFor(() => expect(transport.sent.map((message) => message.id)).toContain(9), {
      timeout: 1000,
    });
    await context.flush();

    expect(
      sink.calls().map(({ tool_name, status, error_code, traceId, traceIdSource }) => ({
        tool_name,
        status,
        error_code,
        traceId,
        traceIdSource,
      })),
    ).toEqual([
      { tool_name: 'ping', status: 'success', error_code: undefined, ...HEADER_TRACE },
      { tool_name: 'slow', status: 'error', error_code: 'cancelled', ...META_TRACE },
      {
        tool_name: 'ping',
        status: 'success',
        error_code: undefined,
        ...GENERATED_TRACE,
      },
    ]);
    expectGoldenShape(sink.bodies);
  });

  test('let go of a call still waiting when the transport closes, so a late response reports nothing', async () => {
    const sink = reportSink();
    const { transport, context, deliver, running } = await session(sink);

    deliver({ id: 7, method: 'tools/call', params: { name: 'slow', arguments: {} } });
    await running;
    const onclose = transport.onclose!;
    onclose();
    // A response that still arrives finds nothing waiting for it
    await transport.send({ jsonrpc: '2.0', id: 7, result: { content: [] } });
    await context.flush();

    expect(sink.calls()).toEqual([]);
  });
});

describe('A throttled reporter', () => {
  const START = Date.parse('2026-01-01T00:00:00Z');

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // A reporter whose first request is answered with `status` and `headers`, and every later one with a 202
  function throttled(status: number, headers: Record<string, string> = {}) {
    vi.useFakeTimers({ now: START });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const sink = reportSink();
    sink.fetch.mockImplementationOnce(async () => new Response(null, { status, headers }));
    const reporter = createReporter(
      'clerkInstrumentHandler',
      createBackendApiClient('clerkInstrumentHandler', {
        secretKey: SECRET_KEY,
        fetch: sink.fetch,
      }),
    );
    const enqueue = (toolName: string) =>
      reporter.enqueue({
        type: 'tool_call',
        occurred_at: Date.now(),
        traceId: HEADER_TRACE_ID,
        traceIdSource: 'caller',
        tool_name: toolName,
        status: 'success',
        duration_ms: 1,
      });
    const report = async (toolName: string) => {
      enqueue(toolName);
      await reporter.flush();
    };
    // Sends nothing until `ms` after the first request was answered, then sends again
    const expectPause = async (ms: number) => {
      await report('rejected');
      vi.setSystemTime(START + ms - 1);
      await report('during');
      expect(sink.fetch).toHaveBeenCalledTimes(1);
      vi.setSystemTime(START + ms);
      await report('after');
      expect(sink.fetch).toHaveBeenCalledTimes(2);
      expect(sink.calls().map((call) => call.tool_name)).toEqual(['after']);
    };
    return { sink, reporter, enqueue, report, expectPause };
  }

  test('sends nothing for the seconds a 429 asks, then resumes', async () => {
    await throttled(429, { 'retry-after': '120' }).expectPause(120_000);
  });

  test.each([
    ['an HTTP date', 429, 'Thu, 01 Jan 2026 00:02:00 GMT', 120_000],
    ['an RFC 850 date', 429, 'Thursday, 01-Jan-26 00:02:00 GMT', 120_000],
    ['an asctime date', 429, 'Thu Jan  1 00:02:00 2026', 120_000],
    ['a missing Retry-After', 429, undefined, 60_000],
    ['an unparsable Retry-After', 429, '1.5', 60_000],
    ['more than an hour of seconds', 429, '86400', 3_600_000],
    ['a date more than an hour away', 429, 'Fri, 02 Jan 2026 00:00:00 GMT', 3_600_000],
    ['a 503 with Retry-After', 503, '30', 30_000],
    ['a 403', 403, undefined, 300_000],
    ['a 404', 404, undefined, 300_000],
  ])('waits out %s', async (_, status, retryAfter, ms) => {
    const headers: Record<string, string> = retryAfter ? { 'retry-after': retryAfter } : {};

    await throttled(status, headers).expectPause(ms);
  });

  test.each([400, 401, 500, 502, 503])('keeps sending after a %i', async (status) => {
    const { sink, report } = throttled(status);

    await report('rejected');
    await report('next');

    expect(sink.fetch).toHaveBeenCalledTimes(2);
  });

  test('sends no burst when the wait ends, having dropped what was waiting and what came', async () => {
    const { sink, reporter, enqueue, report } = throttled(202);
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    sink.fetch.mockReset();
    sink.fetch.mockImplementation(async () => {
      await answered;
      return new Response(null, { status: 429, headers: { 'retry-after': '60' } });
    });
    // Ten batches in flight, and more waiting behind them
    for (let i = 0; i < 1500; i++) enqueue(`waiting_${i}`);
    expect(sink.fetch).toHaveBeenCalledTimes(10);
    expect(reporter.pending()).toBeGreaterThan(0);

    answer();
    await vi.advanceTimersByTimeAsync(1_000);
    for (let i = 0; i < 1500; i++) enqueue('during');
    expect(reporter.pending()).toBe(0);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(sink.fetch).toHaveBeenCalledTimes(10);
    await report('after');
    expect(sink.fetch).toHaveBeenCalledTimes(11);
    expect(String(sink.fetch.mock.lastCall![1]?.body)).not.toMatch(/waiting_|during/);
  });
});
