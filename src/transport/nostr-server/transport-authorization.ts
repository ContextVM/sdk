import {
  type JSONRPCMessage,
  isJSONRPCNotification,
  isJSONRPCRequest,
} from '@contextvm/mcp-sdk/types.js';
import type { NostrEvent } from 'nostr-tools';
import {
  DEFAULT_AUTHORIZATION_MAX_LIFETIME_SECONDS,
  type AuthorizationRequiredReason,
  type AuthorizationSupport,
} from '../../core/authorization/constants.js';
import {
  parseAuthorizationTag,
  verifyAuthorizationEvent,
} from '../../core/authorization/authorization-event.js';
import {
  NOSTR_TAGS,
  NOTIFICATIONS_INITIALIZED_METHOD,
} from '../../core/constants.js';
import type { Logger } from '../../core/utils/logger.js';
import { LruCache } from '../../core/utils/lru-cache.js';
import type { CorrelationStore } from './correlation-store.js';
import {
  DEFAULT_MAX_AUTHORIZATION_BINDINGS,
  TransportKeyBindingStore,
} from './transport-key-binding-store.js';

const NOTIFICATIONS_CANCELLED_METHOD = 'notifications/cancelled';

/** Default `-32044` replies allowed per transport key per minute. */
export const DEFAULT_REJECTION_REPLIES_PER_KEY_PER_MINUTE = 10;
/** Default `-32044` replies allowed across all keys per minute. */
export const DEFAULT_REJECTION_REPLIES_PER_MINUTE = 600;
const REJECTION_WINDOW_SECONDS = 60;
const MAX_TRACKED_REJECTION_KEYS = 10_000;

/**
 * CEP-75 transport key authorization options for `NostrServerTransport`.
 */
export interface TransportAuthorizationOptions {
  /**
   * `required`: requests from a transport key with no identity get `-32044`.
   * `optional`: authorization is accepted and exposed, but never demanded.
   */
  mode: AuthorizationSupport;
  /** Longest accepted authorization lifetime in seconds. @default 86400 */
  maxLifetimeSeconds?: number;
  /** Cap on bindings kept in memory; eviction acts like a restart. @default 10000 */
  maxBindings?: number;
  /**
   * In `required` mode, decides which requests need an identity. Notifications
   * from unbound keys are still dropped (except lifecycle notifications, and
   * those routed to an accepted request) per CEP-75, so clients must bind before
   * starting CEP-22/41 transfers.
   * @default every request
   */
  requiresAuthorization?: (message: JSONRPCMessage) => boolean;
  /**
   * Whether an unbound transport key is itself a known identity (a direct
   * identity). Must come from server state, never the key's behavior.
   * @default membership in `allowedPublicKeys` / `isPubkeyAllowed`, when configured
   */
  isDirectIdentity?: (pubkey: string) => boolean | Promise<boolean>;
  /**
   * Budget for `-32044` replies, which cost an encrypt and a publish for an
   * unauthenticated inbound event. Requests over budget are still rejected,
   * but silently.
   */
  rejectionReplyLimit?: {
    /** @default 10 */
    perKeyPerMinute?: number;
    /** @default 600 */
    totalPerMinute?: number;
  };
}

/**
 * Outcome of evaluating one inbound message.
 * - `accept`: continue; `authPubkey` is the effective user identity, if any.
 * - `reject`: answer the request with `-32044` and do not dispatch it.
 * - `drop`: silently ignore the notification.
 */
export type AuthorizationGateDecision =
  | { kind: 'accept'; authPubkey?: string }
  | { kind: 'reject'; reason: AuthorizationRequiredReason; error: string }
  | { kind: 'drop' };

/**
 * Dependencies for {@link TransportAuthorizationGate}.
 */
export interface TransportAuthorizationGateDeps {
  options: TransportAuthorizationOptions;
  getServerPubkey: () => Promise<string>;
  correlationStore: CorrelationStore;
  /** Fallback direct-identity check when `options.isDirectIdentity` is unset. */
  isRecognizedPubkey?: (pubkey: string) => boolean | Promise<boolean>;
  logger: Logger;
  /** Clock in Unix seconds; injectable for tests. */
  now?: () => number;
}

/**
 * Owns the CEP-75 inbound decision: verifying presented authorization events,
 * maintaining transport key bindings, and resolving each message's identity.
 */
export class TransportAuthorizationGate {
  private readonly bindings: TransportKeyBindingStore;
  private readonly maxLifetimeSeconds: number;
  private readonly now: () => number;
  private serverPubkey?: string;
  private readonly rejectionsByKey = new LruCache<{
    windowStart: number;
    count: number;
  }>(MAX_TRACKED_REJECTION_KEYS);
  private globalRejections = { windowStart: 0, count: 0 };

  constructor(private readonly deps: TransportAuthorizationGateDeps) {
    this.bindings = new TransportKeyBindingStore(
      deps.options.maxBindings ?? DEFAULT_MAX_AUTHORIZATION_BINDINGS,
    );
    this.maxLifetimeSeconds =
      deps.options.maxLifetimeSeconds ??
      DEFAULT_AUTHORIZATION_MAX_LIFETIME_SECONDS;
    this.now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  }

  /** The configured authorization mode. */
  public get mode(): AuthorizationSupport {
    return this.deps.options.mode;
  }

  /** The longest accepted lifetime in seconds. */
  public get maxLifetime(): number {
    return this.maxLifetimeSeconds;
  }

  /**
   * CEP-75 discovery tags for announcements and first direct messages.
   */
  public getDiscoveryTags(): string[][] {
    return [
      [NOSTR_TAGS.SUPPORT_AUTHORIZATION, this.deps.options.mode],
      [NOSTR_TAGS.AUTHORIZATION_MAX_LIFETIME, String(this.maxLifetimeSeconds)],
    ];
  }

  /**
   * Evaluates an inbound message signed by `event.pubkey` (the transport key).
   */
  public async evaluate(
    event: NostrEvent,
    message: JSONRPCMessage,
  ): Promise<AuthorizationGateDecision> {
    const transportPubkey = event.pubkey;
    const now = this.now();

    // Only requests may create or renew a binding; tags elsewhere are ignored.
    if (isJSONRPCRequest(message)) {
      const presented = await this.processAuthorizationTag(event, now);
      if (presented) return presented;
    }

    const identity = await this.resolveIdentity(transportPubkey, now);
    if (identity) {
      return { kind: 'accept', authPubkey: identity };
    }

    if (isJSONRPCNotification(message)) {
      // Notifications of an accepted request run under that request's binding.
      const routed = this.findRouteForNotification(transportPubkey, message);
      if (routed) {
        return { kind: 'accept', authPubkey: routed.authPubkey };
      }
    }

    if (this.deps.options.mode !== 'required') {
      return { kind: 'accept' };
    }

    if (isJSONRPCRequest(message)) {
      const required =
        this.deps.options.requiresAuthorization?.(message) ?? true;
      return required
        ? {
            kind: 'reject',
            reason: 'missing',
            error: 'transport key has no valid authorization',
          }
        : { kind: 'accept' };
    }

    if (isJSONRPCNotification(message)) {
      // Lifecycle notifications act for no user.
      if (
        message.method === NOTIFICATIONS_INITIALIZED_METHOD ||
        message.method === NOTIFICATIONS_CANCELLED_METHOD
      ) {
        return { kind: 'accept' };
      }
      return { kind: 'drop' };
    }

    return { kind: 'accept' };
  }

  /**
   * Whether a `-32044` reply to this transport key fits the reply budget.
   * Consumes one unit of budget when it does.
   */
  public allowRejectionReply(transportPubkey: string): boolean {
    const now = this.now();
    const limits = this.deps.options.rejectionReplyLimit;
    const perKeyLimit =
      limits?.perKeyPerMinute ?? DEFAULT_REJECTION_REPLIES_PER_KEY_PER_MINUTE;
    const totalLimit =
      limits?.totalPerMinute ?? DEFAULT_REJECTION_REPLIES_PER_MINUTE;

    if (now - this.globalRejections.windowStart >= REJECTION_WINDOW_SECONDS) {
      this.globalRejections = { windowStart: now, count: 0 };
    }
    let perKey = this.rejectionsByKey.get(transportPubkey);
    if (!perKey || now - perKey.windowStart >= REJECTION_WINDOW_SECONDS) {
      perKey = { windowStart: now, count: 0 };
      this.rejectionsByKey.set(transportPubkey, perKey);
    }
    if (
      perKey.count >= perKeyLimit ||
      this.globalRejections.count >= totalLimit
    ) {
      return false;
    }
    perKey.count += 1;
    this.globalRejections.count += 1;
    return true;
  }

  /**
   * Ends a transport key's binding before it expires.
   * @returns true when a binding was ended.
   */
  public endBinding(transportPubkey: string): boolean {
    return this.bindings.endBinding(transportPubkey, this.now());
  }

  /**
   * Ends every binding acting for an identity.
   * @returns The transport keys whose bindings were ended.
   */
  public endBindingsForIdentity(identity: string): string[] {
    return this.bindings.endBindingsForIdentity(identity, this.now());
  }

  /** Returns the identity currently bound to a transport key, if any. */
  public getBoundIdentity(transportPubkey: string): string | undefined {
    return this.bindings.getValidBinding(transportPubkey, this.now())?.identity;
  }

  /** Drops all bindings. */
  public clear(): void {
    this.bindings.clear();
    this.rejectionsByKey.clear();
  }

  private async processAuthorizationTag(
    event: NostrEvent,
    now: number,
  ): Promise<AuthorizationGateDecision | undefined> {
    const tag = parseAuthorizationTag(event.tags);
    if (tag.kind === 'absent') return undefined;
    if (tag.kind === 'invalid') {
      return this.rejectInvalid(event, tag.error);
    }

    const verified = verifyAuthorizationEvent(tag.event, {
      serverPubkey: await this.getServerPubkey(),
      transportPubkey: event.pubkey,
      maxLifetimeSeconds: this.maxLifetimeSeconds,
      now,
    });
    if (!verified.ok) {
      return this.rejectInvalid(event, verified.error);
    }

    const bound = this.bindings.bind(
      event.pubkey,
      {
        identity: verified.identity,
        exp: verified.exp,
        eventId: verified.eventId,
        createdAt: verified.createdAt,
      },
      now,
    );
    if (!bound.ok) {
      return this.rejectInvalid(event, bound.error);
    }

    this.deps.logger.debug('Bound transport key to identity', {
      transportPubkey: event.pubkey,
      identity: verified.identity,
      exp: verified.exp,
    });
    return { kind: 'accept', authPubkey: verified.identity };
  }

  private async getServerPubkey(): Promise<string> {
    this.serverPubkey ??= await this.deps.getServerPubkey();
    return this.serverPubkey;
  }

  private rejectInvalid(
    event: NostrEvent,
    error: string,
  ): AuthorizationGateDecision {
    this.deps.logger.warn('Rejected CEP-75 authorization', {
      transportPubkey: event.pubkey,
      eventId: event.id,
      error,
    });
    return { kind: 'reject', reason: 'invalid', error };
  }

  private async resolveIdentity(
    transportPubkey: string,
    now: number,
  ): Promise<string | undefined> {
    const binding = this.bindings.getValidBinding(transportPubkey, now);
    if (binding) return binding.identity;

    const isDirect =
      this.deps.options.isDirectIdentity ?? this.deps.isRecognizedPubkey;
    if (isDirect && (await isDirect(transportPubkey))) {
      return transportPubkey;
    }
    return undefined;
  }

  private findRouteForNotification(
    transportPubkey: string,
    message: JSONRPCMessage,
  ): { authPubkey?: string } | undefined {
    const params = (message as { params?: { progressToken?: unknown } }).params;
    const token = params?.progressToken;
    if (token === undefined || token === null) return undefined;
    const eventId = this.deps.correlationStore.getEventIdByProgressToken(
      String(token),
      transportPubkey,
    );
    if (!eventId) return undefined;
    const route = this.deps.correlationStore.getEventRoute(eventId);
    if (!route) return undefined;
    return { authPubkey: route.authPubkey };
  }
}
