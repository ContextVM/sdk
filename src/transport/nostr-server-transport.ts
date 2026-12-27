import {
  type ListToolsResult,
  isJSONRPCNotification,
  type JSONRPCMessage,
  type JSONRPCResponse,
  isJSONRPCResultResponse,
  isJSONRPCErrorResponse,
  JSONRPCErrorResponse,
} from '@contextvm/mcp-sdk/types.js';
import type { Transport } from '@contextvm/mcp-sdk/shared/transport';
import {
  BaseNostrTransport,
  BaseNostrTransportOptions,
} from './base-nostr-transport.js';
import {
  CTXVM_MESSAGES_KIND,
  DEFAULT_LRU_SIZE,
  DEFAULT_TIMEOUT_MS,
  NOSTR_TAGS,
} from '../core/index.js';
import { NostrEvent } from 'nostr-tools';
import { LogLevel } from '../core/utils/logger.js';
import { withTimeout } from '../core/utils/utils.js';
import { CorrelationStore } from './nostr-server/correlation-store.js';
import {
  SubscriptionStore,
  type ResourceSubscriptionMatcher,
} from './nostr-server/subscription-store.js';
import { ClientSession, SessionStore } from './nostr-server/session-store.js';
import { LruCache } from '../core/utils/lru-cache.js';
import { EventDedupCache } from './event-dedup-cache.js';
import {
  type EventFreshness,
  resolveEventFreshness,
} from './inbound-event-validation.js';
import { ApplesauceRelayPool } from '../relay/applesauce-relay-pool.js';
import {
  AuthorizationPolicy,
  CapabilityExclusion,
} from './nostr-server/authorization-policy.js';
import {
  AnnouncementManager,
  type ProfileMetadata,
  type ServerInfo,
} from './nostr-server/announcement-manager.js';
import type { RelayHandler } from '../core/interfaces.js';
import {
  OversizedTransferReceiver,
  type TransferPolicy,
} from './oversized-transfer/index.js';
import {
  DEFAULT_CHUNK_SIZE,
  DEFAULT_OVERSIZED_THRESHOLD,
} from './oversized-transfer/constants.js';
import { ServerCapabilityNegotiator } from './capability-negotiator.js';
import type { OpenStreamTransportPolicy } from './open-stream-policy.js';
import { InboundNotificationDispatcher } from './nostr-server/inbound-notification-dispatcher.js';
import { OutboundResponseRouter } from './nostr-server/outbound-response-router.js';
import { OutboundNotificationBroadcaster } from './nostr-server/outbound-notification-broadcaster.js';
import {
  ServerOpenStreamFactory,
  type ServerOpenStreamInfo,
} from './nostr-server/open-stream-factory.js';
import { ServerEventPipeline } from './nostr-server/event-pipeline.js';
import { ServerInboundCoordinator } from './nostr-server/inbound-coordinator.js';
import type { InboundMiddlewareFn } from './middleware.js';
import type { PaymentInteractionPolicy } from '../payments/types.js';
import {
  TransportAuthorizationGate,
  type TransportAuthorizationOptions,
} from './nostr-server/transport-authorization.js';

export type { InboundMiddlewareFn } from './middleware.js';
export type { ResourceSubscriptionMatcher } from './nostr-server/subscription-store.js';
export type { TransportAuthorizationOptions } from './nostr-server/transport-authorization.js';

/**
 * Context delivered with each client message by
 * `NostrServerTransport.onmessageWithContext`.
 */
export interface ServerMessageContext {
  /** The transport key that signed the message (CEP-16 `clientPubkey`). */
  clientPubkey: string;
  /** The CEP-75 identity the transport key acts for, when authorized. */
  authPubkey?: string;
}
/**
 * Options for configuring the NostrServerTransport.
 */
export interface NostrServerTransportOptions extends BaseNostrTransportOptions {
  serverInfo?: ServerInfo;
  /** Optional NIP-01 kind:0 profile metadata for server identity (CEP-23). Opt-in. */
  profileMetadata?: ProfileMetadata;
  /**
   * @deprecated Use `isAnnouncedServer` instead. `isPublicServer` will be removed in a future version.
   */
  isPublicServer?: boolean;
  /**
   * Whether this server publishes public announcement events on Nostr for relay-based discovery.
   * When true, the server publishes kinds 11316-11320 events describing its capabilities.
   * Does not by itself determine access control — use `allowedPublicKeys` for that.
   * @default false
   */
  isAnnouncedServer?: boolean;
  /** Whether to publish kind 10002 relay list metadata. @default true */
  publishRelayList?: boolean;
  /** Explicit relay URLs to advertise in kind 10002. Falls back to relayHandler.getRelayUrls() when omitted. */
  relayListUrls?: string[];
  /** Additional relays used only as discoverability publication targets. */
  bootstrapRelayUrls?: readonly string[];
  allowedPublicKeys?: string[];
  /** Optional callback for dynamic public key authorization. Returns true to allow the pubkey. */
  isPubkeyAllowed?: (clientPubkey: string) => boolean | Promise<boolean>;
  /** List of capabilities that are excluded from public key whitelisting requirements */
  excludedCapabilities?: CapabilityExclusion[];
  /** Optional callback for dynamic capability exclusions. Returns true to bypass pubkey authorization. */
  isCapabilityExcluded?: (
    exclusion: CapabilityExclusion,
  ) => boolean | Promise<boolean>;
  /** Log level for the NostrServerTransport: 'debug' | 'info' | 'warn' | 'error' | 'silent' */
  logLevel?: LogLevel;
  /** Maximum number of client sessions to keep in memory. @default 1000 */
  maxSessions?: number;
  /**
   * Resolve server-defined parent/sub-resource relationships for resource updates.
   * Exact URI subscriptions always match, even when this callback is omitted.
   * The callback is only called for different subscribed and updated URIs.
   */
  matchesSubResource?: ResourceSubscriptionMatcher;
  /**
   * Whether to inject the client's public key into the _meta field of incoming messages.
   * @default false
   */
  injectClientPubkey?: boolean;

  /**
   * Whether to inject the inbound request event ID into the `_meta` field of
   * incoming request messages.
   * @default false
   */
  injectRequestEventId?: boolean;

  /**
   * Optional callback invoked when a client session is evicted.
   * Useful for external resource cleanup (e.g., per-client MCP transport sessions).
   */
  onClientSessionEvicted?: (ctx: {
    clientPubkey: string;
    session: ClientSession;
  }) => void | Promise<void>;

  /**
   * Optional inbound middleware hook to gate or transform messages before they are
   * forwarded to MCP server code via `onmessage` / `onmessageWithContext`.
   */
  inboundMiddleware?: (
    message: JSONRPCMessage,
    ctx: { clientPubkey: string },
    forward: (message: JSONRPCMessage) => Promise<void>,
  ) => Promise<void>;
  /** Options controlling CEP-22 oversized payload transfer. */
  oversizedTransfer?: {
    /** Whether oversized transfer is enabled. @default true */
    enabled?: boolean;
    /**
     * Byte threshold at which the server proactively fragments a response.
     * @default DEFAULT_OVERSIZED_THRESHOLD (48 000)
     */
    thresholdBytes?: number;
    /** Per-chunk data size in bytes. @default DEFAULT_CHUNK_SIZE (48 000) */
    chunkSizeBytes?: number;
    /** Receiver-side admission policy. */
    policy?: TransferPolicy;
  };
  /** Options controlling CEP-41 open-ended stream transfer. */
  openStream?: {
    /** Whether open stream transfer is enabled. @default false */
    enabled?: boolean;
    /** Receiver/session policy reserved for CEP-41 stream lifecycle limits. */
    policy?: OpenStreamTransportPolicy;
  };
  /**
   * CEP-75 transport key authorization. When set, the server verifies
   * `authorization` tags, binds transport keys to user identities, injects
   * `params._meta.authPubkey`, and (in `required` mode) answers requests from
   * unauthorized keys with `-32044`. Pubkey allowlists then list identities.
   */
  authorization?: TransportAuthorizationOptions;
}

export type ListToolsResultTransformer = (
  result: ListToolsResult,
) => ListToolsResult;

export type ListToolsAnnouncementTagsProducer = (
  result: ListToolsResult,
) => string[][];

/**
 * A server-side transport layer for CTXVM that uses Nostr events for communication.
 * This transport listens for incoming MCP requests via Nostr events and can send
 * responses back to the originating clients. It handles all request/response correlation
 * internally, making it a standalone MCP transport that works over Nostr.
 */
export class NostrServerTransport
  extends BaseNostrTransport
  implements Transport
{
  /**
   * Delivery callbacks. For client messages BOTH fire — `onmessage` for MCP
   * `Transport` conformance, `onmessageWithContext` to carry the Nostr
   * `clientPubkey`. Contextless announcements fire `onmessage` only. Consumers
   * that set BOTH must forward from exactly one handler, otherwise every
   * request is dispatched twice. See `NostrMCPGateway` and `withClientPayments`
   * for the established pattern.
   */
  public onmessage?: (message: JSONRPCMessage) => void;
  public onmessageWithContext?: (
    message: JSONRPCMessage,
    ctx: ServerMessageContext,
  ) => void;
  public onclose?: () => void;
  public onerror?: (error: Error) => void;

  private readonly sessionStore: SessionStore;
  private readonly correlationStore: CorrelationStore;
  private readonly subscriptionStore: SubscriptionStore;
  private readonly authorizationPolicy: AuthorizationPolicy;
  private readonly authorizationGate?: TransportAuthorizationGate;
  private readonly announcementManager: AnnouncementManager;
  private readonly injectClientPubkey: boolean;
  private readonly shouldInjectRequestEventId: boolean;
  private readonly onClientSessionEvicted:
    | ((ctx: {
        clientPubkey: string;
        session: ClientSession;
      }) => void | Promise<void>)
    | undefined;
  private readonly inboundMiddlewares: InboundMiddlewareFn[] = [];
  /** Aborted at the top of `close()`; see `closeSignal`. */
  private readonly closeController = new AbortController();
  private readonly listToolsResultTransformers: ListToolsResultTransformer[] =
    [];
  private readonly listToolsAnnouncementTagsProducers: ListToolsAnnouncementTagsProducer[] =
    [];

  /**
   * Tier 1: Fast-path pre-decrypt dedup for outer gift-wrap envelopes
   * (kinds 1059 / 21059). Bounded by count because NIP-59 randomizes outer timestamps.
   */
  private readonly seenOuterEventIds = new LruCache<true>(DEFAULT_LRU_SIZE);

  /**
   * Tier 2: Authoritative age-bounded dedup for verified inner and unencrypted
   * events, claimed after authorization. Retention matches the freshness window.
   */
  private readonly seenEventIds: EventDedupCache;
  private readonly freshness: EventFreshness;
  private startedAt = Math.floor(Date.now() / 1000);

  /** Receives inbound oversized-transfer frames from clients (client→server requests). */
  private readonly oversizedReceiver: OversizedTransferReceiver;

  // Oversized-transfer sender settings (for server→client responses)
  private readonly oversizedEnabled: boolean;
  private readonly oversizedThreshold: number;
  private readonly oversizedChunkSize: number;
  private readonly openStreamEnabled: boolean;
  private readonly capabilityNegotiator: ServerCapabilityNegotiator;
  private readonly openStreamFactory: ServerOpenStreamFactory;
  private readonly eventPipeline: ServerEventPipeline;
  private serverPubkey?: string;
  private readonly inboundCoordinator: ServerInboundCoordinator;
  private readonly inboundNotificationDispatcher: InboundNotificationDispatcher;
  private readonly outboundResponseRouter: OutboundResponseRouter;
  private readonly outboundNotificationBroadcaster: OutboundNotificationBroadcaster;

  constructor(options: NostrServerTransportOptions) {
    super('nostr-server-transport', options);
    this.injectClientPubkey = options.injectClientPubkey ?? false;
    this.shouldInjectRequestEventId = options.injectRequestEventId ?? false;
    this.onClientSessionEvicted = options.onClientSessionEvicted;
    if (options.inboundMiddleware) {
      this.inboundMiddlewares.push(options.inboundMiddleware);
    }

    this.freshness = resolveEventFreshness(options.eventFreshness);
    this.seenEventIds = new EventDedupCache(this.freshness.maxAgeSeconds);

    // Initialize authorization policy
    this.authorizationPolicy = new AuthorizationPolicy({
      allowedPublicKeys: options.allowedPublicKeys
        ? new Set(options.allowedPublicKeys)
        : undefined,
      isPubkeyAllowed: options.isPubkeyAllowed,
      excludedCapabilities: options.excludedCapabilities,
      isCapabilityExcluded: options.isCapabilityExcluded,
      isAnnouncedServer: options.isAnnouncedServer ?? options.isPublicServer,
      isStreamOwner: (clientPubkey, progressToken) =>
        this.openStreamFactory.ownsStream(clientPubkey, progressToken),
    });

    this.subscriptionStore = new SubscriptionStore();

    // Initialize session store with eviction callback for correlation cleanup
    this.sessionStore = new SessionStore({
      maxSessions: options.maxSessions ?? 1000,
      onSessionEvicted: (clientPubkey, session) => {
        // Eviction is final for the session's routes. In-flight paid requests
        // survive via route snapshots captured at invoice issuance
        // (capturePaymentRouteSnapshot), so no veto/recreate is needed here.
        // (Re-inserting into the session LRU from inside its own eviction
        // callback would also corrupt the cache's capacity accounting.)
        const removedCount =
          this.correlationStore.removeRoutesForClient(clientPubkey);
        this.subscriptionStore.removeForClient(clientPubkey);
        this.logger.info(
          `Evicted session for ${clientPubkey} (removed ${removedCount} routes)`,
        );

        if (this.onClientSessionEvicted) {
          Promise.resolve(
            this.onClientSessionEvicted({ clientPubkey, session }),
          ).catch((error) => {
            this.logger.error('Error in onClientSessionEvicted callback', {
              error: error instanceof Error ? error.message : String(error),
              clientPubkey,
            });
          });
        }
      },
    });

    // Initialize correlation store with bounded event routes
    // Progress tokens use a Map (lifecycle-coupled to routes, no separate bound needed)
    this.correlationStore = new CorrelationStore({
      maxEventRoutes: 10000,
      onEventRouteEvicted: (eventId, route) => {
        this.logger.debug(`Evicted event route for ${eventId}`, {
          clientPubkey: route.clientPubkey,
        });
      },
    });

    // Initialize announcement manager
    this.announcementManager = new AnnouncementManager({
      serverInfo: options.serverInfo,
      profileMetadata: options.profileMetadata,
      encryptionMode: this.encryptionMode,
      giftWrapMode: this.giftWrapMode,
      extraCommonTags: [],
      pricingTags: [],
      publishRelayList: options.publishRelayList,
      relayListUrls: options.relayListUrls,
      bootstrapRelayUrls: options.bootstrapRelayUrls,
      transformListToolsResult: (result) =>
        this.applyListToolsResultTransformers(result),
      getListToolsAnnouncementTags: (result) =>
        this.buildListToolsAnnouncementTags(result),
      onDispatchMessage: (message) => this.onmessage?.(message),
      onPublishEvent: (event) => this.publishEvent(event),
      onPublishEventToRelays: (event, relayUrls) =>
        this.publishEventToRelayUrls(event, relayUrls),
      onSignEvent: (eventTemplate) => this.signer.signEvent(eventTemplate),
      onGetPublicKey: () => this.getPublicKey(),
      onGetRelayUrls: () => this.getRelayUrls(this.relayHandler),
      onSubscribe: (filters, onEvent) =>
        this.relayHandler.subscribe(filters, onEvent).then(() => undefined),
      logger: this.logger,
    });

    const ot = options.oversizedTransfer;
    this.oversizedEnabled = ot?.enabled ?? true;
    this.oversizedThreshold = ot?.thresholdBytes ?? DEFAULT_OVERSIZED_THRESHOLD;
    this.oversizedChunkSize = ot?.chunkSizeBytes ?? DEFAULT_CHUNK_SIZE;
    this.oversizedReceiver = new OversizedTransferReceiver(
      ot?.policy ?? {},
      this.logger,
    );
    this.openStreamEnabled = options.openStream?.enabled ?? false;

    // Advertise CEP-22 support so clients can skip the accept handshake.
    const internalCommonTags: string[][] = [];

    if (this.oversizedEnabled) {
      internalCommonTags.push([NOSTR_TAGS.SUPPORT_OVERSIZED_TRANSFER]);
    }

    if (this.openStreamEnabled) {
      internalCommonTags.push([NOSTR_TAGS.SUPPORT_OPEN_STREAM]);
    }

    if (options.authorization) {
      this.authorizationGate = new TransportAuthorizationGate({
        options: options.authorization,
        getServerPubkey: () => this.getPublicKey(),
        correlationStore: this.correlationStore,
        isRecognizedPubkey: (pubkey) =>
          this.authorizationPolicy.isRecognizedPubkey(pubkey),
        logger: this.logger,
      });
      internalCommonTags.push(...this.authorizationGate.getDiscoveryTags());
    }

    this.announcementManager.setInternalCommonTags(internalCommonTags);

    this.capabilityNegotiator = new ServerCapabilityNegotiator({
      getCommonTags: this.announcementManager.getCommonTags.bind(
        this.announcementManager,
      ),
      composeOutboundTags: this.composeOutboundTags.bind(this),
      giftWrapMode: this.giftWrapMode,
    });

    this.openStreamFactory = new ServerOpenStreamFactory({
      openStreamEnabled: this.openStreamEnabled,
      sendNotification: this.sendNotification.bind(this),
      resolveChunkSizeBytes: this.resolveOpenStreamChunkSizeBytes.bind(this),
      handleResponse: async (response) => {
        await this.outboundResponseRouter.route(response);
      },
      sessionStore: this.sessionStore,
      subscriptionStore: this.subscriptionStore,
      onClientSessionEvicted: this.onClientSessionEvicted,
      correlationStore: this.correlationStore,
      policy: options.openStream?.policy,
      logger: this.logger,
    });

    this.inboundCoordinator = new ServerInboundCoordinator({
      sessionStore: this.sessionStore,
      correlationStore: this.correlationStore,
      subscriptionStore: this.subscriptionStore,
      authorizationPolicy: this.authorizationPolicy,
      authorizationGate: this.authorizationGate,
      getAuthorizationRejectionTags: () => this.getAuthorizationRejectionTags(),
      seenEventIds: this.seenEventIds,
      openStreamFactory: this.openStreamFactory,
      inboundMiddlewares: this.inboundMiddlewares,
      injectClientPubkey: this.injectClientPubkey,
      shouldInjectRequestEventId: this.shouldInjectRequestEventId,
      oversizedEnabled: this.oversizedEnabled,
      openStreamEnabled: this.openStreamEnabled,
      giftWrapMode: this.giftWrapMode,
      sendMcpMessage: this.sendMcpMessage.bind(this),
      createResponseTags: (clientPubkey, requestId) =>
        this.createResponseTags(clientPubkey, String(requestId)),
      getOrCreateClientSession: this.getOrCreateClientSession.bind(this),
      // Both callbacks fire by design (MCP `Transport` contract + Nostr pubkey
      // context). Consumers that set both must forward exactly once — see
      // NostrMCPGateway / withClientPayments. Contextless announcements bypass
      // this path via `announcementManager.onDispatchMessage` (`onmessage` only).
      forwardMessage: async (
        msg: JSONRPCMessage,
        clientPubkey: string,
        authPubkey?: string,
      ) => {
        this.onmessage?.(msg);
        this.onmessageWithContext?.(
          msg,
          authPubkey ? { clientPubkey, authPubkey } : { clientPubkey },
        );
        return true;
      },
      logger: this.logger,
      onerror: (error) => this.onerror?.(error),
    });

    this.inboundNotificationDispatcher = new InboundNotificationDispatcher({
      openStreamReceiver: this.openStreamFactory.getReceiver(),
      oversizedReceiver: this.oversizedReceiver,
      openStreamFactory: this.openStreamFactory,
      correlationStore: this.correlationStore,
      sendNotification: this.sendNotification.bind(this),
      handleIncomingRequest: this.inboundCoordinator.handleIncomingRequest.bind(
        this.inboundCoordinator,
      ),
      handleIncomingNotification:
        this.inboundCoordinator.handleIncomingNotification.bind(
          this.inboundCoordinator,
        ),
      authorizeReassembledMessage:
        this.inboundCoordinator.authorizeReassembledMessage.bind(
          this.inboundCoordinator,
        ),
      cleanupDroppedRequest: this.inboundCoordinator.cleanupDroppedRequest.bind(
        this.inboundCoordinator,
      ),
      shouldInjectRequestEventId: this.shouldInjectRequestEventId,
      injectClientPubkey: this.injectClientPubkey,
      logger: this.logger,
      onerror: (error) => this.onerror?.(error),
    });

    this.inboundCoordinator.setNotificationDispatcher(
      this.inboundNotificationDispatcher,
    );

    this.outboundResponseRouter = new OutboundResponseRouter({
      correlationStore: this.correlationStore,
      sessionStore: this.sessionStore,
      announcementManager: this.announcementManager,
      openStreamFactory: this.openStreamFactory,
      oversizedConfig: {
        enabled: this.oversizedEnabled,
        threshold: this.oversizedThreshold,
        chunkSize: this.oversizedChunkSize,
      },
      applyListToolsResultTransformers:
        this.applyListToolsResultTransformers.bind(this),
      buildOutboundTags: this.capabilityNegotiator.buildOutboundTags.bind(
        this.capabilityNegotiator,
      ),
      createResponseTags: this.createResponseTags.bind(this),
      chooseGiftWrapKind:
        this.capabilityNegotiator.chooseOutboundGiftWrapKind.bind(
          this.capabilityNegotiator,
        ),
      sendMcpMessage: this.sendMcpMessage.bind(this),
      measurePublishedMcpMessageSize:
        this.measurePublishedMcpMessageSize.bind(this),
      resolveSafeOversizedChunkSize:
        this.resolveSafeOversizedChunkSize.bind(this),
      logger: this.logger,
      onerror: (error) => this.onerror?.(error),
    });

    this.outboundNotificationBroadcaster = new OutboundNotificationBroadcaster({
      correlationStore: this.correlationStore,
      sessionStore: this.sessionStore,
      subscriptionStore: this.subscriptionStore,
      matchesSubResource: options.matchesSubResource,
      sendNotification: this.sendNotification.bind(this),
      enqueueTask: this.taskQueue.add.bind(this.taskQueue),
      logger: this.logger,
      onerror: (error) => this.onerror?.(error),
    });

    this.eventPipeline = new ServerEventPipeline({
      signer: this.signer,
      seenOuterEventIds: this.seenOuterEventIds,
      encryptionMode: this.encryptionMode,
      giftWrapMode: this.giftWrapMode,
      getServerPubkey: () => this.getServerPubkey(),
      getStartedAt: () => this.startedAt,
      freshness: this.freshness,
      logger: this.logger,
      onerror: (error) => this.onerror?.(error),
    });
  }

  /**
   * Sets extra tags to include in server announcement + initialize response events.
   *
   * Intended for optional protocol extensions (e.g. CEP-8 PMI discovery).
   */
  public setAnnouncementExtraTags(tags: string[][]): void {
    this.announcementManager.setExtraCommonTags(tags);
  }

  /**
   * Sets pricing tags to include in server announcement + tools list announcement events.
   *
   * Intended for CEP-8 `cap` tag pricing advertisement.
   */
  public setAnnouncementPricingTags(tags: string[][]): void {
    this.announcementManager.setPricingTags(tags);
  }

  /**
   * Adds an inbound middleware function.
   *
   * Middleware runs in the order it is added.
   */
  public addInboundMiddleware(middleware: InboundMiddlewareFn): void {
    this.inboundMiddlewares.push(middleware);
  }

  /**
   * Signal aborted as soon as `close()` begins, before any teardown runs.
   *
   * Transport-owned, so it cannot be disarmed by consumers reassigning
   * `onclose`. Middleware uses it to cancel detached work such as in-flight
   * payment verification; it plugs straight into the `abortSignal` that
   * payment processors already accept.
   */
  public get closeSignal(): AbortSignal {
    return this.closeController.signal;
  }

  /**
   * Adds a transformer for `tools/list` results emitted by the server.
   *
   * Transformers are applied to direct responses and public announcement payloads.
   */
  public addListToolsResultTransformer(
    transformer: ListToolsResultTransformer,
  ): void {
    this.listToolsResultTransformers.push(transformer);
  }

  /**
   * Sets the supported payment interaction policy for this server.
   */
  public setSupportedPaymentInteraction(
    mode: PaymentInteractionPolicy | undefined,
  ): void {
    this.inboundCoordinator.setSupportedPaymentInteraction(mode);
  }

  /**
   * Adds a provider for extra tags on public tools/list announcement events.
   */
  public addListToolsAnnouncementTagsProducer(
    producer: ListToolsAnnouncementTagsProducer,
  ): void {
    this.listToolsAnnouncementTagsProducers.push(producer);
  }

  /**
   * Starts the transport, connecting to the relay and setting up event listeners
   * to receive incoming MCP requests.
   */
  public async start(): Promise<void> {
    try {
      // Execute independent async operations in parallel
      const [_connectionResult, pubkey] = await Promise.all([
        this.connect(),
        this.getPublicKey(),
      ]);
      this.serverPubkey = pubkey;
      this.startedAt = Math.floor(Date.now() / 1000);
      this.logger.info('Server pubkey:', pubkey);
      // Subscribe to events targeting this server's public key
      const filters = this.createSubscriptionFilters(pubkey);

      await this.subscribe(filters, async (event) => {
        try {
          await this.processIncomingEvent(event);
        } catch (error) {
          this.logger.error('Error processing incoming event', {
            error: error instanceof Error ? error.message : String(error),
            stack: error instanceof Error ? error.stack : undefined,
            eventId: event.id,
          });
          this.onerror?.(
            error instanceof Error ? error : new Error(String(error)),
          );
        }
      });

      if (this.authorizationPolicy.isAnnouncedServer) {
        await this.announcementManager.publishPublicAnnouncements();
      }

      await this.announcementManager.publishProfileMetadata();

      await this.announcementManager.publishRelayList();
    } catch (error) {
      this.onerror?.(error instanceof Error ? error : new Error(String(error)));
      this.logAndRethrowError('Error starting NostrServerTransport', error);
    }
  }

  /**
   * Closes the transport, disconnecting from the relay.
   */
  public async close(): Promise<void> {
    try {
      // Signal shutdown before any await: a payment verification that settles
      // during teardown must not forward, publish, or grant.
      this.closeController.abort();

      // Shutdown the task queue to prevent new tasks from being queued
      // and clear pending tasks to avoid operating on stale state
      await this.taskQueue.shutdown();

      this.unsubscribeAll();
      await this.disconnect();
      this.sessionStore.clear();
      this.correlationStore.clear();
      this.subscriptionStore.clear();
      this.seenOuterEventIds.clear();
      this.seenEventIds.clear();
      this.oversizedReceiver.clear();
      this.openStreamFactory.getReceiver().clear();
      this.openStreamFactory.clear();
      this.authorizationGate?.clear();
      this.onclose?.();
    } catch (error) {
      this.onerror?.(error instanceof Error ? error : new Error(String(error)));
      this.logAndRethrowError('Error closing NostrServerTransport', error);
    }
  }

  /**
   * Sends JSON-RPC messages over the Nostr transport.
   * @param message The JSON-RPC message to send.
   */
  public async send(message: JSONRPCMessage): Promise<void> {
    // Message type detection and routing
    if (isJSONRPCResultResponse(message) || isJSONRPCErrorResponse(message)) {
      await this.handleResponse(
        message as JSONRPCResponse | JSONRPCErrorResponse,
      );
    } else if (isJSONRPCNotification(message)) {
      await this.handleNotification(message);
    } else {
      this.onerror?.(new Error('Unknown message type in send()'));
    }
  }

  /**
   * Deletes server announcements and capability listings by publishing deletion events.
   * This method queries for existing announcement events and publishes deletion events (kind 5)
   * to remove them from the relay network.
   * @param reason Optional reason for deletion (default: 'Service offline').
   * @returns Promise that resolves to an array of deletion events that were published.
   */
  public async deleteAnnouncement(
    reason: string = 'Service offline',
  ): Promise<NostrEvent[]> {
    return await this.announcementManager.deleteAnnouncement(reason);
  }

  /**
   * Ends a transport key's CEP-75 binding before it expires (for example on
   * logout). The authorization event that created it cannot restore it.
   * @param transportPubkey The transport key to unbind.
   * @returns true when a binding was ended.
   */
  public endAuthorizationBinding(transportPubkey: string): boolean {
    return this.authorizationGate?.endBinding(transportPubkey) ?? false;
  }

  /**
   * Ends every CEP-75 binding acting for a user identity (for example when an
   * operator removes the user).
   * @param identityPubkey The user's identity pubkey.
   * @returns The transport keys whose bindings were ended.
   */
  public endAuthorizationForIdentity(identityPubkey: string): string[] {
    return this.authorizationGate?.endBindingsForIdentity(identityPubkey) ?? [];
  }

  /**
   * Returns the CEP-75 identity a transport key currently acts for, if any.
   * @param transportPubkey The transport key.
   */
  public getAuthorizedIdentity(transportPubkey: string): string | undefined {
    return this.authorizationGate?.getBoundIdentity(transportPubkey);
  }

  /**
   * Gets the inbound Nostr request event for an active request, if available.
   *
   * @param requestEventId The inbound signed Nostr request event ID.
   * @returns The signed Nostr request event or `undefined`.
   */
  public getNostrRequestEvent(requestEventId: string): NostrEvent | undefined {
    return this.correlationStore.getRequestEvent(requestEventId);
  }

  /**
   * Lists currently open server-side CEP-41 streams with resolved client
   * context, so consumers can inspect/attribute streams without reaching into
   * transport internals.
   */
  public getOpenStreams(): ServerOpenStreamInfo[] {
    return this.openStreamFactory.getOpenStreams();
  }

  /**
   * Gets or creates a client session with proper initialization.
   * @param clientPubkey The client's public key.
   * @param isEncrypted Whether the session uses encryption.
   * @returns The client session.
   */
  private getOrCreateClientSession(
    clientPubkey: string,
    isEncrypted: boolean,
  ): ClientSession {
    const [session, created] = this.sessionStore.getOrCreateSession(
      clientPubkey,
      isEncrypted,
    );
    if (created) {
      this.logger.info(`Session created for ${clientPubkey}`);
    }
    return session;
  }

  /**
   * CEP-75 discovery baseline for `-32044` rejections: the server name plus
   * the authorization discovery tags.
   */
  private getAuthorizationRejectionTags(): string[][] {
    const nameTags = this.announcementManager
      .getServerInfoTags()
      .filter((tag) => tag[0] === NOSTR_TAGS.NAME);
    return [...nameTags, ...(this.authorizationGate?.getDiscoveryTags() ?? [])];
  }

  private getRelayUrls(relayHandler: RelayHandler): string[] {
    return relayHandler.getRelayUrls();
  }

  private async publishEventToRelayUrls(
    event: NostrEvent,
    relayUrls: string[],
  ): Promise<void> {
    const relayPool = new ApplesauceRelayPool(relayUrls);
    try {
      await withTimeout(
        relayPool.connect(),
        DEFAULT_TIMEOUT_MS,
        'Connection to discoverability relays timed out',
      );

      const controller = new AbortController();
      try {
        await withTimeout(
          relayPool.publish(event, {
            abortSignal: controller.signal,
          }),
          DEFAULT_TIMEOUT_MS,
          'Publish event to discoverability relays timed out',
        );
      } finally {
        controller.abort();
      }
    } finally {
      await relayPool.disconnect().catch((error) => {
        this.logger.warn('Failed to disconnect discoverability relay pool', {
          error: error instanceof Error ? error.message : String(error),
          relayCount: relayUrls.length,
        });
      });
    }
  }

  /**
   * Handles response messages by finding the original request and routing back to client.
   * @param response The JSON-RPC response or error to send.
   */
  private applyListToolsResultTransformers(
    result: ListToolsResult,
  ): ListToolsResult {
    return this.listToolsResultTransformers.reduce(
      (currentResult, transformer) => transformer(currentResult),
      result,
    );
  }

  private buildListToolsAnnouncementTags(result: ListToolsResult): string[][] {
    return this.listToolsAnnouncementTagsProducers.flatMap((producer) =>
      producer(result),
    );
  }

  private async handleResponse(
    response: JSONRPCResponse | JSONRPCErrorResponse,
  ): Promise<void> {
    await this.outboundResponseRouter.route(response);
  }

  /**
   * Sends a targeted response explicitly bypassing the correlation store lookup.
   * Useful for middleware that needs to proactively reject requests without
   * letting them reach the MCP application.
   *
   * @param clientPubkey The target client's public key.
   * @param response The JSON-RPC response or error to send.
   * @param requestEventId The original Nostr event ID of the request being responded to.
   */
  public async sendTargetedResponse(
    clientPubkey: string,
    response: JSONRPCResponse | JSONRPCErrorResponse,
    requestEventId: string,
  ): Promise<void> {
    await this.outboundResponseRouter.routeTargeted(
      clientPubkey,
      response,
      requestEventId,
    );
  }

  /**
   * Handles notification messages with routing.
   * @param notification The JSON-RPC notification to send.
   */
  private async handleNotification(
    notification: JSONRPCMessage,
  ): Promise<void> {
    await this.outboundNotificationBroadcaster.broadcast(notification);
  }

  /**
   * Snapshots the correlation route (and current session) for a priced
   * request so the settled response can be delivered even if the route was
   * popped by duplicate-delivery cleanup or the idle paying client's session
   * was LRU-evicted while payment settled (CEP-8).
   */
  public capturePaymentRouteSnapshot(
    requestEventId: string,
    ttlMs: number,
  ): void {
    const route = this.correlationStore.getEventRoute(requestEventId);
    if (!route) {
      return;
    }
    const session = this.sessionStore.getSession(route.clientPubkey);
    this.correlationStore.captureRouteSnapshot(requestEventId, session, ttlMs);
  }

  /** Resolves a CEP-41 payload budget against the client's actual envelope. */
  private async resolveOpenStreamChunkSizeBytes(
    clientPubkey: string,
    progressToken: string,
  ): Promise<number> {
    const session = this.sessionStore.getSession(clientPubkey);
    if (!session) {
      throw new Error(`No active session found for client: ${clientPubkey}`);
    }

    const giftWrapKind = this.capabilityNegotiator.chooseOutboundGiftWrapKind({
      session,
    });
    return this.resolveSafeOversizedChunkSize({
      desiredChunkSizeBytes: this.oversizedChunkSize,
      maxPublishedEventBytes: this.oversizedThreshold,
      recipientPublicKey: clientPubkey,
      kind: CTXVM_MESSAGES_KIND,
      progressToken,
      progress: 2,
      tags: this.createRecipientTags(clientPubkey),
      isEncrypted: session.isEncrypted,
      giftWrapKind,
      profile: 'open-stream',
    });
  }

  /**
   * Sends a notification to a specific client by their public key.
   * @param clientPubkey The public key of the target client.
   * @param notification The notification message to send.
   * @param correlatedEventId Optional request event ID to correlate the reply with; when present, the wrap kind mirrors the one recorded for that request.
   * @param wrapKindHint Optional explicit wrap-kind fallback, used when no correlated route exists yet (e.g. CEP-22 accept frames, sent before the reassembled request registers a route).
   * @returns Promise that resolves when the notification is sent.
   */
  public async sendNotification(
    clientPubkey: string,
    notification: JSONRPCMessage,
    correlatedEventId?: string,
    wrapKindHint?: number,
  ): Promise<void> {
    if (this.openStreamFactory.isClientEvicted(clientPubkey)) {
      // A probe-timeout eviction blacklists the pubkey until its pending
      // response routes (takePendingEviction). If the client has since
      // re-established a session, lift the blacklist instead of refusing —
      // otherwise a probe timeout whose response never routes permanently
      // breaks notification delivery (incl. payment_required) for that client.
      if (!this.sessionStore.getSession(clientPubkey)) {
        throw new Error(`No active session found for client: ${clientPubkey}`);
      }
      this.openStreamFactory.clearClientEviction(clientPubkey);
    }

    const session = this.sessionStore.getSession(clientPubkey);
    if (!session) {
      throw new Error(`No active session found for client: ${clientPubkey}`);
    }

    const baseTags = this.createRecipientTags(clientPubkey);
    if (correlatedEventId) {
      baseTags.push([NOSTR_TAGS.EVENT_ID, correlatedEventId]);
    }

    const tags = this.capabilityNegotiator.buildOutboundTags({
      baseTags,
      session,
    });

    const giftWrapKind = this.capabilityNegotiator.chooseOutboundGiftWrapKind({
      session,
      // Mirror the request's wrap kind: an explicit hint wins (accept frames
      // have no route yet); otherwise consult the correlated request's route.
      fallbackWrapKind:
        wrapKindHint ??
        (correlatedEventId
          ? this.correlationStore.getEventRoute(correlatedEventId)?.wrapKind
          : undefined),
    });

    await this.sendMcpMessage(
      notification,
      clientPubkey,
      CTXVM_MESSAGES_KIND,
      tags,
      session.isEncrypted,
      undefined,
      giftWrapKind,
    );
  }

  private async getServerPubkey(): Promise<string> {
    if (!this.serverPubkey) {
      this.serverPubkey = await this.getPublicKey();
    }
    return this.serverPubkey;
  }

  /**
   * Processes incoming Nostr events, handling decryption and client authorization.
   * This method centralizes the logic for determining whether to process an event
   * based on encryption mode and allowed public keys.
   * @param event The incoming Nostr event.
   */
  private async processIncomingEvent(event: NostrEvent): Promise<void> {
    const unwrapped = await this.eventPipeline.unwrap(event);
    if (unwrapped) {
      const mcpMessage = this.convertNostrEventToMcpMessage(unwrapped.event);
      if (!mcpMessage) {
        this.logger.error(
          'Skipping invalid Nostr event with malformed JSON content',
          {
            eventId: unwrapped.event.id,
            pubkey: unwrapped.event.pubkey,
            content: unwrapped.event.content,
          },
        );
        return;
      }
      await this.inboundCoordinator.authorizeAndProcessEvent(
        unwrapped.event,
        unwrapped.isEncrypted,
        mcpMessage,
        unwrapped.wrapKind,
      );
    }
  }

  /**
   * Test-only accessor for internal state.
   * @internal
   */
  getInternalStateForTesting() {
    return {
      sessionStore: this.sessionStore,
      correlationStore: this.correlationStore,
      oversizedReceiver: this.oversizedReceiver,
      openStreamReceiver: this.openStreamFactory.getReceiver(),
      openStreamWriters: this.openStreamFactory.getWritersMap(),
      pendingOpenStreamResponses:
        this.openStreamFactory.getPendingResponsesMap(),
      openStreamFactory: this.openStreamFactory,
      inboundCoordinator: this.inboundCoordinator,
    };
  }
}
