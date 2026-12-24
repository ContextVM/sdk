import { expect, test } from 'bun:test';
import { Client } from '@contextvm/mcp-sdk/client';
import { InMemoryTransport } from '@contextvm/mcp-sdk/inMemory';
import { McpServer } from '@contextvm/mcp-sdk/server/mcp';
import type { Transport } from '@contextvm/mcp-sdk/shared/transport';
import { generateSecretKey } from 'nostr-tools';
import { bytesToHex } from 'nostr-tools/utils';
import { MockRelayHub } from '../__mocks__/mock-relay-handler.js';
import { PrivateKeySigner } from '../signer/private-key-signer.js';
import { NostrClientTransport } from '../transport/nostr-client-transport.js';
import { NostrMCPGateway } from './index.js';

function createTransport(close: () => Promise<void>): Transport {
  return {
    start: async () => {},
    send: async () => {},
    close,
  };
}

test.each([
  { relayFails: false, backendFails: false },
  { relayFails: true, backendFails: false },
  { relayFails: false, backendFails: true },
  { relayFails: true, backendFails: true },
])(
  'closes shared and announcement transports (relay fails: $relayFails, backend fails: $backendFails)',
  async ({ relayFails, backendFails }) => {
    const relayHandler = new MockRelayHub().createRelayHandler();
    const disconnect = relayHandler.disconnect.bind(relayHandler);
    const relayError = new Error('Relay disconnect failed');
    const backendError = new Error('Backend close failed');
    const closeOrder: string[] = [];

    relayHandler.disconnect = async () => {
      closeOrder.push('relay');
      await disconnect();
      if (relayFails) {
        throw relayError;
      }
    };

    const gateway = new NostrMCPGateway({
      mcpClientTransport: createTransport(async () => {
        closeOrder.push('backend');
        if (backendFails) {
          throw backendError;
        }
      }),
      announcementMcpTransport: createTransport(async () => {
        closeOrder.push('announcement');
      }),
      nostrTransportOptions: {
        signer: new PrivateKeySigner(bytesToHex(generateSecretKey())),
        relayHandler,
        isAnnouncedServer: false,
        publishRelayList: false,
      },
    });

    await gateway.start();
    expect(gateway.isActive()).toBe(true);

    const expectedError = relayFails
      ? relayError
      : backendFails
        ? backendError
        : undefined;
    if (expectedError) {
      await expect(gateway.stop()).rejects.toBe(expectedError);
    } else {
      await gateway.stop();
    }

    expect(closeOrder).toEqual(['relay', 'backend', 'announcement']);
    expect(gateway.isActive()).toBe(false);
  },
);

test('terminates per-client sessions and closes their transports after relay disconnect fails', async () => {
  const relayHub = new MockRelayHub();
  const relayHandler = relayHub.createRelayHandler();
  const disconnect = relayHandler.disconnect.bind(relayHandler);
  const disconnectError = new Error('Relay disconnect failed');
  const signer = new PrivateKeySigner(bytesToHex(generateSecretKey()));
  const [serverTransport, clientTransport] =
    InMemoryTransport.createLinkedPair();
  const mcpServer = new McpServer({
    name: 'shutdown-server',
    version: '1.0.0',
  });
  const client = new Client({ name: 'shutdown-client', version: '1.0.0' });
  const closeOrder: string[] = [];

  relayHandler.disconnect = async () => {
    closeOrder.push('relay');
    await disconnect();
    throw disconnectError;
  };

  const perClientTransport: Transport & {
    terminateSession: () => Promise<void>;
  } = {
    start: () => clientTransport.start(),
    send: (message) => clientTransport.send(message),
    close: async () => {
      closeOrder.push('backend');
      await clientTransport.close();
    },
    terminateSession: async () => {
      closeOrder.push('terminate');
    },
  };
  clientTransport.onmessage = (message) =>
    perClientTransport.onmessage?.(message);

  const gateway = new NostrMCPGateway({
    createMcpClientTransport: () => perClientTransport,
    announcementMcpTransport: createTransport(async () => {
      closeOrder.push('announcement');
    }),
    nostrTransportOptions: {
      signer,
      relayHandler,
      isAnnouncedServer: false,
      publishRelayList: false,
    },
  });

  try {
    await mcpServer.connect(serverTransport);
    await gateway.start();
    await client.connect(
      new NostrClientTransport({
        signer: new PrivateKeySigner(bytesToHex(generateSecretKey())),
        relayHandler: relayHub.createRelayHandler(),
        serverPubkey: await signer.getPublicKey(),
      }),
    );

    await expect(gateway.stop()).rejects.toBe(disconnectError);

    expect(closeOrder).toEqual([
      'relay',
      'terminate',
      'backend',
      'announcement',
    ]);
    expect(gateway.isActive()).toBe(false);
  } finally {
    await client.close();
    await mcpServer.close();
    relayHub.clear();
  }
});
