// The fetch entry types the MCP SDK 2.x values it takes without importing the SDK, so a Worker type-checks without it.
// These pin that the SDK's own values still fit those types.
import {
  type CreateMcpHandlerOptions,
  type McpHttpHandler,
  InMemoryServerEventBus,
} from '@modelcontextprotocol/server';
import { describe, expectTypeOf, test } from 'vitest';

import type { ClerkMcpEventBus, ClerkMcpHandlerOptions, ClerkMcpNotifier } from './index';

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
