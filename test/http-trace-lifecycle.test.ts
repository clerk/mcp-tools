import { AsyncLocalStorage } from 'node:async_hooks';
import { EventEmitter } from 'node:events';
import type express from 'express';
import { Hono } from 'hono';
import { expect, test, vi } from 'vitest';
import { clerkInstrumentHandler as expressHandler } from '../express';
import { clerkInstrumentHandler as fetchHandler } from '../fetch';
import { clerkInstrumentHandler as honoHandler } from '../hono';
import { clerkInstrumentHandler as nextHandler } from '../next';
import { withResponseTraceparent } from '../response-traceparent';
import { currentHttpTraceparent } from '../trace-context';

const resourceUrl = 'https://mcp.example.com/mcp';
const options = { resourceUrl, clerkClient: { authenticateRequest: vi.fn() } };
const traceparent = '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01';
const message = { jsonrpc: '2.0', method: 'tools/list', id: 1 };

test.each(['fetch', 'hono', 'next'] as const)(
  '%s retains the anonymous trace only while streaming',
  async (adapter) => {
    for (const cancel of [false, true]) {
      let readTrace!: typeof currentHttpTraceparent;
      let source!: ReadableStreamDefaultController<Uint8Array>;
      const handler = () => {
        // Like a transport dispatch queued by the handler, this callback inherits the request scope.
        readTrace = AsyncLocalStorage.bind(currentHttpTraceparent);
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              source = controller;
            },
          }),
        );
      };
      const request = new Request(resourceUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', traceparent },
        body: JSON.stringify(message),
      });
      const response =
        adapter === 'hono'
          ? await new Hono().post('/mcp', honoHandler(handler, options)).request(request)
          : adapter === 'next'
            ? await nextHandler(handler, options)(request)
            : await fetchHandler(handler, options)(
                request,
                {},
                { waitUntil() {}, passThroughOnException() {} },
              );
      expect(response.status).toBe(200);
      expect(readTrace()).toBe(traceparent);
      if (cancel) await response.body!.cancel();
      else {
        source.enqueue(new TextEncoder().encode('data: ok\n\n'));
        source.close();
        expect(await response.text()).toBe('data: ok\n\n');
      }
      await vi.waitFor(() => expect(readTrace()).toBeUndefined(), { timeout: 1000 });
    }
  },
);

test('ends the trace when the handler throws before returning a response', async () => {
  let readTrace!: typeof currentHttpTraceparent;
  const error = new Error('handler failed');
  await expect(
    withResponseTraceparent(traceparent, async () => {
      readTrace = AsyncLocalStorage.bind(currentHttpTraceparent);
      throw error;
    }),
  ).rejects.toBe(error);
  expect(readTrace()).toBeUndefined();
});

test.each([true, false])(
  'Express trace cleanup when the response is already closed: %s',
  async (closed) => {
    const request = {
      originalUrl: resourceUrl,
      method: 'POST',
      headersDistinct: {},
      body: message,
      get: (name: string) => (name === 'traceparent' ? traceparent : undefined),
      is: () => 'application/json',
    } as unknown as express.Request;
    const res = Object.assign(new EventEmitter(), { closed });
    let readTrace!: typeof currentHttpTraceparent;
    const handle = expressHandler(() => {
      readTrace = AsyncLocalStorage.bind(currentHttpTraceparent);
    }, options);
    const next = vi.fn();
    await handle(request, res as unknown as express.Response, next);
    expect(next).not.toHaveBeenCalled();
    expect(readTrace()).toBe(closed ? undefined : traceparent);
    if (!closed) res.emit('close');
    expect(readTrace()).toBeUndefined();
  },
);
