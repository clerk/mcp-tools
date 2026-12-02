import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { FAKE_PK, expiresAt } from '../test/mcp-harness';
import { aiCatalogHandler, mcpAuthPlugin, serverCardHandler, streamableHttpHandler } from './index';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

const authInfo = {
  token: 'token-1',
  clientId: 'client-1',
  scopes: ['profile'],
  expiresAt,
};
const resourceUrl = 'https://mcp.example.com/mcp';

beforeEach(() => {
  vi.stubEnv('CLERK_PUBLISHABLE_KEY', FAKE_PK);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('mcpAuthPlugin', () => {
  test('protects configured routes and decorates the Fastify and raw requests', async () => {
    const verifyToken = vi.fn(async (token: string) => ({ ...authInfo, token }));
    const app = Fastify({ logger: false });
    app.register(mcpAuthPlugin, {
      verifyToken,
      resourceUrl,
      routes: ['/mcp'],
      discoverable: false,
      discovery: false,
    });
    app.all('/mcp', (request) => ({
      auth: request.mcpAuth,
      rawAuth: (request.raw as typeof request.raw & { auth?: typeof authInfo }).auth,
      failure: request.mcpAuthFailure,
    }));
    app.post('/public', (request) => ({ auth: request.mcpAuth ?? null }));

    try {
      const unauthorized = await app.inject({ method: 'POST', url: '/mcp' });
      expect(unauthorized.statusCode).toBe(401);
      expect(unauthorized.headers['www-authenticate']).toBe(
        'Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp"',
      );

      const authorized = await app.inject({
        method: 'POST',
        url: '/mcp',
        headers: { authorization: 'Bearer token-1' },
      });
      expect(authorized.statusCode).toBe(200);
      const response = authorized.json();
      expect(response.auth).toMatchObject({
        ...authInfo,
        resourceMetadataUrl: 'https://mcp.example.com/.well-known/oauth-protected-resource/mcp',
      });
      expect(response.rawAuth).toEqual(response.auth);
      expect(verifyToken).toHaveBeenCalledOnce();

      const publicRoute = await app.inject({ method: 'POST', url: '/public' });
      expect(publicRoute.statusCode).toBe(200);
      expect(publicRoute.json()).toEqual({ auth: null });
    } finally {
      await app.close();
    }
  });

  test('answers scope failures with RFC 6750 challenges', async () => {
    const app = Fastify({ logger: false });
    app.register(mcpAuthPlugin, {
      verifyToken: async () => authInfo,
      resourceUrl,
      requiredScopes: ['email'],
      challengeScopes: ['projects:read'],
      routes: ['/mcp'],
      discoverable: false,
      discovery: false,
    });
    app.post('/mcp', async () => ({ reached: true }));

    try {
      const res = await app.inject({
        method: 'POST',
        url: '/mcp',
        headers: { authorization: 'Bearer token-1' },
      });
      expect(res.statusCode).toBe(403);
      expect(res.headers['www-authenticate']).toBe(
        'Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp", error="insufficient_scope", scope="profile email projects:read"',
      );
      expect(res.json()).toEqual({ error: 'insufficient_scope' });
    } finally {
      await app.close();
    }
  });

  test('registers protected-resource and authorization-server discovery with CORS', async () => {
    const app = Fastify({ logger: false, trustProxy: true });
    app.register(mcpAuthPlugin, {
      verifyToken: async () => authInfo,
      resourceUrl,
      routes: ['/mcp'],
    });

    try {
      const metadata = await app.inject({
        method: 'GET',
        url: '/.well-known/oauth-protected-resource/mcp',
        headers: { host: 'mcp.example.com', 'x-forwarded-proto': 'https' },
      });
      expect(metadata.statusCode).toBe(200);
      expect(metadata.headers['access-control-allow-origin']).toBe('*');
      expect(metadata.headers['cache-control']).toBe('max-age=3600');
      expect(metadata.json()).toMatchObject({
        resource: resourceUrl,
        authorization_servers: ['https://clerk.example.com'],
      });

      const preflight = await app.inject({
        method: 'OPTIONS',
        url: '/.well-known/oauth-authorization-server',
      });
      expect(preflight.statusCode).toBe(200);
      expect(preflight.headers['access-control-allow-origin']).toBe('*');
      expect(preflight.headers['access-control-allow-methods']).toBe('GET, OPTIONS');
    } finally {
      await app.close();
    }
  });

  test('validates plugin route and discovery options during registration', async () => {
    for (const options of [
      { verifyToken: async () => undefined, routes: [] },
      { verifyToken: async () => undefined, routes: ['/mcp'], discovery: { extra: true } },
    ]) {
      const app = Fastify({ logger: false });
      app.register(mcpAuthPlugin, options as never);
      await expect(app.ready()).rejects.toThrow('Clerk error: mcpAuthPlugin');
      await app.close().catch(() => undefined);
    }
  });
});

describe('Fastify route handlers', () => {
  test('serves a Server Card and AI Catalog through Fastify responses', async () => {
    const app = Fastify({ logger: false });
    app.all(
      '/mcp/server-card',
      serverCardHandler({
        name: 'com.example/weather',
        version: '1.2.0',
        description: 'Forecasts.',
        resourceUrl,
      }),
    );
    app.all(
      '/.well-known/ard.json',
      aiCatalogHandler({
        entries: [
          {
            identifier: 'urn:air:example.com:weather',
            displayName: 'Weather',
            url: 'https://mcp.example.com/mcp/server-card',
          },
        ],
      }),
    );

    try {
      const card = await app.inject({ method: 'GET', url: '/mcp/server-card' });
      expect(card.statusCode).toBe(200);
      expect(card.headers['content-type']).toBe('application/mcp-server-card+json');
      expect(card.headers.etag).toMatch(/^W\//);
      expect(card.json()).toMatchObject({ name: 'com.example/weather' });

      const catalog = await app.inject({ method: 'GET', url: '/.well-known/ard.json' });
      expect(catalog.statusCode).toBe(200);
      expect(catalog.headers['content-type']).toBe('application/ai-catalog+json');
      expect(catalog.json()).toMatchObject({ specVersion: '0.9' });

      const options = await app.inject({ method: 'OPTIONS', url: '/mcp/server-card' });
      expect(options.statusCode).toBe(200);
      expect(options.headers['access-control-allow-origin']).toBe('*');
    } finally {
      await app.close();
    }
  });

  test('answers non-POST streamable HTTP requests with a 405', async () => {
    const app = Fastify({ logger: false });
    app.all(
      '/mcp',
      streamableHttpHandler(
        () => new McpServer({ name: 'test', version: '1.0.0' }),
        StreamableHTTPServerTransport,
      ),
    );

    try {
      const res = await app.inject({ method: 'GET', url: '/mcp' });
      expect(res.statusCode).toBe(405);
      expect(res.headers.allow).toBe('POST');
    } finally {
      await app.close();
    }
  });
});
