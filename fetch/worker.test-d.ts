// The fetch entry types the MCP SDK 2.x values it takes without importing the SDK, so a Worker type-checks without it.
// These pin that the SDK's own values still fit those types.
import type { McpServer as LegacyMcpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  type CreateMcpHandlerOptions,
  type McpHttpHandler,
  InMemoryServerEventBus,
  McpServer,
} from '@modelcontextprotocol/server';
import { describe, expectTypeOf, test } from 'vitest';

import type {
  ClerkMcpEventBus,
  ClerkMcpHandlerOptions,
  ClerkMcpNotifier,
  ClerkMcpServerFactory,
} from './index';

describe('createClerkMcpWorker server factory types', () => {
  test('return an McpServer, or a promise of one', () => {
    expectTypeOf(
      () => new McpServer({ name: 'acme', version: '1.0.0' }),
    ).toExtend<ClerkMcpServerFactory>();
    expectTypeOf(
      async () => new McpServer({ name: 'acme', version: '1.0.0' }),
    ).toExtend<ClerkMcpServerFactory>();
  });

  test('reject an SDK 1.x McpServer', () => {
    expectTypeOf<() => LegacyMcpServer>().not.toExtend<ClerkMcpServerFactory>();
  });

  test('reject a value that is not a server', () => {
    expectTypeOf(() => ({ name: 'acme' })).not.toExtend<ClerkMcpServerFactory>();
  });
});

describe('createClerkMcpWorker handlerOptions types', () => {
  test('take the options of createMcpHandler', () => {
    expectTypeOf<Required<CreateMcpHandlerOptions>>().toExtend<ClerkMcpHandlerOptions>();
    expectTypeOf<keyof CreateMcpHandlerOptions>().toEqualTypeOf<keyof ClerkMcpHandlerOptions>();
  });

  test("take the SDK's in-memory bus", () => {
    expectTypeOf<InMemoryServerEventBus>().toExtend<ClerkMcpEventBus>();
  });

  test('notify has the methods of the SDK handler notify', () => {
    expectTypeOf<keyof McpHttpHandler['notify']>().toEqualTypeOf<keyof ClerkMcpNotifier>();
  });
});
