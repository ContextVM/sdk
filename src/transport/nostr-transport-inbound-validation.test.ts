import { describe, expect, mock, test } from 'bun:test';
import type { RelayHandler } from '../core/interfaces.js';
import { EncryptionMode } from '../core/interfaces.js';
import {
  CTXVM_MESSAGES_KIND,
  GIFT_WRAP_KIND,
} from '../core/constants.js';
import { encryptMessage } from '../core/encryption.js';
import type { NostrEvent } from 'nostr-tools';
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
} from 'nostr-tools/pure';
import { bytesToHex } from 'nostr-tools/utils';
import { NostrServerTransport } from './nostr-server-transport.js';
import { NostrClientTransport } from './nostr-client-transport.js';
import { PrivateKeySigner } from '../signer/private-key-signer.js';
import { buildOversizedTransferFrames } from './oversized-transfer/index.js';
import { buildOpenStreamPingFrame } from './open-stream/frames.js';
import { waitFor } from '../core/utils/test.utils.js';
import { sleep } from '../core/utils/utils.js';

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

function createMessageEvent(params: {
  kind?: number;
  recipient: string;
  signerSk: Uint8Array;
  createdAt?: number;
  content?: string;
  tagSuffix?: string;
}): NostrEvent {
  return finalizeEvent(
    {
      kind: params.kind ?? CTXVM_MESSAGES_KIND,
      created_at: params.createdAt ?? Math.floor(Date.now() / 1000),
      tags: [['p', params.recipient]],
      content:
        params.content ??
        JSON.stringify({
          jsonrpc: '2.0',
          method: 'notifications/test',
          params: params.tagSuffix ? { tag: params.tagSuffix } : undefined,
        }),
    },
    params.signerSk,
  );
}

function createServerTransport(params: {
  sk: Uint8Array;
  encryptionMode?: EncryptionMode;
  allowedPublicKeys?: string[];
  eventFreshness?: { maxAgeSeconds?: number; maxClockSkewSeconds?: number };
}): NostrServerTransport {
  return new NostrServerTransport({
    signer: new PrivateKeySigner(bytesToHex(params.sk)),
    relayHandler: makeNoopRelayHandler(),
    encryptionMode: params.encryptionMode ?? EncryptionMode.DISABLED,
    allowedPublicKeys: params.allowedPublicKeys,
    eventFreshness: params.eventFreshness,
  });
}

function createClientTransport(params: {
  sk: Uint8Array;
  serverPubkey: string;
  encryptionMode?: EncryptionMode;
  eventFreshness?: { maxAgeSeconds?: number; maxClockSkewSeconds?: number };
}): NostrClientTransport {
  return new NostrClientTransport({
    signer: new PrivateKeySigner(bytesToHex(params.sk)),
    relayHandler: makeNoopRelayHandler(),
    serverPubkey: params.serverPubkey,
    encryptionMode: params.encryptionMode ?? EncryptionMode.DISABLED,
    eventFreshness: params.eventFreshness,
  });
}

type DecryptSignerTransport = {
  signer: {
    nip44: {
      encrypt: (pubkey: string, plaintext: string) => Promise<string>;
      decrypt: (pubkey: string, ciphertext: string) => Promise<string>;
    };
  };
};

function installDecrypt(
  transport: DecryptSignerTransport,
  inner: NostrEvent,
): () => number {
  let calls = 0;
  transport.signer.nip44 = {
    encrypt: async () => {
      throw new Error('encrypt not used');
    },
    decrypt: async () => {
      calls += 1;
      return JSON.stringify(inner);
    },
  };
  return () => calls;
}

describe('inbound event kind validation', () => {
  test('server rejects kind-1 plaintext and gift-wrapped inner events', async () => {
    const serverSk = generateSecretKey();
    const serverPubkey = getPublicKey(serverSk);
    const clientSk = generateSecretKey();
    const transport = createServerTransport({
      sk: serverSk,
      encryptionMode: EncryptionMode.OPTIONAL,
    });
    const onmessage = mock(() => {});
    transport.onmessage = onmessage;

    const plainKind1 = createMessageEvent({
      kind: 1,
      recipient: serverPubkey,
      signerSk: clientSk,
      content: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: {},
      }),
    });
    await transport['processIncomingEvent'](plainKind1);

    installDecrypt(
      transport as unknown as DecryptSignerTransport,
      plainKind1,
    );
    const outer = finalizeEvent(
      {
        kind: GIFT_WRAP_KIND,
        created_at: Math.floor(Date.now() / 1000),
        tags: [['p', serverPubkey]],
        content: 'ciphertext',
      },
      generateSecretKey(),
    );
    await transport['processIncomingEvent'](outer);

    expect(onmessage).not.toHaveBeenCalled();
    const state = transport.getInternalStateForTesting();
    expect(state.correlationStore.eventRouteCount).toBe(0);
    expect(
      (transport as unknown as { seenEventIds: { size: number } }).seenEventIds
        .size,
    ).toBe(0);
  });

  test('client rejects kind-1 plaintext and gift-wrapped inner events', async () => {
    const serverSk = generateSecretKey();
    const serverPubkey = getPublicKey(serverSk);
    const clientSk = generateSecretKey();
    const clientPubkey = getPublicKey(clientSk);
    const transport = createClientTransport({
      sk: clientSk,
      serverPubkey,
      encryptionMode: EncryptionMode.OPTIONAL,
    });
    const onmessage = mock(() => {});
    transport.onmessage = onmessage;

    const plainKind1 = createMessageEvent({
      kind: 1,
      recipient: clientPubkey,
      signerSk: serverSk,
    });
    await transport['processIncomingEvent'](plainKind1);

    installDecrypt(
      transport as unknown as DecryptSignerTransport,
      plainKind1,
    );
    const outer = finalizeEvent(
      {
        kind: GIFT_WRAP_KIND,
        created_at: Math.floor(Date.now() / 1000),
        tags: [['p', clientPubkey]],
        content: 'ciphertext',
      },
      generateSecretKey(),
    );
    await transport['processIncomingEvent'](outer);

    expect(onmessage).not.toHaveBeenCalled();
  });
});

describe('client recipient binding', () => {
  test('client drops plaintext, outer wraps, and inner events not addressed to its pubkey', async () => {
    const serverSk = generateSecretKey();
    const serverPubkey = getPublicKey(serverSk);
    const clientSk = generateSecretKey();
    const clientPubkey = getPublicKey(clientSk);
    const otherPubkey = getPublicKey(generateSecretKey());
    const transport = createClientTransport({
      sk: clientSk,
      serverPubkey,
      encryptionMode: EncryptionMode.OPTIONAL,
    });
    const onmessage = mock(() => {});
    transport.onmessage = onmessage;

    const plainOther = createMessageEvent({
      recipient: otherPubkey,
      signerSk: serverSk,
    });
    await transport['processIncomingEvent'](plainOther);

    const innerOther = createMessageEvent({
      recipient: otherPubkey,
      signerSk: serverSk,
    });
    const decryptCalls = installDecrypt(
      transport as unknown as DecryptSignerTransport,
      innerOther,
    );
    const outerToClient = finalizeEvent(
      {
        kind: GIFT_WRAP_KIND,
        created_at: Math.floor(Date.now() / 1000),
        tags: [['p', clientPubkey]],
        content: 'ciphertext',
      },
      generateSecretKey(),
    );
    await transport['processIncomingEvent'](outerToClient);

    const beforeOuterMismatch = decryptCalls();
    const outerOther = finalizeEvent(
      {
        kind: GIFT_WRAP_KIND,
        created_at: Math.floor(Date.now() / 1000),
        tags: [['p', otherPubkey]],
        content: 'ciphertext',
      },
      generateSecretKey(),
    );
    await transport['processIncomingEvent'](outerOther);

    expect(decryptCalls()).toBe(beforeOuterMismatch);
    expect(beforeOuterMismatch).toBe(1);
    expect(onmessage).not.toHaveBeenCalled();
  });
});

describe('inbound event freshness and startup floor', () => {
  test('server rejects stored wraps created before startup beyond clock skew', async () => {
    const serverSk = generateSecretKey();
    const serverPubkey = getPublicKey(serverSk);
    const clientSk = generateSecretKey();
    const now = Math.floor(Date.now() / 1000);

    const storedInner = createMessageEvent({
      recipient: serverPubkey,
      signerSk: clientSk,
      createdAt: now - 400,
    });
    const storedWrap = encryptMessage(
      JSON.stringify(storedInner),
      serverPubkey,
      GIFT_WRAP_KIND,
    );

    const transport = createServerTransport({
      sk: serverSk,
      encryptionMode: EncryptionMode.OPTIONAL,
    });
    const onmessage = mock(() => {});
    transport.onmessage = onmessage;

    await transport['processIncomingEvent'](storedWrap);
    expect(onmessage).not.toHaveBeenCalled();
    expect(
      (transport as unknown as { seenEventIds: { size: number } }).seenEventIds
        .size,
    ).toBe(0);

    const recentEvent = createMessageEvent({
      recipient: serverPubkey,
      signerSk: clientSk,
      createdAt: now - 10,
    });
    await transport['processIncomingEvent'](recentEvent);
    expect(onmessage).toHaveBeenCalledTimes(1);
  });

  test('client rejects stored wraps created before startup beyond clock skew', async () => {
    const serverSk = generateSecretKey();
    const serverPubkey = getPublicKey(serverSk);
    const clientSk = generateSecretKey();
    const clientPubkey = getPublicKey(clientSk);
    const now = Math.floor(Date.now() / 1000);

    const storedInner = createMessageEvent({
      recipient: clientPubkey,
      signerSk: serverSk,
      createdAt: now - 400,
    });
    const storedWrap = encryptMessage(
      JSON.stringify(storedInner),
      clientPubkey,
      GIFT_WRAP_KIND,
    );

    const transport = createClientTransport({
      sk: clientSk,
      serverPubkey,
      encryptionMode: EncryptionMode.OPTIONAL,
    });
    const onmessage = mock(() => {});
    transport.onmessage = onmessage;

    await transport['processIncomingEvent'](storedWrap);
    expect(onmessage).not.toHaveBeenCalled();
    expect(
      (transport as unknown as { seenEventIds: { size: number } }).seenEventIds
        .size,
    ).toBe(0);
  });

  test('accepts events within the default 5-minute clock skew', async () => {
    const serverSk = generateSecretKey();
    const serverPubkey = getPublicKey(serverSk);
    const clientSk = generateSecretKey();
    const clientPubkey = getPublicKey(clientSk);
    const now = Math.floor(Date.now() / 1000);

    const serverTransport = createServerTransport({
      sk: serverSk,
      encryptionMode: EncryptionMode.DISABLED,
    });
    const clientTransport = createClientTransport({
      sk: clientSk,
      serverPubkey,
      encryptionMode: EncryptionMode.DISABLED,
    });
    const serverOnmessage = mock(() => {});
    const clientOnmessage = mock(() => {});
    serverTransport.onmessage = serverOnmessage;
    clientTransport.onmessage = clientOnmessage;

    for (const createdAt of [now - 90, now + 90]) {
      await serverTransport['processIncomingEvent'](
        createMessageEvent({
          recipient: serverPubkey,
          signerSk: clientSk,
          createdAt,
        }),
      );
      await clientTransport['processIncomingEvent'](
        createMessageEvent({
          recipient: clientPubkey,
          signerSk: serverSk,
          createdAt,
        }),
      );
    }

    expect(serverOnmessage).toHaveBeenCalledTimes(2);
    expect(clientOnmessage).toHaveBeenCalledTimes(2);
  });

  test('validates eventFreshness option bounds', () => {
    const serverSk = generateSecretKey();
    expect(() =>
      createServerTransport({
        sk: serverSk,
        eventFreshness: { maxAgeSeconds: -1 },
      }),
    ).toThrow(RangeError);
    expect(() =>
      createServerTransport({
        sk: serverSk,
        eventFreshness: { maxClockSkewSeconds: Number.NaN },
      }),
    ).toThrow(RangeError);
  });
});

describe('shared plaintext and wrapped deduplication', () => {
  test('server drops the same event delivered plaintext then wrapped', async () => {
    const serverSk = generateSecretKey();
    const serverPubkey = getPublicKey(serverSk);
    const clientSk = generateSecretKey();
    const transport = createServerTransport({
      sk: serverSk,
      encryptionMode: EncryptionMode.OPTIONAL,
    });
    const onmessage = mock(() => {});
    transport.onmessage = onmessage;

    const event = createMessageEvent({
      recipient: serverPubkey,
      signerSk: clientSk,
    });
    await transport['processIncomingEvent'](event);
    const wrapped = encryptMessage(
      JSON.stringify(event),
      serverPubkey,
      GIFT_WRAP_KIND,
    );
    await transport['processIncomingEvent'](wrapped);

    expect(onmessage).toHaveBeenCalledTimes(1);
  });

  test('client drops the same event delivered plaintext then wrapped', async () => {
    const serverSk = generateSecretKey();
    const serverPubkey = getPublicKey(serverSk);
    const clientSk = generateSecretKey();
    const clientPubkey = getPublicKey(clientSk);
    const transport = createClientTransport({
      sk: clientSk,
      serverPubkey,
      encryptionMode: EncryptionMode.OPTIONAL,
    });
    const onmessage = mock(() => {});
    transport.onmessage = onmessage;

    const event = createMessageEvent({
      recipient: clientPubkey,
      signerSk: serverSk,
    });
    await transport['processIncomingEvent'](event);
    const wrapped = encryptMessage(
      JSON.stringify(event),
      clientPubkey,
      GIFT_WRAP_KIND,
    );
    await transport['processIncomingEvent'](wrapped);

    expect(onmessage).toHaveBeenCalledTimes(1);
  });
});

describe('dedup cache claim after authorization', () => {
  test('unauthorized senders cannot fill the dedup cache or suppress an authorized replay', async () => {
    const serverSk = generateSecretKey();
    const serverPubkey = getPublicKey(serverSk);
    const allowedSk = generateSecretKey();
    const allowedPubkey = getPublicKey(allowedSk);
    const attackerSk = generateSecretKey();
    const attackerPubkey = getPublicKey(attackerSk);
    const transport = createServerTransport({
      sk: serverSk,
      allowedPublicKeys: [allowedPubkey],
    });
    const onmessage = mock(() => {});
    transport.onmessage = onmessage;
    const seenEventIds = (
      transport as unknown as { seenEventIds: { size: number } }
    ).seenEventIds;

    for (let i = 0; i < 5; i += 1) {
      await transport['processIncomingEvent'](
        createMessageEvent({
          recipient: serverPubkey,
          signerSk: attackerSk,
          tagSuffix: `attacker-${i}`,
        }),
      );
    }
    expect(seenEventIds.size).toBe(0);
    expect(
      transport.getInternalStateForTesting().sessionStore.hasSession(
        attackerPubkey,
      ),
    ).toBe(false);
    expect(onmessage).not.toHaveBeenCalled();

    const allowedEvent = createMessageEvent({
      recipient: serverPubkey,
      signerSk: allowedSk,
    });
    await transport['processIncomingEvent'](allowedEvent);
    expect(seenEventIds.size).toBe(1);
    expect(onmessage).toHaveBeenCalledTimes(1);

    await transport['processIncomingEvent'](allowedEvent);
    expect(onmessage).toHaveBeenCalledTimes(1);
  });
});

describe('transport frame replay suppression', () => {
  test('server drops duplicate CEP-22 frame events and reassembles once', async () => {
    const serverSk = generateSecretKey();
    const serverPubkey = getPublicKey(serverSk);
    const clientSk = generateSecretKey();
    const clientPubkey = getPublicKey(clientSk);
    const transport = createServerTransport({
      sk: serverSk,
      allowedPublicKeys: [clientPubkey],
    });
    const onmessage = mock(() => {});
    transport.onmessage = onmessage;

    const { startFrame, chunkFrames, endFrame } =
      await buildOversizedTransferFrames(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'dummy', arguments: {} },
        }),
        { progressToken: 'replay-token', chunkSizeBytes: 24 },
      );
    const baseCreatedAt = Math.floor(Date.now() / 1000);
    for (const [index, frame] of [
      startFrame,
      ...chunkFrames,
      endFrame,
    ].entries()) {
      const event = finalizeEvent(
        {
          kind: CTXVM_MESSAGES_KIND,
          created_at: baseCreatedAt + index,
          tags: [['p', serverPubkey]],
          content: JSON.stringify({
            jsonrpc: '2.0',
            method: 'notifications/progress',
            params: frame,
          }),
        },
        clientSk,
      );
      await transport['processIncomingEvent'](event);
      await transport['processIncomingEvent'](
        JSON.parse(JSON.stringify(event)) as NostrEvent,
      );
    }

    await waitFor({
      produce: () =>
        onmessage.mock.calls.length === 1 ? true : undefined,
      timeoutMs: 5_000,
    });
    await sleep(0);
    expect(onmessage).toHaveBeenCalledTimes(1);
    expect(
      transport.getInternalStateForTesting().correlationStore.eventRouteCount,
    ).toBe(1);
  });

  test('client drops duplicate CEP-41 open-stream frame events', async () => {
    const serverSk = generateSecretKey();
    const serverPubkey = getPublicKey(serverSk);
    const clientSk = generateSecretKey();
    const clientPubkey = getPublicKey(clientSk);
    const transport = createClientTransport({
      sk: clientSk,
      serverPubkey,
    });
    const onmessage = mock(() => {});
    transport.onmessage = onmessage;

    const frame = buildOpenStreamPingFrame({
      progressToken: 'stream-token',
      progress: 1,
      nonce: '1:1',
    });
    const event = finalizeEvent(
      {
        kind: CTXVM_MESSAGES_KIND,
        created_at: Math.floor(Date.now() / 1000),
        tags: [['p', clientPubkey]],
        content: JSON.stringify({
          jsonrpc: '2.0',
          method: 'notifications/progress',
          params: frame,
        }),
      },
      serverSk,
    );

    await transport['processIncomingEvent'](event);
    await transport['processIncomingEvent'](
      JSON.parse(JSON.stringify(event)) as NostrEvent,
    );

    await sleep(0);
    expect(onmessage).toHaveBeenCalledTimes(1);
  });
});
