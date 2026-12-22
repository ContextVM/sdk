import { describe, test, expect } from 'bun:test';
import { EncryptionMode, type RelayHandler } from '../core/interfaces.js';
import type { NostrEvent } from 'nostr-tools';
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
} from 'nostr-tools/pure';
import { NostrClientTransport } from './nostr-client-transport.js';
import { PrivateKeySigner } from '../signer/private-key-signer.js';
import {
  DEFAULT_LRU_SIZE,
  EPHEMERAL_GIFT_WRAP_KIND,
  GIFT_WRAP_KIND,
  RESUBSCRIBE_SINCE_GUARD_SECONDS,
} from '../core/constants.js';
import { NostrServerTransport } from './nostr-server-transport.js';
import type { EventDedupCache } from './event-dedup-cache.js';
import type { LruCache } from '../core/utils/lru-cache.js';

let decryptCallCount = 0;

/**
 * Creates a cryptographically valid inner event so verifyEvent passes.
 * When signerSk is provided, the event is signed by that key (useful for
 * client tests where the inner event must come from the server keypair).
 */
function createValidInnerEvent(
  recipientPubkey: string,
  signerSk?: Uint8Array,
  createdAt = Math.floor(Date.now() / 1000),
): NostrEvent {
  const sk = signerSk ?? generateSecretKey();
  return finalizeEvent(
    {
      kind: 25910,
      created_at: createdAt,
      tags: [['p', recipientPubkey]],
      content: JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/test',
      }),
    },
    sk,
  );
}

function installDeterministicDecrypt(
  transport: {
    signer: {
      nip44: {
        encrypt: (plaintext: string, pubkey: string) => Promise<string>;
        decrypt: (ciphertext: string, pubkey: string) => Promise<string>;
      };
    };
  },
  innerEvent: NostrEvent,
): void {
  transport.signer.nip44 = {
    encrypt: async () => {
      throw new Error('encrypt not used in this test');
    },
    decrypt: async () => {
      decryptCallCount += 1;
      return JSON.stringify(innerEvent);
    },
  };
}

function makeNoopRelayHandler(): RelayHandler {
  return {
    async connect() {},
    async disconnect() {},
    async publish() {},
    async subscribe() {
      return () => {};
    },
  } as unknown as RelayHandler;
}

describe('gift-wrap pre-decrypt deduplication', () => {
  test('client: decrypts only once for duplicate gift-wrap deliveries', async () => {
    decryptCallCount = 0;

    // Use a real server keypair so the inner event pubkey matches serverPubkey.
    const serverSk = generateSecretKey();
    const serverPubkey = getPublicKey(serverSk);
    const clientPriv = '1'.repeat(64);
    const clientPubkey = getPublicKey(
      Uint8Array.from(Buffer.from(clientPriv, 'hex')),
    );

    const transport = new NostrClientTransport({
      signer: new PrivateKeySigner(clientPriv),
      relayHandler: makeNoopRelayHandler(),
      serverPubkey,
      encryptionMode: EncryptionMode.REQUIRED,
    });

    // Sign the inner event with the server's key and address it to the client.
    const innerEvent = createValidInnerEvent(clientPubkey, serverSk);
    installDeterministicDecrypt(
      transport as unknown as {
        signer: {
          nip44: {
            encrypt: (plaintext: string, pubkey: string) => Promise<string>;
            decrypt: (ciphertext: string, pubkey: string) => Promise<string>;
          };
        };
      },
      innerEvent,
    );

    const received: unknown[] = [];
    transport.onmessage = (msg) => received.push(msg);

    const giftWrap: NostrEvent = {
      id: 'giftwrap-id',
      kind: GIFT_WRAP_KIND,
      pubkey: 'f'.repeat(64),
      created_at: 1,
      tags: [['p', clientPubkey]],
      content: 'ciphertext',
      sig: 'f'.repeat(128),
    };

    await transport['processIncomingEvent'](giftWrap);
    await transport['processIncomingEvent'](giftWrap);

    expect(decryptCallCount).toBe(1);
    expect(received).toHaveLength(1);
  });

  test('client: decrypts ephemeral gift wrap kind as well', async () => {
    decryptCallCount = 0;

    // Use a real server keypair so the inner event pubkey matches serverPubkey.
    const serverSk = generateSecretKey();
    const serverPubkey = getPublicKey(serverSk);
    const clientPriv = '1'.repeat(64);
    const clientPubkey = getPublicKey(
      Uint8Array.from(Buffer.from(clientPriv, 'hex')),
    );

    const transport = new NostrClientTransport({
      signer: new PrivateKeySigner(clientPriv),
      relayHandler: makeNoopRelayHandler(),
      serverPubkey,
      encryptionMode: EncryptionMode.REQUIRED,
    });

    // Sign the inner event with the server's key and address it to the client.
    const innerEvent = createValidInnerEvent(clientPubkey, serverSk);
    installDeterministicDecrypt(
      transport as unknown as {
        signer: {
          nip44: {
            encrypt: (plaintext: string, pubkey: string) => Promise<string>;
            decrypt: (ciphertext: string, pubkey: string) => Promise<string>;
          };
        };
      },
      innerEvent,
    );

    const received: unknown[] = [];
    transport.onmessage = (msg) => received.push(msg);

    const giftWrap: NostrEvent = {
      id: 'giftwrap-ephemeral-id',
      kind: EPHEMERAL_GIFT_WRAP_KIND,
      pubkey: 'f'.repeat(64),
      created_at: 1,
      tags: [['p', clientPubkey]],
      content: 'ciphertext',
      sig: 'f'.repeat(128),
    };

    await transport['processIncomingEvent'](giftWrap);

    expect(decryptCallCount).toBe(1);
    expect(received).toHaveLength(1);
  });

  test('client: drops duplicate plain inbound deliveries before dispatch', async () => {
    decryptCallCount = 0;

    const serverSk = generateSecretKey();
    const serverPubkey = getPublicKey(serverSk);
    const clientPriv = '1'.repeat(64);

    const transport = new NostrClientTransport({
      signer: new PrivateKeySigner(clientPriv),
      relayHandler: makeNoopRelayHandler(),
      serverPubkey,
      encryptionMode: EncryptionMode.DISABLED,
    });

    const received: unknown[] = [];
    transport.onmessage = (msg) => received.push(msg);

    const plainEvent = finalizeEvent(
      {
        kind: 25910,
        created_at: Math.floor(Date.now() / 1000),
        tags: [
          ['p', getPublicKey(Uint8Array.from(Buffer.from(clientPriv, 'hex')))],
        ],
        content: JSON.stringify({
          jsonrpc: '2.0',
          method: 'notifications/test',
        }),
      },
      serverSk,
    );

    await transport['processIncomingEvent'](plainEvent);
    await transport['processIncomingEvent'](plainEvent);

    expect(decryptCallCount).toBe(0);
    expect(received).toHaveLength(1);
  });

  test('client: does not let a bad-signature copy suppress the genuine plain event', async () => {
    const serverSk = generateSecretKey();
    const serverPubkey = getPublicKey(serverSk);
    const clientPriv = '1'.repeat(64);

    const transport = new NostrClientTransport({
      signer: new PrivateKeySigner(clientPriv),
      relayHandler: makeNoopRelayHandler(),
      serverPubkey,
      encryptionMode: EncryptionMode.DISABLED,
    });

    const received: unknown[] = [];
    transport.onmessage = (msg) => received.push(msg);

    const plainEvent = finalizeEvent(
      {
        kind: 25910,
        created_at: Math.floor(Date.now() / 1000),
        tags: [
          ['p', getPublicKey(Uint8Array.from(Buffer.from(clientPriv, 'hex')))],
        ],
        content: JSON.stringify({
          jsonrpc: '2.0',
          method: 'notifications/test',
        }),
      },
      serverSk,
    );

    // A relay delivers a fresh JSON object; a spread copy would also carry
    // nostr-tools' cached verification flag.
    const asDeliveredByRelay = (event: NostrEvent): NostrEvent =>
      JSON.parse(JSON.stringify(event)) as NostrEvent;

    await transport['processIncomingEvent']({
      ...asDeliveredByRelay(plainEvent),
      sig: '0'.repeat(128),
    });
    expect(received).toHaveLength(0);

    await transport['processIncomingEvent'](asDeliveredByRelay(plainEvent));
    expect(received).toHaveLength(1);
  });

  test('client: processes a decrypted inner event only once even if delivered in multiple gift-wrap envelopes', async () => {
    decryptCallCount = 0;

    // Use a real server keypair so the inner event pubkey matches serverPubkey.
    const serverSk = generateSecretKey();
    const serverPubkey = getPublicKey(serverSk);
    const clientPriv = '1'.repeat(64);
    const clientPubkey = getPublicKey(
      Uint8Array.from(Buffer.from(clientPriv, 'hex')),
    );

    const transport = new NostrClientTransport({
      signer: new PrivateKeySigner(clientPriv),
      relayHandler: makeNoopRelayHandler(),
      serverPubkey,
      encryptionMode: EncryptionMode.REQUIRED,
    });

    // Sign the inner event with the server's key and address it to the client.
    const innerEvent = createValidInnerEvent(clientPubkey, serverSk);
    installDeterministicDecrypt(
      transport as unknown as {
        signer: {
          nip44: {
            encrypt: (plaintext: string, pubkey: string) => Promise<string>;
            decrypt: (ciphertext: string, pubkey: string) => Promise<string>;
          };
        };
      },
      innerEvent,
    );

    const received: unknown[] = [];
    transport.onmessage = (msg) => received.push(msg);

    // Two distinct gift-wrap envelopes (different outer ids) that decrypt to
    // the same inner event.
    const gw1: NostrEvent = {
      id: 'gw1',
      kind: GIFT_WRAP_KIND,
      pubkey: 'a'.repeat(64),
      created_at: 1,
      tags: [['p', clientPubkey]],
      content: 'ciphertext-1',
      sig: '0'.repeat(128),
    };
    const gw2: NostrEvent = {
      id: 'gw2',
      kind: GIFT_WRAP_KIND,
      pubkey: 'b'.repeat(64),
      created_at: 1,
      tags: [['p', clientPubkey]],
      content: 'ciphertext-2',
      sig: '0'.repeat(128),
    };

    await transport['processIncomingEvent'](gw1);
    await transport['processIncomingEvent'](gw2);

    // Both envelopes decrypt (distinct outer ids pass envelope dedup), but the
    // inner event is deduplicated by its id and dispatched only once.
    expect(decryptCallCount).toBe(2);
    expect(received).toHaveLength(1);
  });

  test('server: decrypts only once for duplicate gift-wrap deliveries', async () => {
    decryptCallCount = 0;

    const serverPriv = '2'.repeat(64);
    const serverPubkey = getPublicKey(
      Uint8Array.from(Buffer.from(serverPriv, 'hex')),
    );
    const transport = new NostrServerTransport({
      signer: new PrivateKeySigner(serverPriv),
      relayHandler: makeNoopRelayHandler(),
      encryptionMode: EncryptionMode.REQUIRED,
    });

    const innerEvent = createValidInnerEvent(serverPubkey);
    installDeterministicDecrypt(
      transport as unknown as {
        signer: {
          nip44: {
            encrypt: (plaintext: string, pubkey: string) => Promise<string>;
            decrypt: (ciphertext: string, pubkey: string) => Promise<string>;
          };
        };
      },
      innerEvent,
    );

    const received: unknown[] = [];
    transport.onmessage = (msg) => received.push(msg);

    const giftWrap: NostrEvent = {
      id: 'giftwrap-id',
      kind: GIFT_WRAP_KIND,
      pubkey: 'e'.repeat(64),
      created_at: 1,
      tags: [['p', serverPubkey]],
      content: 'ciphertext',
      sig: 'e'.repeat(128),
    };

    await transport['processIncomingEvent'](giftWrap);
    await transport['processIncomingEvent'](giftWrap);

    expect(decryptCallCount).toBe(1);
    // At least one message should have been forwarded from the decrypted inner event.
    expect(received.length).toBe(1);
  });

  test('server: decrypts ephemeral gift wrap kind as well', async () => {
    decryptCallCount = 0;

    const serverPriv = '2'.repeat(64);
    const serverPubkey = getPublicKey(
      Uint8Array.from(Buffer.from(serverPriv, 'hex')),
    );
    const transport = new NostrServerTransport({
      signer: new PrivateKeySigner(serverPriv),
      relayHandler: makeNoopRelayHandler(),
      encryptionMode: EncryptionMode.REQUIRED,
    });

    const innerEvent = createValidInnerEvent(serverPubkey);
    installDeterministicDecrypt(
      transport as unknown as {
        signer: {
          nip44: {
            encrypt: (plaintext: string, pubkey: string) => Promise<string>;
            decrypt: (ciphertext: string, pubkey: string) => Promise<string>;
          };
        };
      },
      innerEvent,
    );

    const received: unknown[] = [];
    transport.onmessage = (msg) => received.push(msg);

    const giftWrap: NostrEvent = {
      id: 'giftwrap-ephemeral-id',
      kind: EPHEMERAL_GIFT_WRAP_KIND,
      pubkey: 'e'.repeat(64),
      created_at: 1,
      tags: [['p', serverPubkey]],
      content: 'ciphertext',
      sig: 'e'.repeat(128),
    };

    await transport['processIncomingEvent'](giftWrap);

    expect(decryptCallCount).toBe(1);
    expect(received.length).toBe(1);
  });
});

function createSignedNotificationEvent(
  recipientPubkey: string,
  signerSk: Uint8Array,
  createdAt: number,
  tagSuffix?: string,
): NostrEvent {
  return finalizeEvent(
    {
      kind: 25910,
      created_at: createdAt,
      tags: [['p', recipientPubkey]],
      content: JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/test',
        params: tagSuffix ? { tag: tagSuffix } : undefined,
      }),
    },
    signerSk,
  );
}

function asFreshRelayObject(event: NostrEvent): NostrEvent {
  return JSON.parse(JSON.stringify(event)) as NostrEvent;
}

function backdateTransportStart(transport: object, startedAt: number): void {
  (transport as unknown as { startedAt: number }).startedAt = startedAt;
}

describe('age-bounded transport deduplication (issue #125)', () => {
  test('server: retains earliest inner event across >20,000 events within 30-minute window even after outer LRU eviction', async () => {
    const serverPriv = '3'.repeat(64);
    const serverPubkey = getPublicKey(
      Uint8Array.from(Buffer.from(serverPriv, 'hex')),
    );
    const clientSk = generateSecretKey();
    const transport = new NostrServerTransport({
      signer: new PrivateKeySigner(serverPriv),
      relayHandler: makeNoopRelayHandler(),
      encryptionMode: EncryptionMode.REQUIRED,
    });

    const now = Math.floor(Date.now() / 1000);
    const baseTime = now - 1000;
    backdateTransportStart(transport, baseTime - 100);
    const earliestInner = createSignedNotificationEvent(
      serverPubkey,
      clientSk,
      baseTime,
      'earliest',
    );
    const latestInner = createSignedNotificationEvent(
      serverPubkey,
      clientSk,
      baseTime + 900,
      'latest',
    );

    const payloadByCiphertext = new Map<string, NostrEvent>([
      ['ct-earliest', earliestInner],
      ['ct-latest', latestInner],
    ]);

    let decryptCalls = 0;
    (
      transport as unknown as {
        signer: {
          nip44: {
            encrypt: (pubkey: string, plaintext: string) => Promise<string>;
            decrypt: (pubkey: string, ciphertext: string) => Promise<string>;
          };
        };
      }
    ).signer.nip44 = {
      encrypt: async () => {
        throw new Error('encrypt not used');
      },
      decrypt: async (_pubkey: string, ciphertext: string) => {
        decryptCalls += 1;
        const inner = payloadByCiphertext.get(ciphertext);
        if (!inner) throw new Error(`unexpected ciphertext ${ciphertext}`);
        return JSON.stringify(inner);
      },
    };

    const received: unknown[] = [];
    transport.onmessage = (msg) => received.push(msg);

    const earliestGiftWrap: NostrEvent = {
      id: 'gw-earliest',
      kind: GIFT_WRAP_KIND,
      pubkey: 'a'.repeat(64),
      created_at: baseTime - 3600,
      tags: [['p', serverPubkey]],
      content: 'ct-earliest',
      sig: 'a'.repeat(128),
    };

    await transport['processIncomingEvent'](earliestGiftWrap);
    expect(received).toHaveLength(1);

    // Simulate >20,000 encrypted requests within the 30-minute window:
    // outer LRU (DEFAULT_LRU_SIZE) evicts gw-earliest, while age-bounded
    // Tier 2 retains every inner event inside the guard window.
    const seenOuter = (
      transport as unknown as { seenOuterEventIds: LruCache<true> }
    ).seenOuterEventIds;
    const seenInner = (
      transport as unknown as { seenEventIds: EventDedupCache }
    ).seenEventIds;

    for (let i = 0; i < DEFAULT_LRU_SIZE + 50; i++) {
      seenOuter.set(`gw-burst-${i}`, true);
    }
    for (let i = 0; i < 25_000; i++) {
      const ts = baseTime + Math.floor((i * 900) / 25_000);
      seenInner.add(`inner-burst-${i}`, ts);
    }

    expect(seenOuter.has('gw-earliest')).toBe(false);
    expect(seenInner.size).toBe(25_001);

    // Process a real signed event at the edge of the 30-minute window.
    await transport['processIncomingEvent']({
      id: 'gw-latest',
      kind: GIFT_WRAP_KIND,
      pubkey: 'b'.repeat(64),
      created_at: baseTime,
      tags: [['p', serverPubkey]],
      content: 'ct-latest',
      sig: 'b'.repeat(128),
    });
    expect(received).toHaveLength(2);

    // Replaying earliestGiftWrap misses Tier 1 (evicted from outer LRU),
    // decrypts, and is caught by Tier 2 age-bounded dedup.
    await transport['processIncomingEvent'](earliestGiftWrap);
    expect(decryptCalls).toBe(3);
    expect(received).toHaveLength(2);
  });

  test('server & client: stale events (>30 minutes old) are rejected and not cached', async () => {
    const serverSk = generateSecretKey();
    const serverPubkey = getPublicKey(serverSk);
    const clientPriv = '4'.repeat(64);
    const clientPubkey = getPublicKey(
      Uint8Array.from(Buffer.from(clientPriv, 'hex')),
    );

    const serverTransport = new NostrServerTransport({
      signer: new PrivateKeySigner(Buffer.from(serverSk).toString('hex')),
      relayHandler: makeNoopRelayHandler(),
      encryptionMode: EncryptionMode.DISABLED,
    });
    const clientTransport = new NostrClientTransport({
      signer: new PrivateKeySigner(clientPriv),
      relayHandler: makeNoopRelayHandler(),
      serverPubkey,
      encryptionMode: EncryptionMode.DISABLED,
    });

    const serverReceived: unknown[] = [];
    const clientReceived: unknown[] = [];
    serverTransport.onmessage = (msg) => serverReceived.push(msg);
    clientTransport.onmessage = (msg) => clientReceived.push(msg);

    const threeHoursAgo = Math.floor(Date.now() / 1000) - 3 * 60 * 60;
    const clientSk = Uint8Array.from(Buffer.from(clientPriv, 'hex'));
    const toServer = createSignedNotificationEvent(
      serverPubkey,
      clientSk,
      threeHoursAgo,
    );
    const toClient = createSignedNotificationEvent(
      clientPubkey,
      serverSk,
      threeHoursAgo,
    );

    await serverTransport['processIncomingEvent'](asFreshRelayObject(toServer));
    await clientTransport['processIncomingEvent'](asFreshRelayObject(toClient));
    expect(serverReceived).toHaveLength(0);
    expect(clientReceived).toHaveLength(0);

    const serverDedup = (
      serverTransport as unknown as { seenEventIds: EventDedupCache }
    ).seenEventIds;
    const clientDedup = (
      clientTransport as unknown as { seenEventIds: EventDedupCache }
    ).seenEventIds;
    expect(serverDedup.size).toBe(0);
    expect(clientDedup.size).toBe(0);
  });

  test('server: configured freshness window also extends dedup retention', async () => {
    const serverPriv = '5'.repeat(64);
    const serverPubkey = getPublicKey(
      Uint8Array.from(Buffer.from(serverPriv, 'hex')),
    );
    const clientSk = generateSecretKey();
    const transport = new NostrServerTransport({
      signer: new PrivateKeySigner(serverPriv),
      relayHandler: makeNoopRelayHandler(),
      encryptionMode: EncryptionMode.DISABLED,
      eventFreshness: { maxAgeSeconds: 3600 },
    });

    const received: unknown[] = [];
    transport.onmessage = (msg) => received.push(msg);

    const now = Math.floor(Date.now() / 1000);
    backdateTransportStart(transport, now - 5000);
    const olderEvent = createSignedNotificationEvent(
      serverPubkey,
      clientSk,
      now - 2000,
      'older',
    );
    const newerEvent = createSignedNotificationEvent(
      serverPubkey,
      clientSk,
      now - 1000,
      'newer',
    );

    const seenInner = (
      transport as unknown as { seenEventIds: EventDedupCache }
    ).seenEventIds;

    await transport['processIncomingEvent'](asFreshRelayObject(olderEvent));
    expect(seenInner.size).toBe(1);
    expect(seenInner.has(olderEvent.id)).toBe(true);
    expect(received).toHaveLength(1);

    await transport['processIncomingEvent'](asFreshRelayObject(newerEvent));
    expect(seenInner.size).toBe(2);
    expect(seenInner.has(olderEvent.id)).toBe(true);
    expect(seenInner.has(newerEvent.id)).toBe(true);
    expect(received).toHaveLength(2);

    await transport['processIncomingEvent'](asFreshRelayObject(olderEvent));
    expect(received).toHaveLength(2);
  });

  test('server: NIP-59 randomized outer timestamps do not control inner event retention', async () => {
    const serverPriv = '6'.repeat(64);
    const serverPubkey = getPublicKey(
      Uint8Array.from(Buffer.from(serverPriv, 'hex')),
    );
    const clientSk = generateSecretKey();
    const transport = new NostrServerTransport({
      signer: new PrivateKeySigner(serverPriv),
      relayHandler: makeNoopRelayHandler(),
      encryptionMode: EncryptionMode.REQUIRED,
    });

    const t0 = Math.floor(Date.now() / 1000);
    backdateTransportStart(transport, t0 - 1000);
    const freshInner = createSignedNotificationEvent(
      serverPubkey,
      clientSk,
      t0 - 200,
      'fresh-inner',
    );
    const followUpInner = createSignedNotificationEvent(
      serverPubkey,
      clientSk,
      t0 - 100,
      'follow-up',
    );

    const payloadByCiphertext = new Map<string, NostrEvent>([
      ['ct-fresh', freshInner],
      ['ct-followup', followUpInner],
    ]);

    (
      transport as unknown as {
        signer: {
          nip44: {
            encrypt: (pubkey: string, plaintext: string) => Promise<string>;
            decrypt: (pubkey: string, ciphertext: string) => Promise<string>;
          };
        };
      }
    ).signer.nip44 = {
      encrypt: async () => {
        throw new Error('encrypt not used');
      },
      decrypt: async (_pubkey: string, ciphertext: string) => {
        const inner = payloadByCiphertext.get(ciphertext);
        if (!inner) throw new Error(`unexpected ciphertext ${ciphertext}`);
        return JSON.stringify(inner);
      },
    };

    const received: unknown[] = [];
    transport.onmessage = (msg) => received.push(msg);

    // Outer gift wrap has a 2-day-old randomized timestamp, but inner event is fresh (t0).
    await transport['processIncomingEvent']({
      id: 'gw-past-outer-1',
      kind: GIFT_WRAP_KIND,
      pubkey: 'c'.repeat(64),
      created_at: t0 - 2 * 24 * 60 * 60,
      tags: [['p', serverPubkey]],
      content: 'ct-fresh',
      sig: 'c'.repeat(128),
    });

    // Follow-up gift wrap has a far-future outer timestamp, but its inner event is fresh.
    await transport['processIncomingEvent']({
      id: 'gw-future-outer-2',
      kind: GIFT_WRAP_KIND,
      pubkey: 'd'.repeat(64),
      created_at: t0 + 10 * 24 * 60 * 60,
      tags: [['p', serverPubkey]],
      content: 'ct-followup',
      sig: 'd'.repeat(128),
    });

    const seenInner = (
      transport as unknown as { seenEventIds: EventDedupCache }
    ).seenEventIds;
    expect(seenInner.newestCreatedAt).toBe(t0 - 100);
    expect(seenInner.has(freshInner.id)).toBe(true);

    // Replaying freshInner in a new outer envelope must still be deduplicated.
    await transport['processIncomingEvent']({
      id: 'gw-replay-fresh-3',
      kind: GIFT_WRAP_KIND,
      pubkey: 'e'.repeat(64),
      created_at: t0 - 86_400,
      tags: [['p', serverPubkey]],
      content: 'ct-fresh',
      sig: 'e'.repeat(128),
    });

    expect(received).toHaveLength(2);
  });

  test('server & client: stale and far-future events are rejected', async () => {
    const serverSk = generateSecretKey();
    const serverPubkey = getPublicKey(serverSk);
    const clientPriv = '7'.repeat(64);
    const clientSk = Uint8Array.from(Buffer.from(clientPriv, 'hex'));
    const clientPubkey = getPublicKey(clientSk);

    const serverTransport = new NostrServerTransport({
      signer: new PrivateKeySigner(Buffer.from(serverSk).toString('hex')),
      relayHandler: makeNoopRelayHandler(),
      encryptionMode: EncryptionMode.DISABLED,
    });
    const clientTransport = new NostrClientTransport({
      signer: new PrivateKeySigner(clientPriv),
      relayHandler: makeNoopRelayHandler(),
      serverPubkey,
      encryptionMode: EncryptionMode.DISABLED,
    });

    const serverReceived: unknown[] = [];
    const clientReceived: unknown[] = [];
    serverTransport.onmessage = (msg) => serverReceived.push(msg);
    clientTransport.onmessage = (msg) => clientReceived.push(msg);

    const tNow = Math.floor(Date.now() / 1000);
    const staleTime = tNow - RESUBSCRIBE_SINCE_GUARD_SECONDS - 600;
    const futureTime = tNow + 3600;

    const cases: Array<{
      recipient: string;
      signer: Uint8Array;
      transport: {
        processIncomingEvent(event: NostrEvent): Promise<void>;
      };
      received: unknown[];
    }> = [
      {
        recipient: serverPubkey,
        signer: clientSk,
        transport: serverTransport as unknown as {
          processIncomingEvent(event: NostrEvent): Promise<void>;
        },
        received: serverReceived,
      },
      {
        recipient: clientPubkey,
        signer: serverSk,
        transport: clientTransport as unknown as {
          processIncomingEvent(event: NostrEvent): Promise<void>;
        },
        received: clientReceived,
      },
    ];
    for (const entry of cases) {
      for (const createdAt of [tNow, staleTime, futureTime]) {
        await entry.transport.processIncomingEvent(
          asFreshRelayObject(
            createSignedNotificationEvent(
              entry.recipient,
              entry.signer,
              createdAt,
              String(createdAt),
            ),
          ),
        );
      }
      expect(entry.received).toHaveLength(1);
    }
  });

  test('server & client: invalid-signature events neither advance watermark nor enter dedup cache', async () => {
    const serverSk = generateSecretKey();
    const serverPubkey = getPublicKey(serverSk);
    const clientPriv = '8'.repeat(64);
    const clientSk = Uint8Array.from(Buffer.from(clientPriv, 'hex'));
    const clientPubkey = getPublicKey(clientSk);

    const serverTransport = new NostrServerTransport({
      signer: new PrivateKeySigner(Buffer.from(serverSk).toString('hex')),
      relayHandler: makeNoopRelayHandler(),
      encryptionMode: EncryptionMode.OPTIONAL,
    });
    const clientTransport = new NostrClientTransport({
      signer: new PrivateKeySigner(clientPriv),
      relayHandler: makeNoopRelayHandler(),
      serverPubkey,
      encryptionMode: EncryptionMode.OPTIONAL,
    });

    const t0 = Math.floor(Date.now() / 1000) - 10;
    const validServerEvent = createSignedNotificationEvent(
      serverPubkey,
      clientSk,
      t0,
      'valid',
    );
    const validClientEvent = createSignedNotificationEvent(
      clientPubkey,
      serverSk,
      t0,
      'valid',
    );

    await serverTransport['processIncomingEvent'](
      asFreshRelayObject(validServerEvent),
    );
    await clientTransport['processIncomingEvent'](
      asFreshRelayObject(validClientEvent),
    );

    // Forged far-future plaintext events with bad signatures must not advance
    // newestVerifiedCreatedAt or evict validServerEvent / validClientEvent.
    const forgedFutureForServer: NostrEvent = {
      ...asFreshRelayObject(
        createSignedNotificationEvent(
          serverPubkey,
          clientSk,
          t0 + RESUBSCRIBE_SINCE_GUARD_SECONDS + 10_000,
          'forged-plain',
        ),
      ),
      sig: '0'.repeat(128),
    };
    const forgedFutureForClient: NostrEvent = {
      ...asFreshRelayObject(
        createSignedNotificationEvent(
          clientPubkey,
          serverSk,
          t0 + RESUBSCRIBE_SINCE_GUARD_SECONDS + 10_000,
          'forged-plain',
        ),
      ),
      sig: '0'.repeat(128),
    };

    await serverTransport['processIncomingEvent'](forgedFutureForServer);
    await clientTransport['processIncomingEvent'](forgedFutureForClient);

    // Forged far-future inner event inside a gift wrap must also be ignored.
    const forgedInnerForServer: NostrEvent = {
      ...asFreshRelayObject(
        createSignedNotificationEvent(
          serverPubkey,
          clientSk,
          t0 + RESUBSCRIBE_SINCE_GUARD_SECONDS + 20_000,
          'forged-inner',
        ),
      ),
      sig: '0'.repeat(128),
    };
    installDeterministicDecrypt(
      serverTransport as unknown as {
        signer: {
          nip44: {
            encrypt: (plaintext: string, pubkey: string) => Promise<string>;
            decrypt: (ciphertext: string, pubkey: string) => Promise<string>;
          };
        };
      },
      forgedInnerForServer,
    );
    await serverTransport['processIncomingEvent']({
      id: 'gw-forged-inner',
      kind: GIFT_WRAP_KIND,
      pubkey: 'f'.repeat(64),
      created_at: t0 + 99_999,
      tags: [['p', serverPubkey]],
      content: 'ciphertext',
      sig: 'f'.repeat(128),
    });

    const serverDedup = (
      serverTransport as unknown as { seenEventIds: EventDedupCache }
    ).seenEventIds;
    const clientDedup = (
      clientTransport as unknown as { seenEventIds: EventDedupCache }
    ).seenEventIds;

    expect(serverDedup.newestCreatedAt).toBe(t0);
    expect(serverDedup.size).toBe(1);
    expect(serverDedup.has(validServerEvent.id)).toBe(true);
    expect(serverDedup.has(forgedFutureForServer.id)).toBe(false);
    expect(serverDedup.has(forgedInnerForServer.id)).toBe(false);

    expect(clientDedup.newestCreatedAt).toBe(t0);
    expect(clientDedup.size).toBe(1);
    expect(clientDedup.has(validClientEvent.id)).toBe(true);
    expect(clientDedup.has(forgedFutureForClient.id)).toBe(false);
  });
});

describe('future-dated events cannot disable deduplication', () => {
  test('server: a far-future event is rejected and does not disable deduplication', async () => {
    const serverSk = generateSecretKey();
    const serverPubkey = getPublicKey(serverSk);
    const clientSk = generateSecretKey();
    const transport = new NostrServerTransport({
      signer: new PrivateKeySigner(Buffer.from(serverSk).toString('hex')),
      relayHandler: makeNoopRelayHandler(),
      encryptionMode: EncryptionMode.DISABLED,
    });

    const received: unknown[] = [];
    transport.onmessage = (msg) => received.push(msg);

    const now = Math.floor(Date.now() / 1000);
    const real = createSignedNotificationEvent(serverPubkey, clientSk, now);
    const future = createSignedNotificationEvent(
      serverPubkey,
      clientSk,
      now + 365 * 24 * 60 * 60,
    );

    await transport['processIncomingEvent'](asFreshRelayObject(real));
    await transport['processIncomingEvent'](asFreshRelayObject(future));
    expect(received).toHaveLength(1);

    // The relay still replays inside the real 30-minute window: every copy of
    // `real` must stay suppressed after the rejected future-dated event.
    for (let i = 0; i < 5; i++) {
      await transport['processIncomingEvent'](asFreshRelayObject(real));
    }
    expect(received).toHaveLength(1);
  });
});
