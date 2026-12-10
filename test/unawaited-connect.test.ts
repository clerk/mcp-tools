import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { expect, test } from 'vitest';
import { clerkInstrumentServer } from '../instrument-server';
import { getMcpTraceContext } from '../trace-context';

test('handles a parsed tool call immediately after an un-awaited connect', async () => {
  const traceparent = '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01';
  const server = clerkInstrumentServer(new McpServer({ name: 'trace', version: '1' }));
  server.registerTool('ping', {}, async () => ({
    content: [{ type: 'text', text: getMcpTraceContext()?.traceparent ?? 'missing trace' }],
  }));
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  const connecting = server.connect(transport);
  const call = {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'ping', arguments: {}, _meta: { traceparent } },
  };
  const request = new Request('http://localhost/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify(call),
  });
  const responsePromise = transport.handleRequest(request, { parsedBody: call });
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const response = await Promise.race([
      responsePromise,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error('No response to the parsed tool call')), 1500);
      }),
    ]);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ result: { content: [{ text: traceparent }] } });
  } finally {
    clearTimeout(timeout);
    await connecting;
    await server.close();
  }
});
