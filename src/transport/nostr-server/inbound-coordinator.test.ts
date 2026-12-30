import { describe, expect, test } from 'bun:test';
import type {
  JSONRPCMessage,
  JSONRPCRequest,
} from '@contextvm/mcp-sdk/types.js';
import { isJSONRPCRequest } from '@contextvm/mcp-sdk/types.js';
import type { NostrEvent } from 'nostr-tools';
import { NOSTR_TAGS } from '../../core/constants.js';
import type { Logger } from '../../core/utils/logger.js';
import { GiftWrapMode } from '../../core/interfaces.js';
import { sleep } from '../../core/utils/utils.js';
import type { InboundMiddlewareFn } from '../middleware.js';
import type { PaymentInteractionPolicy } from '../../payments/types.js';
import { AuthorizationPolicy } from './authorization-policy.js';
import { EventDedupCache } from '../event-dedup-cache.js';
import { CorrelationStore } from './correlation-store.js';
import {
  ServerInboundCoordinator,
  type ServerInboundCoordinatorDeps,
} from './inbound-coordinator.js';
import type { ServerOpenStreamFactory } from './open-stream-factory.js';
import { SessionStore } from './session-store.js';
import { SubscriptionStore } from './subscription-store.js';

const testLogger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  withModule: () => testLogger,
};

const clientPubkey = 'client-pk';
const resourceUri = 'resource://alpha';

describe('ServerInboundCoordinator dedup claim', () => {
  test('fails closed at cache capacity without evicting retained IDs', async () => {
    const seenEventIds = new EventDedupCache(1800, 1);
    const forwarded: string[] = [];
    const { coordinator } = createCoordinator({
      seenEventIds,
      forwardMessage: async (message) => {
        if (isJSONRPCRequest(message)) {
          forwarded.push(String(message.id));
        }
        return true;
      },
    });

    const firstId = 'a'.repeat(64);
    const secondId = 'b'.repeat(64);
    await coordinator.authorizeAndProcessEvent(
      requestEvent(firstId),
      false,
      subscriptionRequest('req-1', 'resources/subscribe', resourceUri),
    );
    await coordinator.authorizeAndProcessEvent(
      requestEvent(secondId),
      false,
      subscriptionRequest('req-2', 'resources/subscribe', resourceUri),
    );
    await sleep(0);

    expect(seenEventIds.has(firstId)).toBe(true);
    expect(seenEventIds.has(secondId)).toBe(false);
    expect(forwarded).toEqual([firstId]);

    await coordinator.authorizeAndProcessEvent(
      requestEvent(firstId),
      false,
      subscriptionRequest('req-3', 'resources/subscribe', resourceUri),
    );
    await sleep(0);
    expect(forwarded).toEqual([firstId]);
  });

  test('bounds per-sender dedup footprint without dropping live requests or locking out others', async () => {
    const seenEventIds = new EventDedupCache(1800, 10, 2);
    const forwarded: string[] = [];
    const { coordinator } = createCoordinator({
      seenEventIds,
      forwardMessage: async (message) => {
        if (isJSONRPCRequest(message)) {
          forwarded.push(String(message.id));
        }
        return true;
      },
    });

    const senderA = 'a'.repeat(64);
    const senderB = 'b'.repeat(64);
    const a1 = '1'.repeat(64);
    const a2 = '2'.repeat(64);
    const a3 = '3'.repeat(64);
    const b1 = '4'.repeat(64);

    await coordinator.authorizeAndProcessEvent(
      requestEvent(a1, senderA),
      false,
      subscriptionRequest('req-a1', 'resources/subscribe', resourceUri),
    );
    await coordinator.authorizeAndProcessEvent(
      requestEvent(a2, senderA),
      false,
      subscriptionRequest('req-a2', 'resources/subscribe', resourceUri),
    );
    await coordinator.authorizeAndProcessEvent(
      requestEvent(a3, senderA),
      false,
      subscriptionRequest('req-a3', 'resources/subscribe', resourceUri),
    );
    await coordinator.authorizeAndProcessEvent(
      requestEvent(b1, senderB),
      false,
      subscriptionRequest('req-b1', 'resources/subscribe', resourceUri),
    );
    await sleep(0);

    expect(seenEventIds.has(a1)).toBe(false);
    expect(seenEventIds.has(a2)).toBe(true);
    expect(seenEventIds.has(a3)).toBe(true);
    expect(seenEventIds.has(b1)).toBe(true);
    expect(forwarded).toEqual([a1, a2, a3, b1]);
  });

  test('does not claim dedup IDs for unauthorized events', async () => {
    const seenEventIds = new EventDedupCache();
    const forwarded: string[] = [];
    const { coordinator, subscriptions } = createCoordinator({
      authorizationPolicy: new AuthorizationPolicy({
        allowedPublicKeys: new Set(['other-pk']),
      }),
      seenEventIds,
      forwardMessage: async (message) => {
        if (isJSONRPCRequest(message)) {
          forwarded.push(String(message.id));
        }
        return true;
      },
    });
    subscriptions.subscribe(clientPubkey, resourceUri);

    await coordinator.authorizeAndProcessEvent(
      requestEvent('a'.repeat(64)),
      false,
      subscriptionRequest('req-1', 'resources/read', resourceUri),
    );
    await sleep(0);

    expect(seenEventIds.size).toBe(0);
    expect(forwarded).toHaveLength(0);
    expect(subscriptions.getSubscribers(resourceUri)).toEqual(new Set());
  });

  test('suppresses duplicate unauthorized replies and still allows a later authorized retry', async () => {
    let allowed = false;
    const replies: unknown[] = [];
    const forwarded: string[] = [];
    const eventId = 'e'.repeat(64);
    const { coordinator } = createCoordinator({
      authorizationPolicy: new AuthorizationPolicy({
        isPubkeyAllowed: () => allowed,
        isAnnouncedServer: true,
      }),
      sendMcpMessage: async (message) => {
        replies.push(message);
        return 'reply-id';
      },
      forwardMessage: async (message) => {
        if (isJSONRPCRequest(message)) {
          forwarded.push(String(message.id));
        }
        return true;
      },
    });
    const event = requestEvent(eventId);

    await coordinator.authorizeAndProcessEvent(
      event,
      false,
      subscriptionRequest('req-1', 'tools/list', resourceUri),
    );
    await coordinator.authorizeAndProcessEvent(
      event,
      false,
      subscriptionRequest('req-2', 'tools/list', resourceUri),
    );
    expect(replies).toHaveLength(1);

    // The denied-event cache is only consulted on denial, so an authorized
    // retry of the same event ID is still processed.
    allowed = true;
    await coordinator.authorizeAndProcessEvent(
      event,
      false,
      subscriptionRequest('req-3', 'tools/list', resourceUri),
    );
    await sleep(0);

    expect(replies).toHaveLength(1);
    expect(forwarded).toEqual([eventId]);
  });
});

function requestEvent(id: string, pubkey = clientPubkey): NostrEvent {
  return {
    id,
    pubkey,
    created_at: Math.floor(Date.now() / 1000),
    kind: 1,
    tags: [],
    content: '',
    sig: 'c'.repeat(128),
  } as NostrEvent;
}

function subscriptionRequest(
  id: string,
  method: string,
  uri: string,
): JSONRPCRequest {
  return { jsonrpc: '2.0', id, method, params: { uri } };
}

function createCoordinator(options?: {
  authorizationPolicy?: AuthorizationPolicy;
  seenEventIds?: EventDedupCache;
  inboundMiddlewares?: InboundMiddlewareFn[];
  supportedPaymentInteraction?: PaymentInteractionPolicy;
  sendMcpMessage?: ServerInboundCoordinatorDeps['sendMcpMessage'];
  forwardMessage?: ServerInboundCoordinatorDeps['forwardMessage'];
}): {
  coordinator: ServerInboundCoordinator;
  subscriptions: SubscriptionStore;
  correlationStore: CorrelationStore;
  sessionStore: SessionStore;
} {
  const sessionStore = new SessionStore();
  const correlationStore = new CorrelationStore();
  const subscriptions = new SubscriptionStore();
  const deps: ServerInboundCoordinatorDeps = {
    sessionStore,
    correlationStore,
    subscriptionStore: subscriptions,
    authorizationPolicy:
      options?.authorizationPolicy ?? new AuthorizationPolicy(),
    seenEventIds: options?.seenEventIds ?? new EventDedupCache(),
    openStreamFactory: {
      createWriterIfEnabled: () => undefined,
      inputStreamIfEnabled: () => undefined,
      releaseUnusedWriter: () => undefined,
    } as unknown as ServerOpenStreamFactory,
    inboundMiddlewares: options?.inboundMiddlewares ?? [],
    injectClientPubkey: false,
    shouldInjectRequestEventId: false,
    oversizedEnabled: false,
    openStreamEnabled: false,
    giftWrapMode: GiftWrapMode.OPTIONAL,
    supportedPaymentInteraction: options?.supportedPaymentInteraction,
    sendMcpMessage: options?.sendMcpMessage ?? (async () => 'event-id'),
    createResponseTags: () => [],
    getOrCreateClientSession: (pk, isEncrypted) =>
      sessionStore.getOrCreateSession(pk, isEncrypted)[0],
    forwardMessage: options?.forwardMessage ?? (async () => true),
    logger: testLogger,
  };
  return {
    coordinator: new ServerInboundCoordinator(deps),
    subscriptions,
    correlationStore,
    sessionStore,
  };
}

describe('ServerInboundCoordinator resource subscriptions', () => {
  test('records a subscription when subscribe is forwarded and removes it when unsubscribe is forwarded', async () => {
    const { coordinator, subscriptions } = createCoordinator();

    await coordinator.authorizeAndProcessEvent(
      requestEvent('a'.repeat(64)),
      false,
      subscriptionRequest('req-1', 'resources/subscribe', resourceUri),
    );
    await sleep(0);

    expect(subscriptions.getSubscribers(resourceUri)).toEqual(
      new Set([clientPubkey]),
    );

    await coordinator.authorizeAndProcessEvent(
      requestEvent('b'.repeat(64)),
      false,
      subscriptionRequest('req-2', 'resources/unsubscribe', resourceUri),
    );
    await sleep(0);

    expect(subscriptions.getSubscribers(resourceUri)).toEqual(new Set());
  });

  test('does not record a subscription when a middleware drops the request', async () => {
    const dropAll: InboundMiddlewareFn = async () => undefined;
    const { coordinator, subscriptions, correlationStore } = createCoordinator({
      inboundMiddlewares: [dropAll],
    });

    await coordinator.authorizeAndProcessEvent(
      requestEvent('a'.repeat(64)),
      false,
      subscriptionRequest('req-1', 'resources/subscribe', resourceUri),
    );
    await sleep(0);

    expect(subscriptions.getSubscribers(resourceUri)).toEqual(new Set());
    expect(correlationStore.getEventRoute('a'.repeat(64))).toBeUndefined();
  });

  test('keeps an existing subscription when a dropped unsubscribe never reaches the server', async () => {
    const dropUnsubscribe: InboundMiddlewareFn = async (
      message,
      _ctx,
      forward,
    ) => {
      if (
        isJSONRPCRequest(message) &&
        message.method === 'resources/unsubscribe'
      ) {
        return;
      }
      await forward(message);
    };
    const { coordinator, subscriptions } = createCoordinator({
      inboundMiddlewares: [dropUnsubscribe],
    });

    await coordinator.authorizeAndProcessEvent(
      requestEvent('a'.repeat(64)),
      false,
      subscriptionRequest('req-1', 'resources/subscribe', resourceUri),
    );
    await sleep(0);
    await coordinator.authorizeAndProcessEvent(
      requestEvent('b'.repeat(64)),
      false,
      subscriptionRequest('req-2', 'resources/unsubscribe', resourceUri),
    );
    await sleep(0);

    expect(subscriptions.getSubscribers(resourceUri)).toEqual(
      new Set([clientPubkey]),
    );
  });

  test("clears a client's subscriptions when authorization rejects it", async () => {
    const { coordinator, subscriptions } = createCoordinator({
      authorizationPolicy: new AuthorizationPolicy({
        allowedPublicKeys: new Set(['other-pk']),
      }),
    });
    subscriptions.subscribe(clientPubkey, resourceUri);

    await coordinator.authorizeAndProcessEvent(
      requestEvent('a'.repeat(64)),
      false,
      subscriptionRequest('req-1', 'resources/read', resourceUri),
    );
    await sleep(0);

    expect(subscriptions.getSubscribers(resourceUri)).toEqual(new Set());
  });
});

describe('ServerInboundCoordinator payment_interaction', () => {
  test('rejects unknown payment_interaction on a request with -32602 and keeps explicit_gating', async () => {
    const sent: JSONRPCMessage[] = [];
    let forwarded = 0;
    const { coordinator, sessionStore } = createCoordinator({
      supportedPaymentInteraction: 'optional',
      sendMcpMessage: async (msg) => {
        sent.push(msg);
        return 'event-id';
      },
      forwardMessage: async () => {
        forwarded += 1;
        return true;
      },
    });

    const [session] = sessionStore.getOrCreateSession(clientPubkey, false);
    session.requestedPaymentInteraction = 'explicit_gating';
    session.effectivePaymentInteraction = 'explicit_gating';

    const event = {
      ...requestEvent('d'.repeat(64)),
      tags: [[NOSTR_TAGS.PAYMENT_INTERACTION, 'bogus']],
    };

    await coordinator.authorizeAndProcessEvent(
      event,
      false,
      subscriptionRequest('req-bogus', 'tools/call', resourceUri),
    );
    await sleep(0);

    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      jsonrpc: '2.0',
      id: 'req-bogus',
      error: {
        code: -32602,
        data: {
          requested: 'bogus',
          supported: ['transparent', 'explicit_gating'],
        },
      },
    });
    expect(forwarded).toBe(0);
    expect(session.effectivePaymentInteraction).toBe('explicit_gating');
    expect(session.requestedPaymentInteraction).toBe('explicit_gating');
  });

  test('ignores unknown payment_interaction on a notification without changing the session', async () => {
    const sent: JSONRPCMessage[] = [];
    let forwarded = 0;
    const { coordinator, sessionStore, correlationStore } = createCoordinator({
      supportedPaymentInteraction: 'optional',
      sendMcpMessage: async (msg) => {
        sent.push(msg);
        return 'event-id';
      },
      forwardMessage: async () => {
        forwarded += 1;
        return true;
      },
    });

    const [session] = sessionStore.getOrCreateSession(clientPubkey, false);
    session.requestedPaymentInteraction = 'explicit_gating';
    session.effectivePaymentInteraction = 'explicit_gating';

    const event = {
      ...requestEvent('e'.repeat(64)),
      tags: [[NOSTR_TAGS.PAYMENT_INTERACTION, 'bogus']],
    };

    correlationStore.registerEventRoute('d'.repeat(64), clientPubkey, 'req-1');
    await coordinator.authorizeAndProcessEvent(event, false, {
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 'req-1' },
    });
    await sleep(0);

    expect(sent).toHaveLength(0);
    expect(forwarded).toBe(1);
    expect(session.effectivePaymentInteraction).toBe('explicit_gating');
    expect(session.requestedPaymentInteraction).toBe('explicit_gating');
  });

  test('keeps negotiated mode after rejecting an unknown value', async () => {
    const sent: JSONRPCMessage[] = [];
    const modes: Array<string | undefined> = [];
    const { coordinator } = createCoordinator({
      supportedPaymentInteraction: 'optional',
      sendMcpMessage: async (msg) => {
        sent.push(msg);
        return 'event-id';
      },
      inboundMiddlewares: [
        async (message, ctx, forward) => {
          modes.push(ctx.paymentInteraction);
          await forward(message);
        },
      ],
    });
    const tagged = (id: string, mode: string): NostrEvent => ({
      ...requestEvent(id),
      tags: [[NOSTR_TAGS.PAYMENT_INTERACTION, mode]],
    });

    await coordinator.authorizeAndProcessEvent(
      tagged('a'.repeat(64), 'explicit_gating'),
      false,
      subscriptionRequest('req-a', 'tools/call', resourceUri),
    );
    await coordinator.authorizeAndProcessEvent(
      tagged('b'.repeat(64), 'bogus'),
      false,
      subscriptionRequest('req-b', 'tools/call', resourceUri),
    );
    await coordinator.authorizeAndProcessEvent(
      requestEvent('c'.repeat(64)),
      false,
      subscriptionRequest('req-c', 'tools/call', resourceUri),
    );
    await sleep(0);

    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      id: 'req-b',
      error: { code: -32602, data: { requested: 'bogus' } },
    });
    expect(modes).toEqual(['explicit_gating', 'explicit_gating']);
  });

  test('keeps negotiated mode when initialize carries an unknown payment_interaction', async () => {
    const sent: JSONRPCMessage[] = [];
    const modes: Array<string | undefined> = [];
    const { coordinator } = createCoordinator({
      supportedPaymentInteraction: 'optional',
      sendMcpMessage: async (msg) => {
        sent.push(msg);
        return 'event-id';
      },
      inboundMiddlewares: [
        async (message, ctx, forward) => {
          modes.push(ctx.paymentInteraction);
          await forward(message);
        },
      ],
    });
    const tagged = (id: string, mode: string): NostrEvent => ({
      ...requestEvent(id),
      tags: [[NOSTR_TAGS.PAYMENT_INTERACTION, mode]],
    });

    await coordinator.authorizeAndProcessEvent(
      tagged('a'.repeat(64), 'explicit_gating'),
      false,
      subscriptionRequest('req-a', 'tools/call', resourceUri),
    );
    await coordinator.authorizeAndProcessEvent(
      tagged('b'.repeat(64), 'bogus'),
      false,
      subscriptionRequest('req-b', 'initialize', resourceUri),
    );
    await coordinator.authorizeAndProcessEvent(
      requestEvent('c'.repeat(64)),
      false,
      subscriptionRequest('req-c', 'tools/call', resourceUri),
    );
    await sleep(0);

    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      id: 'req-b',
      error: { code: -32602, data: { requested: 'bogus' } },
    });
    expect(modes).toEqual(['explicit_gating', 'explicit_gating']);
  });

  test('still renegotiates on initialize without a payment_interaction tag', async () => {
    const modes: Array<string | undefined> = [];
    const { coordinator } = createCoordinator({
      supportedPaymentInteraction: 'optional',
      inboundMiddlewares: [
        async (message, ctx, forward) => {
          modes.push(ctx.paymentInteraction);
          await forward(message);
        },
      ],
    });

    await coordinator.authorizeAndProcessEvent(
      {
        ...requestEvent('a'.repeat(64)),
        tags: [[NOSTR_TAGS.PAYMENT_INTERACTION, 'explicit_gating']],
      },
      false,
      subscriptionRequest('req-a', 'tools/call', resourceUri),
    );
    await coordinator.authorizeAndProcessEvent(
      requestEvent('b'.repeat(64)),
      false,
      subscriptionRequest('req-b', 'initialize', resourceUri),
    );
    await coordinator.authorizeAndProcessEvent(
      requestEvent('c'.repeat(64)),
      false,
      subscriptionRequest('req-c', 'tools/call', resourceUri),
    );
    await sleep(0);

    expect(modes).toEqual(['explicit_gating', 'transparent', 'transparent']);
  });
});
