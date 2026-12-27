import { AnnouncementMethods } from './interfaces.js';

/**
 * CTXVM-specific event kinds.
 *
 * All CTXVM messages are ephemeral events.
 * @see https://github.com/nostr-protocol/nips/blob/master/01.md#kinds
 */
export const CTXVM_MESSAGES_KIND = 25910;

/**
 * Encrypted CTXVM messages using NIP-59 Gift Wrap.
 * @see https://github.com/nostr-protocol/nips/blob/master/59.md
 */
export const GIFT_WRAP_KIND = 1059;

/**
 * Ephemeral variant of NIP-59 Gift Wrap.
 *
 * Same structure and semantics as kind 1059, but in NIP-01's ephemeral range.
 */
export const EPHEMERAL_GIFT_WRAP_KIND = 21059;

/**
 * Addressable event for server announcements.
 */
export const SERVER_ANNOUNCEMENT_KIND = 11316;

/**
 * Addressable event for listing available tools.
 */
export const TOOLS_LIST_KIND = 11317;

/**
 * Addressable event for listing available resources.
 */
export const RESOURCES_LIST_KIND = 11318;

/**
 * Addressable event for listing available resources.
 */
export const RESOURCETEMPLATES_LIST_KIND = 11319;

/**
 * Addressable event for listing available prompts.
 */
export const PROMPTS_LIST_KIND = 11320;

/**
 * Replaceable relay list metadata event following NIP-65.
 */
export const RELAY_LIST_METADATA_KIND = 10002;

/**
 * NIP-01 profile metadata event kind.
 * Used for optional server identity publication (CEP-23).
 */
export const PROFILE_METADATA_KIND = 0;

/**
 * Default relay targets for discoverability publication.
 *
 * These relays are used as additional publication targets for server metadata,
 * even when they are not part of the server's operational relay list.
 */
export const DEFAULT_BOOTSTRAP_RELAY_URLS = [
  'wss://relay.damus.io',
  'wss://relay.primal.net',
  'wss://nos.lol',
  'wss://relay.snort.social/',
  'wss://nostr.mom/',
  'wss://nostr.oxtr.dev/',
] as const;

/**
 * CTXVM-specific Nostr event tags.
 */
export const NOSTR_TAGS = {
  PUBKEY: 'p',
  RELAY: 'r',
  /**
   * Event ID for correlating requests and responses.
   */
  EVENT_ID: 'e',
  /**
   * Capability tag for tools, resources, and prompts to provide pricing metadata.
   */
  CAPABILITY: 'cap',
  /**
   * Name tag for server announcements.
   */
  NAME: 'name',
  /**
   * Website tag for server announcements.
   */
  WEBSITE: 'website',
  /**
   * Picture tag for server announcements.
   */
  PICTURE: 'picture',
  /**
   * About tag for server announcements.
   */
  ABOUT: 'about',
  /**
   * Support encryption tag for server announcements.
   */
  SUPPORT_ENCRYPTION: 'support_encryption',

  /**
   * Support ephemeral gift wrap kind (21059) for encrypted messages.
   */
  SUPPORT_ENCRYPTION_EPHEMERAL: 'support_encryption_ephemeral',

  /**
   * Support CEP-22 oversized payload transfer via notifications/progress framing.
   */
  SUPPORT_OVERSIZED_TRANSFER: 'support_oversized_transfer',

  /**
   * Support CEP-41 open-ended stream transfer via notifications/progress framing.
   */
  SUPPORT_OPEN_STREAM: 'support_open_stream',

  /** CEP-8 payment interaction negotiation tag. */
  PAYMENT_INTERACTION: 'payment_interaction',

  /** CEP-75 tag carrying a serialized transport key authorization event. */
  AUTHORIZATION: 'authorization',

  /** CEP-75 discovery tag: `required` or `optional`. */
  SUPPORT_AUTHORIZATION: 'support_authorization',

  /** CEP-75 discovery tag: the longest authorization lifetime the server accepts, in seconds. */
  AUTHORIZATION_MAX_LIFETIME: 'authorization_max_lifetime',
} as const;

export const DEFAULT_LRU_SIZE = 5000;

/**
 * How far back a restored subscription re-requests stored events, measured
 * from the newest `created_at` observed on it. Sits well above the payment
 * TTLs documented in CEP-8 (600s examples) so same-event retries of the
 * transparent lifecycle (CEP-8 idempotency) stay deliverable across
 * reconnects. Also defines the default retention window for transport-level
 * age-bounded event deduplication.
 */
export const RESUBSCRIBE_SINCE_GUARD_SECONDS = 1800;

/**
 * Accepted clock skew for inbound event timestamps and the transport startup floor.
 */
export const DEFAULT_CLOCK_SKEW_SECONDS = 300;

/**
 * Legacy capacity for count-based transport dedup caches.
 * @deprecated Transports now use age-bounded deduplication keyed by
 * `RESUBSCRIBE_SINCE_GUARD_SECONDS` for verified events and `DEFAULT_LRU_SIZE`
 * for outer gift-wrap envelopes.
 */
export const DEFAULT_DEDUP_CACHE_SIZE = 40_000;

/**
 * Default timeout for network/relay operations (30 seconds).
 */
export const DEFAULT_TIMEOUT_MS = 30_000;

export const announcementMethods: AnnouncementMethods = {
  tools: 'tools/list',
  resources: 'resources/list',
  resourceTemplates: 'resources/templates/list',
  prompts: 'prompts/list',
} as const;

export const INITIALIZE_METHOD = 'initialize';
export const NOTIFICATIONS_INITIALIZED_METHOD = 'notifications/initialized';

/**
 * Namespace for CEP-15 common schema metadata in tool definitions.
 */
export const COMMON_SCHEMA_META_NAMESPACE = 'io.contextvm/common-schema';
