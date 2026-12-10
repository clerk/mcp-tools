import { withClerkRequestTrace } from './trace-context';

// Internal Clerk Backend API client shared by the tools. Not part of the package exports.
const DEFAULT_API_URL = 'https://api.clerk.com';

// Well under MCP clients' own request timeouts, so a stalled API still gets the agent a useful message.
const REQUEST_TIMEOUT_MS = 10_000;

export type BackendApiOptions = {
  /** Secret key of the Clerk instance. */
  secretKey: string;
  /** Origin of the Clerk Backend API. Defaults to https://api.clerk.com. */
  apiUrl?: string;
  /** Used for requests to the Clerk Backend API. Defaults to the global `fetch`. */
  fetch?: typeof fetch;
};

export type BackendApiClient = {
  /**
   * POSTs `body` as JSON with the secret key. Shared batches opt out of request trace propagation.
   */
  post(path: string, body: unknown, options?: { propagateTrace: false }): Promise<Response>;
};

/** Parses `value` as a URL that uses HTTPS, or HTTP on a loopback host. Returns `undefined` otherwise. */
export function parseAllowedUrl(value: string): URL | undefined {
  try {
    const url = new URL(value);
    const allowed =
      url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname));
    return allowed ? url : undefined;
  } catch {
    return undefined;
  }
}

// Error codes, parameter names, and error names are identifiers. Anything else in them (a proxy's text, the link)
// is dropped before it is logged.
// Clerk key shapes (`sk_test_...`, `pk_live_...`) also match the identifier shape, so they are refused at the start
// and after any `.` or `_` boundary. A plain substring such as `task_description` is not a key shape.
export const IDENTIFIER_PATTERN =
  /^(?![sp]k_)(?!.*[._][sp]k_(?:test|live)_)[a-z][a-z0-9_.]{0,63}$/i;

/**
 * The name of `error` when it is safe to log, and `'unknown error'` otherwise. Only the name: a custom `fetch` can
 * put the Authorization header or a link in the message, and it can set any name.
 */
export function safeErrorName(error: unknown): string {
  return error instanceof Error && IDENTIFIER_PATTERN.test(error.name)
    ? error.name
    : 'unknown error';
}

const MAX_REDIRECTS = 20; // Fetch's redirect limit.

async function fetchBackendApi(
  fetchImpl: typeof fetch,
  origin: URL,
  url: URL,
  init: RequestInit,
): Promise<Response> {
  for (let hops = 0; ; hops++) {
    const response = await fetchImpl(url, init);
    if (init.redirect !== 'manual' || ![301, 302, 303, 307, 308].includes(response.status)) {
      return response;
    }
    const location = response.headers.get('location');
    if (location === null) return response;

    let next: URL;
    try {
      next = new URL(location, url);
    } catch {
      // An unusable Location is a terminal non-2xx, just like a blocked cross-origin redirect.
      return response;
    }
    if (next.protocol !== origin.protocol || next.origin !== origin.origin) return response;

    // We're not returning this body. Release it before requesting the next hop.
    void response.body?.cancel().catch(() => {});
    if (hops >= MAX_REDIRECTS) throw new TypeError('Too many Backend API redirects');

    if (init.method === 'POST' && [301, 302, 303].includes(response.status)) {
      const headers = new Headers(init.headers);
      headers.delete('content-type');
      init = { ...init, method: 'GET', body: undefined, headers };
    }
    url = next;
  }
}

/**
 * Builds a client for `options`. Throws a `Clerk error:` message, prefixed with `label`, when the secret key is
 * blank, or when the API URL is neither HTTPS nor loopback HTTP, so the secret key is never sent anywhere else.
 */
export function createBackendApiClient(
  label: string,
  { secretKey, apiUrl = DEFAULT_API_URL, fetch: fetchImpl }: BackendApiOptions,
): BackendApiClient {
  if (!secretKey?.trim()) {
    throw new Error(`Clerk error: ${label} requires the secretKey of a Clerk instance`);
  }
  const origin = parseAllowedUrl(apiUrl);
  if (!origin) {
    throw new Error(`Clerk error: ${label} apiUrl must use HTTPS or loopback HTTP`);
  }
  if (fetchImpl !== undefined && typeof fetchImpl !== 'function') {
    throw new Error(`Clerk error: ${label} fetch must be a function`);
  }
  return {
    post: (path, body, options) =>
      withClerkRequestTrace(
        (trace) =>
          fetchBackendApi(fetchImpl ?? fetch, origin, new URL(path, origin), {
            ...trace,
            method: 'POST',
            headers: {
              ...trace?.headers,
              authorization: `Bearer ${secretKey}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          }),
        options?.propagateTrace,
      ),
  };
}
