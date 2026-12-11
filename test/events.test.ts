import { McpError } from '@modelcontextprotocol/sdk/types.js';
import { McpServer as McpServerV2, createMcpHandler } from '@modelcontextprotocol/server';
import { Hono } from 'hono';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { z } from 'zod/v4';
import {
  type ClerkEventsOptions,
  McpEventPublishError,
  MCP_EVENTS_EXTENSION,
  type McpEventType,
  type PublishedMcpEvent,
  clerkEvents,
} from '../events';
import * as honoAdapter from '../hono';
import { toClerkAuthInfo } from '../server';
import { connectOAuthClient, connectTool } from './mcp-harness';

const USER_ID = 'user_2xhFjEI5X2qWRvtV13BzSj8H6Dk';
const CLIENT_ID = 'Ab12Cd34Ef56Gh78';
const SECRET_KEY = 'sk_test_events';
const RESOURCE_URL = 'https://mcp.example.com/mcp';
const HOOK = { mode: 'webhook', url: 'https://client.example.com/hook', secret: 'whsec_c2VjcmV0' };

const clerkAuth = {
  isAuthenticated: true,
  tokenType: 'oauth_token',
  id: 'oat_1',
  subject: USER_ID,
  userId: USER_ID,
  clientId: CLIENT_ID,
  scopes: ['profile'],
  getToken: async () => 'token',
};

const authInfo = () =>
  toClerkAuthInfo(clerkAuth as Parameters<typeof toClerkAuthInfo>[0], 'token')!;

type Sent = { path: string; authorization: string | null; body: Record<string, unknown> };

function backend(reply: (path: string, body: Record<string, unknown>) => Response) {
  const sent: Sent[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const path = new URL(String(input)).pathname;
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    sent.push({ path, authorization: new Headers(init?.headers).get('authorization'), body });
    return reply(path, body);
  });
  return { fetch, sent };
}

const subscription = {
  object: 'mcp_event_subscription',
  id: 'sub_6f1f0c0ad1d64d3c8b1f2f8f1e2d3c4b',
  refresh_before: '2026-12-03T12:00:00.000Z',
  cursor: 'c1.WzVd.abc',
  truncated: false,
  delivery_status: { active: true, last_delivery_at: null, last_error: null, failed_since: null },
};

const errorBody = (code: string, meta?: Record<string, unknown>, long_message = 'details') => ({
  errors: [{ message: 'Error', long_message, code, ...(meta && { meta }) }],
});

const listEmailEvents = ({
  authInfo,
}: {
  authInfo: { extra: { userId: string } };
}): McpEventType[] => [
  {
    name: 'email.received',
    description: 'A new email arrived',
    match: { ownerId: authInfo.extra.userId },
    filter: { size: [{ numeric: ['<', 1_000_000] }] },
    transform: { syntax: 'jmespath@1', expression: '{ subject: subject }' },
    arguments: { mailbox: z.enum(['inbox', 'archive']).optional() },
    payloadSchema: { type: 'object' },
  },
  { name: 'email.sent', match: { ownerId: authInfo.extra.userId }, delivery: ['poll'] },
];

function emailEvents(fetch: typeof globalThis.fetch, overrides: Partial<ClerkEventsOptions> = {}) {
  return clerkEvents({ secretKey: SECRET_KEY, fetch, listEvents: listEmailEvents, ...overrides });
}

async function connected(
  events: ReturnType<typeof clerkEvents>,
  auth: ReturnType<typeof authInfo> | null = authInfo(),
) {
  return connectTool(
    (server) => {
      events.mount(server);
      server.registerTool('ping', { description: 'Replies with pong' }, async () => ({
        content: [{ type: 'text', text: 'pong' }],
      }));
    },
    auth ? { authInfo: auth } : {},
  );
}

const anyResult = z.looseObject({});

async function rpcError(promise: Promise<unknown>) {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(McpError);
  const { code, message, data } = error as McpError;
  return { code, message, data };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('clerkEvents', () => {
  test('requires a listEvents function', () => {
    expect(() => clerkEvents({} as ClerkEventsOptions)).toThrow('requires listEvents');
  });
});

describe('mount', () => {
  test('advertises the events extension and leaves other requests to the server', async () => {
    const client = await connected(emailEvents(backend(() => new Response()).fetch));

    expect(client.getServerCapabilities()).toMatchObject({
      extensions: { [MCP_EVENTS_EXTENSION]: {} },
    });
    expect(await client.callTool({ name: 'ping' })).toMatchObject({ content: [{ text: 'pong' }] });
  });

  test("lists the user's event types with their argument schema, without their match, filter, or transform", async () => {
    const listEvents = vi.fn(listEmailEvents);
    const client = await connected(
      emailEvents(backend(() => new Response()).fetch, { listEvents }),
    );

    const result = await client.request({ method: 'events/list', params: {} }, anyResult);

    expect(listEvents).toHaveBeenCalledWith({
      authInfo: expect.objectContaining({ extra: expect.objectContaining({ userId: USER_ID }) }),
    });
    expect(result).toEqual({
      events: [
        {
          name: 'email.received',
          description: 'A new email arrived',
          delivery: ['poll', 'webhook'],
          inputSchema: {
            type: 'object',
            properties: { mailbox: { type: 'string', enum: ['inbox', 'archive'] } },
            additionalProperties: false,
          },
          payloadSchema: { type: 'object' },
        },
        {
          name: 'email.sent',
          delivery: ['poll'],
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        },
      ],
    });
  });

  test.each([
    ['a name that is not allowed', [{ name: 'bad name', match: { a: 'x' } }]],
    [
      'the same name twice',
      [
        { name: 'a', match: { a: 'x' } },
        { name: 'a', match: { a: 'x' } },
      ],
    ],
    ['an event type without a match', [{ name: 'a' }]],
    ['an empty match', [{ name: 'a', match: {} }]],
    ['a match with a matcher', [{ name: 'a', match: { a: [{ prefix: 'x' }] } }]],
    ['a match with null', [{ name: 'a', match: { a: null } }]],
    ['a filter that is not an object', [{ name: 'a', match: { a: 'x' }, filter: [] }]],
    [
      'a filter with an undefined field',
      [{ name: 'a', match: { a: 'x' }, filter: { $or: [{ b: undefined }, { c: ['y'] }] } }],
    ],
    [
      'a transform in another syntax',
      [{ name: 'a', match: { a: 'x' }, transform: { syntax: 'jq', expression: '.' } }],
    ],
    ['an empty delivery list', [{ name: 'a', match: { a: 'x' }, delivery: [] }]],
    [
      'arguments that are not Zod schemas',
      [{ name: 'a', match: { a: 'x' }, arguments: { x: 'y' } }],
    ],
    ['something other than an array', { name: 'a', match: { a: 'x' } }],
  ])('answers Internal error and logs it when listEvents returns %s', async (_label, listed) => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const client = await connected(
      emailEvents(backend(() => new Response()).fetch, {
        listEvents: () => listed as unknown as McpEventType[],
      }),
    );

    const error = await rpcError(client.request({ method: 'events/list', params: {} }, anyResult));

    expect(error.code).toBe(-32603);
    expect(logged).toHaveBeenCalled();
  });

  test('leaves out a match pattern with a field set to undefined or [], and a type left with none', async () => {
    const api = backend(() => Response.json(subscription));
    const client = await connected(
      emailEvents(api.fetch, {
        listEvents: () => [
          { name: 'org.changed', match: { orgId: [] } },
          { name: 'team.changed', match: { team: { id: undefined } } },
          { name: 'task.changed', match: [{ orgId: undefined }, { ownerId: USER_ID }] },
        ],
      }),
    );

    const listed = await client.request({ method: 'events/list', params: {} }, anyResult);
    await client.request(
      { method: 'events/subscribe', params: { name: 'task.changed', delivery: HOOK } },
      anyResult,
    );

    expect((listed.events as { name: string }[]).map((type) => type.name)).toEqual([
      'task.changed',
    ]);
    expect(api.sent[0]!.body).toMatchObject({ match: [{ ownerId: USER_ID }] });
  });

  test('reuses a listEvents result for the same token until listCacheMs passes', async () => {
    const api = backend(() => Response.json(subscription));
    const cached = vi.fn(listEmailEvents);
    const uncached = vi.fn(listEmailEvents);
    const list = { method: 'events/list', params: {} };
    const cachedClient = await connected(emailEvents(api.fetch, { listEvents: cached }));
    const uncachedClient = await connected(
      emailEvents(api.fetch, { listEvents: uncached, listCacheMs: 0 }),
    );

    await cachedClient.request(list, anyResult);
    await cachedClient.request(list, anyResult);
    await uncachedClient.request(list, anyResult);
    await uncachedClient.request(list, anyResult);

    expect(cached).toHaveBeenCalledTimes(1);
    expect(uncached).toHaveBeenCalledTimes(2);
  });

  test('subscribes the Clerk user to webhook delivery and returns the subscription', async () => {
    const api = backend(() => Response.json(subscription));
    const client = await connected(emailEvents(api.fetch));

    const result = await client.request(
      {
        method: 'events/subscribe',
        params: {
          name: 'email.received',
          arguments: { mailbox: 'inbox' },
          delivery: HOOK,
          ttlMs: 60_000,
        },
      },
      anyResult,
    );

    expect(result).toEqual({
      resultType: 'complete',
      id: subscription.id,
      refreshBefore: subscription.refresh_before,
      cursor: subscription.cursor,
      truncated: false,
      deliveryStatus: { active: true, lastDeliveryAt: null, lastError: null, failedSince: null },
    });
    expect(api.sent).toEqual([
      {
        path: '/v1/mcp_event_subscriptions',
        authorization: `Bearer ${SECRET_KEY}`,
        body: {
          principal: USER_ID,
          client_id: CLIENT_ID,
          name: 'email.received',
          arguments: { mailbox: 'inbox' },
          match: { ownerId: USER_ID },
          filter: { size: [{ numeric: ['<', 1_000_000] }] },
          transform: { syntax: 'jmespath@1', expression: '{ subject: subject }' },
          delivery: { url: HOOK.url, secret: HOOK.secret },
          ttl_ms: 60_000,
        },
      },
    ]);
  });

  test('polls for the Clerk user and returns the events', async () => {
    const api = backend(() =>
      Response.json({
        object: 'mcp_event_poll',
        events: [
          {
            event_id: 'evt_1',
            name: 'email.sent',
            timestamp: '2026-12-03T10:00:00.000Z',
            data: { n: 1 },
          },
        ],
        cursor: 'c1.WzZd.def',
        truncated: false,
        has_more: true,
        next_poll_ms: 0,
      }),
    );
    const client = await connected(emailEvents(api.fetch));

    const result = await client.request(
      { method: 'events/poll', params: { name: 'email.sent', cursor: null, maxEvents: 10 } },
      anyResult,
    );

    expect(result).toEqual({
      resultType: 'complete',
      events: [
        {
          eventId: 'evt_1',
          name: 'email.sent',
          timestamp: '2026-12-03T10:00:00.000Z',
          data: { n: 1 },
        },
      ],
      cursor: 'c1.WzZd.def',
      truncated: false,
      hasMore: true,
      nextPollMs: 0,
    });
    expect(api.sent[0]).toMatchObject({
      path: '/v1/mcp_server_events/poll',
      body: {
        principal: USER_ID,
        name: 'email.sent',
        arguments: {},
        match: { ownerId: USER_ID },
        cursor: null,
        max_events: 10,
      },
    });
  });

  test('unsubscribes by name, arguments, and delivery URL, even from a type no longer listed', async () => {
    const api = backend(() => Response.json({ object: 'mcp_event_subscription', deleted: true }));
    const client = await connected(emailEvents(api.fetch, { listEvents: () => [] }));

    const result = await client.request(
      {
        method: 'events/unsubscribe',
        params: {
          name: 'email.received',
          arguments: { mailbox: 'inbox' },
          delivery: { url: HOOK.url },
        },
      },
      anyResult,
    );

    expect(result).toEqual({});
    expect(api.sent).toEqual([
      {
        path: '/v1/mcp_event_subscriptions/unsubscribe',
        authorization: `Bearer ${SECRET_KEY}`,
        body: {
          principal: USER_ID,
          client_id: CLIENT_ID,
          name: 'email.received',
          arguments: { mailbox: 'inbox' },
          delivery: { url: HOOK.url },
        },
      },
    ]);
  });

  test('answers requests Clerk cannot serve with the extension error codes, without calling Clerk', async () => {
    const api = backend(() => Response.json(subscription));
    const client = await connected(emailEvents(api.fetch));
    const subscribe = (params: Record<string, unknown>) =>
      client.request(
        { method: 'events/subscribe', params: { delivery: HOOK, ...params } },
        anyResult,
      );

    expect(await rpcError(subscribe({ name: 'email.unknown' }))).toMatchObject({
      code: -32023,
      data: { kind: 'event' },
    });
    expect(await rpcError(subscribe({ name: 'email.sent' }))).toMatchObject({
      code: -32026,
      data: { feature: 'delivery', value: 'webhook' },
    });
    expect(
      await rpcError(subscribe({ name: 'email.received', arguments: { mailbox: 'spam' } })),
    ).toMatchObject({
      code: -32602,
    });
    expect(
      await rpcError(subscribe({ name: 'email.received', arguments: { folder: 'x' } })),
    ).toMatchObject({
      code: -32602,
    });
    expect(
      await rpcError(
        client.request({ method: 'events/stream', params: { name: 'email.received' } }, anyResult),
      ),
    ).toMatchObject({ code: -32026, data: { feature: 'delivery', value: 'push' } });
    expect(api.sent).toEqual([]);
  });

  test('refuses requests without a Clerk-authenticated user, without listing events', async () => {
    const api = backend(() => Response.json(subscription));
    const listEvents = vi.fn(listEmailEvents);
    const client = await connected(emailEvents(api.fetch, { listEvents }), null);

    expect(
      await rpcError(
        client.request(
          { method: 'events/subscribe', params: { name: 'email.received', delivery: HOOK } },
          anyResult,
        ),
      ),
    ).toMatchObject({ code: -32024 });
    expect(
      await rpcError(client.request({ method: 'events/list', params: {} }, anyResult)),
    ).toMatchObject({ code: -32024 });
    expect(listEvents).not.toHaveBeenCalled();
    expect(api.sent).toEqual([]);
  });

  test.each([
    [
      422,
      errorBody('mcp_event_callback_endpoint_error', { reason: 'challenge_failed' }),
      -32027,
      { reason: 'challenge_failed' },
    ],
    [
      403,
      errorBody('mcp_event_subscription_quota_exceeded', { limit: 'subscriptions', max: 3 }),
      -32025,
      { limit: 'subscriptions', max: 3 },
    ],
    [
      403,
      errorBody('mcp_event_subscription_quota_exceeded', { limit: 'unkeyed_filters', max: 100 }),
      -32025,
      { limit: 'unkeyed_filters', max: 100 },
    ],
    [
      422,
      errorBody(
        'form_param_invalid',
        { param_name: 'filter.ownerId' },
        'filter.ownerId: Must be a list',
      ),
      -32603,
      undefined,
    ],
    [
      422,
      errorBody(
        'form_param_invalid',
        { param_name: 'transform.expression' },
        'transform.expression: Is not a valid expression',
      ),
      -32603,
      undefined,
    ],
    [
      422,
      errorBody(
        'form_param_invalid',
        { param_name: 'delivery.url' },
        'delivery.url: Must be an https URL',
      ),
      -32602,
      undefined,
    ],
    [403, errorBody('oauth_access_token_invalid'), -32024, undefined],
    [500, errorBody('internal_clerk_error'), -32603, undefined],
  ])('maps a %i from Clerk to JSON-RPC error %#', async (status, body, code, data) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const client = await connected(
      emailEvents(backend(() => Response.json(body, { status })).fetch),
    );

    const error = await rpcError(
      client.request(
        { method: 'events/subscribe', params: { name: 'email.received', delivery: HOOK } },
        anyResult,
      ),
    );

    expect(error.code).toBe(code);
    expect(error.data).toEqual(data);
  });

  test('passes Clerk validation messages to the client', async () => {
    const body = errorBody('form_param_invalid', {}, 'delivery.url: Must be an https URL');
    const client = await connected(
      emailEvents(backend(() => Response.json(body, { status: 422 })).fetch),
    );

    const error = await rpcError(
      client.request(
        { method: 'events/subscribe', params: { name: 'email.received', delivery: HOOK } },
        anyResult,
      ),
    );

    expect(error.message).toContain('delivery.url: Must be an https URL');
  });

  test('maps a missing subscription to NotFound', async () => {
    const body = errorBody('mcp_event_subscription_not_found');
    const client = await connected(
      emailEvents(backend(() => Response.json(body, { status: 404 })).fetch),
    );

    const error = await rpcError(
      client.request(
        {
          method: 'events/unsubscribe',
          params: { name: 'email.received', delivery: { url: HOOK.url } },
        },
        anyResult,
      ),
    );

    expect(error).toMatchObject({ code: -32023, data: { kind: 'subscription' } });
  });

  test('answers events requests on MCP SDK 2.x behind clerkInstrumentHandler', async () => {
    const api = backend(() =>
      Response.json({
        events: [],
        cursor: 'c1.WzBd.x',
        truncated: false,
        has_more: false,
        next_poll_ms: 2000,
      }),
    );
    const events = emailEvents(api.fetch);
    const app = new Hono();
    app.all(
      '/mcp',
      honoAdapter.clerkInstrumentHandler(
        createMcpHandler(() =>
          events.mount(new McpServerV2({ name: 'acme-mcp', version: '1.0.0' })),
        ),
        {
          resourceUrl: RESOURCE_URL,
          clerkClient: {
            authenticateRequest: async () => ({ isAuthenticated: true, toAuth: () => clerkAuth }),
          },
        } as honoAdapter.McpAuthOptions,
      ),
    );
    const fetchApp = (input: string | URL, init?: RequestInit) =>
      Promise.resolve(app.fetch(new Request(input, init)));

    const { client, connected: ready } = connectOAuthClient(
      new URL(RESOURCE_URL),
      fetchApp,
      'token',
    );
    await ready;
    const result = await client.request(
      { method: 'events/poll', params: { name: 'email.sent' } },
      anyResult,
    );
    await client.close();

    expect(client.getServerCapabilities()).toMatchObject({
      extensions: { [MCP_EVENTS_EXTENSION]: {} },
    });
    expect(result).toMatchObject({ resultType: 'complete', events: [], nextPollMs: 2000 });
    expect(api.sent[0]!.body).toMatchObject({
      principal: USER_ID,
      client_id: CLIENT_ID,
      match: { ownerId: USER_ID },
      cursor: null,
    });
  });
});

describe('publish', () => {
  test('sends the events to Clerk and returns the counts', async () => {
    const api = backend(() =>
      Response.json(
        { object: 'mcp_event_publication', accepted: 1, duplicates: 0 },
        { status: 202 },
      ),
    );

    const result = await emailEvents(api.fetch).publish({
      name: 'email.received',
      id: 'evt_1',
      data: { subject: 'Hi', ownerId: USER_ID },
      occurredAt: new Date(1_765_000_000_000),
    });

    expect(result).toEqual({ accepted: 1, duplicates: 0 });
    expect(api.sent).toEqual([
      {
        path: '/v1/mcp_server_events',
        authorization: `Bearer ${SECRET_KEY}`,
        body: {
          events: [
            {
              name: 'email.received',
              id: 'evt_1',
              data: { subject: 'Hi', ownerId: USER_ID },
              occurred_at: 1_765_000_000_000,
            },
          ],
        },
      },
    ]);
  });

  test('retries while Clerk is unavailable', async () => {
    let calls = 0;
    const api = backend(() =>
      ++calls === 1
        ? Response.json(errorBody('service_unavailable'), { status: 503 })
        : Response.json({ accepted: 0, duplicates: 1 }, { status: 202 }),
    );

    expect(
      await emailEvents(api.fetch).publish([{ name: 'email.sent', id: 'evt_1', data: 1 }]),
    ).toEqual({
      accepted: 0,
      duplicates: 1,
    });
    expect(api.sent).toHaveLength(2);
  });

  test('throws McpEventPublishError with Clerk error code when Clerk rejects the events', async () => {
    const body = errorBody('form_param_invalid', {}, 'events.0.data: Must be at most 256 KiB');
    const api = backend(() => Response.json(body, { status: 422 }));

    const error = await emailEvents(api.fetch)
      .publish({ name: 'email.sent', id: 'evt_1', data: 'x' })
      .catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(McpEventPublishError);
    expect(error).toMatchObject({ status: 422, code: 'form_param_invalid' });
    expect(api.sent).toHaveLength(1);
  });

  test('refuses malformed events before calling Clerk', async () => {
    const api = backend(() => new Response());
    const events = emailEvents(api.fetch);

    await expect(events.publish({ name: 'bad name', id: 'evt_1', data: 1 })).rejects.toThrow(
      'needs a name',
    );
    await expect(events.publish({ name: 'email.sent', id: 'evt 1', data: 1 })).rejects.toThrow(
      'needs an id',
    );
    await expect(
      events.publish({ name: 'email.sent', id: 'evt_1' } as unknown as PublishedMcpEvent),
    ).rejects.toThrow('needs data');
    await expect(events.publish([])).rejects.toThrow('1 to 100 events');
    expect(api.sent).toEqual([]);
  });

  test('reads the secret key from CLERK_SECRET_KEY', async () => {
    vi.stubEnv('CLERK_SECRET_KEY', 'sk_test_from_env');
    const api = backend(() => Response.json({ accepted: 1, duplicates: 0 }, { status: 202 }));
    const events = clerkEvents({ fetch: api.fetch, listEvents: () => [] });

    await events.publish({ name: 'email.sent', id: 'evt_1', data: 1 });

    expect(api.sent[0]!.authorization).toBe('Bearer sk_test_from_env');
  });
});
