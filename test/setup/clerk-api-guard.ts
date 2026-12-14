// Reporting is on by default, so any test with a secret key reports. A report can also be sent after its test ends,
// once that test's `fetch` spy is restored, since the reporter looks `fetch` up when it sends. Answering Backend API
// requests here, under every spy and for the whole run, keeps the suite off api.clerk.com, and off any other Clerk API
// a developer's CLERK_API_URL names, such as staging. Tests that check reports spy on `fetch` or pass
// `reporting.fetch`, as before; servers on this machine are still reached.
const networkFetch = globalThis.fetch;
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const backendApi =
    url.hostname === 'api.clerk.com' ||
    (!LOOPBACK.has(url.hostname) && /^\/v1\/(mcp_events|feedback)$/.test(url.pathname));
  if (backendApi) return new Response(null, { status: 202 });
  return networkFetch(input, init);
};
