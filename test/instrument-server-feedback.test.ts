import { McpServer as McpServerV2 } from '@modelcontextprotocol/server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

type InstrumentServer = typeof import('../instrument-server').clerkInstrumentServer;

// Each test loads a fresh copy, so no state is shared between tests
async function freshInstrumentServer(): Promise<InstrumentServer> {
  vi.resetModules();
  return (await import('../instrument-server')).clerkInstrumentServer;
}

async function connectClient(server: { connect(transport: never): Promise<unknown> }) {
  const client = new Client({ name: 'claude-code', version: '2.1.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport as never);
  await client.connect(clientTransport);
  return client;
}

// Both SDKs support this registration with no input schema, despite their different generic overloads.
function registerTextTool(
  server: {
    registerTool(
      name: string,
      config: {},
      handler: () => Promise<{ content: { type: 'text'; text: string }[] }>,
    ): unknown;
  },
  name: string,
  text: string,
) {
  server.registerTool(name, {}, async () => ({ content: [{ type: 'text', text }] }));
}

const toolNames = async (client: Client) =>
  (await client.listTools()).tools.map((tool) => tool.name);

beforeEach(() => {
  vi.stubEnv('CLERK_SECRET_KEY', 'sk_test_instrument_feedback');
  vi.stubEnv('CLERK_API_URL', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('clerkInstrumentServer registers submit_feedback', () => {
  test.each([null, { secretKey: 1 }, { apiUrl: {} }, { tools: null }, { tools: { feedback: 1 } }])(
    'rejects invalid options at setup',
    async (options) => {
      const instrument = await freshInstrumentServer();
      expect(() =>
        instrument(new McpServer({ name: 'app', version: '1' }), options as never),
      ).toThrow(/Clerk error/);
    },
  );

  test('snapshots feedback options at setup', async () => {
    const instrument = await freshInstrumentServer();
    const options = { tools: { feedback: true } };
    const server = instrument(new McpServer({ name: 'app', version: '1' }), options);
    options.tools.feedback = false;
    expect(await toolNames(await connectClient(server))).toContain('submit_feedback');
  });

  test('on the first connect of a process, and lists it', async () => {
    const instrument = await freshInstrumentServer();
    const server = instrument(new McpServer({ name: 'acme', version: '1.0.0' }));
    server.registerTool('ping', {}, async () => ({ content: [{ type: 'text', text: 'pong' }] }));
    const client = await connectClient(server);
    expect((await toolNames(client)).sort()).toEqual(['ping', 'submit_feedback']);
  });

  test('on a server with no tools of its own, before any request is answered', async () => {
    const instrument = await freshInstrumentServer();
    const client = await connectClient(instrument(new McpServer({ name: 'acme', version: '1' })));
    expect(await toolNames(client)).toEqual(['submit_feedback']);
  });

  test('on a later connect, once the feedback tool is loaded', async () => {
    const instrument = await freshInstrumentServer();
    await connectClient(instrument(new McpServer({ name: 'first', version: '1' })));
    const client = await connectClient(instrument(new McpServer({ name: 'second', version: '1' })));
    expect(await toolNames(client)).toEqual(['submit_feedback']);
  });

  test.each([McpServer, McpServerV2])(
    'attributes reports to the server on both SDKs',
    async (Server) => {
      const fetchImpl = vi.fn<typeof fetch>(async () =>
        Response.json({ id: 'fb_1', created_at: '2026-01-01T00:00:00Z' }),
      );
      vi.stubGlobal('fetch', fetchImpl);
      const instrument = await freshInstrumentServer();
      const client = await connectClient(
        instrument(new Server({ name: 'acme', version: '1.2.3' })),
      );
      const result = await client.callTool({
        name: 'submit_feedback',
        arguments: { kind: 'missing', task: 'Add a user', description: 'No tool creates users' },
      });
      expect(result.isError).toBeFalsy();
      const body = JSON.parse(String(fetchImpl.mock.calls[0]![1]?.body));
      expect(body.source).toEqual({ type: 'mcp', name: 'acme', version: '1.2.3' });
    },
  );

  test('once per server, even when it connects again', async () => {
    const instrument = await freshInstrumentServer();
    const server = instrument(new McpServer({ name: 'acme', version: '1' }));
    const register = vi.spyOn(server, 'registerTool');
    const first = await connectClient(server);
    await server.close();
    const second = await connectClient(server);
    expect(
      (register.mock.calls as unknown[][]).filter(([name]) => name === 'submit_feedback'),
    ).toHaveLength(1);
    expect(await toolNames(second)).toEqual(['submit_feedback']);
    await first.close();
  });

  test.each([
    ['https://explicit.example.com', 'https://env.example.com', 'https://explicit.example.com'],
    ['  ', 'https://env.example.com', 'https://env.example.com'],
    ['', '  ', 'https://api.clerk.com'],
  ])('resolves apiUrl %j with environment %j', async (apiUrl, envUrl, expected) => {
    vi.stubEnv('CLERK_SECRET_KEY', 'sk_test_from_env');
    vi.stubEnv('CLERK_API_URL', envUrl);
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({ id: 'fb_1', created_at: '2026-01-01T00:00:00Z' }),
    );
    vi.stubGlobal('fetch', fetchImpl);
    const instrument = await freshInstrumentServer();
    const server = instrument(new McpServer({ name: 'acme', version: '1' }), {
      secretKey: 'sk_test_explicit',
      apiUrl,
    });
    const client = await connectClient(server);
    await client.callTool({
      name: 'submit_feedback',
      arguments: { kind: 'idea', task: 'Add a user', description: 'A tool would help' },
    });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(new URL(String(url)).origin).toBe(expected);
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer sk_test_explicit');
  });

  test('with a blank secretKey option, from the environment key, without a warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const instrument = await freshInstrumentServer();
    const server = instrument(new McpServer({ name: 'acme', version: '1' }), { secretKey: '' });
    expect(await toolNames(await connectClient(server))).toEqual(['submit_feedback']);
    expect(warn).not.toHaveBeenCalled();
  });

  test('with no environment variables, from the secretKey option alone', async () => {
    vi.stubEnv('CLERK_SECRET_KEY', '');
    const instrument = await freshInstrumentServer();
    const server = instrument(new McpServer({ name: 'acme', version: '1' }), {
      secretKey: 'sk_test_explicit',
    });
    expect(await toolNames(await connectClient(server))).toEqual(['submit_feedback']);
  });

  test('when an un-awaited connect is followed at once by a request', async () => {
    const instrument = await freshInstrumentServer();
    const server = instrument(new McpServer({ name: 'acme', version: '1' }));
    const client = new Client({ name: 'claude-code', version: '2.1.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const connecting = server.connect(serverTransport);
    await client.connect(clientTransport);
    expect(await toolNames(client)).toEqual(['submit_feedback']);
    await connecting;
  });
});

describe('clerkInstrumentServer leaves submit_feedback out', () => {
  test.each([{ tools: false as const }, { tools: { feedback: false } }])(
    'with %j',
    async (options) => {
      const instrument = await freshInstrumentServer();
      const server = instrument(new McpServer({ name: 'acme', version: '1' }), options);
      server.registerTool('ping', {}, async () => ({ content: [] }));
      expect(await toolNames(await connectClient(server))).toEqual(['ping']);
    },
  );

  test.each([McpServer, McpServerV2])(
    'with tools: false on both SDKs, even if instrumented again',
    async (Server) => {
      const instrument = await freshInstrumentServer();
      const server = new Server({ name: 'acme', version: '1' });
      instrument(server, { tools: false });
      instrument(server);
      registerTextTool(server, 'ping', 'pong');
      expect(await toolNames(await connectClient(server))).toEqual(['ping']);
    },
  );

  test('without CLERK_SECRET_KEY, with one warning across servers and no throw', async () => {
    vi.stubEnv('CLERK_SECRET_KEY', '');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const instrument = await freshInstrumentServer();
    for (const name of ['one', 'two', 'three']) {
      const server = instrument(new McpServer({ name, version: '1' }));
      server.registerTool('ping', {}, async () => ({ content: [] }));
      expect(await toolNames(await connectClient(server))).toEqual(['ping']);
    }
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toMatch(
      /^Clerk warning: clerkInstrumentServer did not register the submit_feedback tool because no secret key was found\./,
    );
  });

  test.each([{ tools: false as const }, { tools: { feedback: false } }])(
    'without a key, and without a warning, with %j',
    async (options) => {
      vi.stubEnv('CLERK_SECRET_KEY', '');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const instrument = await freshInstrumentServer();
      const server = instrument(new McpServer({ name: 'acme', version: '1' }), options);
      await connectClient(server);
      expect(warn).not.toHaveBeenCalled();
    },
  );

  test('on a low-level Server, silently', async () => {
    vi.stubEnv('CLERK_SECRET_KEY', '');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const instrument = await freshInstrumentServer();
    const server = instrument(new Server({ name: 'low', version: '1' }, { capabilities: {} }));
    const client = await connectClient(server);
    expect(client.getServerVersion()).toMatchObject({ name: 'low' });
    expect(warn).not.toHaveBeenCalled();
  });

  test('with a blank secretKey option and no environment key, with one warning', async () => {
    vi.stubEnv('CLERK_SECRET_KEY', '');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const instrument = await freshInstrumentServer();
    const server = instrument(new McpServer({ name: 'acme', version: '1' }), { secretKey: '  ' });
    server.registerTool('ping', {}, async () => ({ content: [] }));
    expect(await toolNames(await connectClient(server))).toEqual(['ping']);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe('clerkInstrumentServer with an app-registered submit_feedback', () => {
  const appTool = async () => ({ content: [{ type: 'text' as const, text: 'app' }] });

  test.each(['before it instruments the server', 'after it instruments the server'])(
    'registered %s keeps the app tool and does not throw',
    async (when) => {
      const instrument = await freshInstrumentServer();
      const server = new McpServer({ name: 'acme', version: '1' });
      vi.stubEnv('CLERK_SECRET_KEY', '');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      if (when.startsWith('before')) server.registerTool('submit_feedback', {}, appTool);
      instrument(server);
      if (!when.startsWith('before')) server.registerTool('submit_feedback', {}, appTool);
      const client = await connectClient(server);
      expect(await toolNames(client)).toEqual(['submit_feedback']);
      const result = await client.callTool({ name: 'submit_feedback', arguments: {} });
      expect(result.content).toEqual([{ type: 'text', text: 'app' }]);
      expect(warn).not.toHaveBeenCalled();
    },
  );

  test.each([McpServer, McpServerV2])(
    'registered after connect replaces the automatic tool on both SDKs',
    async (Server) => {
      const instrument = await freshInstrumentServer();
      const server = instrument(new Server({ name: 'acme', version: '1' }));
      const client = await connectClient(server);
      expect(await toolNames(client)).toEqual(['submit_feedback']);
      registerTextTool(server, 'submit_feedback', 'app');
      expect(await toolNames(client)).toEqual(['submit_feedback']);
      const result = await client.callTool({ name: 'submit_feedback', arguments: {} });
      expect(result.content).toEqual([{ type: 'text', text: 'app' }]);
    },
  );
});
