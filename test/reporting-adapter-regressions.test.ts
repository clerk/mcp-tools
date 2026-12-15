import { Hono } from 'hono';
import { expect, test, vi } from 'vitest';
import { clerkInstrumentHandler as instrumentHono } from '../hono';
import { clerkInstrumentHandler as instrumentNext } from '../next';

const url = 'https://example.com/mcp';
const toolCall = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'tools/call',
  params: { name: 'ping' },
});

test('Hono clears upstream request auth for a public call even with reporting off', async () => {
  const app = new Hono();
  app.all(
    '/mcp',
    instrumentHono(
      (request, { authInfo }) =>
        Response.json({
          contextHasAuth: authInfo !== undefined,
          requestHasAuth: Reflect.get(request, 'auth') !== undefined,
        }),
      { verifyToken: async () => undefined, publicAccess: { tools: ['ping'] }, reporting: false },
    ),
  );
  const request = new Request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: toolCall,
  });
  Reflect.set(request, 'auth', { token: 'upstream-token', clientId: 'upstream', scopes: [] });

  const response = await app.fetch(request);

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ contextHasAuth: false, requestHasAuth: false });
});

test('Hono without a Workers context returns a challenge while the report body is pending', async () => {
  const app = new Hono();
  app.all(
    '/mcp',
    instrumentHono(() => new Response(null, { status: 204 }), {
      verifyToken: async () => undefined,
      reporting: {
        secretKey: 'sk_test_hono_body',
        fetch: async () => Response.json({ accepted: 1 }, { status: 202 }),
      },
    }),
  );
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(streamController) {
      controller = streamController;
    },
  });
  const request = new Request(url, {
    method: 'POST',
    headers: {
      authorization: 'Bearer test-token',
      'content-length': String(toolCall.length),
      'content-type': 'application/json',
    },
    body,
    duplex: 'half',
  } as RequestInit);
  vi.useFakeTimers();
  const response = Promise.resolve(app.fetch(request));
  let status: number | undefined;
  void response.then((value) => {
    status = value.status;
  });
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(status).toBe(401);
  } finally {
    controller.enqueue(new TextEncoder().encode(toolCall));
    controller.close();
    await response;
    await vi.runAllTimersAsync();
    vi.useRealTimers();
  }
});

test('Next handles a consumed body when the auth failure reporter has no secret key', async () => {
  vi.stubEnv('CLERK_SECRET_KEY', '');
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const route = instrumentNext(async () => new Response(null, { status: 204 }), {
      verifyToken: async () => undefined,
      reporting: true,
    });
    const request = new Request(url, {
      method: 'POST',
      headers: {
        authorization: 'Bearer test-token',
        'content-type': 'application/json',
      },
      body: toolCall,
    });
    await request.text();

    expect((await route(request)).status).toBe(401);
    // Allow a rejected body promise to surface as an unhandled rejection.
    await new Promise<void>((resolve) => setImmediate(resolve));
  } finally {
    vi.unstubAllEnvs();
    warn.mockRestore();
  }
});
