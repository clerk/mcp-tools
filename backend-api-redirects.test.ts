import { beforeAll, expect, test, vi } from 'vitest';
import { createBackendApiClient } from './backend-api';
import { prepareMcpTraceContext, runWithMcpTrace, selectMcpTrace } from './trace-context';

const apiUrl = 'https://backend.example.test';
const traceparent = '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01';

beforeAll(prepareMcpTraceContext);

function tracedPost(fetch: typeof globalThis.fetch) {
  const client = createBackendApiClient('test', { apiUrl, secretKey: 'test-key', fetch });
  return runWithMcpTrace(selectMcpTrace(traceparent, undefined), { active: true }, () =>
    client.post('/api/feedback', { message: 'hello' }),
  );
}

function redirect(status: number, location: string) {
  return new Response(null, { status, headers: { location } });
}

test.each([301, 302, 303, 307, 308])(
  'follows same-origin %i using Fetch method rules and one deadline',
  async (status) => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(redirect(status, 'canonical/'))
      .mockResolvedValueOnce(redirect(308, 'final'))
      .mockResolvedValueOnce(Response.json({ accepted: true }));

    expect(await (await tracedPost(fetch)).json()).toEqual({ accepted: true });
    expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
      `${apiUrl}/api/feedback`,
      `${apiUrl}/api/canonical/`,
      `${apiUrl}/api/canonical/final`,
    ]);
    const signal = fetch.mock.calls[0]![1]?.signal;
    expect(signal).toBeInstanceOf(AbortSignal);
    for (const [index, [, init]] of fetch.mock.calls.entries()) {
      const post = index === 0 || status === 307 || status === 308;
      const headers = new Headers(init?.headers);
      expect(init?.redirect).toBe('manual');
      expect(init?.signal).toBe(signal);
      expect(init?.method).toBe(post ? 'POST' : 'GET');
      expect(init?.body).toBe(post ? JSON.stringify({ message: 'hello' }) : undefined);
      expect(headers.get('content-type')).toBe(post ? 'application/json' : null);
      expect(headers.get('authorization')).toBe('Bearer test-key');
      expect(headers.get('traceparent')).toBe(traceparent);
    }
  },
);

test.each([
  'https://[invalid',
  '//elsewhere.test/foo',
  `${apiUrl}:8080/foo`,
  'http://backend.example.test/foo',
  `blob:${apiUrl}/id`,
])('does not follow %s after a same-origin hop', async (target) => {
  const blocked = redirect(307, target);
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(redirect(307, '/canonical'))
    .mockResolvedValueOnce(blocked);
  expect(await tracedPost(fetch)).toBe(blocked);
  expect(fetch).toHaveBeenCalledTimes(2);
});

test('releases an intermediate body but leaves a redirect without Location readable', async () => {
  const cancel = vi.fn();
  const intermediate = new Response(new ReadableStream({ cancel }), {
    status: 307,
    headers: { location: '/canonical' },
  });
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(intermediate)
    .mockResolvedValueOnce(new Response('no destination', { status: 302 }));
  const response = await tracedPost(fetch);
  expect(cancel).toHaveBeenCalledOnce();
  expect(response.status).toBe(302);
  expect(await response.text()).toBe('no destination');
});

test('stops a redirect loop at the Fetch redirect limit', async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockImplementation(async () => redirect(307, '/loop'));
  await expect(tracedPost(fetch)).rejects.toThrow('Too many Backend API redirects');
  expect(fetch).toHaveBeenCalledTimes(21);
});
