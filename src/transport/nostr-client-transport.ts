import {
  type InitializeResult,
  NotificationSchema,
  type JSONRPCMessage,
  isJSONRPCRequest,
  isJSONRPCNotification,
  type JSONRPCResponse,
} from '@contextvm/mcp-sdk/types.js';
import type { Transport } from '@contextvm/mcp-sdk/shared/transport';
import {
  DEFAULT_BOOTSTRAP_RELAY_URLS,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_LRU_SIZE,
  INITIALIZE_METHOD,
  CTXVM_MESSAGES_KIND,
} from '../core/index.js';
import { LruCache } from '../core/utils/lru-cache.js';
import { EventDedupCache } from './event-dedup-cache.js';
import {
  type EventFreshness,
  resolveEventFreshness,
} from './inbound-event-validation.js';
import {
  BaseNostrTransport,
  BaseNostrTransportOptions,
} from './base-nostr-transport.js';
import { NostrEvent } from 'nostr-tools';

import { LogLevel } from '../core/utils/logger.js';

import {
  ClientCorrelationStore,
  PendingRequest,
  type OriginalRequestContext,
} from './nostr-client/correlation-store.js';
import { parseServerIdentity } from './nostr-client/server-identity.js';
import { resolveOperationalRelays } from './nostr-client/relay-resolution.js';
import { StatelessModeHandler } from './nostr-client/stateless-mode-handler.js';
import {
  OversizedTransferReceiver,
  type TransferPolicy,
} from './oversized-transfer/index.js';
import { OpenStreamSession } from './open-stream/index.js';

import { ClientCapabilityNegotiator } from './capability-negotiator.js';
import { ClientInboundCoordinator } from './nostr-client/inbound-coordinator.js';
import { ServerMetadataStore } from './nostr-client/server-metadata-store.js';
import { ClientOutboundSender } from './nostr-client/outbound-sender.js';
import { ClientInboundNotificationDispatcher } from './nostr-client/inbound-notification-dispatcher.js';
import { ClientEventPipeline } from './nostr-client/event-pipeline.js';
import {
  ClientOpenStreamFactory,
  type ClientOpenStreamHandle,
} from './nostr-client/open-stream-factory.js';
import {
  DEFAULT_CHUNK_SIZE,
  DEFAULT_OVERSIZED_THRESHOLD,
} from './oversized-transfer/constants.js';
import type { OpenStreamTransportPolicy } from './open-stream-policy.js';
import type { PaymentInteractionMode } from '../payments/types.js';
import type { ClientAuthorizationOptions } from './nostr-client/authorization-manager.js';
import { ClientAuthorizationFlow } from './nostr-client/authorization-flow.js';
import type { AuthorizationSupport } from '../core/authorization/constants.js';

export type {
  AuthorizationDescriptionContext,
  ClientAuthorizationOptions,
} from './nostr-client/authorization-manager.js';

/**
 * Options for configuring the NostrClientTransport.
 */
export interface NostrTransportOptions extends Omit<
  BaseNostrTransportOptions,
  'relayHandler'
> {
  /** The server's identity for targeting messages. Accepts hex pubkey, npub, or nprofile. */
  serverPubkey: string;
  /**
   * Optional operational relays to use immediately.
   * When omitted, the client resolves relays from identity hints or CEP-17 discovery.
   */
  relayHandler?: BaseNostrTransportOptions['relayHandler'];
  /**
   * Relay URLs used only for relay-list discovery when operational relays are not configured.
   * Overrides the default bootstrap discovery relays when provided.
   */
  discoveryRelayUrls?: string[];
  /**
   * Non-authoritative operational relays that may be used when discovery is unresolved.
   * These are probed in parallel with CEP-17 discovery when no explicit relays or hints exist.
   */
  fallbackOperationalRelayUrls?: string[];
  /** Whether to operate in stateless mode (emulates server responses) */
  isStateless?: boolean;
  /** Log level for the transport */
  logLevel?: LogLevel;
  /** Options controlling CEP-22 oversized payload transfer. */
  oversizedTransfer?: {
    /** Whether oversized transfer is enabled. @default true */
    enabled?: boolean;
    /**
     * Byte threshold at which the sender proactively fragments a message.
     * @default DEFAULT_OVERSIZED_THRESHOLD (48 000)
     */
    thresholdBytes?: number;
    /** Per-chunk data size in bytes. @default DEFAULT_CHUNK_SIZE (48 000) */
    chunkSizeBytes?: number;
    /** Timeout while waiting for `accept` when handshake is required. */
    acceptTimeoutMs?: number;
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
   * CEP-75 transport key authorization. When set, the transport answers a
   * server's `-32044 Authorization Required` by asking the user's identity
   * signer to authorize this transport key, then retries the request once.
   */
  authorization?: ClientAuthorizationOptions;
}

/**
 * A client transport layer for CTXVM that uses Nostr events for communication.
 * Implements the Transport interface from the @contextvm/mcp-sdk.
 * Handles request/response correlation and optional stateless mode emulation.
 */
/**
 * Correlation context delivered alongside inbound messages by
 * `NostrClientTransport.onmessageWithContext`. `eventId` identifies the Nostr
 * event that carried the message; `correlatedEventId` references the request
 * event for responses and payment notifications.
 */
export type MessageContext = {
  eventId: string;
  correlatedEventId?: string;
};

/** A {@link Transport} extended with the context-aware inbound path. */
export type TransportWithContext = Transport & {
  onmessageWithContext?: (message: JSONRPCMessage, ctx: MessageContext) => void;
};

export class NostrClientTransport
  extends BaseNostrTransport
  implements Transport
{
  private readonly pendingOutboundOpenStreamResolvers: Array<{
    resolve: (value: {
      progressToken: string;
      stream: OpenStreamSession;
    }) => void;
    reject: (error: Error) => void;
  }> = [];

  /**
   * Public event handlers. For inbound messages BOTH `onmessage` and
   * `onmessageWithContext` fire (the dual-fire is asserted by the transport
   * tests). Consumers that set BOTH must forward from exactly one handler to
   * avoid duplicate delivery — `withClientPayments` is the reference
   * implementation; a bare `onmessage` is correct for plain MCP consumers.
   */
  public onmessage?: (message: JSONRPCMessage) => void;
  public onmessageWithContext:
    ((message: JSONRPCMessage, ctx: MessageContext) => void) | undefined =
    undefined;
  public onclose?: () => void;
  public onerror?: (error: Error) => void;

  /** The server's public key for message targeting */
  private readonly serverPubkey: string;
  private clientPubkey?: string;
  private startedAt = Math.floor(Date.now() / 1000);
  /** Manages request/response correlation for pending requests */
  private readonly correlationStore: ClientCorrelationStore;
  /** Handles stateless mode emulation for public servers */
  private readonly statelessHandler: StatelessModeHandler;
  /** Whether stateless mode is enabled */
  private readonly isStateless: boolean;
  /** Relay hints extracted from the provided server identity. */
  private readonly hintedRelayUrls: readonly string[];
  /** Relay URLs used for CEP-17 discovery when no operational relays are configured. */
  private readonly discoveryRelayUrls: readonly string[];
  /** Optional non-authoritative operational relays used as a fast fallback. */
  private readonly fallbackOperationalRelayUrls: readonly string[];
  /** Stores server discovery metadata learned from inbound events. */
  private readonly metadataStore: ServerMetadataStore;

  private readonly capabilityNegotiator: ClientCapabilityNegotiator;
  private readonly inboundNotificationDispatcher: ClientInboundNotificationDispatcher;
  private readonly eventPipeline: ClientEventPipeline;
  private readonly inboundCoordinator: ClientInboundCoordinator;
  private readonly outboundSender: ClientOutboundSender;
  private readonly authorizationFlow?: ClientAuthorizationFlow;

  // Oversized-transfer sender settings
  private readonly oversizedEnabled: boolean;
  private readonly oversizedThreshold: number;
  private readonly oversizedChunkSize: number;
  private readonly oversizedAcceptTimeoutMs: number;
  private readonly openStreamEnabled: boolean;

  private readonly openStreamFactory: ClientOpenStreamFactory;

  /** Receives inbound oversized-transfer frames from the server (server→client responses). */
  private readonly oversizedReceiver: OversizedTransferReceiver;

  /**
   * Tier 1: Fast-path pre-decrypt dedup for outer gift-wrap envelopes
   * (kinds 1059 / 21059). Bounded by count because NIP-59 randomizes outer timestamps.
   */
  private readonly seenOuterEventIds = new LruCache<true>(DEFAULT_LRU_SIZE);

  /**
   * Tier 2: Authoritative age-bounded dedup for verified inner and unencrypted
   * events. Retention matches the freshness window.
   */
  private readonly seenEventIds: EventDedupCache;
  private readonly freshness: EventFreshness;

  /**
   * Creates a new NostrClientTransport instance.
   * @param options - Configuration options for the transport
   * @throws Error if serverPubkey is not a valid supported server identifier
   */
  constructor(options: NostrTransportOptions) {
    super('nostr-client-transport', {
      ...options,
      relayHandler: options.relayHandler ?? [],
    });

    const parsedServerIdentity = parseServerIdentity(options.serverPubkey);

    this.serverPubkey = parsedServerIdentity.pubkey;
    this.hintedRelayUrls = parsedServerIdentity.relayUrls;
    this.discoveryRelayUrls =
      options.discoveryRelayUrls ?? DEFAULT_BOOTSTRAP_RELAY_URLS;
    this.fallbackOperationalRelayUrls =
      options.fallbackOperationalRelayUrls ?? [];
    this.isStateless = options.isStateless ?? false;
    this.freshness = resolveEventFreshness(options.eventFreshness);
    this.seenEventIds = new EventDedupCache(this.freshness.maxAgeSeconds);
    this.correlationStore = new ClientCorrelationStore({
      maxPendingRequests: DEFAULT_LRU_SIZE,
      onRequestEvicted: (eventId) => {
        this.logger.debug('Evicted pending request', { eventId });
      },
    });
    this.statelessHandler = new StatelessModeHandler();
    this.metadataStore = new ServerMetadataStore();

    const ot = options.oversizedTransfer;
    this.oversizedEnabled = ot?.enabled ?? true;
    this.oversizedThreshold = ot?.thresholdBytes ?? DEFAULT_OVERSIZED_THRESHOLD;
    this.oversizedChunkSize = ot?.chunkSizeBytes ?? DEFAULT_CHUNK_SIZE;
    this.oversizedAcceptTimeoutMs = ot?.acceptTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.oversizedReceiver = new OversizedTransferReceiver(
      ot?.policy ?? {},
      this.logger,
    );
    this.openStreamEnabled = options.openStream?.enabled ?? false;
    this.openStreamFactory = new ClientOpenStreamFactory({
      openStreamEnabled: this.openStreamEnabled,
      policy: options.openStream?.policy,
      send: this.send.bind(this),
      resolveChunkSizeBytes: async (progressToken) =>
        this.resolveSafeOversizedChunkSize({
          desiredChunkSizeBytes: this.oversizedChunkSize,
          maxPublishedEventBytes: this.oversizedThreshold,
          recipientPublicKey: this.serverPubkey,
          kind: CTXVM_MESSAGES_KIND,
          progressToken,
          progress: 2,
          tags: this.createRecipientTags(this.serverPubkey),
          giftWrapKind: this.capabilityNegotiator.chooseOutboundGiftWrapKind(),
          profile: 'open-stream',
        }),
      logger: this.logger,
      onerror: (error) => this.onerror?.(error),
    });

    this.capabilityNegotiator = new ClientCapabilityNegotiator({
      encryptionMode: this.encryptionMode,
      giftWrapMode: this.giftWrapMode,
      oversizedEnabled: this.oversizedEnabled,
      openStreamEnabled: this.openStreamEnabled,
      composeOutboundTags: this.composeOutboundTags.bind(this),
    });

    this.inboundNotificationDispatcher =
      new ClientInboundNotificationDispatcher({
        openStreamReceiver: this.openStreamFactory.getReceiver(),
        oversizedReceiver: this.oversizedReceiver,
        handleResponse: this.handleResponse.bind(this),
        handleNotification: this.handleNotification.bind(this),
        logger: this.logger,
        onerror: (error) => this.onerror?.(error),
      });

    this.eventPipeline = new ClientEventPipeline({
      signer: this.signer,
      seenOuterEventIds: this.seenOuterEventIds,
      seenEventIds: this.seenEventIds,
      serverPubkey: this.serverPubkey,
      getClientPubkey: () => this.getClientPubkey(),
      getStartedAt: () => this.startedAt,
      freshness: this.freshness,
      giftWrapMode: this.giftWrapMode,
      logger: this.logger,
      onerror: (error) => this.onerror?.(error),
    });

    this.inboundCoordinator = new ClientInboundCoordinator({
      capabilityNegotiator: this.capabilityNegotiator,
      correlationStore: this.correlationStore,
      notificationDispatcher: this.inboundNotificationDispatcher,
      metadataStore: this.metadataStore,
      unwrapEvent: this.eventPipeline.unwrap.bind(this.eventPipeline),
      convertNostrEventToMcpMessage:
        this.convertNostrEventToMcpMessage.bind(this),
      handleResponse: this.handleResponse.bind(this),
      handleNotification: this.handleNotification.bind(this),
      logger: this.logger,
      onerror: (error: Error) => this.onerror?.(error),
    });

    this.outboundSender = new ClientOutboundSender({
      serverPubkey: this.serverPubkey,
      correlationStore: this.correlationStore,
      capabilityNegotiator: this.capabilityNegotiator,
      oversizedEnabled: this.oversizedEnabled,
      oversizedThreshold: this.oversizedThreshold,
      oversizedChunkSize: this.oversizedChunkSize,
      oversizedAcceptTimeoutMs: this.oversizedAcceptTimeoutMs,
      serverSupportsOversizedTransfer: () =>
        this.metadataStore.getServerSupportsOversizedTransfer(),
      createRecipientTags: this.createRecipientTags.bind(this),
      sendMcpMessage: this.sendMcpMessage.bind(this),
      waitForAccept: this.oversizedReceiver.waitForAccept.bind(
        this.oversizedReceiver,
      ),
      getOriginalRequestContext: this.getOriginalRequestContext.bind(this),
      resolvePendingOpenStream:
        this.resolvePendingOutboundOpenStream.bind(this),
      measurePublishedMcpMessageSize:
        this.measurePublishedMcpMessageSize.bind(this),
      resolveSafeOversizedChunkSize:
        this.resolveSafeOversizedChunkSize.bind(this),
      retainOriginalMessages: options.authorization !== undefined,
      getAuthGeneration: () => this.authorizationFlow?.manager.generation ?? 0,
      ensureAuthorizationBeforeFragmented: options.authorization
        ? async () =>
            (await this.authorizationFlow?.ensureAuthorizationBeforeFragmented()) ??
            true
        : undefined,
      logger: this.logger,
    });

    if (options.authorization) {
      this.authorizationFlow = new ClientAuthorizationFlow({
        options: options.authorization,
        serverPubkey: this.serverPubkey,
        encryptionMode: this.encryptionMode,
        correlationStore: this.correlationStore,
        sendRequest: (message, sendOptions) =>
          this.outboundSender.sendRequest(message, sendOptions),
        deliverMessage: this.deliverMessage.bind(this),
        getTransportPubkey: () => this.getPublicKey(),
        getServerName: () => this.metadataStore.getServerName(),
        getServerMaxLifetime: () =>
          this.metadataStore.getServerAuthorizationMaxLifetime(),
        logger: this.logger,
      });
    }
  }

  /**
   * Sets the client PMI preference list used for CEP-8 discovery/negotiation.
   *
   * Intended to be called by payments wrappers (e.g. `withClientPayments()`).
   */
  public setClientPmis(pmis: readonly string[]): void {
    this.capabilityNegotiator.setClientPmis(pmis);
  }

  /**
   * Starts the transport, connecting to the relay and setting up event listeners.
   */
  public async start(): Promise<void> {
    try {
      await this.resolveOperationalRelayHandler();

      // Execute independent async operations in parallel
      const [_connectionResult, pubkey] = await Promise.all([
        this.connect(),
        this.getPublicKey(),
      ]);
      this.clientPubkey = pubkey;
      this.startedAt = Math.floor(Date.now() / 1000);
      this.logger.info('Client pubkey:', pubkey);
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
    } catch (error) {
      this.onerror?.(error instanceof Error ? error : new Error(String(error)));
      this.logAndRethrowError('Error starting NostrClientTransport', error);
    }
  }

  /**
   * Closes the transport, disconnecting from the relay and clearing state.
   */
  public async close(): Promise<void> {
    try {
      await this.taskQueue.shutdown();
      this.unsubscribeAll();
      await this.disconnect();
      const pendingOpenStreamError = new Error(
        'Transport closed before outbound open-stream session was created',
      );
      for (const pending of this.pendingOutboundOpenStreamResolvers.splice(0)) {
        pending.reject(pendingOpenStreamError);
      }
      this.correlationStore.clear();
      this.metadataStore.clear();
      this.seenOuterEventIds.clear();
      this.seenEventIds.clear();
      this.oversizedReceiver.clear();
      this.openStreamFactory.getReceiver().clear();
      this.onclose?.();
    } catch (error) {
      this.onerror?.(error instanceof Error ? error : new Error(String(error)));
      this.logAndRethrowError('Error closing NostrClientTransport', error);
    }
  }

  /**
   * Sends a JSON-RPC message over the Nostr transport.
   * Handles stateless mode emulation for initialize requests.
   * @param message - The JSON-RPC request or notification to send
   */
  public async send(message: JSONRPCMessage): Promise<void> {
    try {
      if (
        this.isStateless &&
        this.statelessHandler.shouldHandleStatelessly(message)
      ) {
        if (isJSONRPCRequest(message) && message.method === INITIALIZE_METHOD) {
          this.logger.info('Stateless mode: Emulating initialize response.');
          this.emulateInitializeResponse(message.id as string | number);
          return;
        }
        return;
      }

      await this.authorizationFlow?.prepareOutbound(message);
      await this.outboundSender.sendRequest(message);
    } catch (error) {
      this.onerror?.(error instanceof Error ? error : new Error(String(error)));
      this.logAndRethrowError('Error sending message', error, {
        messageType: isJSONRPCRequest(message)
          ? 'request'
          : isJSONRPCNotification(message)
            ? 'notification'
            : 'unknown',
        method:
          isJSONRPCRequest(message) || isJSONRPCNotification(message)
            ? message.method
            : undefined,
      });
    }
  }

  /**
   * Asks the user's identity signer to authorize this transport key for the
   * server now, instead of waiting for `-32044` (CEP-75).
   * @returns true when the server accepted the authorization.
   */
  public async authorize(): Promise<boolean> {
    if (!this.authorizationFlow) {
      throw new Error('CEP-75 authorization is not configured');
    }
    this.authorizationFlow.manager.reset();
    return this.authorizationFlow.manager.ensureAuthorized();
  }

  /** Whether the server has accepted an unexpired CEP-75 authorization. */
  public hasAuthorization(): boolean {
    return this.authorizationFlow?.manager.hasAuthorization() ?? false;
  }

  /** The server's CEP-75 `support_authorization` advertisement, if learned. */
  public getServerAuthorizationSupport(): AuthorizationSupport | undefined {
    return this.metadataStore.getServerAuthorizationSupport();
  }

  /** Delivers an inbound message to both consumer callbacks. */
  private deliverMessage(message: JSONRPCMessage, ctx: MessageContext): void {
    this.onmessage?.(message);
    this.onmessageWithContext?.(message, ctx);
  }

  private getOriginalRequestContext(
    message: JSONRPCMessage,
  ): OriginalRequestContext | undefined {
    if (!isJSONRPCRequest(message)) return undefined;

    const method = message.method;

    switch (method) {
      case 'tools/call': {
        const name = message.params?.name;
        if (typeof name !== 'string' || name.length === 0) {
          return { method };
        }
        return { method, capability: `tool:${name}` };
      }
      case 'prompts/get': {
        const name = message.params?.name;
        if (typeof name !== 'string' || name.length === 0) {
          return { method };
        }
        return { method, capability: `prompt:${name}` };
      }
      case 'resources/read': {
        const uri = message.params?.uri;
        if (typeof uri !== 'string' || uri.length === 0) {
          return { method };
        }
        return { method, capability: `resource:${uri}` };
      }
      default:
        return { method };
    }
  }

  /**
   * Internal helper used by payments middleware to correlate CEP-8 notifications
   * (e.g. payment_required) to the original request's progress token.
   * @internal
   */
  public getPendingRequestForEventId(
    eventId: string,
  ): PendingRequest | undefined {
    return this.correlationStore.getPendingRequest(eventId);
  }

  /**
   * Returns the CEP-41 stream session for a progress token, creating it lazily if needed.
   */
  public getOrCreateOpenStreamSession(
    progressToken: string,
  ): OpenStreamSession {
    return this.openStreamFactory.getOrCreateSession(progressToken);
  }

  /**
   * Returns an outbound CEP-41 session whose local abort publishes an abort
   * notification to the server.
   */
  public createOutboundOpenStreamSession(
    progressToken: string,
  ): OpenStreamSession {
    return this.openStreamFactory.createOutboundSession(progressToken);
  }

  /**
   * Resolves the next outbound CEP-41 session created from an SDK-generated progress token.
   */
  public prepareOutboundOpenStreamSession(): Promise<{
    progressToken: string;
    stream: OpenStreamSession;
  }> {
    return new Promise((resolve, reject) => {
      this.pendingOutboundOpenStreamResolvers.push({ resolve, reject });
    });
  }

  /** Resolves the next outbound open-stream placeholder with an active session. */
  private resolvePendingOutboundOpenStream(progressToken: string): void {
    const pending = this.pendingOutboundOpenStreamResolvers.shift();
    if (!pending) {
      return;
    }
    pending.resolve({
      progressToken,
      stream: this.createOutboundOpenStreamSession(progressToken),
    });
  }

  /**
   * Returns the CEP-41 stream session for a progress token when it already exists.
   */
  public getOpenStreamSession(
    progressToken: string,
  ): OpenStreamSession | undefined {
    return this.openStreamFactory.getSession(progressToken);
  }

  /**
   * Starts a client-to-server CEP-41 open stream on the progress token of
   * an already-sent request: publishes `start` as the first frame on the
   * client's per-sender outbound sequence, waits for the server's `accept`
   * (CEP-41 requires it before chunk frames), and returns the paired
   * session (control frames, keepalive) and writer (ordered chunks, close,
   * abort) sharing that one sequence.
   */
  public async startOpenStream(
    progressToken: string,
  ): Promise<ClientOpenStreamHandle> {
    return this.openStreamFactory.startStream(progressToken);
  }

  /**
   * Emulates the server's initialize response for stateless clients.
   * @param requestId - The ID of the original initialize request
   */
  private emulateInitializeResponse(requestId: string | number): void {
    const response = this.statelessHandler.createEmulatedResponse(requestId);

    queueMicrotask(() => {
      try {
        this.onmessage?.(response);
        this.onmessageWithContext?.(response, {
          eventId: 'emulated',
          correlatedEventId: 'emulated',
        });
      } catch (error) {
        this.logger.error('Error in emulated initialize response callback', {
          error: error instanceof Error ? error.message : String(error),
          stack: error instanceof Error ? error.stack : undefined,
          requestId,
        });
        this.onerror?.(
          error instanceof Error ? error : new Error(String(error)),
        );
      }
    });
  }

  /**
   * Processes incoming Nostr events, routing them to the correct handler.
   * @param event - The incoming Nostr event
   */
  private async processIncomingEvent(event: NostrEvent): Promise<void> {
    await this.inboundCoordinator.processIncomingEvent(event);
  }

  private async getClientPubkey(): Promise<string> {
    if (!this.clientPubkey) {
      this.clientPubkey = await this.getPublicKey();
    }
    return this.clientPubkey;
  }

  /**
   * Gets the transport's current operational relay URLs.
   *
   * Returns configured URLs before `start()`; once `start()` resolves, the
   * final set after relay resolution (hints, kind-10002 discovery, fallback
   * probe) — stable for the transport's lifetime.
   */
  public getOperationalRelayUrls(): string[] {
    return this.relayHandler.getRelayUrls?.() ?? [];
  }

  /**
   * Gets the server's initialize event if received.
   * @returns The server initialize event or undefined
   */
  public getServerInitializeEvent(): NostrEvent | undefined {
    return this.metadataStore.getServerInitializeEvent();
  }

  /**
   * Gets the parsed initialize result from the server's initialize event content.
   * @returns The parsed initialize result or undefined when unavailable or invalid
   */
  public getServerInitializeResult(): InitializeResult | undefined {
    return this.metadataStore.getServerInitializeResult();
  }

  /**
   * Returns whether the server initialize event advertises encrypted transport support.
   * @returns True when the initialize event contains the support_encryption tag
   */
  public serverSupportsEncryption(): boolean {
    return this.metadataStore.serverSupportsEncryption();
  }

  /**
   * Returns whether the server initialize event advertises ephemeral gift wrap support.
   * @returns True when the initialize event contains the support_encryption_ephemeral tag
   */
  public serverSupportsEphemeralEncryption(): boolean {
    return this.metadataStore.serverSupportsEphemeralEncryption();
  }

  /**
   * Gets the server name tag from the initialize event.
   * @returns The name tag value or undefined
   */
  public getServerInitializeName(): string | undefined {
    return this.metadataStore.getServerInitializeName();
  }

  /**
   * Gets the server about tag from the initialize event.
   * @returns The about tag value or undefined
   */
  public getServerInitializeAbout(): string | undefined {
    return this.metadataStore.getServerInitializeAbout();
  }

  /**
   * Gets the server website tag from the initialize event.
   * @returns The website tag value or undefined
   */
  public getServerInitializeWebsite(): string | undefined {
    return this.metadataStore.getServerInitializeWebsite();
  }

  /**
   * Gets the server picture tag from the initialize event.
   * @returns The picture tag value or undefined
   */
  public getServerInitializePicture(): string | undefined {
    return this.metadataStore.getServerInitializePicture();
  }

  /**
   * Sets the requested payment interaction mode for negotiation.
   */
  public setPaymentInteraction(mode: PaymentInteractionMode): void {
    this.capabilityNegotiator.setPaymentInteraction(mode);
  }

  /**
   * Gets the effective payment interaction mode disclosed by the server.
   */
  public getEffectivePaymentInteraction(): PaymentInteractionMode | undefined {
    return this.metadataStore.getEffectivePaymentInteraction();
  }

  /** Gets the server's most recently observed tools/list event envelope, if any. */
  public getServerToolsListEvent(): NostrEvent | undefined {
    return this.metadataStore.getServerToolsListEvent();
  }

  /** Gets the server's most recently observed resources/list event envelope, if any. */
  public getServerResourcesListEvent(): NostrEvent | undefined {
    return this.metadataStore.getServerResourcesListEvent();
  }

  /** Gets the server's most recently observed resources/templates/list event envelope, if any. */
  public getServerResourceTemplatesListEvent(): NostrEvent | undefined {
    return this.metadataStore.getServerResourceTemplatesListEvent();
  }

  /** Gets the server's most recently observed prompts/list event envelope, if any. */
  public getServerPromptsListEvent(): NostrEvent | undefined {
    return this.metadataStore.getServerPromptsListEvent();
  }

  private async resolveOperationalRelayHandler(): Promise<void> {
    await resolveOperationalRelays(
      {
        configuredRelayUrls: this.relayHandler.getRelayUrls?.() ?? [],
        hintedRelayUrls: this.hintedRelayUrls,
        discoveryRelayUrls: this.discoveryRelayUrls,
        fallbackOperationalRelayUrls: this.fallbackOperationalRelayUrls,
        serverPubkey: this.serverPubkey,
      },
      {
        setRelayHandler: this.setRelayHandler.bind(this),
        logger: this.logger,
      },
    );
  }

  /**
   * Handles response messages by correlating them with pending requests.
   * @param correlatedEventId - The Nostr event ID used for correlation
   * @param mcpMessage - The JSON-RPC response message
   */
  private handleResponse(
    correlatedEventId: string,
    mcpMessage: JSONRPCMessage,
    eventId?: string,
  ): void {
    try {
      // CEP-75: internal presentation requests and `-32044` retries.
      if (
        this.authorizationFlow?.interceptResponse(
          this.correlationStore.getPendingRequest(correlatedEventId),
          mcpMessage,
          { eventId: eventId ?? correlatedEventId, correlatedEventId },
        )
      ) {
        return;
      }

      const resolved = this.correlationStore.resolveResponse(
        correlatedEventId,
        mcpMessage as JSONRPCResponse,
      );

      if (resolved) {
        this.deliverMessage(mcpMessage, {
          eventId: eventId ?? correlatedEventId,
          correlatedEventId,
        });
      } else {
        this.logger.warn('Response for unknown request', {
          eventId: correlatedEventId,
        });
      }
    } catch (error) {
      this.logger.error('Error handling response', {
        error: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
        correlatedEventId,
      });
      this.onerror?.(error instanceof Error ? error : new Error(String(error)));
    }
  }

  /**
   * Handles notification messages by validating and forwarding them.
   * @param mcpMessage - The JSON-RPC notification message
   */
  private handleNotification(
    eventId: string,
    correlatedEventId: string | undefined,
    mcpMessage: JSONRPCMessage,
  ): void {
    try {
      const result = NotificationSchema.safeParse(mcpMessage);
      if (!result.success) {
        this.logger.warn('Invalid notification schema', {
          issues: result.error.issues,
          message: mcpMessage,
        });
        return;
      }

      if (
        correlatedEventId &&
        !this.correlationStore.hasPendingRequest(correlatedEventId)
      ) {
        this.logger.warn('Received notification for unknown/expired request', {
          eventId,
          correlatedEventId,
          reason:
            'Notification carried correlation `e` tag that does not map to a pending request',
        });
        return;
      }

      this.onmessage?.(mcpMessage);
      this.onmessageWithContext?.(mcpMessage, {
        eventId,
        correlatedEventId,
      });
    } catch (error) {
      this.logger.error('Failed to handle incoming notification', {
        error: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
      });
      this.onerror?.(
        error instanceof Error
          ? error
          : new Error('Failed to handle incoming notification'),
      );
    }
  }

  protected buildOutboundClientTags(params: {
    baseTags: readonly string[][];
    includeDiscovery: boolean;
  }): string[][] {
    return this.capabilityNegotiator.buildOutboundTags(params);
  }

  protected chooseOutboundGiftWrapKind(): number {
    return this.capabilityNegotiator.chooseOutboundGiftWrapKind();
  }

  /**
   * Test-only accessor for internal state.
   * @internal
   */
  getInternalStateForTesting() {
    return {
      correlationStore: this.correlationStore,
      statelessHandler: this.statelessHandler,
      serverPubkey: this.serverPubkey,
      discoveryRelayUrls: [...this.discoveryRelayUrls],
      fallbackOperationalRelayUrls: [...this.fallbackOperationalRelayUrls],
      relayUrls: this.relayHandler.getRelayUrls?.() ?? [],
      serverInitializeEvent: this.metadataStore.getServerInitializeEvent(),
      serverToolsListEvent: this.metadataStore.getServerToolsListEvent(),
      serverResourcesListEvent:
        this.metadataStore.getServerResourcesListEvent(),
      serverResourceTemplatesListEvent:
        this.metadataStore.getServerResourceTemplatesListEvent(),
      serverPromptsListEvent: this.metadataStore.getServerPromptsListEvent(),
      oversizedReceiver: this.oversizedReceiver,
      openStreamReceiver: this.openStreamFactory.getReceiver(),
    };
  }
}
