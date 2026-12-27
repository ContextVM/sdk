import { describe, expect, test } from 'bun:test';
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
} from 'nostr-tools/pure';
import type { NostrEvent } from 'nostr-tools';
import type { JSONRPCRequest } from '@contextvm/mcp-sdk/types.js';
import type { RelayHandler } from '../core/interfaces.js';
import { EncryptionMode } from '../core/interfaces.js';
import { CTXVM_MESSAGES_KIND } from '../core/index.js';
import { bytesToHex } from 'nostr-tools/utils';
import { PrivateKeySigner } from '../signer/private-key-signer.js';
import { NostrServerTransport } from './nostr-server-transport.js';

const transportKey = generateSecretKey();

function carrierEvent(serverPubkey: string, nonce: number): NostrEvent {
  return finalizeEvent(
    {
      kind: CTXVM_MESSAGES_KIND,
      created_at: Math.floor(Date.now() / 1000),
      content: '',
      tags: [
        ['p', serverPubkey],
        ['d', `replay-test-${nonce}`],
      ],
    },
    transportKey,
  );
}

async function waitForCount(
  items: unknown[],
  count: number,
  timeoutMs = 1_000,
): Promise<void> {
  const start = Date.now();
  while (items.length < count && Date.now() - start < timeoutMs) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe.serial('CEP-75 -32044 replay handling', () => {
  test('replaying a rejected Nostr event neither re-replies nor drains the reply budget', async () => {
    const published: NostrEvent[] = [];
    const relayHandler = {
      async connect() {},
      async disconnect() {},
      async publish(event: NostrEvent) {
        published.push(event);
      },
      async subscribe() {
        return () => {};
      },
    } as unknown as RelayHandler;

    const serverKey = generateSecretKey();
    const serverPubkey = getPublicKey(serverKey);
    const transport = new NostrServerTransport({
      signer: new PrivateKeySigner(bytesToHex(serverKey)),
      relayHandler,
      encryptionMode: EncryptionMode.DISABLED,
      authorization: {
        mode: 'required',
        rejectionReplyLimit: { perKeyPerMinute: 10, totalPerMinute: 600 },
      },
    });

    const coordinator = transport.getInternalStateForTesting()
      .inboundCoordinator;
    const request: JSONRPCRequest = {
      jsonrpc: '2.0',
      id: 42,
      method: 'tools/list',
    };

    // Original unbound request: exactly one -32044 reply.
    const original = carrierEvent(serverPubkey, 0);
    await coordinator.authorizeAndProcessEvent(original, false, request);
    await waitForCount(published, 1);
    expect(published).toHaveLength(1);

    // Relay replays of the same event must not trigger extra replies.
    for (let i = 0; i < 5; i++) {
      await coordinator.authorizeAndProcessEvent(original, false, request);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(published).toHaveLength(1);

    // Replays must not have consumed the remaining per-key reply budget (10/min):
    // all 9 further distinct unbound requests still receive a reply.
    for (let i = 1; i <= 9; i++) {
      const fresh = carrierEvent(serverPubkey, i);
      await coordinator.authorizeAndProcessEvent(fresh, false, {
        ...request,
        id: 42 + i,
      });
    }
    await waitForCount(published, 10);

    expect(published).toHaveLength(10);
    for (const event of published) {
      const body = JSON.parse(event.content) as {
        error?: { code?: number; message?: string };
      };
      expect(body.error?.code).toBe(-32044);
      expect(body.error?.message).toBe('Authorization Required');
    }
  });
});
