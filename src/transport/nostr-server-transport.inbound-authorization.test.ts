import { describe, expect, test, mock, spyOn } from 'bun:test';
import type { RelayHandler } from '../core/interfaces.js';
import { EncryptionMode } from '../core/interfaces.js';
import { CTXVM_MESSAGES_KIND, GIFT_WRAP_KIND } from '../core/constants.js';
import { encryptMessage } from '../core/encryption.js';
import type { NostrEvent } from 'nostr-tools';
import type { JSONRPCMessage } from '@contextvm/mcp-sdk/types.js';
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
} from 'nostr-tools/pure';
import { NostrServerTransport } from './nostr-server-transport.js';
import { PrivateKeySigner } from '../signer/private-key-signer.js';
import { buildOversizedTransferFrames } from './oversized-transfer/index.js';
import { waitFor } from '../core/utils/test.utils.js';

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

function makeTransport(options: {
  sk: Uint8Array;
  encryptionMode?: EncryptionMode;
  allowedPublicKeys?: string[];
  excludedCapabilities?: Array<{ method: string; name?: string }>;
  isCapabilityExcluded?: (exclusion: {
    method: string;
    name?: string;
  }) => boolean | Promise<boolean>;
  openStream?: { enabled?: boolean };
  relayHandler?: RelayHandler;
}): NostrServerTransport {
  return new NostrServerTransport({
    signer: new PrivateKeySigner(Buffer.from(options.sk).toString('hex')),
    relayHandler: options.relayHandler ?? makeNoopRelayHandler(),
    encryptionMode: options.encryptionMode ?? EncryptionMode.DISABLED,
    allowedPublicKeys: options.allowedPublicKeys,
    excludedCapabilities: options.excludedCapabilities,
    isCapabilityExcluded: options.isCapabilityExcluded,
    openStream: options.openStream,
  });
}

function signProgressNotification(params: {
  clientSk: Uint8Array;
  serverPubkey: string;
  params: Record<string, unknown>;
  createdAt?: number;
}): NostrEvent {
  return finalizeEvent(
    {
      kind: CTXVM_MESSAGES_KIND,
      created_at: params.createdAt ?? Math.floor(Date.now() / 1000),
      tags: [['p', params.serverPubkey]],
      content: JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/progress',
        params: params.params,
      }),
    },
    params.clientSk,
  );
}

async function deliverOversizedToolsCall(params: {
  transport: NostrServerTransport;
  clientSk: Uint8Array;
  serverPubkey: string;
  progressToken: string;
}): Promise<void> {
  const { startFrame, chunkFrames, endFrame } =
    await buildOversizedTransferFrames(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'dummy', arguments: {} },
      }),
      {
        progressToken: params.progressToken,
        chunkSizeBytes: 24,
      },
    );
  const frames = [startFrame, ...chunkFrames, endFrame];
  const baseCreatedAt = Math.floor(Date.now() / 1000);
  for (const [index, frame] of frames.entries()) {
    await params.transport['processIncomingEvent'](
      signProgressNotification({
        clientSk: params.clientSk,
        serverPubkey: params.serverPubkey,
        params: frame,
        createdAt: baseCreatedAt + index,
      }),
    );
  }
}

describe('server transport inbound authorization', () => {
  test('rejects CEP-22 request frames from an unlisted key when notifications/progress is statically excluded', async () => {
    const serverSk = generateSecretKey();
    const serverPubkey = getPublicKey(serverSk);
    const allowedSk = generateSecretKey();
    const allowedPubkey = getPublicKey(allowedSk);
    const attackerSk = generateSecretKey();
    const attackerPubkey = getPublicKey(attackerSk);
    const transport = makeTransport({
      sk: serverSk,
      allowedPublicKeys: [allowedPubkey],
      excludedCapabilities: [{ method: 'notifications/progress' }],
    });
    const onmessage = mock(() => {});
    transport.onmessage = onmessage;

    await deliverOversizedToolsCall({
      transport,
      clientSk: attackerSk,
      serverPubkey,
      progressToken: 'static-bypass-token',
    });

    expect(onmessage).not.toHaveBeenCalled();
    const state = transport.getInternalStateForTesting();
    expect(state.sessionStore.hasSession(attackerPubkey)).toBe(false);
    expect(state.correlationStore.eventRouteCount).toBe(0);
  });

  test('rejects CEP-22 request frames from an unlisted key when notifications/progress is dynamically excluded', async () => {
    const serverSk = generateSecretKey();
    const serverPubkey = getPublicKey(serverSk);
    const allowedSk = generateSecretKey();
    const allowedPubkey = getPublicKey(allowedSk);
    const attackerSk = generateSecretKey();
    const attackerPubkey = getPublicKey(attackerSk);
    const transport = makeTransport({
      sk: serverSk,
      allowedPublicKeys: [allowedPubkey],
      isCapabilityExcluded: async (exclusion) =>
        exclusion.method === 'notifications/progress',
    });
    const onmessage = mock(() => {});
    transport.onmessage = onmessage;

    await deliverOversizedToolsCall({
      transport,
      clientSk: attackerSk,
      serverPubkey,
      progressToken: 'dynamic-bypass-token',
    });

    expect(onmessage).not.toHaveBeenCalled();
    const state = transport.getInternalStateForTesting();
    expect(state.sessionStore.hasSession(attackerPubkey)).toBe(false);
    expect(state.correlationStore.eventRouteCount).toBe(0);
  });

  test('rejects open-stream start frames from an unlisted key when notifications/progress is statically excluded', async () => {
    const serverSk = generateSecretKey();
    const serverPubkey = getPublicKey(serverSk);
    const allowedPubkey = getPublicKey(generateSecretKey());
    const attackerSk = generateSecretKey();
    const attackerPubkey = getPublicKey(attackerSk);
    const transport = makeTransport({
      sk: serverSk,
      allowedPublicKeys: [allowedPubkey],
      excludedCapabilities: [{ method: 'notifications/progress' }],
    });
    const onmessage = mock(() => {});
    transport.onmessage = onmessage;

    await transport['processIncomingEvent'](
      signProgressNotification({
        clientSk: attackerSk,
        serverPubkey,
        params: {
          progressToken: 'open-stream-bypass-token',
          progress: 0,
          cvm: { type: 'open-stream', frameType: 'start' },
        },
      }),
    );

    expect(onmessage).not.toHaveBeenCalled();
    const state = transport.getInternalStateForTesting();
    expect(state.sessionStore.hasSession(attackerPubkey)).toBe(false);
    expect(state.openStreamReceiver.size).toBe(0);
  });

  test('allows ordinary progress notifications from unlisted keys when notifications/progress is excluded', async () => {
    const serverSk = generateSecretKey();
    const serverPubkey = getPublicKey(serverSk);
    const allowedPubkey = getPublicKey(generateSecretKey());
    const clientSk = generateSecretKey();
    const clientPubkey = getPublicKey(clientSk);
    const transport = makeTransport({
      sk: serverSk,
      allowedPublicKeys: [allowedPubkey],
      excludedCapabilities: [{ method: 'notifications/progress' }],
    });
    const onmessage = mock(() => {});
    transport.onmessage = onmessage;

    await transport['processIncomingEvent'](
      signProgressNotification({
        clientSk,
        serverPubkey,
        params: { progressToken: 'ordinary-progress-token', progress: 1 },
      }),
    );

    expect(onmessage).toHaveBeenCalledTimes(1);
    expect(
      transport
        .getInternalStateForTesting()
        .sessionStore.hasSession(clientPubkey),
    ).toBe(true);
  });

  test('re-authorizes reassembled CEP-22 messages before route registration and dispatch', async () => {
    const serverSk = generateSecretKey();
    const serverPubkey = getPublicKey(serverSk);
    const allowedSk = generateSecretKey();
    const allowedPubkey = getPublicKey(allowedSk);
    const attackerSk = generateSecretKey();
    const attackerPubkey = getPublicKey(attackerSk);
    const transport = makeTransport({
      sk: serverSk,
      allowedPublicKeys: [allowedPubkey],
      excludedCapabilities: [{ method: 'notifications/progress' }],
    });
    const onmessage = mock(() => {});
    transport.onmessage = onmessage;

    // Simulate a future bypass of the outer frame gate so the reassembled
    // synthetic message must still be denied by its own authorization check.
    const policy = transport['authorizationPolicy'];
    const originalAuthorize = policy.authorize.bind(policy);
    const authorizedMethods: string[] = [];
    policy.authorize = async (pubkey, message) => {
      if ('method' in message) {
        authorizedMethods.push(message.method);
        if (message.method === 'notifications/progress') {
          return { allowed: true };
        }
      }
      return originalAuthorize(pubkey, message);
    };

    const subscriptions = transport['subscriptionStore'];
    const originalRemoveForClient =
      subscriptions.removeForClient.bind(subscriptions);
    let deniedPubkey: string | undefined;
    subscriptions.removeForClient = (pubkey) => {
      originalRemoveForClient(pubkey);
      deniedPubkey = pubkey;
    };

    await deliverOversizedToolsCall({
      transport,
      clientSk: attackerSk,
      serverPubkey,
      progressToken: 'reauth-bypass-token',
    });
    await waitFor({
      produce: () => deniedPubkey ?? undefined,
    });

    expect(authorizedMethods).toContain('tools/call');
    expect(deniedPubkey).toBe(attackerPubkey);
    expect(onmessage).not.toHaveBeenCalled();
    expect(
      transport.getInternalStateForTesting().correlationStore.eventRouteCount,
    ).toBe(0);
  });
});

describe('server transport open-stream control-frame authorization', () => {
  function openStreamFrame(frameType: string): JSONRPCMessage {
    return {
      jsonrpc: '2.0',
      method: 'notifications/progress',
      params: {
        progressToken: 'public-token',
        progress: 1,
        cvm: {
          type: 'open-stream',
          frameType,
          nonce: 'nonce-1',
          reason: 'done',
        },
      },
    } as JSONRPCMessage;
  }

  async function createPublicStreamOwner(options?: {
    relayHandler?: RelayHandler;
  }): Promise<{
    transport: NostrServerTransport;
    clientSk: Uint8Array;
    clientPubkey: string;
    serverPubkey: string;
  }> {
    const serverSk = generateSecretKey();
    const serverPubkey = getPublicKey(serverSk);
    const allowedPubkey = getPublicKey(generateSecretKey());
    const clientSk = generateSecretKey();
    const clientPubkey = getPublicKey(clientSk);
    const transport = makeTransport({
      sk: serverSk,
      relayHandler: options?.relayHandler,
      allowedPublicKeys: [allowedPubkey],
      excludedCapabilities: [
        { method: 'tools/call', name: 'public' },
        { method: 'notifications/progress' },
      ],
      openStream: { enabled: true },
    });
    transport.onmessage = mock(() => {});

    const requestEvent = finalizeEvent(
      {
        kind: CTXVM_MESSAGES_KIND,
        created_at: Math.floor(Date.now() / 1000),
        tags: [['p', serverPubkey]],
        content: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'public',
            arguments: {},
            _meta: { progressToken: 'public-token' },
          },
        }),
      },
      clientSk,
    );
    await transport['processIncomingEvent'](requestEvent);

    return { transport, clientSk, clientPubkey, serverPubkey };
  }

  test('allows ping, pong, and abort from an unlisted existing stream owner', async () => {
    const { transport, clientPubkey } = await createPublicStreamOwner();
    const policy = transport['authorizationPolicy'];

    for (const frameType of ['ping', 'pong', 'abort']) {
      expect(
        await policy.authorize(clientPubkey, openStreamFrame(frameType)),
      ).toEqual({ allowed: true });
    }

    // A new transfer from the same unlisted sender is still denied.
    expect(
      await policy.authorize(clientPubkey, openStreamFrame('start')),
    ).toEqual({ allowed: false, shouldReplyUnauthorized: false });

    // A different sender cannot use the existing stream's token.
    expect(
      await policy.authorize(
        getPublicKey(generateSecretKey()),
        openStreamFrame('pong'),
      ),
    ).toEqual({ allowed: false, shouldReplyUnauthorized: false });
  });

  test('delivers unlisted owner ping and pong control frames to the public stream writer', async () => {
    const published: NostrEvent[] = [];
    const relayHandler = {
      ...makeNoopRelayHandler(),
      async publish(event: NostrEvent): Promise<void> {
        published.push(event);
      },
    } as RelayHandler;
    const { transport, clientSk, serverPubkey } =
      await createPublicStreamOwner({ relayHandler });

    await transport['processIncomingEvent'](
      signProgressNotification({
        clientSk,
        serverPubkey,
        params: {
          progressToken: 'public-token',
          progress: 2,
          cvm: {
            type: 'open-stream',
            frameType: 'ping',
            nonce: 'owner-ping',
          },
        },
      }),
    );

    let pongFrame: { frameType?: string; nonce?: string } | undefined;
    await waitFor({
      produce: () => {
        for (const event of published) {
          try {
            const message = JSON.parse(event.content) as {
              params?: { cvm?: { frameType?: string; nonce?: string } };
            };
            if (message.params?.cvm?.frameType === 'pong') {
              pongFrame = message.params.cvm;
              return pongFrame;
            }
          } catch {
            // Ignore unrelated non-JSON payloads.
          }
        }
        return undefined;
      },
    });

    expect(pongFrame).toMatchObject({
      frameType: 'pong',
      nonce: 'owner-ping',
    });

    const writer = [
      ...transport.getInternalStateForTesting().openStreamWriters.values(),
    ][0];
    expect(writer).toBeDefined();
    const ackProbe = spyOn(writer!, 'ackProbe');

    await transport['processIncomingEvent'](
      signProgressNotification({
        clientSk,
        serverPubkey,
        params: {
          progressToken: 'public-token',
          progress: 3,
          cvm: {
            type: 'open-stream',
            frameType: 'pong',
            nonce: 'probe-ack',
          },
        },
      }),
    );

    expect(ackProbe).toHaveBeenCalledWith('probe-ack');
    ackProbe.mockRestore();
  });
});

describe('server transport recipient binding', () => {
  function createPlainRequest(params: {
    clientSk: Uint8Array;
    tags: string[][];
    createdAt?: number;
  }): NostrEvent {
    return finalizeEvent(
      {
        kind: CTXVM_MESSAGES_KIND,
        created_at: params.createdAt ?? Math.floor(Date.now() / 1000),
        tags: params.tags,
        content: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/list',
          params: {},
        }),
      },
      params.clientSk,
    );
  }

  test('drops plaintext events not addressed to this server before session or dispatch', async () => {
    const serverSk = generateSecretKey();
    const otherServerPubkey = getPublicKey(generateSecretKey());
    const clientSk = generateSecretKey();
    const clientPubkey = getPublicKey(clientSk);

    for (const tags of [[['p', otherServerPubkey]], []]) {
      const transport = makeTransport({
        sk: serverSk,
        allowedPublicKeys: [clientPubkey],
      });
      const onmessage = mock(() => {});
      transport.onmessage = onmessage;

      await transport['processIncomingEvent'](
        createPlainRequest({ clientSk, tags }),
      );

      expect(onmessage).not.toHaveBeenCalled();
      const state = transport.getInternalStateForTesting();
      expect(state.sessionStore.hasSession(clientPubkey)).toBe(false);
      expect(state.correlationStore.eventRouteCount).toBe(0);
    }
  });

  test('accepts plaintext events when any p tag matches this server', async () => {
    const serverSk = generateSecretKey();
    const serverPubkey = getPublicKey(serverSk);
    const otherPubkey = getPublicKey(generateSecretKey());
    const clientSk = generateSecretKey();
    const clientPubkey = getPublicKey(clientSk);
    const transport = makeTransport({
      sk: serverSk,
      allowedPublicKeys: [clientPubkey],
    });
    const onmessage = mock(() => {});
    transport.onmessage = onmessage;

    await transport['processIncomingEvent'](
      createPlainRequest({
        clientSk,
        tags: [
          ['p', otherPubkey],
          ['p', serverPubkey],
        ],
      }),
    );

    expect(onmessage).toHaveBeenCalledTimes(1);
  });

  test('drops a gift-wrapped request whose inner event is addressed to another server', async () => {
    const serverSk = generateSecretKey();
    const serverPubkey = getPublicKey(serverSk);
    const otherServerPubkey = getPublicKey(generateSecretKey());
    const clientSk = generateSecretKey();
    const clientPubkey = getPublicKey(clientSk);
    const inner = createPlainRequest({
      clientSk,
      tags: [['p', otherServerPubkey]],
    });
    const outer = encryptMessage(
      JSON.stringify(inner),
      serverPubkey,
      GIFT_WRAP_KIND,
    );
    const transport = makeTransport({
      sk: serverSk,
      encryptionMode: EncryptionMode.REQUIRED,
      allowedPublicKeys: [clientPubkey],
    });
    const onmessage = mock(() => {});
    transport.onmessage = onmessage;

    await transport['processIncomingEvent'](outer);

    expect(onmessage).not.toHaveBeenCalled();
    const state = transport.getInternalStateForTesting();
    expect(state.sessionStore.hasSession(clientPubkey)).toBe(false);
    expect(state.correlationStore.eventRouteCount).toBe(0);
  });

  test('drops gift wraps whose outer p tag does not match this server before decryption', async () => {
    const serverSk = generateSecretKey();
    const serverPubkey = getPublicKey(serverSk);
    const otherServerPubkey = getPublicKey(generateSecretKey());
    const clientSk = generateSecretKey();
    const clientPubkey = getPublicKey(clientSk);
    const inner = createPlainRequest({
      clientSk,
      tags: [['p', serverPubkey]],
    });
    const outer = finalizeEvent(
      {
        kind: GIFT_WRAP_KIND,
        created_at: Math.floor(Date.now() / 1000),
        tags: [['p', otherServerPubkey]],
        content: 'ciphertext',
      },
      generateSecretKey(),
    );
    const transport = makeTransport({
      sk: serverSk,
      encryptionMode: EncryptionMode.REQUIRED,
      allowedPublicKeys: [clientPubkey],
    });
    const onmessage = mock(() => {});
    transport.onmessage = onmessage;
    let decryptCalls = 0;
    transport['signer'].nip44 = {
      encrypt: async () => {
        throw new Error('encrypt not used');
      },
      decrypt: async () => {
        decryptCalls += 1;
        return JSON.stringify(inner);
      },
    };

    await transport['processIncomingEvent'](outer);

    expect(decryptCalls).toBe(0);
    expect(onmessage).not.toHaveBeenCalled();
    expect(
      transport
        .getInternalStateForTesting()
        .sessionStore.hasSession(clientPubkey),
    ).toBe(false);
  });
});
