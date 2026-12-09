import { test } from 'vitest';

import type { ClerkEventsOptions } from '../events';

declare function listEvents(listEvents: ClerkEventsOptions['listEvents']): void;
declare const userId: string;
declare const orgId: string | undefined;

test('match takes exact values, ANDed in an object and ORed in a list', () => {
  listEvents(() => [
    {
      name: 'task.changed',
      match: [
        { name: 'foo', userId },
        { name: 'bar', orgId: [orgId ?? 'org_1', 'org_2'] },
      ],
      filter: { $or: [{ priority: [{ numeric: ['>', 2] }] }, { labels: ['urgent'] }] },
      transform: { syntax: 'jmespath@1', expression: '{ id: id }' },
    },
    { name: 'org.changed', match: { orgId: [] } },
    { name: 'email.received', match: { owner: { id: userId } } },
  ]);
});

test('match takes no matchers or null, an event type needs one, and transforms are JMESPath', () => {
  // @ts-expect-error a matcher is not an exact value
  listEvents(() => [{ name: 'a', match: { ownerId: [{ prefix: 'user_' }] } }]);
  // @ts-expect-error null identifies no one
  listEvents(() => [{ name: 'a', match: { ownerId: null } }]);
  // @ts-expect-error match is required
  listEvents(() => [{ name: 'a', filter: { size: [{ numeric: ['>', 1] }] } }]);
  const jq = { syntax: 'jq', expression: '.' } as const;
  // @ts-expect-error only jmespath@1 for now
  listEvents(() => [{ name: 'a', match: { a: 'x' }, transform: jq }]);
});

test('an async listEvents returns delivery modes and lists of IDs without annotations', () => {
  listEvents(async () => {
    const orgIds: string[] = await Promise.resolve([]);
    return [
      {
        name: 'invoice.paid',
        match: { orgId: orgIds },
        filter: { amount: [{ numeric: ['>=', 1000] }] },
        delivery: ['webhook'],
      },
    ];
  });
});
