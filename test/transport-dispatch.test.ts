import { expect, test, vi } from 'vitest';

// Import fresh modules to exercise the first connection before trace setup settles.
async function setup() {
  vi.resetModules();
  const { clerkInstrumentServer } = await import('../instrument-server');
  const { getMcpTraceContext, withHttpTraceparent } = await import('../trace-context');
  const onmessage = vi.fn(() => getMcpTraceContext()?.traceparent);
  const transport = {
    onmessage: (_message: unknown, _extra?: unknown): unknown => onmessage(),
    onclose: () => {},
    send: async () => {},
    start: () => {},
  };
  const server = clerkInstrumentServer({
    async connect(target: typeof transport) {
      target.start();
    },
  });
  return { server, transport, onmessage, withHttpTraceparent };
}

const message = { id: 1, method: 'tools/list' };
const traceparent = '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01';

test.each([
  { request: { headers: { traceparent } } },
  { request: { headers: { get: 'not a method' } }, requestInfo: { headers: { traceparent } } },
])('preserves trace selection with plain transport headers', async (extra) => {
  const { server, transport } = await setup();
  await server.connect(transport);
  expect(transport.onmessage(message, extra)).toBe(traceparent);
});

test('dispatches synchronously on the first connection after HTTP trace setup', async () => {
  const { server, transport, withHttpTraceparent } = await setup();
  await withHttpTraceparent(traceparent, async () => {
    const connecting = server.connect(transport);
    expect(transport.onmessage(message)).toBe(traceparent);
    await connecting;
  });
});

test('discards messages queued for trace setup if the transport closes first', async () => {
  const { server, transport, onmessage } = await setup();
  const connecting = server.connect(transport);
  const queued = transport.onmessage(message);
  expect(onmessage).not.toHaveBeenCalled();
  transport.onclose();
  await queued;
  await connecting;
  expect(onmessage).not.toHaveBeenCalled();
});
