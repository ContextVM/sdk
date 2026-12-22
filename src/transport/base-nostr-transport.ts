import type { JSONRPCMessage } from '@contextvm/mcp-sdk/types.js';
import type { Filter, NostrEvent } from 'nostr-tools';
import {
  EncryptionMode,
  NostrSigner,
  RelayHandler,
  GiftWrapMode,
} from '../core/interfaces.js';
import {
  CTXVM_MESSAGES_KIND,
  DEFAULT_TIMEOUT_MS,
  EPHEMERAL_GIFT_WRAP_KIND,
  GIFT_WRAP_KIND,
  mcpToNostrEvent,
  NOSTR_TAGS,
  nostrEventToMcpMessage,
  encryptMessage,
  SERVER_ANNOUNCEMENT_KIND,
  TOOLS_LIST_KIND,
  RESOURCES_LIST_KIND,
  RESOURCETEMPLATES_LIST_KIND,
  PROMPTS_LIST_KIND,
} from '../core/index.js';
import { validateMessage, withTimeout } from '../core/utils/utils.js';
import {
  createLogger,
  type LogLevel,
  type Logger,
} from '../core/utils/logger.js';
import { TaskQueue } from '../core/utils/task-queue.js';
import { ApplesauceRelayPool } from '../relay/applesauce-relay-pool.js';
import { PrivateKeySigner } from '../signer/private-key-signer.js';
import type { EventFreshnessOptions } from './inbound-event-validation.js';

/**
 * Parameters for {@link BaseNostrTransport.resolveSafeOversizedChunkSize}.
 * Shared by the client and server outbound oversized paths.
 */
export interface ResolveSafeOversizedChunkSizeParams {
  desiredChunkSizeBytes: number;
  maxPublishedEventBytes: number;
  recipientPublicKey: string;
  kind: number;
  progressToken: string;
  progress: number;
  tags?: NostrEvent['tags'];
  isEncrypted?: boolean;
  giftWrapKind?: number;
  /** Frame profile to measure. Defaults to CEP-22. */
  profile?: 'oversized-transfer' | 'open-stream';
}

/**
 * Base options for configuring Nostr-based transports.
 */
export interface BaseNostrTransportOptions {
  /**
   * Signer for Nostr events.
   *
   * Accepts a {@link NostrSigner} instance or a hex-encoded private key string.
   * When a string is provided, a {@link PrivateKeySigner} is created automatically.
   */
  signer: NostrSigner | string;
  relayHandler: RelayHandler | string[];
  encryptionMode?: EncryptionMode;
  giftWrapMode?: GiftWrapMode;
  logLevel?: LogLevel;
  /** Options controlling inbound signed-event timestamp validation. */
  eventFreshness?: EventFreshnessOptions;
}

/**
 * Base class for Nostr-based transports that provides common functionality
 * for managing Nostr connections, event conversion, and message handling.
 */
export abstract class BaseNostrTransport {
  private static readonly UNENCRYPTED_KINDS = new Set([
    SERVER_ANNOUNCEMENT_KIND,
    TOOLS_LIST_KIND,
    RESOURCES_LIST_KIND,
    RESOURCETEMPLATES_LIST_KIND,
    PROMPTS_LIST_KIND,
  ]);

  protected readonly signer: NostrSigner;
  protected relayHandler: RelayHandler;
  protected readonly encryptionMode: EncryptionMode;
  protected readonly giftWrapMode: GiftWrapMode;
  protected logger: Logger;
  protected isConnected = false;

  protected readonly taskQueue: TaskQueue;

  // Transport-level subscription ownership.
  // Even if the relay handler supports global unsubscribe/disconnect, transports
  // should explicitly release the specific subscription(s) they create.
  private readonly subscriptionUnsubscribers = new Set<() => void>();

  constructor(module: string, options: BaseNostrTransportOptions) {
    this.signer =
      typeof options.signer === 'string'
        ? new PrivateKeySigner(options.signer)
        : options.signer;
    this.relayHandler = Array.isArray(options.relayHandler)
      ? new ApplesauceRelayPool(options.relayHandler)
      : options.relayHandler;
    this.encryptionMode = options.encryptionMode ?? EncryptionMode.OPTIONAL;
    this.giftWrapMode = options.giftWrapMode ?? GiftWrapMode.OPTIONAL;
    this.logger = createLogger(module, { level: options.logLevel });
    this.taskQueue = new TaskQueue(5);
  }

  protected setRelayHandler(relayHandler: RelayHandler | string[]): void {
    this.relayHandler = Array.isArray(relayHandler)
      ? new ApplesauceRelayPool(relayHandler)
      : relayHandler;
  }

  protected isGiftWrapKindAllowed(kind: number): boolean {
    switch (this.giftWrapMode) {
      case GiftWrapMode.PERSISTENT:
        return kind === GIFT_WRAP_KIND;
      case GiftWrapMode.EPHEMERAL:
        return kind === EPHEMERAL_GIFT_WRAP_KIND;
      case GiftWrapMode.OPTIONAL:
      default:
        return kind === GIFT_WRAP_KIND || kind === EPHEMERAL_GIFT_WRAP_KIND;
    }
  }

  protected getSubscribedGiftWrapKinds(): number[] {
    switch (this.giftWrapMode) {
      case GiftWrapMode.PERSISTENT:
        return [GIFT_WRAP_KIND];
      case GiftWrapMode.EPHEMERAL:
        return [EPHEMERAL_GIFT_WRAP_KIND];
      case GiftWrapMode.OPTIONAL:
      default:
        return [GIFT_WRAP_KIND, EPHEMERAL_GIFT_WRAP_KIND];
    }
  }

  /**
   * Connects to the Nostr relay network.
   */
  protected async connect(): Promise<void> {
    if (this.isConnected) {
      return;
    }

    try {
      await withTimeout(
        this.relayHandler.connect(),
        DEFAULT_TIMEOUT_MS,
        'Connection to Nostr relay network timed out',
      );
      this.isConnected = true;
      this.logger.info(
        'Connected to Nostr relays',
        this.relayHandler.getRelayUrls?.() ?? '',
      );
    } catch (error) {
      this.logAndRethrowError(
        'Failed to connect to Nostr relay network',
        error,
      );
    }
  }

  /**
   * Disconnects from the Nostr relay network.
   */
  protected async disconnect(): Promise<void> {
    if (!this.isConnected) {
      return;
    }

    try {
      await withTimeout(
        this.relayHandler.disconnect(),
        DEFAULT_TIMEOUT_MS,
        'Disconnection from Nostr relay network timed out',
      );
      this.isConnected = false;
      this.logger.info('Disconnected from Nostr relay network');
    } catch (error) {
      this.logAndRethrowError(
        'Failed to disconnect from Nostr relay network',
        error,
      );
    }
  }

  /**
   * Gets the public key from the signer.
   */
  protected async getPublicKey(): Promise<string> {
    try {
      return await withTimeout(
        this.signer.getPublicKey(),
        DEFAULT_TIMEOUT_MS,
        'Get public key timed out',
      );
    } catch (error) {
      this.logAndRethrowError('Failed to get public key from signer', error);
    }
  }

  /**
   * Sets up a subscription to listen for Nostr events.
   */
  protected async subscribe(
    filters: Filter[],
    onEvent: (event: NostrEvent) => void | Promise<void>,
  ): Promise<void> {
    try {
      const unsubscribe = await this.relayHandler.subscribe(
        filters,
        (event) => {
          // Bound queued payloads before decryption and JSON/schema parsing.
          // CEP-22 transfers arrive as separate, bounded chunk events.
          const maxContentBytes = 1024 * 1024;
          // UTF-8 needs at most 3 bytes per UTF-16 unit, so only measure
          // payloads that could actually exceed the limit.
          if (
            event.content.length > maxContentBytes / 3 &&
            new TextEncoder().encode(event.content).byteLength > maxContentBytes
          ) {
            return;
          }
          this.taskQueue.add(async () => {
            try {
              await onEvent(event);
            } catch (error) {
              this.logger.error('Error in subscription event handler', {
                error: error instanceof Error ? error.message : String(error),
                stack: error instanceof Error ? error.stack : undefined,
                eventId: event.id,
                eventKind: event.kind,
              });
            }
          });
        },
      );

      this.subscriptionUnsubscribers.add(unsubscribe);
      this.logger.debug('Subscribed to Nostr events', { filters });
    } catch (error) {
      this.logAndRethrowError('Failed to subscribe to Nostr events', error, {
        filters,
      });
    }
  }

  /**
   * Unsubscribes all transport-owned relay subscriptions.
   *
   * This is intentionally separate from relay disconnect: unsubscribing stops
   * inbound message processing immediately, while allowing the relay handler to
   * manage socket teardown independently.
   */
  protected unsubscribeAll(): void {
    for (const unsubscribe of this.subscriptionUnsubscribers) {
      try {
        unsubscribe();
      } catch {
        // best-effort
      }
    }
    this.subscriptionUnsubscribers.clear();
  }

  /**
   * Validates and converts a Nostr event to an MCP message.
   */
  protected convertNostrEventToMcpMessage(
    event: NostrEvent,
  ): JSONRPCMessage | null {
    try {
      // Convert and validate structure in one pass
      const message = nostrEventToMcpMessage(event);
      if (!message) {
        this.logger.debug(
          'Failed to convert Nostr event to MCP message - null result',
          {
            eventId: event.id,
            pubkey: event.pubkey,
          },
        );
        return null;
      }

      // Structural validation
      const validatedMessage = validateMessage(message);
      if (!validatedMessage) {
        this.logger.warn('Failed to validate MCP message structure', {
          eventId: event.id,
          pubkey: event.pubkey,
        });
        return null;
      }

      return validatedMessage;
    } catch (error) {
      this.logger.error('Error converting Nostr event to MCP message', {
        error: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
        eventId: event.id,
        pubkey: event.pubkey,
      });
      return null;
    }
  }

  /**
   * Converts an MCP message to a Nostr event and signs it.
   */
  protected async createSignedNostrEvent(
    message: JSONRPCMessage,
    kind: number,
    tags?: NostrEvent['tags'],
  ): Promise<NostrEvent> {
    try {
      const pubkey = await this.getPublicKey();
      const unsignedEvent = mcpToNostrEvent(message, pubkey, kind, tags);
      return await withTimeout(
        this.signer.signEvent(unsignedEvent),
        DEFAULT_TIMEOUT_MS,
        'Sign event timed out',
      );
    } catch (error) {
      this.logAndRethrowError('Failed to create signed Nostr event', error, {
        kind,
        hasTags: !!tags,
      });
    }
  }

  /**
   * Builds the final publishable event from an already-signed inner event.
   */
  protected buildPublishedEventFromSignedEvent(
    event: NostrEvent,
    recipientPublicKey: string,
    shouldEncrypt: boolean,
    giftWrapKind?: number,
  ): NostrEvent {
    if (!shouldEncrypt) {
      return event;
    }

    return encryptMessage(
      JSON.stringify(event),
      recipientPublicKey,
      giftWrapKind,
    );
  }

  /**
   * Measures the UTF-8 byte length of the final outbound Nostr event that would
   * be published. Never touches the signer: pubkey/id/sig are fixed-length hex
   * (64/64/128) and NIP-44 v2 padding is deterministic given plaintext length,
   * so placeholder fields yield a byte-identical size without signing. Must stay
   * sync with `createSignedNostrEvent`'s field set.
   */
  protected async measurePublishedMcpMessageSize(
    message: JSONRPCMessage,
    recipientPublicKey: string,
    kind: number,
    tags?: NostrEvent['tags'],
    isEncrypted?: boolean,
    giftWrapKind?: number,
  ): Promise<number> {
    const placeholderEvent: NostrEvent = {
      pubkey: '0'.repeat(64),
      kind,
      tags: tags ?? [],
      content: JSON.stringify(message),
      created_at: Math.floor(Date.now() / 1000),
      id: '0'.repeat(64),
      sig: '0'.repeat(128),
    };

    const published = this.buildPublishedEventFromSignedEvent(
      placeholderEvent,
      recipientPublicKey,
      this.shouldEncryptMessage(kind, isEncrypted),
      giftWrapKind,
    );

    return new TextEncoder().encode(JSON.stringify(published)).byteLength;
  }

  /**
   * Resolves a conservative per-chunk payload budget for oversized progress frames
   * against the final published event size limit.
   */
  protected async resolveSafeOversizedChunkSize(
    params: ResolveSafeOversizedChunkSizeParams,
  ): Promise<number> {
    const buildChunkNotification = (
      chunkSizeBytes: number,
    ): JSONRPCMessage => ({
      jsonrpc: '2.0',
      method: 'notifications/progress',
      params: {
        progressToken: params.progressToken,
        progress:
          params.profile === 'open-stream'
            ? Number.MAX_SAFE_INTEGER
            : params.progress,
        cvm: {
          type: params.profile ?? 'oversized-transfer',
          frameType: 'chunk',
          ...(params.profile === 'open-stream'
            ? { chunkIndex: Number.MAX_SAFE_INTEGER }
            : {}),
          data: '\\'.repeat(chunkSizeBytes),
        },
      },
    });

    let low = 1;
    let high = params.desiredChunkSizeBytes;
    let best = 1;

    while (low <= high) {
      const mid = Math.floor((low + high) / 2);

      // Encryption (e.g. NIP-44's 65 535-byte plaintext cap) can reject an
      // oversized probe. Treat that as "too large" rather than aborting, so
      // chunk sizing still converges under gift-wrap encryption. The backslash
      // probe is the worst-case escaping expansion, so any real chunk at the
      // resolved size is safe to publish.
      let size: number;
      try {
        size = await this.measurePublishedMcpMessageSize(
          buildChunkNotification(mid),
          params.recipientPublicKey,
          params.kind,
          params.tags,
          params.isEncrypted,
          params.giftWrapKind,
        );
      } catch {
        high = mid - 1;
        continue;
      }

      if (size <= params.maxPublishedEventBytes) {
        best = mid;
        low = mid + 1;
        continue;
      }

      high = mid - 1;
    }

    return best;
  }

  /**
   * Publishes a signed Nostr event to the relay network.
   */
  protected async publishEvent(event: NostrEvent): Promise<void> {
    try {
      await this.relayHandler.publish(event);
      this.logger.debug('Published Nostr event', {
        eventId: event.id,
        kind: event.kind,
      });
    } catch (error) {
      this.logAndRethrowError('Failed to publish Nostr event', error, {
        eventId: event.id,
        kind: event.kind,
      });
    }
  }

  /**
   * Creates and publishes a Nostr event for an MCP message.
   * @param onEventCreated Optional callback invoked with the inner event ID before publishing.
   * This allows callers to register the event ID before the actual publish occurs,
   * preventing race conditions in multi-relay setups where responses may arrive
   * before the publish operation completes.
   */
  protected async sendMcpMessage(
    message: JSONRPCMessage,
    recipientPublicKey: string,
    kind: number,
    tags?: NostrEvent['tags'],
    isEncrypted?: boolean,
    onEventCreated?: (eventId: string) => void,
    giftWrapKind?: number,
  ): Promise<string> {
    try {
      const shouldEncrypt = this.shouldEncryptMessage(kind, isEncrypted);
      const event = await this.createSignedNostrEvent(message, kind, tags);

      // Allow caller to register the event ID before publishing
      onEventCreated?.(event.id);

      if (shouldEncrypt) {
        // Optional transports may decide gift wrap kind upstream.
        // Default remains persistent kind (1059) for backwards compatibility.
        if (
          giftWrapKind === undefined &&
          this.giftWrapMode === GiftWrapMode.OPTIONAL
        ) {
          // Drift tripwire: every OPTIONAL-mode send path should pass a
          // wrap-kind hint (or accept the session/route-based default
          // deliberately). An unexpected miss here silently persists an
          // ephemeral exchange — grep for this message in debug logs.
          this.logger.debug(
            'Encrypted send without wrap-kind hint in OPTIONAL mode; defaulting to persistent gift wrap',
            { kind, recipient: recipientPublicKey },
          );
        }
        const encryptedEvent = this.buildPublishedEventFromSignedEvent(
          event,
          recipientPublicKey,
          shouldEncrypt,
          giftWrapKind,
        );
        await this.publishEvent(encryptedEvent);
        this.logger.debug('Sent encrypted MCP message', {
          eventId: event.id,
          kind,
          recipient: recipientPublicKey,
          giftWrapKind: encryptedEvent.kind,
        });
      } else {
        await this.publishEvent(event);
        this.logger.debug('Sent unencrypted MCP message', {
          eventId: event.id,
          kind,
          recipient: recipientPublicKey,
        });
      }
      return event.id;
    } catch (error) {
      this.logAndRethrowError('Failed to send MCP message', error, {
        kind,
        recipient: recipientPublicKey,
        encryptionMode: this.encryptionMode,
      });
    }
  }

  /**
   * Determines whether a message should be encrypted based on kind and encryption mode.
   */
  private shouldEncryptMessage(kind: number, isEncrypted?: boolean): boolean {
    // Check if kind should never be encrypted
    if (BaseNostrTransport.UNENCRYPTED_KINDS.has(kind)) {
      return false;
    }

    // Apply encryption mode rules
    switch (this.encryptionMode) {
      case EncryptionMode.DISABLED:
        return false;
      case EncryptionMode.REQUIRED:
        return true;
      case EncryptionMode.OPTIONAL:
        return isEncrypted ?? true;
      default:
        return true; // Safe default
    }
  }

  /**
   * Creates subscription filters for listening to messages targeting a specific pubkey.
   */
  protected createSubscriptionFilters(
    targetPubkey: string,
    additionalFilters: Partial<Filter> = {},
  ): Filter[] {
    const giftWrapKinds = this.getSubscribedGiftWrapKinds();
    return [
      {
        '#p': [targetPubkey],
        kinds: [CTXVM_MESSAGES_KIND, ...giftWrapKinds],
        since: Math.floor(Date.now() / 1000),
        ...additionalFilters,
      },
    ];
  }

  /**
   * Creates tags for targeting a specific recipient.
   */
  protected createRecipientTags(recipientPubkey: string): NostrEvent['tags'] {
    const tags = [[NOSTR_TAGS.PUBKEY, recipientPubkey]];
    return tags;
  }

  /**
   * Creates tags for responding to a specific event.
   */
  protected createResponseTags(
    recipientPubkey: string,
    originalEventId: string,
  ): NostrEvent['tags'] {
    const tags = [
      [NOSTR_TAGS.PUBKEY, recipientPubkey],
      [NOSTR_TAGS.EVENT_ID, originalEventId],
    ];
    return tags;
  }

  /**
   * Composes outbound Nostr tags in a consistent order.
   *
   * Base protocol routing tags come first, followed by one-shot discovery tags,
   * and finally always-send negotiation tags.
   */
  protected composeOutboundTags(params: {
    baseTags: readonly string[][];
    discoveryTags?: readonly string[][];
    negotiationTags?: readonly string[][];
  }): string[][] {
    const { baseTags, discoveryTags = [], negotiationTags = [] } = params;

    return [
      ...baseTags.map((tag) => [...tag]),
      ...discoveryTags.map((tag) => [...tag]),
      ...negotiationTags.map((tag) => [...tag]),
    ];
  }

  /**
   * Logs an error and re-throws it for consistent error handling.
   */
  protected logAndRethrowError(
    context: string,
    error: unknown,
    metadata?: Record<string, unknown>,
  ): never {
    this.logger.error(context, {
      error: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
      ...metadata,
    });
    throw error instanceof Error ? error : new Error(String(error));
  }
}
