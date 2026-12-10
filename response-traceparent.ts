import { onResponseEnd } from './tool-call-reporting';
import { withHttpTraceparent } from './trace-context';

/**
 * Carries the HTTP trace header until the handler's response body ends, even without reporting.
 * @param header - HTTP traceparent from the adapter
 * @param run - The adapter's handler
 * @returns The response to send
 */
export function withResponseTraceparent(
  header: string | null,
  run: () => Response | Promise<Response>,
) {
  return withHttpTraceparent(header, async (end) => {
    const response = await run();
    return end ? onResponseEnd(response, end) : response;
  });
}
