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
