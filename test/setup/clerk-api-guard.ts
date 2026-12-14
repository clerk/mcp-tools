// Reporting is on by default, so any test with a secret key reports. A report can also be sent after its test ends,
// once that test's `fetch` spy is restored, since the reporter looks `fetch` up when it sends. Answering Backend API
// requests here, under every spy and for the whole run, keeps the suite off api.clerk.com. Tests that check reports
// spy on `fetch` or pass `reporting.fetch`, as before.
const networkFetch = globalThis.fetch;

globalThis.fetch = async (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  if (new URL(url).hostname === 'api.clerk.com') return new Response(null, { status: 202 });
  return networkFetch(input, init);
};
