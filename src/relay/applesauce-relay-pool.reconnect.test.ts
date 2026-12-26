import { describe, expect, test } from 'bun:test';
import { bytesToHex } from 'nostr-tools/utils';
import { sleep } from 'bun';
import { generateSecretKey, getPublicKey, type NostrEvent } from 'nostr-tools';
import { PrivateKeySigner } from '../signer/private-key-signer.js';
import { ApplesauceRelayPool } from './applesauce-relay-pool.js';
import { spawnMockRelayWithEnv } from '../__mocks__/test-relay-helpers.js';

type CloseHandler = ((this: WebSocket, event: CloseEvent) => unknown) | null;

/**
 * A WebSocket that reports a lost connection the way Node's does, which Bun's
 * does not: an abnormal drop raises `error` before `close`, and a close the
 * relay asked for arrives as a clean one (Bun reads both as an abnormal
 * `close` with no `error`, which is the one path the pool already survived).
 */
function nodeLikeWebSocket(drop: 'abnormal' | 'clean'): typeof WebSocket {
  return class NodeLikeWebSocket extends WebSocket {
    private closeHandler: CloseHandler = null;

    override get onclose(): CloseHandler {
      return this.closeHandler;
    }

    override set onclose(handler: CloseHandler) {
      this.closeHandler = handler;
      super.onclose =
        handler &&
        ((event: CloseEvent): void => {
          // A close this side asked for is reported as it is.
          if (event.code === 1000 && event.wasClean) {
            handler.call(this, event);
          } else if (drop === 'clean') {
            handler.call(
              this,
              new CloseEvent('close', {
                code: 1001,
                reason: 'going away',
                wasClean: true,
              }),
            );
          } else {
            this.onerror?.call(this, new Event('error'));
            handler.call(this, event);
          }
        });
    }
  };
}

/** Polls until the condition holds or the deadline passes. */
async function waitFor(
  condition: () => boolean,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition() && Date.now() < deadline) {
    await sleep(10);
  }
}

/**
 * Subscribes a pool whose sockets behave like Node's, has the relay drop its
 * connections, then publishes an event from elsewhere: a pool that recovered
 * hears it.
 */
async function hearsAfterTheRelayDrops(
  drop: 'abnormal' | 'clean',
): Promise<{ heard: string[]; resubscribed: boolean }> {
  const relay = await spawnMockRelayWithEnv({ DISABLE_MOCK_RESPONSES: 'true' });
  // A second relay that stays up: with one relay still connected nothing but
  // the lost relay's own recovery can bring its subscription back.
  const steady = await spawnMockRelayWithEnv({
    DISABLE_MOCK_RESPONSES: 'true',
  });
  const privateKey = generateSecretKey();
  const signer = new PrivateKeySigner(bytesToHex(privateKey));
  const pubkey = getPublicKey(privateKey);
  const tag = `reconnect-${drop}-${Date.now()}`;
  const sign = (content: string): Promise<NostrEvent> =>
    signer.signEvent({
      kind: 1,
      pubkey,
      created_at: Math.floor(Date.now() / 1000),
      tags: [['t', tag]],
      content,
    });

  // Fast reconnect backoff; liveness pings disabled, so no rebuild can
  // paper over a subscription that never came back.
  const pool = new ApplesauceRelayPool([relay.relayUrl, steady.relayUrl], {
    reconnectBaseDelayMs: 100,
    reconnectMaxDelayMs: 300,
    pingFrequencyMs: 300_000,
    relayOptions: { WebSocket: nodeLikeWebSocket(drop) },
  });
  const sender = new ApplesauceRelayPool([relay.relayUrl]);

  try {
    await pool.connect();
    await sender.connect();

    const heard: string[] = [];
    let eoseCount = 0;
    await pool.subscribe(
      [{ kinds: [1], '#t': [tag] }],
      (event) => {
        heard.push(event.content);
      },
      () => {
        eoseCount += 1;
      },
    );
    // One EOSE from each relay.
    await waitFor(() => eoseCount >= 2, 5_000);

    // The relay stays up: whoever dials again is taken at once, which is
    // when a CLOSE sent late can land on the new socket.
    relay.relay.dropConnections();

    // The relay answers the REQ sent again with an EOSE.
    await waitFor(() => eoseCount >= 3, 5_000);
    const resubscribed = eoseCount >= 3;
    // Long enough for a stray CLOSE behind that REQ to have landed.
    await sleep(200);

    await sender.publish(await sign('after'));
    await waitFor(() => heard.includes('after'), 3_000);

    return { heard, resubscribed };
  } finally {
    await pool.disconnect();
    await sender.disconnect();
    relay.stop();
    steady.stop();
  }
}

describe('ApplesauceRelayPool reconnect where sockets behave like Node', () => {
  test.serial(
    'an abnormal drop that raises error before close leaves the new subscription open',
    async () => {
      const { heard, resubscribed } = await hearsAfterTheRelayDrops('abnormal');

      expect(resubscribed).toBe(true);
      expect(heard).toContain('after');
    },
    20_000,
  );

  test.serial(
    'a relay that closes the connection cleanly is subscribed to again',
    async () => {
      const { heard, resubscribed } = await hearsAfterTheRelayDrops('clean');

      expect(resubscribed).toBe(true);
      expect(heard).toContain('after');
    },
    20_000,
  );
});
