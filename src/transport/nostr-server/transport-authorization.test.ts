import { describe, expect, test } from 'bun:test';
import type { JSONRPCMessage } from '@contextvm/mcp-sdk/types.js';
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  type EventTemplate,
  type NostrEvent,
} from 'nostr-tools';
import {
  buildAuthorizationTemplate,
  createAuthorizationTag,
} from '../../core/authorization/authorization-event.js';
import { createLogger } from '../../core/utils/logger.js';
import { CorrelationStore } from './correlation-store.js';
import {
  TransportAuthorizationGate,
  type TransportAuthorizationOptions,
} from './transport-authorization.js';

const serverKey = generateSecretKey();
const serverPubkey = getPublicKey(serverKey);
const userKey = generateSecretKey();
const userPubkey = getPublicKey(userKey);
const otherUserKey = generateSecretKey();
const transportKey = generateSecretKey();
const transportPubkey = getPublicKey(transportKey);
const now = 1_765_300_000;

const request: JSONRPCMessage = {
  jsonrpc: '2.0',
  id: 1,
  method: 'tools/call',
  params: { name: 'x' },
};

function authorization(
  overrides: Partial<EventTemplate> = {},
  signer: Uint8Array = userKey,
): NostrEvent {
  return finalizeEvent(
    {
      ...buildAuthorizationTemplate({
        serverPubkey,
        transportPubkey,
        lifetimeSeconds: 3600,
        now,
      }),
      ...overrides,
    },
    signer,
  );
}

function carrier(tags: string[][] = [], key = transportKey): NostrEvent {
  return finalizeEvent(
    {
      kind: 25910,
      created_at: now,
      content: '',
      tags: [['p', serverPubkey], ...tags],
    },
    key,
  );
}

function createGate(
  options: Partial<TransportAuthorizationOptions> = {},
  correlationStore = new CorrelationStore(),
  isRecognizedPubkey?: (pubkey: string) => boolean,
): TransportAuthorizationGate {
  return new TransportAuthorizationGate({
    options: { mode: 'required', ...options },
    getServerPubkey: async () => serverPubkey,
    correlationStore,
    isRecognizedPubkey,
    logger: createLogger('test', { level: 'silent' }),
    now: () => now,
  });
}

describe('TransportAuthorizationGate', () => {
  test('binds a valid authorization and resolves the identity', async () => {
    const gate = createGate();
    const decision = await gate.evaluate(
      carrier([createAuthorizationTag(authorization())]),
      request,
    );
    expect(decision).toEqual({ kind: 'accept', authPubkey: userPubkey });
    // Later messages need no tag.
    expect(await gate.evaluate(carrier(), request)).toEqual({
      kind: 'accept',
      authPubkey: userPubkey,
    });
  });

  test('rejects a request from an unbound key with reason missing', async () => {
    const decision = await createGate().evaluate(carrier(), request);
    expect(decision).toMatchObject({ kind: 'reject', reason: 'missing' });
  });

  test('accepts unbound requests in optional mode without an identity', async () => {
    const decision = await createGate({ mode: 'optional' }).evaluate(
      carrier(),
      request,
    );
    expect(decision).toEqual({ kind: 'accept' });
  });

  test('honors requiresAuthorization', async () => {
    const gate = createGate({
      requiresAuthorization: (message) =>
        'method' in message && message.method === 'tools/call',
    });
    expect(
      await gate.evaluate(carrier(), {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list',
      }),
    ).toEqual({ kind: 'accept' });
  });

  const invalidCases: Array<[string, () => string[][]]> = [
    [
      'another server in aud',
      () => [
        createAuthorizationTag(
          authorization({
            tags: [
              ['aud', userPubkey],
              ['cnf', transportPubkey],
              ['exp', String(now + 60)],
            ],
          }),
        ),
      ],
    ],
    [
      'another transport key in cnf',
      () => [
        createAuthorizationTag(
          authorization({
            tags: [
              ['aud', serverPubkey],
              ['cnf', userPubkey],
              ['exp', String(now + 60)],
            ],
          }),
        ),
      ],
    ],
    [
      'a stale created_at',
      () => [
        createAuthorizationTag(
          authorization({
            created_at: now - 700,
            tags: [
              ['aud', serverPubkey],
              ['cnf', transportPubkey],
              ['exp', String(now + 60)],
            ],
          }),
        ),
      ],
    ],
    [
      'a scope tag',
      () => [
        createAuthorizationTag(
          authorization({
            tags: [
              ['aud', serverPubkey],
              ['cnf', transportPubkey],
              ['exp', String(now + 60)],
              ['scope', 'tools/call'],
            ],
          }),
        ),
      ],
    ],
    [
      'two authorization tags',
      () => {
        const tag = createAuthorizationTag(authorization());
        return [tag, tag];
      },
    ],
  ];

  for (const [name, tags] of invalidCases) {
    test(`rejects ${name} with reason invalid`, async () => {
      const decision = await createGate({ mode: 'optional' }).evaluate(
        carrier(tags()),
        request,
      );
      expect(decision).toMatchObject({ kind: 'reject', reason: 'invalid' });
    });
  }

  test('keeps an existing binding when a renewal is invalid', async () => {
    const gate = createGate();
    await gate.evaluate(
      carrier([createAuthorizationTag(authorization())]),
      request,
    );
    const bad = createAuthorizationTag(
      authorization({
        tags: [
          ['aud', serverPubkey],
          ['cnf', transportPubkey],
          ['exp', String(now + 60)],
          ['scope', 'x'],
        ],
      }),
    );
    expect((await gate.evaluate(carrier([bad]), request)).kind).toBe('reject');
    expect(gate.getBoundIdentity(transportPubkey)).toBe(userPubkey);
  });

  test('rejects a second identity for the same transport key', async () => {
    const gate = createGate();
    await gate.evaluate(
      carrier([createAuthorizationTag(authorization())]),
      request,
    );
    const decision = await gate.evaluate(
      carrier([createAuthorizationTag(authorization({}, otherUserKey))]),
      request,
    );
    expect(decision).toMatchObject({ kind: 'reject', reason: 'invalid' });
    expect(gate.getBoundIdentity(transportPubkey)).toBe(userPubkey);
  });

  test('ignores authorization tags on notifications', async () => {
    const gate = createGate();
    const decision = await gate.evaluate(
      carrier([createAuthorizationTag(authorization())]),
      { jsonrpc: '2.0', method: 'notifications/roots/list_changed' },
    );
    expect(decision).toEqual({ kind: 'drop' });
    expect(gate.getBoundIdentity(transportPubkey)).toBeUndefined();
  });

  test('lets lifecycle notifications through and drops others when required', async () => {
    const gate = createGate();
    expect(
      await gate.evaluate(carrier(), {
        jsonrpc: '2.0',
        method: 'notifications/initialized',
      }),
    ).toEqual({ kind: 'accept' });
    expect(
      await gate.evaluate(carrier(), {
        jsonrpc: '2.0',
        method: 'notifications/progress',
        params: { progressToken: 'unknown', progress: 1 },
      }),
    ).toEqual({ kind: 'drop' });
  });

  test('runs notifications of an accepted request under its recorded identity', async () => {
    const correlationStore = new CorrelationStore();
    correlationStore.registerEventRoute(
      'request-event',
      transportPubkey,
      1,
      'token-1',
      undefined,
      undefined,
      userPubkey,
    );
    const gate = createGate({}, correlationStore);
    expect(
      await gate.evaluate(carrier(), {
        jsonrpc: '2.0',
        method: 'notifications/progress',
        params: { progressToken: 'token-1', progress: 1 },
      }),
    ).toEqual({ kind: 'accept', authPubkey: userPubkey });
  });

  test('treats a recognized unbound key as a direct identity', async () => {
    const gate = createGate(
      {},
      new CorrelationStore(),
      (pubkey) => pubkey === transportPubkey,
    );
    expect(await gate.evaluate(carrier(), request)).toEqual({
      kind: 'accept',
      authPubkey: transportPubkey,
    });
  });

  test('an ended binding cannot be restored with the same event', async () => {
    const gate = createGate();
    const tag = createAuthorizationTag(authorization());
    await gate.evaluate(carrier([tag]), request);
    expect(gate.endBinding(transportPubkey)).toBe(true);
    expect((await gate.evaluate(carrier(), request)).kind).toBe('reject');
    expect(await gate.evaluate(carrier([tag]), request)).toMatchObject({
      kind: 'reject',
      reason: 'invalid',
    });
  });

  test('limits -32044 replies per transport key and overall', () => {
    const gate = createGate({
      rejectionReplyLimit: { perKeyPerMinute: 2, totalPerMinute: 3 },
    });
    expect(gate.allowRejectionReply('a')).toBe(true);
    expect(gate.allowRejectionReply('a')).toBe(true);
    expect(gate.allowRejectionReply('a')).toBe(false);
    expect(gate.allowRejectionReply('b')).toBe(true);
    expect(gate.allowRejectionReply('c')).toBe(false);
  });

  test('advertises discovery tags', () => {
    expect(createGate({ maxLifetimeSeconds: 600 }).getDiscoveryTags()).toEqual([
      ['support_authorization', 'required'],
      ['authorization_max_lifetime', '600'],
    ]);
  });
});
