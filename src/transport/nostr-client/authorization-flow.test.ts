import { describe, expect, test } from 'bun:test';
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  type EventTemplate,
  type NostrEvent,
} from 'nostr-tools';
import type { JSONRPCMessage } from '@contextvm/mcp-sdk/types.js';
import { EncryptionMode, type NostrSigner } from '../../core/interfaces.js';
import { createLogger } from '../../core/utils/logger.js';
import { ClientAuthorizationFlow } from './authorization-flow.js';
import type { OutboundSendOptions } from './outbound-sender.js';

const identityKey = generateSecretKey();
const serverPubkey = getPublicKey(generateSecretKey());
const transportPubkey = getPublicKey(generateSecretKey());

class TestSigner implements NostrSigner {
  public calls = 0;
  async getPublicKey(): Promise<string> {
    return getPublicKey(identityKey);
  }
  async signEvent(event: EventTemplate): Promise<NostrEvent> {
    this.calls += 1;
    return finalizeEvent(event, identityKey);
  }
}

function createFlow(
  respond: (id: string | number) => JSONRPCMessage,
  presentTimeoutMs = 1_000,
) {
  const signer = new TestSigner();
  const removed: string[] = [];
  const flow = new ClientAuthorizationFlow({
    options: { signer },
    serverPubkey,
    encryptionMode: EncryptionMode.OPTIONAL,
    correlationStore: {
      removePendingRequest: (eventId: string) => {
        removed.push(eventId);
        return true;
      },
    } as never,
    sendRequest: async (message, options?: OutboundSendOptions) => {
      const id = (message as { id: string | number }).id;
      setTimeout(() => options?.internalResponseHandler?.(respond(id)), 1);
      return `evt-${id}`;
    },
    deliverMessage: () => {},
    getTransportPubkey: async () => transportPubkey,
    getServerName: () => undefined,
    getServerMaxLifetime: () => undefined,
    logger: createLogger('test', { level: 'silent' }),
    presentTimeoutMs,
  });
  return { flow, signer };
}

describe('ClientAuthorizationFlow presentation confirmation', () => {
  test('a non--32044 error response (e.g. -32601 on ping) confirms the binding', async () => {
    const { flow } = createFlow((id) => ({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: 'Method not found' },
    }));
    expect(await flow.manager.ensureAuthorized()).toBe(true);
    expect(flow.manager.hasAuthorization()).toBe(true);
  });

  test('a -32044 on ping fails and does not immediately prompt again', async () => {
    const { flow, signer } = createFlow((id) => ({
      jsonrpc: '2.0',
      id,
      error: { code: -32044, message: 'Authorization Required', data: { reason: 'invalid' } },
    }));
    expect(await flow.manager.ensureAuthorized()).toBe(false);
    expect(flow.manager.hasAuthorization()).toBe(false);
    expect(await flow.manager.ensureAuthorized()).toBe(false);
    expect(signer.calls).toBe(1);
  });

  test('a presentation timeout fails and does not immediately prompt again', async () => {
    const signer = new TestSigner();
    const flow = new ClientAuthorizationFlow({
      options: { signer },
      serverPubkey,
      encryptionMode: EncryptionMode.OPTIONAL,
      correlationStore: { removePendingRequest: () => true } as never,
      sendRequest: async () => new Promise<string>(() => {}),
      deliverMessage: () => {},
      getTransportPubkey: async () => transportPubkey,
      getServerName: () => undefined,
      getServerMaxLifetime: () => undefined,
      logger: createLogger('test', { level: 'silent' }),
      presentTimeoutMs: 5,
    });
    expect(await flow.manager.ensureAuthorized()).toBe(false);
    expect(await flow.manager.ensureAuthorized()).toBe(false);
    expect(signer.calls).toBe(1);
  });
});
