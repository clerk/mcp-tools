// Executable checks of the ingress claims for MCP SDK 1.x: how each adapter bounds and parses the body of a request
// without a token before \`publicAccess\` reads it, and what it hands the SDK transport. Each test states one claim. A
// claim that describes a known gap asserts the gap, so a repair fails here and the test is updated with it.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport as NodeTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { WebStandardStreamableHTTPServerTransport as WebTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import express from 'express';
import { Hono } from 'hono';
import { request as httpRequest } from 'node:http';
import { gunzipSync, gzipSync } from 'node:zlib';
import { afterEach, describe, expect, test, vi } from 'vitest';

vi.mock('@clerk/express', () => ({ clerkClient: {} }));
vi.mock('@clerk/backend', () => ({ createClerkClient: () => ({}) }));
vi.mock('@clerk/nextjs/server', () => ({ clerkClient: async () => ({}) }));

import { PUBLIC_BODY_LIMIT } from '../bearer-auth';
import * as expressAdapter from '../express';
import * as honoAdapter from '../hono';
import type { AuthInfo } from '../mcp-types';
import * as nextAdapter from '../next';
import { expiresAt, withListening } from './mcp-harness';

const RESOURCE_URL = 'https://mcp.example.com/mcp';
const mcpHeaders = {
  'Content-Type': 'application/json',
  Accept: 'application/json, text/event-stream',
};
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

afterEach(() => {
  vi.restoreAllMocks();
});

// \`open\` is public and \`secret\` needs a token. \`calls\` records each tool call with the client ID it saw.
function sdkServer() {
  const calls = vi.fn<(tool: string, clientId: string | undefined) => void>();
  const createServer = () => {
    const server = new McpServer({ name: 'ingress', version: '0.0.0' });
    for (const tool of ['open', 'secret']) {
      server.registerTool(tool, { description: tool }, async (extra) => {
        calls(tool, extra.authInfo?.clientId);
        return { content: [{ type: 'text' as const, text: tool }] };
      });
    }
    return server;
  };
  return { calls, createServer };
}

const verifyToken = vi.fn(async (token: string): Promise<AuthInfo | undefined> =>
  token === 'caller-token' ? { token, clientId: 'caller', scopes: [], expiresAt } : undefined,
);
const authOptions = { verifyToken, publicAccess: { tools: ['open'] } };

function toolCall(name: string, meta?: Record<string, unknown>) {
  return JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: {}, ...(meta && { _meta: meta }) },
  });
}

// \`json\` after \`prefix\`, then spaces up to exactly \`bytes\` bytes. The spaces vanish when the body is parsed.
function whitespacePadded(json: string, bytes: number, prefix: Buffer = Buffer.alloc(0)) {
  const body = Buffer.concat([prefix, Buffer.from(json)]);
  if (body.byteLength > bytes) throw new Error('body is already over the target size');
  return Buffer.concat([body, Buffer.alloc(bytes - body.byteLength, ' ')]);
}

// A call to \`open\` of exactly \`bytes\` UTF-8 bytes, padded with two-byte characters, so it has fewer characters than bytes
function multibytePadded(bytes: number) {
  const base = Buffer.byteLength(toolCall('open', { pad: '' }));
  const pairs = Math.floor((bytes - base) / 2);
  const body = whitespacePadded(toolCall('open', { pad: 'é'.repeat(pairs) }), bytes);
  expect(body.byteLength).toBe(bytes);
  expect(body.toString('utf8').length).toBeLessThanOrEqual(PUBLIC_BODY_LIMIT);
  return body;
}

// A call to \`open\` padded inside a string, so serializing the parsed body again keeps its size
function stringPadded(bytes: number) {
  const base = Buffer.byteLength(toolCall('open', { pad: '' }));
  return Buffer.from(toolCall('open', { pad: 'x'.repeat(bytes - base) }));
}

// A web request, sent whole or as a stream of \`chunk\`-byte pieces, which then has no Content-Length
function webRequest(
  body: Uint8Array,
  { chunk, headers = {} }: { chunk?: number; headers?: Record<string, string> } = {},
) {
  const stream =
    chunk === undefined
      ? body
      : new ReadableStream<Uint8Array>({
          start(controller) {
            for (let at = 0; at < body.byteLength; at += chunk) {
              controller.enqueue(body.slice(at, at + chunk));
            }
            controller.close();
          },
        });
  return new Request(RESOURCE_URL, {
    method: 'POST',
    headers: { ...mcpHeaders, ...headers },
    body: stream,
    duplex: 'half',
  } as RequestInit);
}

type HonoRead = 'untouched' | 'json' | 'text' | 'raw';

// A Hono app with \`mcpAuth\` and the SDK 1 web transport. \`read\` is what middleware before \`mcpAuth\` does with the body.
function honoApp(read: HonoRead = 'untouched') {
  const { calls, createServer } = sdkServer();
  const app = new Hono();
  app.use('/mcp', async (c, next) => {
    if (read === 'json') await c.req.json();
    if (read === 'text') await c.req.text();
    if (read === 'raw') await c.req.raw.text();
    await next();
  });
  app.post(
    '/mcp',
    honoAdapter.mcpAuth({ ...authOptions, resourceUrl: RESOURCE_URL }),
    honoAdapter.streamableHttpHandler(createServer, WebTransport),
  );
  return { calls, fetch: (request: Request) => app.fetch(request) };
}

// A Next.js route behind \`withClerkMcpAuth\` whose handler serves the SDK 1 web transport
function nextRoute() {
  const { calls, createServer } = sdkServer();
  const fetch = nextAdapter.withClerkMcpAuth(
    async (req) => {
      const transport = new WebTransport({ sessionIdGenerator: undefined });
      await createServer().connect(transport);
      return transport.handleRequest(req, {
        authInfo: (req as Request & { auth?: AuthInfo }).auth,
      });
    },
    { ...authOptions, resourceUrl: RESOURCE_URL },
  );
  return { calls, fetch };
}

const webAdapters = [
  ['Hono', honoApp],
  ['Next.js', nextRoute],
] as const;

// Records the size of each request the SDK web transport was handed
function handedOffSizes() {
  const sizes: number[] = [];
  const handleRequest = WebTransport.prototype.handleRequest;
  vi.spyOn(WebTransport.prototype, 'handleRequest').mockImplementation(
    async function (this: WebTransport, req, options) {
      sizes.push((await req.clone().arrayBuffer()).byteLength);
      return handleRequest.call(this, req, options);
    },
  );
  return sizes;
}

// An Express app with \`parser\` before \`mcpAuth\` and the SDK 1 Node transport
function expressApp(parser: express.RequestHandler | null = express.json()) {
  const { calls, createServer } = sdkServer();
  const app = express();
  if (parser) app.use(parser);
  app.post(
    '/mcp',
    expressAdapter.mcpAuth(authOptions),
    expressAdapter.streamableHttpHandler(createServer, NodeTransport),
  );
  return { calls, app };
}

// POSTs \`body\` over HTTP in pieces of at most 64 KiB, chunked without a Content-Length unless \`chunked\` is false
function postHttp(
  app: express.Express,
  body: Buffer,
  { chunked = true, headers = {} }: { chunked?: boolean; headers?: Record<string, string> } = {},
) {
  return withListening(
    app,
    (baseUrl) =>
      new Promise<number>((resolve, reject) => {
        let status: number | undefined;
        const req = httpRequest(
          baseUrl + '/mcp',
          {
            method: 'POST',
            headers: {
              ...mcpHeaders,
              ...headers,
              ...(chunked
                ? { 'Transfer-Encoding': 'chunked' }
                : { 'Content-Length': String(body.byteLength) }),
            },
            signal: AbortSignal.timeout(10_000),
          },
          (res) => {
            status = res.statusCode!;
            res.resume();
            res.on('end', () => resolve(status!));
            res.on('error', reject);
          },
        );
        // A server that answers before reading the whole body may reset the upload, which is not a failure here
        req.on('error', (error) => (status === undefined ? reject(error) : undefined));
        for (let at = 0; at < body.byteLength; at += 64 * 1024) {
          req.write(body.subarray(at, at + 64 * 1024));
        }
        req.end();
      }),
  );
}

describe('the package body reader (Hono and Next.js)', () => {
  test.each(webAdapters)(
    '%s admits a public call of exactly 1,048,576 bytes and challenges one byte more',
    async (_adapter, make) => {
      const atLimit = make();
      const res = await atLimit.fetch(
        webRequest(whitespacePadded(toolCall('open'), PUBLIC_BODY_LIMIT)),
      );
      expect(res.status).toBe(200);
      await res.text();
      expect(atLimit.calls).toHaveBeenCalledWith('open', undefined);

      const overLimit = make();
      const over = await overLimit.fetch(
        webRequest(whitespacePadded(toolCall('open'), PUBLIC_BODY_LIMIT + 1)),
      );
      expect(over.status).toBe(401);
      expect(overLimit.calls).not.toHaveBeenCalled();
    },
  );

  test.each(webAdapters)(
    '%s counts UTF-8 bytes, not decoded characters, against the limit',
    async (_adapter, make) => {
      const atLimit = make();
      const res = await atLimit.fetch(webRequest(multibytePadded(PUBLIC_BODY_LIMIT)));
      expect(res.status).toBe(200);
      await res.text();
      expect(atLimit.calls).toHaveBeenCalledWith('open', undefined);

      const overLimit = make();
      const over = await overLimit.fetch(webRequest(multibytePadded(PUBLIC_BODY_LIMIT + 1)));
      expect(over.status).toBe(401);
      expect(overLimit.calls).not.toHaveBeenCalled();
    },
  );

  test.each(webAdapters)(
    '%s reaches the same decision whatever the chunking of the body stream',
    async (_adapter, make) => {
      for (const chunk of [undefined, 16 * 1024, 1000]) {
        const atLimit = make();
        const res = await atLimit.fetch(
          webRequest(whitespacePadded(toolCall('open'), PUBLIC_BODY_LIMIT), { chunk }),
        );
        expect(res.status).toBe(200);
        await res.text();
        expect(atLimit.calls).toHaveBeenCalledOnce();

        const overLimit = make();
        const over = await overLimit.fetch(
          webRequest(whitespacePadded(toolCall('open'), PUBLIC_BODY_LIMIT + 1), { chunk }),
        );
        expect(over.status).toBe(401);
        expect(overLimit.calls).not.toHaveBeenCalled();
      }
    },
  );

  test.each(webAdapters)(
    '%s counts an over-limit body that declares a small Content-Length',
    async (_adapter, make) => {
      const { calls, fetch } = make();
      const request = webRequest(whitespacePadded(toolCall('open'), PUBLIC_BODY_LIMIT + 1), {
        chunk: 16 * 1024,
        headers: { 'Content-Length': '10' },
      });
      expect(request.headers.get('content-length')).toBe('10');

      expect((await fetch(request)).status).toBe(401);
      expect(calls).not.toHaveBeenCalled();
    },
  );

  test.each(webAdapters)(
    '%s challenges a tiny body that declares an over-limit Content-Length',
    async (_adapter, make) => {
      const { calls, fetch } = make();
      const request = webRequest(Buffer.from(toolCall('open')), {
        headers: { 'Content-Length': String(PUBLIC_BODY_LIMIT + 1) },
      });

      expect((await fetch(request)).status).toBe(401);
      expect(calls).not.toHaveBeenCalled();
    },
  );

  test.each(webAdapters)(
    '%s challenges a public call that is not valid JSON',
    async (_adapter, make) => {
      const { calls, fetch } = make();

      expect((await fetch(webRequest(Buffer.from(toolCall('open').slice(0, -1))))).status).toBe(
        401,
      );
      expect(calls).not.toHaveBeenCalled();
    },
  );

  test('Hono raises a failed body read instead of admitting or challenging the request', async () => {
    const { calls, fetch } = honoApp();
    const failing = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"jsonrpc":'));
        controller.error(new Error('connection reset'));
      },
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await fetch(
      new Request(RESOURCE_URL, {
        method: 'POST',
        headers: mcpHeaders,
        body: failing,
        duplex: 'half',
      } as RequestInit),
    );

    expect(res.status).toBe(500);
    expect(errors).toHaveBeenCalled();
    expect(calls).not.toHaveBeenCalled();
  });

  test('Next.js raises a failed body read instead of admitting or challenging the request', async () => {
    const { calls, fetch } = nextRoute();
    const failing = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"jsonrpc":'));
        controller.error(new Error('connection reset'));
      },
    });

    await expect(
      fetch(
        new Request(RESOURCE_URL, {
          method: 'POST',
          headers: mcpHeaders,
          body: failing,
          duplex: 'half',
        } as RequestInit),
      ),
    ).rejects.toThrow('connection reset');
    expect(calls).not.toHaveBeenCalled();
  });

  test('Hono challenges a body read before mcpAuth without a cache, and warns once', async () => {
    const { calls, fetch } = honoApp('raw');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    for (let i = 0; i < 2; i++) {
      expect((await fetch(webRequest(Buffer.from(toolCall('open'))))).status).toBe(401);
    }
    expect(calls).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledOnce();
    expect(String(warn.mock.calls[0]![0])).toContain('Clerk warning:');
  });

  test('Next.js challenges a request whose body was already read, and warns once', async () => {
    const { calls, fetch } = nextRoute();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    for (let i = 0; i < 2; i++) {
      const request = webRequest(Buffer.from(toolCall('open')));
      await request.text();
      expect((await fetch(request)).status).toBe(401);
    }
    expect(calls).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledOnce();
  });

  test.each(webAdapters)(
    '%s skips the reader for a verified token, so an over-limit body reaches the tool',
    async (_adapter, make) => {
      const { calls, fetch } = make();
      const res = await fetch(
        webRequest(whitespacePadded(toolCall('secret'), PUBLIC_BODY_LIMIT + 1), {
          headers: { Authorization: 'Bearer caller-token' },
        }),
      );

      expect(res.status).toBe(200);
      await res.text();
      expect(calls).toHaveBeenCalledWith('secret', 'caller');
    },
  );
});

describe('Hono body recovery', () => {
  test.each(['json', 'text'] as const)(
    'applies the same limit to the body rebuilt from cached %s',
    async (read) => {
      const atLimit = honoApp(read);
      const res = await atLimit.fetch(
        webRequest(whitespacePadded(toolCall('open'), PUBLIC_BODY_LIMIT)),
      );
      expect(res.status).toBe(200);
      await res.text();
      expect(atLimit.calls).toHaveBeenCalledWith('open', undefined);

      const overLimit = honoApp(read);
      const over = await overLimit.fetch(
        webRequest(whitespacePadded(toolCall('open'), PUBLIC_BODY_LIMIT + 1)),
      );
      expect(over.status).toBe(401);
      expect(overLimit.calls).not.toHaveBeenCalled();
    },
  );

  test('challenges a BOM-prefixed public call of 1,048,577 original bytes that nothing read first', async () => {
    const body = whitespacePadded(toolCall('open'), PUBLIC_BODY_LIMIT + 1, BOM);
    const { calls, fetch } = honoApp();

    expect((await fetch(webRequest(body, { chunk: 16 * 1024 }))).status).toBe(401);
    expect(calls).not.toHaveBeenCalled();
  });

  test.each(['json', 'text'] as const)(
    'admits a BOM-prefixed public call of 1,048,577 original bytes from cached %s, rebuilt as 1,048,574 bytes',
    async (read) => {
      // A known gap: the limit applies to the rebuilt body, and decoding the cached text drops the BOM
      const body = whitespacePadded(toolCall('open'), PUBLIC_BODY_LIMIT + 1, BOM);
      expect(body.subarray(0, 3)).toEqual(BOM);
      const sizes = handedOffSizes();
      const { calls, fetch } = honoApp(read);

      const res = await fetch(webRequest(body, { chunk: 16 * 1024 }));

      expect(res.status).toBe(200);
      await res.text();
      expect(calls).toHaveBeenCalledWith('open', undefined);
      expect(sizes).toEqual([PUBLIC_BODY_LIMIT - 2]);
    },
  );

  test('rebuilds the request once, for both mcpAuth and the transport', async () => {
    const { calls, createServer } = sdkServer();
    const app = new Hono();
    let text: ReturnType<typeof vi.fn> | undefined;
    app.use('/mcp', async (c, next) => {
      await c.req.json();
      text = vi.spyOn(c.req, 'text');
      await next();
    });
    app.post(
      '/mcp',
      honoAdapter.mcpAuth({ ...authOptions, resourceUrl: RESOURCE_URL }),
      honoAdapter.streamableHttpHandler(createServer, WebTransport),
    );

    const res = await app.fetch(webRequest(Buffer.from(toolCall('open'))));

    expect(res.status).toBe(200);
    await res.text();
    expect(calls).toHaveBeenCalledWith('open', undefined);
    expect(text).toHaveBeenCalledOnce();
  });
});

describe('Express body admission', () => {
  test('challenges a chunked gzip public call of 1,048,638 encoded bytes that decodes to 40', async () => {
    const plain = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }));
    const gzip = gzipSync(plain);
    const header = Buffer.from(gzip.subarray(0, 10));
    header[3] = header[3]! | 16; // gzip FCOMMENT
    const encoded = Buffer.concat([
      header,
      Buffer.alloc(1024 * 1024 + 1, 65),
      Buffer.from([0]),
      gzip.subarray(10),
    ]);
    expect(encoded.length).toBe(1048638);
    expect(plain.length).toBe(40);
    expect(gunzipSync(encoded)).toEqual(plain);
    const { calls, app } = expressApp();
    verifyToken.mockClear();
    const handled = vi.spyOn(NodeTransport.prototype, 'handleRequest');

    expect(await postHttp(app, encoded, { headers: { 'Content-Encoding': 'gzip' } })).toBe(401);
    expect(handled).not.toHaveBeenCalled();
    expect(calls).not.toHaveBeenCalled();
    expect(verifyToken).not.toHaveBeenCalled();
  });

  test('hands a gzip body with a verified token to the transport', async () => {
    const { calls, app } = expressApp();

    const status = await postHttp(app, gzipSync(toolCall('secret')), {
      headers: { 'Content-Encoding': 'gzip', Authorization: 'Bearer caller-token' },
    });

    expect(status).toBe(200);
    expect(calls).toHaveBeenCalledWith('secret', 'caller');
  });

  test('challenges a public call that declares a Content-Length over the limit', async () => {
    const { calls, app } = expressApp(express.json({ limit: '2mb' }));

    const status = await postHttp(app, whitespacePadded(toolCall('open'), PUBLIC_BODY_LIMIT + 1), {
      chunked: false,
    });

    expect(status).toBe(401);
    expect(calls).not.toHaveBeenCalled();
  });

  test('challenges a chunked public call whose parsed body serializes over the limit', async () => {
    const { calls, app } = expressApp(express.json({ limit: '2mb' }));

    expect(await postHttp(app, stringPadded(PUBLIC_BODY_LIMIT + 1))).toBe(401);
    expect(calls).not.toHaveBeenCalled();
  });

  test('admits a chunked public call of 1,048,629 original bytes whose parsed body serializes under the limit', async () => {
    // A known gap: without a Content-Length the size check measures the parsed body serialized again, which forgets
    // the whitespace, so a parser whose limit is above the package's lets the original bytes past it
    const body = whitespacePadded(toolCall('open'), 1048629);
    expect(Buffer.byteLength(JSON.stringify(JSON.parse(body.toString())))).toBeLessThan(200);
    const { calls, app } = expressApp(express.json({ limit: '2mb' }));

    expect(await postHttp(app, body)).toBe(200);
    expect(calls).toHaveBeenCalledWith('open', undefined);
  });

  test("answers 413 from the default parser's 100 KiB limit before mcpAuth reads the body", async () => {
    const { calls, app } = expressApp();

    expect(await postHttp(app, whitespacePadded(toolCall('open'), 100 * 1024 + 1))).toBe(413);
    expect(calls).not.toHaveBeenCalled();
  });

  test('challenges a public call when no parser ran before mcpAuth, and warns once', async () => {
    const { calls, app } = expressApp(null);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(await postHttp(app, Buffer.from(toolCall('open')))).toBe(401);
    expect(await postHttp(app, Buffer.from(toolCall('open')))).toBe(401);
    expect(calls).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledOnce();
    expect(String(warn.mock.calls[0]![0])).toContain('Mount express.json() before mcpAuth');
  });

  test('challenges a form-encoded body that another parser filled in', async () => {
    const { calls, app } = expressApp(express.urlencoded());

    const status = await postHttp(app, Buffer.from('jsonrpc=2.0&id=1&method=ping'), {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    });

    expect(status).toBe(401);
    expect(calls).not.toHaveBeenCalled();
  });
});
