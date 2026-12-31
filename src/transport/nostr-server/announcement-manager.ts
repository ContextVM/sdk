/**
 * Internal announcement manager for NostrServerTransport.
 * Handles public server announcements including initialization handshake,
 * schema mapping, and deletion events.
 *
 */

import {
  InitializeRequest,
  InitializeResultSchema,
  ListPromptsResultSchema,
  ListResourcesResultSchema,
  ListResourceTemplatesResultSchema,
  ListToolsResultSchema,
  type JSONRPCMessage,
  type ListToolsResult,
  type JSONRPCResponse,
  isJSONRPCResultResponse,
} from '@contextvm/mcp-sdk/types.js';
import type { Filter } from 'nostr-tools';
import { NostrEvent } from 'nostr-tools';
import { EventDeletion } from 'nostr-tools/kinds';
import { LATEST_PROTOCOL_VERSION } from '@contextvm/mcp-sdk/types.js';
import {
  announcementMethods,
  DEFAULT_BOOTSTRAP_RELAY_URLS,
  SERVER_ANNOUNCEMENT_KIND,
  TOOLS_LIST_KIND,
  RESOURCES_LIST_KIND,
  RESOURCETEMPLATES_LIST_KIND,
  PROMPTS_LIST_KIND,
  RELAY_LIST_METADATA_KIND,
  PROFILE_METADATA_KIND,
  NOSTR_TAGS,
  INITIALIZE_METHOD,
  NOTIFICATIONS_INITIALIZED_METHOD,
} from '../../core/index.js';
import { EncryptionMode, GiftWrapMode } from '../../core/interfaces.js';
import { isLocalRelayUrl, isWebsocketRelayUrl } from './utils.js';

/**
 * Information about a server.
 */
export interface ServerInfo {
  name?: string;
  picture?: string;
  website?: string;
  about?: string;
}

/**
 * Optional NIP-01 kind:0 profile metadata for server identity.
 * When provided, the server publishes a kind:0 event at startup
 * to establish a social presence on Nostr.
 *
 * This is separate from ServerInfo - not all servers want a social profile.
 * kind:0 events are rendered by social Nostr clients.
 */
export interface ProfileMetadata {
  name?: string;
  about?: string;
  picture?: string;
  banner?: string;
  website?: string;
  nip05?: string;
  lud16?: string;
  [key: string]: unknown;
}

/**
 * Options for configuring the AnnouncementManager.
 */
export interface AnnouncementManagerOptions {
  /** Server information to include in announcements */
  serverInfo?: ServerInfo;
  /** Optional kind:0 profile metadata. When provided, publishes a kind:0 event at startup. */
  profileMetadata?: ProfileMetadata;
  /** Encryption mode for determining tag inclusion */
  encryptionMode: EncryptionMode;

  /** Gift wrap mode for determining tag inclusion */
  giftWrapMode: GiftWrapMode;

  /** Optional extra tags to include in server announcement + initialize response events (e.g. `pmi`). */
  extraCommonTags?: string[][];

  /** Optional capability pricing tags to include in announcement + capability list events (e.g. `cap`). */
  pricingTags?: string[][];
  /** Whether to publish relay list metadata (kind 10002). @default true */
  publishRelayList?: boolean;
  /** Explicit relay URLs to advertise in kind 10002 instead of inspecting the relay handler. */
  relayListUrls?: string[];
  /** Additional relays used only as publication targets for discoverability metadata. */
  bootstrapRelayUrls?: readonly string[];
  /** Callback to dispatch an internal MCP message to the server. */
  onDispatchMessage: (message: JSONRPCMessage) => void;
  /** Callback to publish a Nostr event */
  onPublishEvent: (event: NostrEvent) => Promise<void>;
  /** Callback to publish a Nostr event to a specific relay subset */
  onPublishEventToRelays?: (
    event: NostrEvent,
    relayUrls: string[],
  ) => Promise<void>;
  /** Callback to sign an event */
  onSignEvent: (eventTemplate: NostrEvent) => Promise<NostrEvent>;
  /** Callback to get the server's public key */
  onGetPublicKey: () => Promise<string>;
  /** Callback to subscribe to relay events */
  onSubscribe: (
    filters: Filter[],
    onEvent: (event: NostrEvent) => void,
  ) => Promise<void>;
  /** Callback to inspect the transport's operational relay URLs. */
  onGetRelayUrls?: () => string[] | undefined;
  /** Optional transformer for tools/list results before publication. */
  transformListToolsResult?: (result: ListToolsResult) => ListToolsResult;
  /** Optional producer for extra tags on public tools/list announcements. */
  getListToolsAnnouncementTags?: (result: ListToolsResult) => string[][];
  /** Logger for debug output */
  logger: {
    info: (message: string, meta?: unknown) => void;
    warn: (message: string, meta?: unknown) => void;
    error: (message: string, meta?: unknown) => void;
    debug: (message: string, meta?: unknown) => void;
  };
}

/**
 * Schema-to-kind mapping for announcements.
 */
interface AnnouncementMapping {
  schema: {
    safeParse: (data: unknown) => { success: boolean };
  };
  kind: number;
  tags: string[][];
}

/**
 * Internal manager for public server announcements.
 *
 * This class encapsulates the announcement flow:
 * - Initialize handshake with timeout
 * - Schema-to-kind mapping for different announcement types
 * - Publishing announcements as Nostr events
 * - Deleting announcements via deletion events
 */
export class AnnouncementManager {
  private readonly serverInfo?: ServerInfo;
  private readonly profileMetadata?: ProfileMetadata;
  private readonly encryptionMode: EncryptionMode;
  private readonly giftWrapMode: GiftWrapMode;
  private extraCommonTags: string[][];
  private internalCommonTags: string[][];
  private pricingTags: string[][];
  private readonly shouldPublishRelayList: boolean;
  private readonly relayListUrls?: string[];
  private readonly hasExplicitBootstrapRelayUrls: boolean;
  private readonly bootstrapRelayUrls: readonly string[];
  private readonly onDispatchMessage: (message: JSONRPCMessage) => void;
  private readonly onPublishEvent: (event: NostrEvent) => Promise<void>;
  private readonly onPublishEventToRelays:
    | ((event: NostrEvent, relayUrls: string[]) => Promise<void>)
    | undefined;
  private readonly onSignEvent: (
    eventTemplate: NostrEvent,
  ) => Promise<NostrEvent>;
  private readonly onGetPublicKey: () => Promise<string>;
  private readonly onSubscribe: (
    filters: Filter[],
    onEvent: (event: NostrEvent) => void,
  ) => Promise<void>;
  private readonly onGetRelayUrls: (() => string[] | undefined) | undefined;
  private readonly transformListToolsResult:
    | ((result: ListToolsResult) => ListToolsResult)
    | undefined;
  private readonly getListToolsAnnouncementTags:
    | ((result: ListToolsResult) => string[][])
    | undefined;
  private readonly logger: AnnouncementManagerOptions['logger'];

  private isInitialized = false;
  private initializationPromise?: Promise<void>;
  private initializationResolver?: () => void;
  /** Items gathered so far from paginated list results, by list key. */
  private readonly pendingListPages = new Map<string, unknown[]>();
  private cachedCommonTags?: string[][];

  constructor(options: AnnouncementManagerOptions) {
    this.serverInfo = options.serverInfo;
    this.profileMetadata = options.profileMetadata;
    this.encryptionMode = options.encryptionMode;
    this.giftWrapMode = options.giftWrapMode;
    this.extraCommonTags = options.extraCommonTags ?? [];
    this.internalCommonTags = [];
    this.pricingTags = options.pricingTags ?? [];
    this.shouldPublishRelayList = options.publishRelayList ?? true;
    this.relayListUrls = options.relayListUrls;
    this.hasExplicitBootstrapRelayUrls =
      options.bootstrapRelayUrls !== undefined;
    this.bootstrapRelayUrls =
      options.bootstrapRelayUrls ?? DEFAULT_BOOTSTRAP_RELAY_URLS;
    this.onDispatchMessage = options.onDispatchMessage;
    this.onPublishEvent = options.onPublishEvent;
    this.onPublishEventToRelays = options.onPublishEventToRelays;
    this.onSignEvent = options.onSignEvent;
    this.onGetPublicKey = options.onGetPublicKey;
    this.onSubscribe = options.onSubscribe;
    this.onGetRelayUrls = options.onGetRelayUrls;
    this.transformListToolsResult = options.transformListToolsResult;
    this.getListToolsAnnouncementTags = options.getListToolsAnnouncementTags;
    this.logger = options.logger;
  }

  /**
   * Publishes relay list metadata when enabled.
   */
  public async publishRelayList(): Promise<void> {
    if (!this.shouldPublishRelayList) {
      return;
    }

    const relayUrls = this.getAdvertisedRelayUrls();
    if (!relayUrls.length) {
      this.logger.warn(
        'Skipping relay list publication: no relay URLs available from configuration or relay handler',
      );
      return;
    }

    try {
      const publicKey = await this.onGetPublicKey();
      const eventTemplate = {
        kind: RELAY_LIST_METADATA_KIND,
        content: '',
        tags: relayUrls.map((relayUrl) => [NOSTR_TAGS.RELAY, relayUrl]),
        created_at: Math.floor(Date.now() / 1000),
        pubkey: publicKey,
      };

      const signedEvent = await this.onSignEvent(eventTemplate as NostrEvent);
      await this.publishDiscoverabilityEvent(signedEvent);
      this.logger.debug('Published relay list metadata event', {
        eventId: signedEvent.id,
        relayCount: relayUrls.length,
      });
    } catch (error) {
      this.logger.error('Error publishing relay list metadata', {
        error: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
      });
    }
  }

  /**
   * Publishes NIP-01 kind:0 profile metadata when configured.
   * This creates a social identity for the server on Nostr.
   */
  public async publishProfileMetadata(): Promise<void> {
    if (!this.profileMetadata) {
      return;
    }

    try {
      const publicKey = await this.onGetPublicKey();
      const content = JSON.stringify(this.profileMetadata);
      const eventTemplate = {
        kind: PROFILE_METADATA_KIND,
        content,
        tags: [] as string[][],
        created_at: Math.floor(Date.now() / 1000),
        pubkey: publicKey,
      };

      const signedEvent = await this.onSignEvent(eventTemplate as NostrEvent);
      await this.publishDiscoverabilityEvent(signedEvent);
      this.logger.debug('Published profile metadata event', {
        eventId: signedEvent.id,
      });
    } catch (error) {
      this.logger.error('Error publishing profile metadata', {
        error: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
      });
    }
  }

  /**
   * Updates extra common tags used for announcement and initialize response events.
   *
   * This is used as an integration seam for optional protocol extensions (e.g. CEP-8 PMI discovery).
   */
  public setExtraCommonTags(tags: string[][]): void {
    this.extraCommonTags = tags;
    this.cachedCommonTags = undefined;
  }

  /**
   * Updates transport-owned capability tags that must be preserved regardless of
   * caller-provided extra discovery tags.
   */
  public setInternalCommonTags(tags: string[][]): void {
    this.internalCommonTags = tags;
    this.cachedCommonTags = undefined;
  }

  /**
   * Updates pricing tags used for announcement and capability list events.
   *
   * This is used for CEP-8 capability pricing advertisement (`cap` tags).
   */
  public setPricingTags(tags: string[][]): void {
    this.pricingTags = tags;
  }

  /**
   * Returns the currently configured pricing tags.
   *
   * Intended for attaching CEP-8 pricing (`cap` tags) to other server-emitted events.
   */
  public getPricingTags(): string[][] {
    return this.pricingTags;
  }

  /**
   * Generates common tags (server identity + transport capability) for use in
   * Nostr events. This is the per-session discovery surface replayed on the
   * first direct server→client message per CEP-35, as well as on public
   * announcement and initialize events.
   * @returns Array of tag arrays for Nostr events.
   */
  getCommonTags(): string[][] {
    if (this.cachedCommonTags) {
      return this.cachedCommonTags;
    }

    const commonTags: string[][] = [
      ...this.getServerInfoTags(),
      ...this.getCapabilityTags(),
    ];

    this.cachedCommonTags = commonTags;
    return commonTags;
  }

  /**
   * Returns server metadata tags (name/about/website/picture).
   *
   * These are part of the per-session discovery surface (CEP-35): they are
   * replayed alongside capability tags on the server's first direct message
   * of a session so stateless clients can learn server identity without an
   * initialize round-trip. They may be large (e.g. `about`).
   */
  public getServerInfoTags(): string[][] {
    const tags: string[][] = [];

    if (this.serverInfo?.name) {
      tags.push([NOSTR_TAGS.NAME, this.serverInfo.name]);
    }
    if (this.serverInfo?.about) {
      tags.push([NOSTR_TAGS.ABOUT, this.serverInfo.about]);
    }
    if (this.serverInfo?.website) {
      tags.push([NOSTR_TAGS.WEBSITE, this.serverInfo.website]);
    }
    if (this.serverInfo?.picture) {
      tags.push([NOSTR_TAGS.PICTURE, this.serverInfo.picture]);
    }

    return tags;
  }

  /**
   * Returns transport capability tags (encryption / oversized / open-stream
   * support, plus caller-provided extra/internal tags). Sent on the server's
   * first direct message of a session (CEP-35) combined with server identity
   * tags via {@link getCommonTags}.
   */
  public getCapabilityTags(): string[][] {
    const tags: string[][] = [];

    if (this.encryptionMode !== EncryptionMode.DISABLED) {
      tags.push([NOSTR_TAGS.SUPPORT_ENCRYPTION]);

      if (this.giftWrapMode !== GiftWrapMode.PERSISTENT) {
        tags.push([NOSTR_TAGS.SUPPORT_ENCRYPTION_EPHEMERAL]);
      }
    }

    for (const tag of this.extraCommonTags) {
      tags.push(tag);
    }

    for (const tag of this.internalCommonTags) {
      tags.push(tag);
    }

    return tags;
  }

  /**
   * Gets the announcement mapping for schema-to-kind conversion.
   * @returns Array of announcement mappings.
   */
  private getAnnouncementMapping(): AnnouncementMapping[] {
    const commonTags = this.getCommonTags();

    const pricingTags = this.pricingTags;
    const serverAnnouncementTags = pricingTags.length
      ? [...commonTags, ...pricingTags]
      : commonTags;

    return [
      {
        schema: InitializeResultSchema,
        kind: SERVER_ANNOUNCEMENT_KIND,
        tags: serverAnnouncementTags,
      },
      {
        schema: ListToolsResultSchema,
        kind: TOOLS_LIST_KIND,
        tags: pricingTags,
      },
      {
        schema: ListResourcesResultSchema,
        kind: RESOURCES_LIST_KIND,
        tags: pricingTags,
      },
      {
        schema: ListResourceTemplatesResultSchema,
        kind: RESOURCETEMPLATES_LIST_KIND,
        tags: pricingTags,
      },
      {
        schema: ListPromptsResultSchema,
        kind: PROMPTS_LIST_KIND,
        tags: pricingTags,
      },
    ];
  }

  /**
   * Publishes the server's public announcement metadata.
   */
  public async publishPublicAnnouncements(): Promise<void> {
    await this.requestAnnouncementPublication();
  }

  /**
   * Requests announcement snapshots from the local MCP server by running the
   * internal initialize handshake and dispatching announcement-triggering methods.
   */
  private async requestAnnouncementPublication(): Promise<void> {
    try {
      const initializeParams: InitializeRequest['params'] = {
        protocolVersion: LATEST_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: {
          name: 'DummyClient',
          version: '1.0.0',
        },
      };

      // Send the initialize request if not already initialized
      if (!this.isInitialized) {
        const initializeMessage: JSONRPCMessage = {
          jsonrpc: '2.0',
          id: 'announcement',
          method: INITIALIZE_METHOD,
          params: initializeParams,
        };

        this.logger.info('Sending initialize request for announcement');
        this.onDispatchMessage(initializeMessage);
      }

      try {
        // Wait for initialization to complete
        await this.waitForInitialization();

        // Send all announcements now that we're initialized
        for (const [key, methodValue] of Object.entries(announcementMethods)) {
          this.logger.info('Sending announcement', { key, methodValue });
          const message: JSONRPCMessage = {
            jsonrpc: '2.0',
            id: 'announcement',
            method: methodValue,
            params: key === 'server' ? initializeParams : {},
          };
          this.onDispatchMessage(message);
        }
      } catch (error) {
        this.logger.warn(
          'Server not initialized after waiting, skipping announcements',
          { error: error instanceof Error ? error.message : error },
        );
      }
    } catch (error) {
      this.logger.error('Error requesting announcement publication', {
        error: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
      });
    }
  }

  /**
   * Waits for the server to be initialized with a timeout.
   * @returns Promise that resolves when initialized or after 10-second timeout.
   * The method will always resolve, allowing announcements to proceed.
   */
  private async waitForInitialization(): Promise<void> {
    if (this.isInitialized) {
      return;
    }

    if (!this.initializationPromise) {
      this.initializationPromise = new Promise((resolve) => {
        this.initializationResolver = resolve;
      });
    }

    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timeoutHandle = setTimeout(() => {
        reject(new Error('Initialization timeout'));
      }, 10000);
    });

    try {
      await Promise.race([this.initializationPromise, timeout]);
    } catch {
      this.logger.warn(
        'Server initialization not completed within timeout, proceeding with announcements',
      );
    } finally {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }
    }
  }

  /**
   * Handles the JSON-RPC responses for public server announcements and publishes
   * them as Nostr events to the configured relays.
   * @param message The JSON-RPC response containing the announcement data.
   * @returns true if the message was an announcement response and was handled, false otherwise.
   */
  async handleAnnouncementResponse(message: JSONRPCResponse): Promise<boolean> {
    // Only process announcement responses
    if (message.id !== 'announcement') {
      return false;
    }

    if (!isJSONRPCResultResponse(message) || !message.result) {
      return true; // Was an announcement response, but no result
    }

    // Handle initialize response
    if (InitializeResultSchema.safeParse(message.result).success) {
      this.isInitialized = true;
      this.initializationResolver?.(); // Resolve waiting promise

      // Clean up promise references to prevent memory leaks
      this.initializationPromise = undefined;
      this.initializationResolver = undefined;

      // Send the initialized notification
      const initializedNotification: JSONRPCMessage = {
        jsonrpc: '2.0',
        method: NOTIFICATIONS_INITIALIZED_METHOD,
      };
      this.onDispatchMessage(initializedNotification);
      this.logger.info('Initialized');
    }

    const completeResult = this.collectListPage(message.result);
    if (!completeResult) {
      return true; // Waiting for the next page
    }

    // Publish the announcement as a Nostr event
    await this.publishAnnouncementEvent(completeResult as JSONRPCMessage);

    return true;
  }

  /**
   * Gathers the pages of a paginated list result. While the result carries a
   * `nextCursor`, keeps its items and requests the next page, returning
   * undefined. Returns the merged result, without `nextCursor`, on the last page.
   * Results that are not list results are returned unchanged.
   */
  private collectListPage(
    result: Record<string, unknown>,
  ): Record<string, unknown> | undefined {
    const key = (
      Object.keys(announcementMethods) as (keyof typeof announcementMethods)[]
    ).find((listKey) => Array.isArray(result[listKey]));
    if (!key) {
      return result;
    }

    const items = [
      ...(this.pendingListPages.get(key) ?? []),
      ...(result[key] as unknown[]),
    ];
    const { nextCursor, ...rest } = result;
    if (typeof nextCursor === 'string' && nextCursor) {
      this.pendingListPages.set(key, items);
      this.onDispatchMessage({
        jsonrpc: '2.0',
        id: 'announcement',
        method: announcementMethods[key],
        params: { cursor: nextCursor },
      });
      return undefined;
    }

    this.pendingListPages.delete(key);
    return { ...rest, [key]: items };
  }

  /**
   * Publishes a single announcement result as a Nostr event.
   * @param result The announcement result to publish.
   */
  private async publishAnnouncementEvent(
    result: JSONRPCMessage,
  ): Promise<void> {
    try {
      const recipientPubkey = await this.onGetPublicKey();
      const announcementMapping = this.getAnnouncementMapping();
      const parsedListToolsResult = ListToolsResultSchema.safeParse(result);
      const announcementListToolsResult =
        this.transformListToolsResult && parsedListToolsResult.success
          ? this.transformListToolsResult(parsedListToolsResult.data)
          : parsedListToolsResult.success
            ? parsedListToolsResult.data
            : undefined;
      const announcementResult = announcementListToolsResult ?? result;
      const listToolsAnnouncementTags = announcementListToolsResult
        ? (this.getListToolsAnnouncementTags?.(announcementListToolsResult) ??
          [])
        : [];

      for (const mapping of announcementMapping) {
        if (mapping.schema.safeParse(announcementResult).success) {
          const eventTemplate = {
            kind: mapping.kind,
            content: JSON.stringify(announcementResult),
            tags:
              mapping.kind === TOOLS_LIST_KIND
                ? [...mapping.tags, ...listToolsAnnouncementTags]
                : mapping.tags,
            created_at: Math.floor(Date.now() / 1000),
            pubkey: recipientPubkey,
          };

          const signedEvent = await this.onSignEvent(
            eventTemplate as NostrEvent,
          );
          await this.publishDiscoverabilityEvent(signedEvent);
          this.logger.debug('Published announcement event', {
            kind: mapping.kind,
            eventId: signedEvent.id,
          });
          break;
        }
      }
    } catch (error) {
      this.logger.error('Error publishing announcement event', {
        error: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
      });
    }
  }

  /**
   * Deletes server announcements and capability listings by publishing deletion events.
   * This method queries for existing announcement events and publishes deletion events (kind 5)
   * to remove them from the relay network.
   * @param reason Optional reason for deletion (default: 'Service offline').
   * @returns Promise that resolves to an array of deletion events that were published.
   */
  async deleteAnnouncement(
    reason: string = 'Service offline',
  ): Promise<NostrEvent[]> {
    const publicKey = await this.onGetPublicKey();
    const allDeletedEvents: NostrEvent[] = [];

    const kinds = [
      SERVER_ANNOUNCEMENT_KIND,
      TOOLS_LIST_KIND,
      RESOURCES_LIST_KIND,
      RESOURCETEMPLATES_LIST_KIND,
      PROMPTS_LIST_KIND,
    ];

    for (const kind of kinds) {
      const eventsForKind: NostrEvent[] = [];
      const filter = {
        kinds: [kind],
        authors: [publicKey],
      };

      // Collect events for this specific kind
      await this.onSubscribe([filter], (event: NostrEvent) => {
        try {
          eventsForKind.push(event);
        } catch (error) {
          this.logger.error('Error in relay subscription event collection', {
            error: error instanceof Error ? error.message : String(error),
            eventId: event.id,
          });
        }
      });

      if (!eventsForKind.length) {
        this.logger.info(`No events found for kind ${kind} to delete`);
        continue;
      }

      const deletionEventTemplate = {
        kind: EventDeletion,
        pubkey: publicKey,
        content: reason,
        tags: eventsForKind.map((ev) => ['e', ev.id]),
        created_at: Math.floor(Date.now() / 1000),
      };

      const deletionEvent = await this.onSignEvent(
        deletionEventTemplate as NostrEvent,
      );

      await this.onPublishEvent(deletionEvent);
      this.logger.info(
        `Published deletion event for kind ${kind} (${eventsForKind.length} events)`,
      );

      allDeletedEvents.push(...eventsForKind);
    }
    return allDeletedEvents;
  }

  /**
   * Checks if the manager is initialized.
   */
  get initialized(): boolean {
    return this.isInitialized;
  }

  private getAdvertisedRelayUrls(): string[] {
    if (this.relayListUrls?.length) {
      return this.dedupeRelayUrls(this.relayListUrls);
    }

    const relayUrls = this.onGetRelayUrls?.();
    return relayUrls?.length ? this.dedupeRelayUrls(relayUrls) : [];
  }

  private getDiscoverabilityPublishRelayUrls(): string[] {
    const advertisedRelayUrls = this.getAdvertisedRelayUrls();
    const shouldSkipDefaultBootstrapRelayUrls =
      !this.hasExplicitBootstrapRelayUrls &&
      advertisedRelayUrls.length > 0 &&
      advertisedRelayUrls.every((relayUrl) => isLocalRelayUrl(relayUrl));

    const bootstrapRelayUrls = shouldSkipDefaultBootstrapRelayUrls
      ? []
      : this.bootstrapRelayUrls;

    return this.dedupeRelayUrls([
      ...advertisedRelayUrls,
      ...bootstrapRelayUrls,
    ]);
  }

  private dedupeRelayUrls(relayUrls: readonly string[]): string[] {
    return [...new Set(relayUrls.filter((relayUrl) => relayUrl.length > 0))];
  }

  private async publishDiscoverabilityEvent(event: NostrEvent): Promise<void> {
    const relayUrls = this.getDiscoverabilityPublishRelayUrls();
    if (
      relayUrls.length &&
      this.onPublishEventToRelays &&
      relayUrls.every((relayUrl) => isWebsocketRelayUrl(relayUrl))
    ) {
      await this.onPublishEventToRelays(event, relayUrls);
      return;
    }

    await this.onPublishEvent(event);
  }
}
