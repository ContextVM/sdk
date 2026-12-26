import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { bytesToHex } from 'nostr-tools/utils';
import { sleep } from 'bun';
import { merge, Subject } from 'rxjs';
import {
  generateSecretKey,
  getPublicKey,
  type Filter,
  type NostrEvent,
  type UnsignedEvent,
} from 'nostr-tools';
import { PrivateKeySigner } from '../signer/private-key-signer.js';
import {
  ApplesauceRelayPool,
  PING_FILTER,
  RESUBSCRIBE_SINCE_GUARD_SECONDS,
} from './applesauce-relay-pool.js';
import { Relay } from 'applesauce-relay';
import { DEFAULT_TIMEOUT_MS } from '../core/constants.js';
import {
  spawnMockRelayOnPort,
  spawnMockRelayWithEnv,
} from '../__mocks__/test-relay-helpers.js';

/** Type for accessing private members in tests (Omit drops the private members). */
type TestableApplesauceRelayPool = Omit<ApplesauceRelayPool, never> & {
  createRelay: (url: string) => Relay;
  rebuild: (reason: string) => void;
  subscriptions: Map<
    string,
    {
      id: string;
      filters: Filter[];
      onEvent: (event: NostrEvent) => void;
      onEose?: () => void;
      unsubscribe?: () => void;
    }
  >;
  rebuildInFlight?: Promise<void>;
};

/** Test timing constants */
const TIMING = {
  RELAY_STARTUP: 100,
  SHORT_WAIT: 500,
  SUBSCRIPTION_TIMEOUT: 5000,
  REBUILD_WAIT: 3000,
} as const;

/** Creates a test signer with generated key pair */
function createTestSigner(): {
  publicKeyHex: string;
  signer: PrivateKeySigner;
} {
  const privateKey = generateSecretKey();
  const privateKeyHex = bytesToHex(privateKey);
  const publicKeyHex = getPublicKey(privateKey);
  const signer = new PrivateKeySigner(privateKeyHex);
  return { publicKeyHex, signer };
}

/** Tracks rebuild method calls with proper typing */
function trackRebuildCalls(pool: ApplesauceRelayPool): {
  calls: Array<{ count: number; reason: string }>;
  restore: () => void;
} {
  const testPool = pool as unknown as TestableApplesauceRelayPool;
  const calls: Array<{ count: number; reason: string }> = [];
  const original = testPool.rebuild.bind(testPool);

  testPool.rebuild = function (reason: string) {
    calls.push({ count: calls.length + 1, reason });
    return original(reason);
  };

  return {
    calls,
    restore: () => {
      testPool.rebuild = original;
    },
  };
}

/** Tracks createRelay method calls */
function trackCreateRelayCalls(pool: ApplesauceRelayPool): {
  callCount: number;
  restore: () => void;
} {
  const testPool = pool as unknown as TestableApplesauceRelayPool;
  let callCount = 0;
  const original = testPool.createRelay.bind(testPool);

  testPool.createRelay = function (url: string) {
    callCount++;
    return original(url);
  };

  return {
    get callCount() {
      return callCount;
    },
    restore: () => {
      testPool.createRelay = original;
    },
  };
}

/** Gets typed access to internal state for assertions */
function getInternalState(pool: ApplesauceRelayPool): {
  subscriptions: TestableApplesauceRelayPool['subscriptions'];
} {
  const testPool = pool as unknown as TestableApplesauceRelayPool;
  return {
    get subscriptions() {
      return testPool.subscriptions;
    },
  };
}

describe('ApplesauceRelayPool Integration', () => {
  let stopRelay: (() => void) | undefined;
  let relayPort: number;
  let relayUrl: string;

  beforeAll(async () => {
    const relay = await spawnMockRelayWithEnv({
      DISABLE_MOCK_RESPONSES: 'true',
    });
    stopRelay = relay.stop;
    relayPort = relay.port;
    relayUrl = relay.relayUrl;
  });

  afterAll(() => {
    stopRelay?.();
  });

  test.serial(
    'should connect, publish, and subscribe to a mock relay',
    async () => {
      // 1. Setup signer
      const privateKey = generateSecretKey();
      const privateKeyHex = bytesToHex(privateKey);
      const publicKeyHex = getPublicKey(privateKey);
      const signer = new PrivateKeySigner(privateKeyHex);

      // 2. Setup ApplesauceRelayPool
      const relayPool = new ApplesauceRelayPool([relayUrl]);
      await relayPool.connect();

      // 3. Create an event
      const unsignedEvent: UnsignedEvent = {
        kind: 1,
        pubkey: publicKeyHex,
        created_at: Math.floor(Date.now() / 1000),
        tags: [],
        content: 'Hello from ApplesauceRelayPool test!',
      };
      const signedEvent = await signer.signEvent(unsignedEvent);

      // 4. Subscribe to receive the event
      const receivedEvents: NostrEvent[] = [];
      const receivedPromise = new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(
          () => reject(new Error('Subscription timed out')),
          5000,
        );

        relayPool.subscribe(
          [{ authors: [publicKeyHex], kinds: [1] }],
          (event) => {
            receivedEvents.push(event);
            if (event.id === signedEvent.id) {
              clearTimeout(timeout);
              resolve();
            }
          },
        );
      });

      // 5. Publish the event
      await relayPool.publish(signedEvent);

      // 6. Wait for the event to be received
      await receivedPromise;

      // 7. Assertions
      expect(receivedEvents.length).toBeGreaterThan(0);
      const receivedEvent = receivedEvents.find((e) => e.id === signedEvent.id);
      expect(receivedEvent).toBeDefined();
      expect(receivedEvent?.content).toBe(signedEvent.content);

      // 8. Cleanup
      relayPool.unsubscribe();
      await relayPool.disconnect();
    },
    10000,
  );

  test.serial(
    'should handle EOSE (End of Stored Events) correctly',
    async () => {
      // 1. Setup ApplesauceRelayPool
      const relayPool = new ApplesauceRelayPool([relayUrl]);
      await relayPool.connect();

      // 2. Track EOSE calls
      let eoseReceived = false;
      const eosePromise = new Promise<void>((resolve) => {
        relayPool.subscribe(
          [{ kinds: [1], limit: 1 }],
          () => {},
          () => {
            eoseReceived = true;
            resolve();
          },
        );
      });

      // 3. Wait for EOSE
      await eosePromise;

      // 4. Assertions
      expect(eoseReceived).toBe(true);

      // 5. Cleanup
      relayPool.unsubscribe();
      await relayPool.disconnect();
    },
    5000,
  );

  test.serial(
    'should unsubscribe correctly',
    async () => {
      // 1. Setup ApplesauceRelayPool
      const relayPool = new ApplesauceRelayPool([relayUrl]);
      await relayPool.connect();

      // 2. Setup signer
      const privateKey = generateSecretKey();
      const privateKeyHex = bytesToHex(privateKey);
      const publicKeyHex = getPublicKey(privateKey);
      const signer = new PrivateKeySigner(privateKeyHex);

      // 3. Create a unique tag for this test
      const uniqueTag = `unsubscribe-test-${Date.now()}`;

      // 4. Create a subscription with a specific filter for our unique tag
      const receivedEvents: NostrEvent[] = [];
      const subscriptionPromise = new Promise<void>((resolve) => {
        relayPool.subscribe([{ kinds: [1], '#t': [uniqueTag] }], (event) => {
          receivedEvents.push(event);
          if (receivedEvents.length === 1) {
            resolve();
          }
        });
      });

      // 5. Publish an event to trigger the subscription
      const unsignedEvent: UnsignedEvent = {
        kind: 1,
        pubkey: publicKeyHex,
        created_at: Math.floor(Date.now() / 1000),
        tags: [['t', uniqueTag]],
        content: 'Test event for unsubscribe',
      };
      const signedEvent = await signer.signEvent(unsignedEvent);

      await relayPool.publish(signedEvent);

      // 6. Wait for the event to be received
      await subscriptionPromise;

      // 7. Unsubscribe
      relayPool.unsubscribe();

      // 8. Publish another event with the same unique tag
      const secondEvent: UnsignedEvent = {
        kind: 1,
        pubkey: publicKeyHex,
        created_at: Math.floor(Date.now() / 1000),
        tags: [['t', uniqueTag]],
        content: 'Second test event after unsubscribe',
      };
      const secondSignedEvent = await signer.signEvent(secondEvent);
      await relayPool.publish(secondSignedEvent);

      // 9. Wait a bit to ensure no events are received
      await sleep(500);

      // 10. Assertions - should only have received the first event
      expect(receivedEvents.length).toBe(1);
      expect(receivedEvents[0].id).toBe(signedEvent.id);

      // 11. Cleanup
      await relayPool.disconnect();
    },
    10000,
  );

  test.serial(
    'should handle multiple relays',
    async () => {
      // 1. Setup a second relay process
      const secondRelay = await spawnMockRelayWithEnv({
        DISABLE_MOCK_RESPONSES: 'true',
      });
      const secondRelayUrl = secondRelay.relayUrl;
      const stopSecondRelay = secondRelay.stop;

      // 2. Setup ApplesauceRelayPool with both relays
      const relayPool = new ApplesauceRelayPool([relayUrl, secondRelayUrl]);
      await relayPool.connect();

      // 3. Setup signer
      const privateKey = generateSecretKey();
      const privateKeyHex = bytesToHex(privateKey);
      const publicKeyHex = getPublicKey(privateKey);
      const signer = new PrivateKeySigner(privateKeyHex);

      // 4. Create an event
      const unsignedEvent: UnsignedEvent = {
        kind: 1,
        pubkey: publicKeyHex,
        created_at: Math.floor(Date.now() / 1000),
        tags: [],
        content: 'Hello from multiple relays test!',
      };
      const signedEvent = await signer.signEvent(unsignedEvent);

      // 5. Subscribe to receive the event
      const receivedEvents: NostrEvent[] = [];
      const receivedPromise = new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(
          () => reject(new Error('Subscription timed out')),
          5000,
        );

        relayPool.subscribe(
          [{ authors: [publicKeyHex], kinds: [1] }],
          (event) => {
            receivedEvents.push(event);
            if (event.id === signedEvent.id) {
              clearTimeout(timeout);
              resolve();
            }
          },
        );
      });

      // 6. Publish the event
      await relayPool.publish(signedEvent);

      // 7. Wait for the event to be received
      await receivedPromise;

      // 8. Assertions
      expect(receivedEvents.length).toBeGreaterThan(0);
      const receivedEvent = receivedEvents.find((e) => e.id === signedEvent.id);
      expect(receivedEvent).toBeDefined();
      expect(receivedEvent?.content).toBe(signedEvent.content);

      // 9. Cleanup
      relayPool.unsubscribe();
      await relayPool.disconnect();
      stopSecondRelay();
    },
    15000,
  );

  test.serial(
    'should handle offline relays in the pool',
    async () => {
      // 1. Setup ApplesauceRelayPool with one working relay and one offline relay
      const offlineRelayUrl = 'ws://localhost:1212'; // Non-existent relay
      const relayPool = new ApplesauceRelayPool([relayUrl, offlineRelayUrl]);

      // 2. Connect should succeed even with one offline relay
      await relayPool.connect();

      // 3. Setup signer
      const privateKey = generateSecretKey();
      const privateKeyHex = bytesToHex(privateKey);
      const publicKeyHex = getPublicKey(privateKey);
      const signer = new PrivateKeySigner(privateKeyHex);

      // 4. Create an event
      const unsignedEvent: UnsignedEvent = {
        kind: 1,
        pubkey: publicKeyHex,
        created_at: Math.floor(Date.now() / 1000),
        tags: [],
        content: 'Hello from mixed relay pool test!',
      };
      const signedEvent = await signer.signEvent(unsignedEvent);
      // 5. Subscribe to receive the event
      const receivedEvents: NostrEvent[] = [];
      const receivedPromise = new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(
          () => reject(new Error('Subscription timed out')),
          5000,
        );

        relayPool.subscribe(
          [{ authors: [publicKeyHex], kinds: [1] }],
          (event) => {
            receivedEvents.push(event);
            if (event.id === signedEvent.id) {
              clearTimeout(timeout);
              resolve();
            }
          },
        );
      });

      // 6. Publish the event
      await relayPool.publish(signedEvent);

      // 7. Wait for the event to be received
      await receivedPromise;

      // 8. Assertions - should still work with one offline relay
      expect(receivedEvents.length).toBeGreaterThan(0);
      const receivedEvent = receivedEvents.find((e) => e.id === signedEvent.id);
      expect(receivedEvent).toBeDefined();
      expect(receivedEvent?.content).toBe(signedEvent.content);

      // 9. Cleanup
      relayPool.unsubscribe();
      await relayPool.disconnect();
    },
    10000,
  );

  test.serial(
    'should eventually publish after a relay outage and recovery',
    async () => {
      // 1. Setup signer
      const privateKey = generateSecretKey();
      const privateKeyHex = bytesToHex(privateKey);
      const publicKeyHex = getPublicKey(privateKey);
      const signer = new PrivateKeySigner(privateKeyHex);

      // 2. Setup ApplesauceRelayPool
      const relayPool = new ApplesauceRelayPool([relayUrl]);
      await relayPool.connect();

      // 3. Stop the relay to simulate an outage
      stopRelay?.();
      await sleep(3000);

      // 4. Create an event and start publishing while the relay is down
      const unsignedEvent: UnsignedEvent = {
        kind: 1059,
        pubkey: publicKeyHex,
        created_at: Math.floor(Date.now() / 1000),
        tags: [],
        content: 'Publish during outage; should succeed after recovery',
      };
      const signedEvent = await signer.signEvent(unsignedEvent);

      const publishPromise = relayPool.publish(signedEvent);

      // 5. Restart the relay after a short downtime
      await sleep(1500);
      const restarted = await spawnMockRelayOnPort(relayPort);
      stopRelay = restarted.stop;

      // 6. Ensure publish eventually resolves
      await publishPromise;

      // 7. Cleanup
      relayPool.unsubscribe();
      await relayPool.disconnect();
    },
    DEFAULT_TIMEOUT_MS,
  );

  test.serial(
    'should rebuild on liveness timeout (unresponsive relay)',
    async () => {
      // 1. Start a relay that will be unresponsive for pings
      const unresponsiveRelay = await spawnMockRelayWithEnv({
        UNRESPONSIVE: 'true',
      });
      const unresponsiveRelayUrl = unresponsiveRelay.relayUrl;
      const stopUnresponsiveRelay = unresponsiveRelay.stop;

      // 2. Setup ApplesauceRelayPool with unresponsive relay, using fast ping for testing
      const relayPool = new ApplesauceRelayPool([unresponsiveRelayUrl], {
        pingFrequencyMs: 2000,
        pingTimeoutMs: 3000,
      });
      await relayPool.connect();

      // 3. Setup a subscription to trigger ping monitor
      relayPool.subscribe([{ kinds: [1] }], () => {});

      // Wait for rebuild to be triggered (ping timeout is 3s, we wait 10s)
      await sleep(10000);

      // 4. Cleanup
      relayPool.unsubscribe();
      await relayPool.disconnect();
      stopUnresponsiveRelay();
    },
    40000,
  );

  test.serial(
    'should handle rebuild triggers without crashing (graceful degradation)',
    async () => {
      // 1. Start a relay that will be unresponsive for pings
      const unresponsiveRelay = await spawnMockRelayWithEnv({
        UNRESPONSIVE: 'true',
      });
      const unresponsiveRelayUrl = unresponsiveRelay.relayUrl;
      const stopUnresponsiveRelay = unresponsiveRelay.stop;

      // 2. Setup ApplesauceRelayPool with unresponsive relay, using fast ping for testing
      const relayPool = new ApplesauceRelayPool([unresponsiveRelayUrl], {
        pingFrequencyMs: 1000,
        pingTimeoutMs: 2000,
      });
      await relayPool.connect();

      // 3. Track rebuild count by spying on createRelay using helper
      const createRelayTracker = trackCreateRelayCalls(relayPool);

      // 4. Setup subscription to trigger ping monitor
      relayPool.subscribe([{ kinds: [1] }], () => {});

      // 5. Wait for multiple liveness checks to trigger
      await sleep(6000);

      // 6. Assert multiple rebuilds happened
      expect(createRelayTracker.callCount).toBeGreaterThan(1);

      // 7. Cleanup
      createRelayTracker.restore();
      relayPool.unsubscribe();
      await relayPool.disconnect();
      stopUnresponsiveRelay();
    },
    DEFAULT_TIMEOUT_MS,
  );

  test.serial(
    'should cleanup subscription descriptors on unsubscribe',
    async () => {
      // 1. Setup ApplesauceRelayPool
      const relayPool = new ApplesauceRelayPool([relayUrl]);
      await relayPool.connect();

      // 2. Get internal state using typed helper
      const internalState = getInternalState(relayPool);

      // 3. Add multiple subscriptions
      relayPool.subscribe([{ kinds: [1] }], () => {});
      relayPool.subscribe([{ kinds: [2] }], () => {});
      relayPool.subscribe([{ kinds: [3] }], () => {});

      // 4. Verify descriptors and unsubscribers are populated
      expect(internalState.subscriptions.size).toBe(3);

      // 5. Unsubscribe
      relayPool.unsubscribe();

      // 6. Verify both are cleaned up
      expect(internalState.subscriptions.size).toBe(0);

      // 7. Cleanup
      await relayPool.disconnect();
    },
    5000,
  );

  test.serial(
    'should handle disconnect during rebuild gracefully',
    async () => {
      // 1. Start a relay that will be unresponsive for pings
      const unresponsiveRelay = await spawnMockRelayWithEnv({
        UNRESPONSIVE: 'true',
      });
      const unresponsiveRelayUrl = unresponsiveRelay.relayUrl;
      const stopUnresponsiveRelay = unresponsiveRelay.stop;

      // 2. Setup ApplesauceRelayPool with fast ping for testing
      const relayPool = new ApplesauceRelayPool([unresponsiveRelayUrl], {
        pingFrequencyMs: 500,
        pingTimeoutMs: 1000,
      });
      await relayPool.connect();

      // 3. Setup subscription to trigger ping monitor
      relayPool.subscribe([{ kinds: [1] }], () => {});

      // 4. Wait for rebuild to start (ping timeout is 1s)
      await sleep(1500);

      // 5. Disconnect during rebuild - should not throw
      await relayPool.disconnect();

      // 6. Cleanup
      stopUnresponsiveRelay();
    },
    10000,
  );

  test.serial(
    'should restore subscription delivery after relay disconnect/reconnect',
    async () => {
      // 1. Setup signer
      const privateKey = generateSecretKey();
      const privateKeyHex = bytesToHex(privateKey);
      const publicKeyHex = getPublicKey(privateKey);
      const signer = new PrivateKeySigner(privateKeyHex);

      // 2. Setup ApplesauceRelayPool
      const relayPool = new ApplesauceRelayPool([relayUrl]);
      await relayPool.connect();

      // 3. Create and sign an event for post-recovery
      const postRecoveryEvent: UnsignedEvent = {
        kind: 1,
        pubkey: publicKeyHex,
        created_at: Math.floor(Date.now() / 1000),
        tags: [],
        content:
          'Event published after relay restart to verify subscription restored',
      };
      const postRecoverySignedEvent = await signer.signEvent(postRecoveryEvent);

      // 4. Setup subscription before killing the relay
      const receivedEvents: NostrEvent[] = [];
      const subscriptionPromise = new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(
          () =>
            reject(
              new Error('Subscription timeout waiting for post-recovery event'),
            ),
          15000,
        );

        relayPool.subscribe(
          [{ kinds: [1], authors: [publicKeyHex] }],
          (event) => {
            receivedEvents.push(event);
            if (event.id === postRecoverySignedEvent.id) {
              clearTimeout(timeout);
              resolve();
            }
          },
        );
      });

      // Wait for initial EOSE to confirm subscription is active
      await new Promise<void>((resolve) => {
        relayPool.subscribe(
          [{ kinds: [1], limit: 0 }],
          () => {},
          () => resolve(),
        );
        setTimeout(resolve, 1000);
      });

      // 5. Kill the relay to simulate network partition
      stopRelay?.();
      await sleep(2000);

      // 6. Restart the relay to simulate recovery
      const restarted = await spawnMockRelayOnPort(relayPort);
      stopRelay = restarted.stop;

      // 7. Publish event after relay recovery
      await relayPool.publish(postRecoverySignedEvent);

      // 8. Wait for the event to be received via the restored subscription
      await subscriptionPromise;

      // 9. Assertions - verify subscription was actually restored
      expect(receivedEvents.length).toBeGreaterThan(0);
      const receivedEvent = receivedEvents.find(
        (e) => e.id === postRecoverySignedEvent.id,
      );
      expect(receivedEvent).toBeDefined();
      expect(receivedEvent?.content).toBe(postRecoverySignedEvent.content);

      // 10. Cleanup
      relayPool.unsubscribe();
      await relayPool.disconnect();
    },
    DEFAULT_TIMEOUT_MS,
  );

  test.serial(
    'should restore subscription via rebuild when applesauce auto-recovery is disabled',
    async () => {
      // 1. Setup signer using helper
      const { publicKeyHex, signer } = createTestSigner();

      // 2. Start UNRESPONSIVE relay (simulates half-open connection)
      const unresponsiveRelay = await spawnMockRelayWithEnv({
        UNRESPONSIVE: 'true',
      });
      const unresponsiveRelayUrl = unresponsiveRelay.relayUrl;
      const stopUnresponsiveRelay = unresponsiveRelay.stop;

      // 3. Setup pool with FAST ping and DISABLED auto-recovery
      // This forces our rebuild logic to be the only recovery mechanism
      const relayPool = new ApplesauceRelayPool([unresponsiveRelayUrl], {
        pingFrequencyMs: 1000,
        pingTimeoutMs: 1500,
      });

      // Temporarily disable applesauce's auto-recovery for this test
      const testPool = relayPool as unknown as {
        createSubscription: (state: {
          filters: Filter[];
          onEvent: (event: NostrEvent) => void;
          onEose?: () => void;
        }) => () => void;
        relays: Relay[];
      };
      testPool.createSubscription = function (state) {
        // Mirror production shape: one raw req() per relay. applesauce 7's raw
        // req() carries no reconnect/resubscribe policy, so recovery is off by
        // design. No dedup (see production createSubscription for rationale).
        const sub = merge(
          ...testPool.relays.map((relay) => relay.req(state.filters)),
        ).subscribe({
          next: (message) => {
            if (message.type === 'EOSE') {
              state.onEose?.();
              return;
            }

            if (message.type === 'EVENT') {
              state.onEvent(message.event);
            }
          },
          error: () => {},
        });

        return () => sub.unsubscribe();
      };

      await relayPool.connect();

      // 4. Setup subscription and track events
      const receivedEvents: NostrEvent[] = [];
      const subscriptionPromise = new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(
          () =>
            reject(
              new Error(
                'Subscription timeout - rebuild did not restore subscription',
              ),
            ),
          TIMING.SUBSCRIPTION_TIMEOUT,
        );

        relayPool.subscribe(
          [{ kinds: [1], authors: [publicKeyHex] }],
          (event) => {
            receivedEvents.push(event);
            if (event.id === testEventId) {
              clearTimeout(timeout);
              resolve();
            }
          },
        );
      });

      // 5. Wait for ping timeout to trigger rebuild
      await sleep(4000);

      // 6. Create and publish test event after rebuild
      const testEvent: UnsignedEvent = {
        kind: 1,
        pubkey: publicKeyHex,
        created_at: Math.floor(Date.now() / 1000),
        tags: [],
        content: 'Test event after rebuild with auto-recovery disabled',
      };
      const testSignedEvent = await signer.signEvent(testEvent);
      const testEventId = testSignedEvent.id;

      await relayPool.publish(testSignedEvent);

      // 7. Wait for event via restored subscription
      await subscriptionPromise;

      // 8. Assertions - verify subscription was restored by OUR rebuild logic
      expect(receivedEvents.length).toBeGreaterThan(0);
      const receivedEvent = receivedEvents.find((e) => e.id === testEventId);
      expect(receivedEvent).toBeDefined();
      expect(receivedEvent?.content).toBe(testSignedEvent.content);

      // 9. Verify descriptors were preserved
      const internalState = getInternalState(relayPool);
      expect(internalState.subscriptions.size).toBeGreaterThan(0);

      // 10. Cleanup
      relayPool.unsubscribe();
      await relayPool.disconnect();
      stopUnresponsiveRelay();
    },
    15000,
  );

  test('should trigger rebuild when no relays can connect (non-existent relay URL)', async () => {
    // 1. Use a non-existent relay URL (nothing listening on this port)
    const nonExistentRelayUrl = 'ws://localhost:19999';

    // 2. Setup ApplesauceRelayPool with fast ping for testing
    const relayPool = new ApplesauceRelayPool([nonExistentRelayUrl], {
      pingFrequencyMs: 500,
      pingTimeoutMs: 1000,
    });

    await relayPool.connect();

    // 3. Track rebuild calls using helper
    const rebuildTracker = trackRebuildCalls(relayPool);

    // 4. Start subscription to activate ping monitor
    relayPool.subscribe([PING_FILTER], () => {});

    // 5. Wait for liveness check to detect no connected relays
    await sleep(TIMING.REBUILD_WAIT);

    // 6. Verify rebuild was triggered because no relays could connect
    expect(rebuildTracker.calls.length).toBeGreaterThan(0);
    expect(rebuildTracker.calls[0]?.reason).toBe('no-connected-relays');

    // 7. Cleanup
    rebuildTracker.restore();
    relayPool.unsubscribe();
    await relayPool.disconnect();
  }, 10000);

  test.serial(
    'should detect half-open connection, rebuild, and recover when relay becomes responsive',
    async () => {
      // 1. Setup signer for publishing using helper
      const { publicKeyHex, signer } = createTestSigner();

      // 2. Start an unresponsive relay
      const unresponsiveRelaySpawn = await spawnMockRelayWithEnv({
        UNRESPONSIVE: 'true',
      });
      const relayPort = unresponsiveRelaySpawn.port;
      const relayUrl = unresponsiveRelaySpawn.relayUrl;
      const stopUnresponsiveRelay = unresponsiveRelaySpawn.stop;

      // 3. Setup ApplesauceRelayPool with fast ping for testing
      const relayPool = new ApplesauceRelayPool([relayUrl], {
        pingFrequencyMs: 500,
        pingTimeoutMs: 1000,
      });
      await relayPool.connect();

      // 4. Track rebuild calls using helper
      const rebuildTracker = trackRebuildCalls(relayPool);

      // 5. Start subscription to activate ping monitor
      relayPool.subscribe([{ kinds: [1] }], () => {});

      // 6. Wait for first rebuild
      await sleep(TIMING.REBUILD_WAIT);
      expect(rebuildTracker.calls.length).toBeGreaterThan(0);

      // 7. Kill unresponsive relay
      stopUnresponsiveRelay();
      await sleep(TIMING.SHORT_WAIT);

      // 8. Start responsive relay on same port
      const responsiveRelaySpawn = await spawnMockRelayOnPort(relayPort);
      const stopResponsiveRelay = responsiveRelaySpawn.stop;

      // 9. Create and publish an event to verify functionality is restored
      const testEvent: UnsignedEvent = {
        kind: 1,
        pubkey: publicKeyHex,
        created_at: Math.floor(Date.now() / 1000),
        tags: [],
        content: 'Test event after recovery from half-open connection',
      };
      const testSignedEvent = await signer.signEvent(testEvent);

      // 10. Track received events
      const receivedEvents: NostrEvent[] = [];
      const eventReceivedPromise = new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(
          () => reject(new Error('Timeout waiting for event after recovery')),
          TIMING.SUBSCRIPTION_TIMEOUT,
        );

        relayPool.subscribe(
          [{ kinds: [1], authors: [publicKeyHex] }],
          (event) => {
            receivedEvents.push(event);
            if (event.id === testSignedEvent.id) {
              clearTimeout(timeout);
              resolve();
            }
          },
        );
      });

      // 11. Publish the event
      await relayPool.publish(testSignedEvent);

      // 12. Wait for event to be received via restored subscription
      await eventReceivedPromise;

      // 13. Assertions
      expect(rebuildTracker.calls.length).toBeGreaterThan(0);
      expect(receivedEvents.length).toBeGreaterThan(0);
      const receivedEvent = receivedEvents.find(
        (e) => e.id === testSignedEvent.id,
      );
      expect(receivedEvent).toBeDefined();
      expect(receivedEvent?.content).toBe(testSignedEvent.content);

      // 14. Cleanup
      rebuildTracker.restore();
      relayPool.unsubscribe();
      await relayPool.disconnect();
      stopResponsiveRelay();
    },
    DEFAULT_TIMEOUT_MS,
  );

  test('should detect relay becoming unresponsive and trigger rebuild', async () => {
    // 1. Start relay in UNRESPONSIVE mode (half-open connection)
    const relay = await spawnMockRelayWithEnv({
      UNRESPONSIVE: 'true',
      DISABLE_MOCK_RESPONSES: 'true',
    });
    const relayUrl = relay.relayUrl;

    // 2. Setup pool with fast ping
    const relayPool = new ApplesauceRelayPool([relayUrl], {
      pingFrequencyMs: 500,
      pingTimeoutMs: 1000,
    });
    await relayPool.connect();

    // 3. Track rebuild calls using helper
    const rebuildTracker = trackRebuildCalls(relayPool);

    // 4. Start subscription to activate ping monitor
    relayPool.subscribe([{ kinds: [1] }], () => {});

    // 5. Wait for liveness check to detect issue
    await sleep(TIMING.REBUILD_WAIT);

    // 6. Verify rebuild was triggered (reason can be either 'no-connected-relays' or 'liveness-timeout'
    // depending on whether the relay manages to connect before becoming unresponsive)
    expect(rebuildTracker.calls.length).toBeGreaterThan(0);
    expect(['liveness-timeout']).toContain(rebuildTracker.calls[0]?.reason);

    // 7. Cleanup
    rebuildTracker.restore();
    relayPool.unsubscribe();
    await relayPool.disconnect();
    relay.stop();
  }, 10000);

  test('a relay that turns the liveness ping away with CLOSED does not get the pool rebuilt', async () => {
    // One ordinary relay, and one that only serves filters naming an author
    // or a #p: it answers the ping's filter with CLOSED, not EOSE.
    const ordinary = await spawnMockRelayWithEnv({
      DISABLE_MOCK_RESPONSES: 'true',
    });
    const restricted = await spawnMockRelayWithEnv({
      DISABLE_MOCK_RESPONSES: 'true',
      RESTRICT_UNSCOPED_FILTERS: 'true',
    });

    const relayPool = new ApplesauceRelayPool(
      [ordinary.relayUrl, restricted.relayUrl],
      { pingFrequencyMs: 300, pingTimeoutMs: 300 },
    );
    await relayPool.connect();
    const rebuildTracker = trackRebuildCalls(relayPool);

    // A scoped subscription, which both relays take.
    const { publicKeyHex } = createTestSigner();
    await relayPool.subscribe(
      [{ kinds: [1], authors: [publicKeyHex] }],
      () => {},
    );

    // Several ping rounds: each is answered, by EOSE or by CLOSED.
    await sleep(TIMING.REBUILD_WAIT);
    expect(rebuildTracker.calls).toEqual([]);
    await expect(relayPool.probe()).resolves.toBe(true);

    rebuildTracker.restore();
    relayPool.unsubscribe();
    await relayPool.disconnect();
    ordinary.stop();
    restricted.stop();
  }, 10000);
});

describe('ApplesauceRelayPool configuration', () => {
  test('passes supported relayOptions through to underlying Relay instances', () => {
    const pool = new ApplesauceRelayPool(['ws://localhost:1234'], {
      relayOptions: {
        eventTimeout: 2_345,
        publishTimeout: 3_456,
      },
    });

    const relay = (
      pool as unknown as {
        relays: Relay[];
      }
    ).relays[0];

    // eoseTimeout was removed in applesauce-relay 6.0.3; eventTimeout and
    // publishTimeout still round-trip cleanly through RelayOptions.
    expect(relay.eventTimeout).toBe(2_345);
    expect(relay.publishTimeout).toBe(3_456);

    pool.unsubscribe();
  });
});

describe('ApplesauceRelayPool terminal lifecycle', () => {
  test('late liveness-probe timeout after disconnect() does not resurrect the pool', async () => {
    type GhostPoolInternals = {
      relays: unknown[];
      relayObservers: unknown[];
      subscriptions: Map<string, unknown>;
      pingSubscription?: { closed: boolean };
      startPingMonitor: () => void;
      destroy$: Subject<void>;
    };

    const pool = new ApplesauceRelayPool(['wss://relay.example'], {
      pingFrequencyMs: 10,
      pingTimeoutMs: 60,
    });
    const internals = pool as unknown as GhostPoolInternals;

    // Fake relay: reports connected, accepts sends, never answers EOSE, closeable.
    let pingCount = 0;
    const fakeRelay = {
      url: 'wss://relay.example',
      connected: true,
      send: () => {
        pingCount += 1;
      },
      close: () => {},
      message$: new Subject<unknown>(),
      connected$: new Subject<boolean>(),
      error$: new Subject<unknown>(),
    };
    internals.relays = [fakeRelay] as never;

    // Probe-shaped subscription entry + running monitor = pending liveness probe.
    internals.subscriptions.set('probe', {
      id: 'probe',
      filters: [],
      onEvent: () => {},
    });
    internals.startPingMonitor();

    await sleep(25); // probe fires and goes pending (times out at +60ms)
    expect(internals.destroy$.isStopped).toBe(false);
    // Guard against vacuous pass: the probe must actually be in flight across disconnect.
    expect(pingCount).toBeGreaterThan(0);

    await pool.disconnect();

    expect(internals.relays).toHaveLength(0); // fully torn down

    await sleep(120); // late probe times out here, after terminal disconnect

    expect(internals.destroy$.isStopped).toBe(true);
    expect(internals.relays).toHaveLength(0); // must NOT resurrect
    expect(internals.relayObservers).toHaveLength(0);
    expect(internals.pingSubscription).toBeUndefined(); // no immortal monitor
  }, 10_000);
});

/** Fake relay for probe tests: controllable EOSE responses via message$. */
function createProbeFakeRelay(options?: {
  respondToPings?: boolean;
  /** How a ping is answered: EOSE, or CLOSED by a relay that turns its filter away. */
  pingAnswer?: 'EOSE' | 'CLOSED';
  connected?: boolean;
}): {
  relay: {
    url: string;
    connected: boolean;
    send: (msg: unknown) => void;
    close: () => void;
    message$: Subject<unknown>;
    connected$: Subject<boolean>;
    error$: Subject<unknown>;
  };
  sentMessages: unknown[];
} {
  const sentMessages: unknown[] = [];
  const message$ = new Subject<unknown>();
  const respondToPings = options?.respondToPings ?? true;
  const relay = {
    url: 'wss://relay.example',
    connected: options?.connected ?? true,
    send: (msg: unknown): void => {
      sentMessages.push(msg);
      if (respondToPings && Array.isArray(msg) && msg[0] === 'REQ') {
        // Answer asynchronously like a real relay: checkLiveness subscribes to
        // message$ after send(), so a synchronous emission would be lost.
        queueMicrotask(() =>
          message$.next(
            options?.pingAnswer === 'CLOSED'
              ? ['CLOSED', msg[1], 'restricted: every filter must name #p']
              : ['EOSE', msg[1]],
          ),
        );
      }
    },
    close: (): void => {},
    message$,
    connected$: new Subject<boolean>(),
    error$: new Subject<unknown>(),
  };
  return { relay, sentMessages };
}

/** Registers a subscription entry so liveness probes are not skipped. */
function registerProbeSubscription(pool: ApplesauceRelayPool): void {
  const testPool = pool as unknown as TestableApplesauceRelayPool;
  testPool.subscriptions.set('probe-test-sub', {
    id: 'probe-test-sub',
    filters: [],
    onEvent: () => {},
  });
}

describe('ApplesauceRelayPool.probe', () => {
  test('resolves true and sends no rebuild when all connected relays answer', async () => {
    const pool = new ApplesauceRelayPool(['wss://relay.example'], {
      pingTimeoutMs: 1_000,
    });
    const { relay, sentMessages } = createProbeFakeRelay();
    (pool as unknown as { relays: unknown[] }).relays = [relay];
    registerProbeSubscription(pool);
    const rebuildTracker = trackRebuildCalls(pool);

    await expect(pool.probe()).resolves.toBe(true);

    // REQ ping sent and answered, CLOSE cleanup issued, no rebuild.
    const pings = sentMessages.filter(
      (msg) => Array.isArray(msg) && msg[0] === 'REQ',
    );
    expect(pings.length).toBe(1);
    expect(rebuildTracker.calls.length).toBe(0);

    rebuildTracker.restore();
  });

  test('resolves true and sends no rebuild when a relay turns the ping away with CLOSED', async () => {
    const pool = new ApplesauceRelayPool(['wss://relay.example'], {
      pingTimeoutMs: 50,
    });
    // The relay refuses the ping's filter: an answer, so it is alive.
    const { relay } = createProbeFakeRelay({ pingAnswer: 'CLOSED' });
    (pool as unknown as { relays: unknown[] }).relays = [relay];
    registerProbeSubscription(pool);
    const rebuildTracker = trackRebuildCalls(pool);

    await expect(pool.probe(50)).resolves.toBe(true);
    expect(rebuildTracker.calls.length).toBe(0);

    rebuildTracker.restore();
  });

  test('resolves false and awaits the triggered rebuild on timeout', async () => {
    const pool = new ApplesauceRelayPool(['wss://relay.example'], {
      pingTimeoutMs: 50,
    });
    // Relay accepts the ping REQ but never answers (half-open socket).
    const { relay } = createProbeFakeRelay({ respondToPings: false });
    (pool as unknown as { relays: unknown[] }).relays = [relay];
    registerProbeSubscription(pool);
    const rebuildTracker = trackRebuildCalls(pool);

    await expect(pool.probe(50)).resolves.toBe(false);

    // Rebuild was triggered by the failed probe and completed before resolve.
    expect(rebuildTracker.calls.length).toBeGreaterThan(0);
    expect(
      (pool as unknown as TestableApplesauceRelayPool).rebuildInFlight,
    ).toBeUndefined();

    rebuildTracker.restore();
  }, 10_000);

  test('resolves true without probing when there are no active subscriptions', async () => {
    const pool = new ApplesauceRelayPool(['wss://relay.example'], {
      pingTimeoutMs: 1_000,
    });
    const { relay, sentMessages } = createProbeFakeRelay();
    (pool as unknown as { relays: unknown[] }).relays = [relay];
    // No subscription registered: the pool is idle by design.

    await expect(pool.probe()).resolves.toBe(true);
    expect(sentMessages.length).toBe(0);
  });

  test('resolves false after disconnect() and never resurrects', async () => {
    const pool = new ApplesauceRelayPool(['wss://relay.example'], {
      pingTimeoutMs: 1_000,
    });
    const { relay } = createProbeFakeRelay();
    (pool as unknown as { relays: unknown[] }).relays = [relay];
    registerProbeSubscription(pool);

    await pool.disconnect();
    await expect(pool.probe()).resolves.toBe(false);

    const internals = pool as unknown as { relays: unknown[] };
    expect(internals.relays).toHaveLength(0);
  });

  test('concurrent probes share a single in-flight probe', async () => {
    const pool = new ApplesauceRelayPool(['wss://relay.example'], {
      pingTimeoutMs: 1_000,
    });
    const { relay } = createProbeFakeRelay();
    (pool as unknown as { relays: unknown[] }).relays = [relay];
    registerProbeSubscription(pool);

    let checkLivenessCalls = 0;
    const testPool = pool as unknown as {
      checkLiveness: (timeoutMs?: number) => Promise<boolean>;
    };
    const original = testPool.checkLiveness.bind(pool);
    testPool.checkLiveness = (timeoutMs?: number): Promise<boolean> => {
      checkLivenessCalls += 1;
      return original(timeoutMs);
    };

    const [first, second] = await Promise.all([pool.probe(), pool.probe()]);

    expect(first).toBe(true);
    expect(second).toBe(true);
    expect(checkLivenessCalls).toBe(1);
  });
});

describe('ApplesauceRelayPool.probe (integration)', () => {
  test.serial(
    'probe() detects a half-open relay, triggers rebuild, and recovers',
    async () => {
      const unresponsiveRelaySpawn = await spawnMockRelayWithEnv({
        UNRESPONSIVE: 'true',
      });
      const stopUnresponsiveRelay = unresponsiveRelaySpawn.stop;

      const relayPool = new ApplesauceRelayPool(
        [unresponsiveRelaySpawn.relayUrl],
        {
          pingFrequencyMs: 600_000, // keep the periodic monitor out of the way
          pingTimeoutMs: 20_000,
        },
      );
      await relayPool.connect();

      const rebuildTracker = trackRebuildCalls(relayPool);
      relayPool.subscribe([{ kinds: [1] }], () => {});

      // Half-open socket: connected but never answers the ping round-trip.
      await expect(relayPool.probe(500)).resolves.toBe(false);
      expect(rebuildTracker.calls.length).toBeGreaterThan(0);

      // The same server starts answering; the rebuilt relay reconnects to it.
      unresponsiveRelaySpawn.relay.setUnresponsive(false);
      const internals = relayPool as unknown as {
        relays: Array<{ connected: boolean }>;
      };
      const deadline = Date.now() + 5_000;
      while (
        Date.now() < deadline &&
        !(
          internals.relays.length > 0 &&
          internals.relays.every((r) => r.connected)
        )
      ) {
        await sleep(100);
      }
      expect(internals.relays.every((r) => r.connected)).toBe(true);

      await expect(relayPool.probe(2_000)).resolves.toBe(true);

      rebuildTracker.restore();
      relayPool.unsubscribe();
      await relayPool.disconnect();
      stopUnresponsiveRelay();
    },
    15_000,
  );
});

describe('ApplesauceRelayPool rebuild failure containment', () => {
  test('a failing rebuild is logged, not surfaced as an unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    const pool = new ApplesauceRelayPool(['wss://relay.invalid.example']);
    const testPool = pool as unknown as TestableApplesauceRelayPool;
    const originalCreateRelay = testPool.createRelay.bind(testPool);
    testPool.createRelay = (): Relay => {
      throw new Error('relay construction failed');
    };

    try {
      testPool.rebuild('test-rebuild-failure');

      const deadline = Date.now() + 5_000;
      while (testPool.rebuildInFlight && Date.now() < deadline) {
        await sleep(10);
      }
      expect(testPool.rebuildInFlight).toBeUndefined();
      // Give any would-be unhandled rejection a macrotask to surface.
      await sleep(50);
      expect(unhandled).toEqual([]);
    } finally {
      testPool.createRelay = originalCreateRelay;
      process.off('unhandledRejection', onUnhandled);
      await pool.disconnect();
    }
  }, 10_000);
});

describe('ApplesauceRelayPool reconnect resume', () => {
  let stopRelay: (() => void) | undefined;
  let relayUrl: string;

  beforeAll(async () => {
    const relay = await spawnMockRelayWithEnv({
      DISABLE_MOCK_RESPONSES: 'true',
    });
    stopRelay = relay.stop;
    relayUrl = relay.relayUrl;
  });

  afterAll(() => {
    stopRelay?.();
  });

  /** Signs a kind-1 event with a pinned created_at and a unique tag. */
  async function signTaggedEvent(
    signer: PrivateKeySigner,
    pubkey: string,
    tag: string,
    createdAt: number,
    content: string,
  ): Promise<NostrEvent> {
    return signer.signEvent({
      kind: 1,
      pubkey,
      created_at: createdAt,
      tags: [['t', tag]],
      content,
    });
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

  test.serial(
    'restored subscriptions re-request only the guard window instead of the whole session',
    async () => {
      const now = Math.floor(Date.now() / 1000);
      const privateKey = generateSecretKey();
      const signer = new PrivateKeySigner(bytesToHex(privateKey));
      const pubkey = getPublicKey(privateKey);
      const tag = `resume-window-${Date.now()}`;
      const oldEvent = await signTaggedEvent(
        signer,
        pubkey,
        tag,
        now - RESUBSCRIBE_SINCE_GUARD_SECONDS * 2,
        'old',
      );
      const newEvent = await signTaggedEvent(signer, pubkey, tag, now, 'new');

      const pool = new ApplesauceRelayPool([relayUrl]);
      await pool.connect();
      await pool.publish(oldEvent);
      await pool.publish(newEvent);

      const received: NostrEvent[] = [];
      let eoseCount = 0;
      await pool.subscribe(
        [
          {
            kinds: [1],
            '#t': [tag],
            since: now - RESUBSCRIBE_SINCE_GUARD_SECONDS * 4,
          },
        ],
        (event) => {
          received.push(event);
        },
        () => {
          eoseCount += 1;
        },
      );
      await waitFor(() => received.length >= 2, 5_000);
      expect(received.map((e) => e.id).sort()).toEqual(
        [oldEvent.id, newEvent.id].sort(),
      );

      const testPool = pool as unknown as TestableApplesauceRelayPool;
      testPool.rebuild('test-resume-window');
      await testPool.rebuildInFlight;

      // The restored subscription ends its replay with an EOSE of its own.
      await waitFor(() => eoseCount >= 2, 5_000);
      expect(eoseCount).toBeGreaterThanOrEqual(2);

      // Only events inside the guard window are re-requested after the
      // restore; the older event must not be replayed (and thus not
      // re-dispatched).
      expect(received.slice(2).map((e) => e.id)).toEqual([newEvent.id]);

      await pool.disconnect();
    },
    15_000,
  );

  test.serial(
    'automatic recovery after a connection drop re-requests only the guard window',
    async () => {
      const now = Math.floor(Date.now() / 1000);
      const privateKey = generateSecretKey();
      const signer = new PrivateKeySigner(bytesToHex(privateKey));
      const pubkey = getPublicKey(privateKey);
      const tag = `resume-auto-${Date.now()}`;
      const oldEvent = await signTaggedEvent(
        signer,
        pubkey,
        tag,
        now - RESUBSCRIBE_SINCE_GUARD_SECONDS * 2,
        'old',
      );
      const newEvent = await signTaggedEvent(signer, pubkey, tag, now, 'new');

      const relay = await spawnMockRelayWithEnv({
        DISABLE_MOCK_RESPONSES: 'true',
      });
      try {
        // Fast reconnect backoff; liveness pings disabled so only applesauce's
        // automatic recovery can restore the subscription — no rebuild().
        const pool = new ApplesauceRelayPool([relay.relayUrl], {
          reconnectBaseDelayMs: 200,
          reconnectMaxDelayMs: 500,
          pingFrequencyMs: 300_000,
        });
        await pool.connect();
        await pool.publish(oldEvent);
        await pool.publish(newEvent);

        const received: NostrEvent[] = [];
        let eoseCount = 0;
        await pool.subscribe(
          [
            {
              kinds: [1],
              '#t': [tag],
              since: now - RESUBSCRIBE_SINCE_GUARD_SECONDS * 4,
            },
          ],
          (event) => {
            received.push(event);
          },
          () => {
            eoseCount += 1;
          },
        );
        await waitFor(() => received.length >= 2, 5_000);

        // Unclean drop: applesauce's reconnect retry re-sends the REQ
        // without any pool rebuild.
        relay.relay.pause();
        await sleep(300);
        relay.relay.resume();

        // The re-sent REQ replays stored events and ends with its own EOSE.
        await waitFor(() => eoseCount >= 2, 10_000);
        expect(eoseCount).toBeGreaterThanOrEqual(2);

        // The recovered subscription must not re-request the old event...
        expect(received.filter((e) => e.id === oldEvent.id).length).toBe(1);
        // ...while the recent one is replayed (proves recovery actually ran).
        expect(
          received.filter((e) => e.id === newEvent.id).length,
        ).toBeGreaterThanOrEqual(2);

        await pool.disconnect();
      } finally {
        relay.stop();
      }
    },
    20_000,
  );

  test.serial(
    'a near-future envelope cannot push the restore point past unseen requests',
    async () => {
      const now = Math.floor(Date.now() / 1000);
      const privateKey = generateSecretKey();
      const signer = new PrivateKeySigner(bytesToHex(privateKey));
      const pubkey = getPublicKey(privateKey);
      const tag = `resume-clamp-${Date.now()}`;
      // Just inside the future-time allowance the watermark used to accept:
      // the transport rejects such envelopes, yet they must not move the
      // restore point past requests from slower clocks.
      const junkEvent = await signTaggedEvent(
        signer,
        pubkey,
        tag,
        now + RESUBSCRIBE_SINCE_GUARD_SECONDS - 10,
        'junk',
      );

      const pool = new ApplesauceRelayPool([relayUrl]);
      await pool.connect();
      await pool.publish(junkEvent);

      const received: NostrEvent[] = [];
      let eoseCount = 0;
      await pool.subscribe(
        [
          {
            kinds: [1],
            '#t': [tag],
            since: now - RESUBSCRIBE_SINCE_GUARD_SECONDS * 4,
          },
        ],
        (event) => {
          received.push(event);
        },
        () => {
          eoseCount += 1;
        },
      );
      await waitFor(() => received.length >= 1, 5_000);

      const testPool = pool as unknown as TestableApplesauceRelayPool;
      testPool.rebuild('test-resume-clamp');
      await testPool.rebuildInFlight;
      await waitFor(() => eoseCount >= 2, 5_000);

      // A request from a slower clock, published after the restore, must
      // still match the restored filter (live delivery applies it too).
      const slowEvent = await signTaggedEvent(
        signer,
        pubkey,
        tag,
        now - 60,
        'slow',
      );
      await pool.publish(slowEvent);
      await waitFor(() => received.some((e) => e.id === slowEvent.id), 5_000);
      expect(received.some((e) => e.id === slowEvent.id)).toBe(true);

      await pool.disconnect();
    },
    15_000,
  );

  test.serial(
    'history-seeking filters without since are restored unchanged',
    async () => {
      const now = Math.floor(Date.now() / 1000);
      const privateKey = generateSecretKey();
      const signer = new PrivateKeySigner(bytesToHex(privateKey));
      const pubkey = getPublicKey(privateKey);
      const tag = `resume-nosince-${Date.now()}`;
      const oldEvent = await signTaggedEvent(
        signer,
        pubkey,
        tag,
        now - RESUBSCRIBE_SINCE_GUARD_SECONDS * 2,
        'old',
      );

      const pool = new ApplesauceRelayPool([relayUrl]);
      await pool.connect();
      await pool.publish(oldEvent);

      const received: NostrEvent[] = [];
      let eoseCount = 0;
      await pool.subscribe(
        [{ kinds: [1], '#t': [tag] }],
        (event) => {
          received.push(event);
        },
        () => {
          eoseCount += 1;
        },
      );
      await waitFor(() => received.length >= 1, 5_000);

      const testPool = pool as unknown as TestableApplesauceRelayPool;
      testPool.rebuild('test-resume-nosince');
      await testPool.rebuildInFlight;
      await waitFor(() => eoseCount >= 2, 5_000);

      // A since-less filter seeks history: the whole store must replay again.
      expect(received.map((e) => e.id)).toEqual([oldEvent.id, oldEvent.id]);

      await pool.disconnect();
    },
    15_000,
  );
});
