import {
  type JSONRPCMessage,
  type JSONRPCRequest,
  type JSONRPCErrorResponse,
  isJSONRPCRequest,
  isJSONRPCNotification,
} from '@contextvm/mcp-sdk/types.js';
import { type NostrEvent } from 'nostr-tools';
import { type Logger } from '../../core/utils/logger.js';
import { type SessionStore, type ClientSession } from './session-store.js';
import { DEFAULT_LRU_SIZE, NOSTR_TAGS } from '../../core/constants.js';
import { LruCache } from '../../core/utils/lru-cache.js';
import { type CorrelationStore } from './correlation-store.js';
import { type SubscriptionStore } from './subscription-store.js';
import {
  type AuthorizationDecision,
  type AuthorizationPolicy,
} from './authorization-policy.js';
import { type ServerOpenStreamFactory } from './open-stream-factory.js';
import { type InboundNotificationDispatcher } from './inbound-notification-dispatcher.js';
import { type InboundMiddlewareFn } from '../middleware.js';
import { type EventDedupCache } from '../event-dedup-cache.js';
import {
  injectAuthPubkey,
  injectClientPubkey,
  injectRequestEventId,
  stripAuthPubkey,
} from '../../core/utils/utils.js';
import { createAuthorizationRequiredError } from '../../core/authorization/authorization-event.js';
import type { AuthorizationRequiredReason } from '../../core/authorization/constants.js';
import { type TransportAuthorizationGate } from './transport-authorization.js';
import {
  learnPeerCapabilities,
  mirrorRequestWrapKind,
} from '../capability-negotiator.js';
import {
  CTXVM_MESSAGES_KIND,
  INITIALIZE_METHOD,
  NOTIFICATIONS_INITIALIZED_METHOD,
} from '../../core/index.js';
import { GiftWrapMode } from '../../core/interfaces.js';
import { type OpenStreamWriter } from '../open-stream/index.js';
import { UNSUPPORTED_PAYMENT_INTERACTION_ERROR_CODE } from '../../payments/constants.js';
import type {
  PaymentInteractionMode,
  PaymentInteractionPolicy,
} from '../../payments/types.js';

export interface ServerInboundCoordinatorDeps {
  sessionStore: SessionStore;
  correlationStore: CorrelationStore;
  subscriptionStore: SubscriptionStore;
  authorizationPolicy: AuthorizationPolicy;
  /** CEP-75 gate; absent when transport key authorization is not configured. */
  authorizationGate?: TransportAuthorizationGate;
  /** Discovery baseline carried on every `-32044` rejection (CEP-75). */
  getAuthorizationRejectionTags?: () => string[][];
  /** Authoritative dedup cache; only authorized events may claim an ID. */
  seenEventIds: EventDedupCache;
  openStreamFactory: ServerOpenStreamFactory;
  inboundMiddlewares: InboundMiddlewareFn[];
  injectClientPubkey: boolean;
  shouldInjectRequestEventId: boolean;
  oversizedEnabled: boolean;
  openStreamEnabled: boolean;
  giftWrapMode: GiftWrapMode;
  supportedPaymentInteraction?: PaymentInteractionPolicy;
  sendMcpMessage: (
    msg: JSONRPCMessage,
    pubkey: string,
    kind: number,
    tags: string[][],
    isEncrypted: boolean,
    onEventPublished?: (id: string) => void,
    wrapKind?: number,
  ) => Promise<string>;
  createResponseTags: (clientPubkey: string, requestId: string) => string[][];
  getOrCreateClientSession: (
    clientPubkey: string,
    isEncrypted: boolean,
  ) => ClientSession;
  forwardMessage: (
    msg: JSONRPCMessage,
    clientPubkey: string,
    authPubkey?: string,
  ) => Promise<boolean>;
  logger: Logger;
  onerror?: (error: Error) => void;
}

/**
 * Owns the inbound protocol workflow for the server: parsing, capability learning,
 * authorization gating, request decoration, and middleware dispatch.
 */
export class ServerInboundCoordinator {
  private inboundNotificationDispatcher?: InboundNotificationDispatcher;
  private readonly deniedEventIds = new LruCache<true>(DEFAULT_LRU_SIZE);

  constructor(private deps: ServerInboundCoordinatorDeps) {}

  public setNotificationDispatcher(
    dispatcher: InboundNotificationDispatcher,
  ): void {
    this.inboundNotificationDispatcher = dispatcher;
  }

  public setSupportedPaymentInteraction(
    mode: PaymentInteractionPolicy | undefined,
  ): void {
    this.deps.supportedPaymentInteraction = mode;
  }

  /**
   * Authorizes and processes an incoming Nostr event, handling message validation,
   * client authorization, session management, and optional client public key injection.
   */
  public async authorizeAndProcessEvent(
    event: NostrEvent,
    isEncrypted: boolean,
    mcpMessage: JSONRPCMessage,
    wrapKind?: number,
  ): Promise<void> {
    try {
      const inboundMessage: JSONRPCMessage = mcpMessage;

      // CEP-75: never trust a client-supplied identity, whether or not this
      // transport implements authorization.
      stripAuthPubkey(inboundMessage);

      // Already-accepted events must not re-run gate side effects before the
      // post-authorization dedup claim below.
      if (this.deps.seenEventIds.has(event.id)) {
        return;
      }

      // CEP-75: verify any authorization tag and resolve the effective
      // identity before key-based access checks run.
      let authPubkey: string | undefined;
      const gate = this.deps.authorizationGate;
      if (gate) {
        const decision = await gate.evaluate(event, inboundMessage);
        if (decision.kind === 'drop') {
          this.deps.logger.debug(
            'Dropped notification from unauthorized transport key',
            { pubkey: event.pubkey, eventId: event.id },
          );
          return;
        }
        if (decision.kind === 'reject') {
          this.rejectAuthorizationRequired(
            event,
            inboundMessage,
            decision.reason,
            isEncrypted,
            wrapKind,
          );
          return;
        }
        authPubkey = decision.authPubkey;
      }

      const authDecision = await this.deps.authorizationPolicy.authorize(
        authPubkey ?? event.pubkey,
        mcpMessage,
      );

      if (!authDecision.allowed && gate && !authPubkey) {
        // An unbound key that fails the identity check can still authorize.
        this.deps.subscriptionStore.removeForClient(event.pubkey);
        this.rejectAuthorizationRequired(
          event,
          inboundMessage,
          'missing',
          isEncrypted,
          wrapKind,
        );
        return;
      }

      if (!authDecision.allowed) {
        this.handleUnauthorizedMessage(
          event,
          isEncrypted,
          mcpMessage,
          authDecision,
          wrapKind,
        );
        return;
      }

      // Claim after authorization so unauthorized senders cannot fill or flush
      // the dedup cache; the cache caps per-sender footprint and fails closed at
      // global capacity.
      if (this.deps.seenEventIds.has(event.id)) {
        this.deps.logger.debug('Skipping duplicate inbound event', {
          eventId: event.id,
          pubkey: event.pubkey,
        });
        return;
      }
      if (
        !this.deps.seenEventIds.add(
          event.id,
          event.created_at,
          event.pubkey,
        )
      ) {
        this.deps.logger.warn('Dropping inbound event: dedup cache rejected it', {
          eventId: event.id,
          pubkey: event.pubkey,
          createdAt: event.created_at,
          cacheSize: this.deps.seenEventIds.size,
        });
        return;
      }

      const session = this.deps.getOrCreateClientSession(
        event.pubkey,
        isEncrypted,
      );
      const hadLearnedOversizedSupport = session.supportsOversizedTransfer;
      const discoveredCapabilities = learnPeerCapabilities(event.tags);
      session.supportsEncryption ||= discoveredCapabilities.supportsEncryption;
      session.supportsEphemeralEncryption ||=
        discoveredCapabilities.supportsEphemeralEncryption;
      session.supportsOversizedTransfer ||=
        this.deps.oversizedEnabled &&
        discoveredCapabilities.supportsOversizedTransfer;
      session.supportsOpenStream ||=
        this.deps.openStreamEnabled &&
        discoveredCapabilities.supportsOpenStream;

      const shouldSendAccept = !hadLearnedOversizedSupport;

      const clientPmis = event.tags
        .filter((tag) => tag[0] === 'pmi' && typeof tag[1] === 'string')
        .map((tag) => tag[1] as string);

      const serverSupportsExplicitGating =
        this.deps.supportedPaymentInteraction === 'optional';

      const paymentInteractionTag = event.tags.find(
        (tag) =>
          tag[0] === NOSTR_TAGS.PAYMENT_INTERACTION &&
          typeof tag[1] === 'string',
      );

      const requestedMode = paymentInteractionTag?.[1];
      const isUnsupportedMode =
        requestedMode !== undefined &&
        requestedMode !== 'transparent' &&
        requestedMode !== 'explicit_gating';

      // CEP-8 renegotiation: a fresh `initialize` request signals a new session
      // negotiation (stateful clients send it on every reconnect). Clear any
      // previously established payment-interaction state so the block below
      // re-derives the effective mode from this request's tags. Pure-stateless
      // clients never send `initialize`; they rely on the upsert path below.
      // An unsupported mode is a rejected upsert: CEP-8 requires the session's
      // effective mode to be left unchanged, so it must not reset state either.
      if (
        isJSONRPCRequest(mcpMessage) &&
        mcpMessage.method === INITIALIZE_METHOD &&
        !isUnsupportedMode
      ) {
        session.requestedPaymentInteraction = undefined;
        session.effectivePaymentInteraction = undefined;
        session.hasDisclosedPaymentInteraction = undefined;
      }

      // CEP-8 mid-session upsert: `payment_interaction` MAY appear on any direct
      // client→server message to establish or change the session's mode; an
      // absent tag inherits the current effective mode. The effective mode is
      // re-disclosed on the next response only when it actually changes.
      if (paymentInteractionTag) {
        const mode = paymentInteractionTag[1];
        const prevEffective = session.effectivePaymentInteraction;
        const applyEffective = (next: PaymentInteractionMode): void => {
          if (next !== prevEffective) {
            session.effectivePaymentInteraction = next;
            session.hasDisclosedPaymentInteraction = false;
          }
        };

        if (mode === 'transparent' || mode === 'explicit_gating') {
          session.requestedPaymentInteraction = mode as PaymentInteractionMode;

          if (mode === 'explicit_gating' && !serverSupportsExplicitGating) {
            applyEffective('transparent');

            if (isJSONRPCRequest(inboundMessage)) {
              const errorResponse: JSONRPCErrorResponse = {
                jsonrpc: '2.0',
                id: inboundMessage.id,
                error: {
                  code: UNSUPPORTED_PAYMENT_INTERACTION_ERROR_CODE,
                  message:
                    'Unsupported payment_interaction mode: explicit_gating',
                  // CEP-8 effective-mode disclosure: requested + supported modes.
                  data: {
                    requested: mode,
                    supported: ['transparent'],
                  },
                },
              };
              const tags = this.deps.createResponseTags(event.pubkey, event.id);
              this.deps
                .sendMcpMessage(
                  errorResponse,
                  event.pubkey,
                  CTXVM_MESSAGES_KIND,
                  tags,
                  isEncrypted,
                  undefined,
                  mirrorRequestWrapKind(
                    isEncrypted,
                    this.deps.giftWrapMode,
                    wrapKind,
                  ),
                )
                .catch((err) => {
                  this.deps.logger.error(
                    'Failed to send negotiation error response',
                    {
                      error: err instanceof Error ? err.message : String(err),
                    },
                  );
                });
              return;
            }
          }

          applyEffective(
            serverSupportsExplicitGating
              ? session.requestedPaymentInteraction
              : 'transparent',
          );
        } else {
          // CEP-8: an unsupported payment_interaction value MUST be rejected
          // with -32602 Invalid params and MUST leave the session's effective
          // mode unchanged. Notifications have no reply target, so only skip
          // applying the unknown mode.
          if (isJSONRPCRequest(inboundMessage)) {
            const supported: PaymentInteractionMode[] =
              serverSupportsExplicitGating
                ? ['transparent', 'explicit_gating']
                : ['transparent'];
            const errorResponse: JSONRPCErrorResponse = {
              jsonrpc: '2.0',
              id: inboundMessage.id,
              error: {
                code: UNSUPPORTED_PAYMENT_INTERACTION_ERROR_CODE,
                message: `Unsupported payment_interaction mode: ${String(mode)}`,
                data: {
                  requested: mode,
                  supported,
                },
              },
            };
            const tags = this.deps.createResponseTags(event.pubkey, event.id);
            this.deps
              .sendMcpMessage(
                errorResponse,
                event.pubkey,
                CTXVM_MESSAGES_KIND,
                tags,
                isEncrypted,
                undefined,
                mirrorRequestWrapKind(
                  isEncrypted,
                  this.deps.giftWrapMode,
                  wrapKind,
                ),
              )
              .catch((err) => {
                this.deps.logger.error(
                  'Failed to send unknown payment_interaction error response',
                  {
                    error: err instanceof Error ? err.message : String(err),
                  },
                );
              });
            return;
          }
        }
      }

      const ctx = {
        clientPubkey: event.pubkey,
        authPubkey,
        clientPmis: clientPmis.length > 0 ? clientPmis : undefined,
        paymentInteraction:
          session.effectivePaymentInteraction ?? 'transparent',
      };
      const middlewares = this.deps.inboundMiddlewares;

      const dispatch = async (
        index: number,
        msg: JSONRPCMessage,
      ): Promise<boolean> => {
        const mw = middlewares[index];
        if (!mw) {
          const forwarded = await this.deps.forwardMessage(
            msg,
            event.pubkey,
            authPubkey,
          );
          if (forwarded) {
            this.trackSubscription(msg, event.pubkey);
          }
          return forwarded;
        }
        let forwarded = false;
        await mw(msg, ctx, async (nextMsg) => {
          forwarded = await dispatch(index + 1, nextMsg);
        });
        return forwarded;
      };

      if (isJSONRPCRequest(inboundMessage)) {
        this.handleIncomingRequest(
          event,
          event.id,
          inboundMessage,
          event.pubkey,
          wrapKind,
          authPubkey,
        );

        if (this.deps.shouldInjectRequestEventId) {
          injectRequestEventId(inboundMessage, event.id);
        }

        if (this.deps.injectClientPubkey) {
          injectClientPubkey(inboundMessage, event.pubkey);
        }

        if (authPubkey) {
          injectAuthPubkey(inboundMessage, authPubkey);
        }
      } else if (isJSONRPCNotification(inboundMessage)) {
        this.handleIncomingNotification(event.pubkey, inboundMessage);

        const intercepted = this.inboundNotificationDispatcher?.tryIntercept(
          inboundMessage,
          {
            event,
            session,
            shouldSendAccept,
            isEncrypted,
            wrapKind,
            authPubkey,
          },
          (msg) => dispatch(0, msg),
        );
        if (intercepted) return;

        if (authPubkey) {
          injectAuthPubkey(inboundMessage, authPubkey);
        }
      }

      void dispatch(0, inboundMessage)
        .then((forwarded) => {
          if (!forwarded) {
            this.cleanupDroppedRequest(inboundMessage);
          }
        })
        .catch((err: unknown) => {
          this.deps.logger.error('Error in inboundMiddleware chain', {
            error: err instanceof Error ? err.message : String(err),
            eventId: event.id,
            pubkey: event.pubkey,
          });
          this.deps.onerror?.(
            err instanceof Error ? err : new Error('inboundMiddleware failed'),
          );
          // A failed chain never forwards and (normally) never responds: the
          // request's reserved state must be released here too, or it leaks.
          this.cleanupDroppedRequest(inboundMessage);
        });
    } catch (error) {
      this.deps.logger.error('Error in authorizeAndProcessEvent', {
        error: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
        eventId: event.id,
        pubkey: event.pubkey,
      });
      this.deps.onerror?.(
        error instanceof Error ? error : new Error(String(error)),
      );
    }
  }

  /**
   * Answers a request with CEP-75 `-32044 Authorization Required`. The reply
   * carries the server's discovery baseline, since it is often the first
   * direct message of a session. Notifications get no reply.
   */
  private rejectAuthorizationRequired(
    event: NostrEvent,
    message: JSONRPCMessage,
    reason: AuthorizationRequiredReason,
    isEncrypted: boolean,
    wrapKind?: number,
  ): void {
    if (!isJSONRPCRequest(message)) {
      return;
    }
    // Claim only deniedEventIds (not seenEventIds): a later fresh authorization
    // still works, while relay replays of a rejected event do not consume reply
    // budget or emit repeated errors.
    if (this.deniedEventIds.has(event.id)) return;
    this.deniedEventIds.set(event.id, true);

    const gate = this.deps.authorizationGate;
    // Replies cost an encrypt and a publish per unauthenticated event; past
    // the budget the request is still rejected, just without a reply.
    if (gate && !gate.allowRejectionReply(event.pubkey)) {
      this.deps.logger.debug('Authorization reply budget exhausted', {
        pubkey: event.pubkey,
        eventId: event.id,
      });
      return;
    }
    const errorResponse = createAuthorizationRequiredError(
      message.id,
      reason,
      gate?.maxLifetime,
    );
    const tags = [
      ...this.deps.createResponseTags(event.pubkey, event.id),
      ...(this.deps.getAuthorizationRejectionTags?.() ?? []),
    ];
    this.deps
      .sendMcpMessage(
        errorResponse,
        event.pubkey,
        CTXVM_MESSAGES_KIND,
        tags,
        isEncrypted,
        undefined,
        mirrorRequestWrapKind(isEncrypted, this.deps.giftWrapMode, wrapKind),
      )
      .catch((err) => {
        this.deps.logger.error('Failed to send authorization required error', {
          error: err instanceof Error ? err.message : String(err),
          pubkey: event.pubkey,
          eventId: event.id,
        });
        this.deps.onerror?.(
          err instanceof Error ? err : new Error(String(err)),
        );
      });
  }

  /**
   * Re-authorizes a message reassembled from transport frames before dispatch.
   * Returns false after applying normal denial handling when rejected.
   */
  public async authorizeReassembledMessage(
    event: NostrEvent,
    isEncrypted: boolean,
    message: JSONRPCMessage,
    wrapKind?: number,
    authPubkey?: string,
  ): Promise<boolean> {
    const authDecision = await this.deps.authorizationPolicy.authorize(
      authPubkey ?? event.pubkey,
      message,
    );
    if (!authDecision.allowed && this.deps.authorizationGate && !authPubkey) {
      this.rejectAuthorizationRequired(
        event,
        message,
        'missing',
        isEncrypted,
        wrapKind,
      );
      return false;
    }
    if (!authDecision.allowed) {
      this.handleUnauthorizedMessage(
        event,
        isEncrypted,
        message,
        authDecision,
        wrapKind,
      );
      return false;
    }
    return true;
  }

  private handleUnauthorizedMessage(
    event: NostrEvent,
    isEncrypted: boolean,
    mcpMessage: JSONRPCMessage,
    authDecision: AuthorizationDecision,
    wrapKind?: number,
  ): void {
    // Suppress duplicate delivery noise (and repeated signed Unauthorized
    // replies) with a bounded cache. Only checked on the denial path so a
    // later allowlist change can still process the same event when allowed.
    if (this.deniedEventIds.has(event.id)) {
      this.deps.logger.debug('Skipping duplicate unauthorized event', {
        eventId: event.id,
        pubkey: event.pubkey,
      });
      return;
    }
    this.deniedEventIds.set(event.id, true);

    // A denied pubkey is a revocation: drop its subscriptions now instead
    // of letting it keep receiving resource updates until session eviction.
    this.deps.subscriptionStore.removeForClient(event.pubkey);
    this.deps.logger.error(
      `Unauthorized message from ${event.pubkey}, message: ${JSON.stringify(mcpMessage)}. Ignoring.`,
    );

    if (
      'shouldReplyUnauthorized' in authDecision &&
      authDecision.shouldReplyUnauthorized &&
      isJSONRPCRequest(mcpMessage)
    ) {
      const errorResponse: JSONRPCErrorResponse = {
        jsonrpc: '2.0',
        id: mcpMessage.id,
        error: {
          code: -32000,
          message: 'Unauthorized',
        },
      };

      const tags = this.deps.createResponseTags(event.pubkey, event.id);
      this.deps
        .sendMcpMessage(
          errorResponse,
          event.pubkey,
          CTXVM_MESSAGES_KIND,
          tags,
          isEncrypted,
          undefined,
          mirrorRequestWrapKind(
            isEncrypted,
            this.deps.giftWrapMode,
            wrapKind,
          ),
        )
        .catch((err) => {
          this.deps.logger.error('Failed to send unauthorized response', {
            error: err instanceof Error ? err.message : String(err),
            pubkey: event.pubkey,
            eventId: event.id,
          });
          this.deps.onerror?.(
            new Error(`Failed to send unauthorized response: ${err}`),
          );
        });
    }

  }

  /**
   * Handles incoming requests with correlation tracking.
   */
  public handleIncomingRequest(
    event: NostrEvent,
    eventId: string,
    request: JSONRPCRequest,
    clientPubkey: string,
    wrapKind?: number,
    authPubkey?: string,
  ): void {
    const originalRequestId = request.id;
    request.id = eventId;

    const progressToken = request.params?._meta?.progressToken;
    this.deps.correlationStore.registerEventRoute(
      eventId,
      clientPubkey,
      originalRequestId,
      progressToken ? String(progressToken) : undefined,
      wrapKind,
      this.deps.shouldInjectRequestEventId ? event : undefined,
      authPubkey,
    );

    // Create the CEP-41 open-stream writer and bind it to the request's
    // `_meta.stream` at the single creation site, keyed by the same `eventId`
    // used for response correlation. Attaching here — rather than back in
    // authorizeAndProcessEvent() — guarantees every inbound request path that
    // flows through handleIncomingRequest exposes the stream to the tool,
    // including oversized (CEP-22) reassembly, which re-enters here without
    // passing back through authorizeAndProcessEvent().
    const openStreamWriter = this.deps.openStreamFactory.createWriterIfEnabled(
      eventId,
      clientPubkey,
      progressToken ? String(progressToken) : undefined,
    );
    // Mirror the output-writer binding for the input side: a request whose
    // token may carry a client-started stream exposes a lazy chunk iterator,
    // so tools can consume streamed input symmetrically to `stream`.
    const inputStream = progressToken
      ? this.deps.openStreamFactory.inputStreamIfEnabled(
          clientPubkey,
          String(progressToken),
        )
      : undefined;
    if (openStreamWriter || inputStream) {
      const params = request.params ?? {};
      request.params = params;
      const meta = params._meta ?? {};
      params._meta = meta;
      if (openStreamWriter) {
        (meta as { stream?: OpenStreamWriter }).stream = openStreamWriter;
      }
      if (inputStream) {
        (
          meta as {
            inputStream?: AsyncIterable<{ value: string; chunkIndex: number }>;
          }
        ).inputStream = inputStream;
      }
    }
  }

  /**
   * Records a resource subscription for a request that actually reached the
   * server. Requests swallowed by middleware never get here, so a dropped
   * subscribe/unsubscribe cannot leave phantom subscription state behind.
   */
  private trackSubscription(
    message: JSONRPCMessage,
    clientPubkey: string,
  ): void {
    if (!isJSONRPCRequest(message)) {
      return;
    }
    const resourceUri = message.params?.uri;
    if (typeof resourceUri !== 'string') {
      return;
    }
    if (message.method === 'resources/subscribe') {
      this.deps.subscriptionStore.subscribe(clientPubkey, resourceUri);
    } else if (message.method === 'resources/unsubscribe') {
      this.deps.subscriptionStore.unsubscribe(clientPubkey, resourceUri);
    }
  }

  /**
   * Cleans up per-request state reserved for a request that was dropped by
   * middleware or failed the chain. Single owner: releases the correlation
   * route and the open-stream writer reservation together, since a dropped
   * request never produces the normal-path response that would reap them.
   */
  public cleanupDroppedRequest(message: JSONRPCMessage): void {
    if (!isJSONRPCRequest(message)) {
      return;
    }
    const eventId = String(message.id);
    this.deps.correlationStore.popEventRoute(eventId);
    this.deps.openStreamFactory.releaseUnusedWriter(eventId);
  }

  /**
   * Handles incoming notifications.
   */
  public handleIncomingNotification(
    clientPubkey: string,
    notification: JSONRPCMessage,
  ): void {
    if (
      isJSONRPCNotification(notification) &&
      notification.method === NOTIFICATIONS_INITIALIZED_METHOD
    ) {
      this.deps.sessionStore.markInitialized(clientPubkey);
    }
  }
}
