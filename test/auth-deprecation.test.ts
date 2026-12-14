// The deprecation of `mcpAuth` and `withClerkMcpAuth`: each logs one warning per process, naming
// `clerkInstrumentHandler`, and its `@deprecated` tag says what the warning says. `streamableHttpHandler`'s is in
// `sdk1-deprecation.test.ts`.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test, vi } from 'vitest';

import { MCP_AUTH_DEPRECATION, WITH_CLERK_MCP_AUTH_DEPRECATION } from '../auth-deprecation';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

const verifyToken = () => undefined;

afterEach(() => {
  vi.restoreAllMocks();
});

// Each adapter loaded fresh, so the once-per-process warnings start over
async function loadAuth() {
  vi.resetModules();
  const [express, hono, next] = await Promise.all([
    import('../express'),
    import('../hono'),
    import('../next'),
  ]);
  return {
    express: () => express.mcpAuth({ verifyToken }),
    hono: () => hono.mcpAuth({ verifyToken }),
    next: () => next.withClerkMcpAuth(async () => new Response(), { verifyToken }),
    instrument: () => {
      express.clerkInstrumentHandler(() => undefined, { verifyToken });
      hono.clerkInstrumentHandler(() => new Response(), { verifyToken });
      next.clerkInstrumentHandler(async () => new Response(), { verifyToken });
    },
  };
}

describe('mcpAuth', () => {
  test('warns once per process, across the Express and Hono adapters', async () => {
    const auth = await loadAuth();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    auth.express();
    auth.express();
    auth.hono();

    expect(warn.mock.calls).toEqual([
      [`Clerk warning: \`mcpAuth\` is deprecated. ${MCP_AUTH_DEPRECATION}`],
    ]);
  });
});

describe('withClerkMcpAuth', () => {
  test('warns once per process', async () => {
    const auth = await loadAuth();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    auth.next();
    auth.next();

    expect(warn.mock.calls).toEqual([
      [`Clerk warning: \`withClerkMcpAuth\` is deprecated. ${WITH_CLERK_MCP_AUTH_DEPRECATION}`],
    ]);
  });
});

test('clerkInstrumentHandler does not warn', async () => {
  const auth = await loadAuth();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

  auth.instrument();

  expect(warn).not.toHaveBeenCalled();
});

test('links to a README section that exists', () => {
  const readme = readFileSync(join(root, 'README.md'), 'utf8');
  expect(readme).toContain('\n#### Migrating to `clerkInstrumentHandler`\n');
  for (const deprecation of [MCP_AUTH_DEPRECATION, WITH_CLERK_MCP_AUTH_DEPRECATION]) {
    expect(deprecation).toMatch(
      /See https:\/\/github\.com\/clerk\/mcp-tools#migrating-to-clerkinstrumenthandler$/,
    );
  }
});

// The `@deprecated` tag of the JSDoc before `export function <name>(`, joined onto one line
function deprecatedTag(file: string, name: string) {
  const source = readFileSync(join(root, file), 'utf8');
  const end = source.indexOf(`export function ${name}(`);
  const doc = source.slice(source.lastIndexOf('/**', end), end);
  const tag = doc.slice(doc.indexOf('@deprecated ') + '@deprecated '.length, doc.lastIndexOf('*/'));
  return tag
    .split('\n')
    .map((line) => line.replace(/^\s*\*\s?/, '').trim())
    .filter(Boolean)
    .join(' ');
}

test.each([
  ['express/index.ts', 'mcpAuth', MCP_AUTH_DEPRECATION],
  ['hono/index.ts', 'mcpAuth', MCP_AUTH_DEPRECATION],
  ['next/index.ts', 'withClerkMcpAuth', WITH_CLERK_MCP_AUTH_DEPRECATION],
])("%s's %s has an @deprecated tag that says what its warning says", (file, name, deprecation) => {
  expect(deprecatedTag(file, name)).toBe(deprecation);
});
