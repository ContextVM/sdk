/**
 * Internal correlation store for NostrServerTransport.
 * Provides O(1) routing for responses and progress notifications.
 *
 * This module is not exported from the public API.
 */
import { DEFAULT_LRU_SIZE } from '../../core/constants.js';
import { LruCache } from '../../core/utils/lru-cache.js';
import type { NostrEvent } from 'nostr-tools';
import type { ClientSession } from './session-store.js';

/**
 * Represents a route for an in-flight request.
 */
export interface EventRoute {
  /** The client's public key that originated this request */
  clientPubkey: string;
  /** The original JSON-RPC request ID (before it was replaced with eventId) */
  originalRequestId: string | number;
  /** Optional progress token for this request */
  progressToken?: string;
  /** The inbound Nostr event that originated this request */
  requestEvent?: NostrEvent;

  /**
   * Optional gift wrap kind used for the correlated request.
   *
   * Used to mirror wrap kind for server responses in GiftWrapMode.OPTIONAL.
   */
  wrapKind?: number;
}

/**
 * A bounded snapshot of an event route plus the client session at capture time.
 *
 * Used for priced requests (CEP-8): a paid response can outlive both its route
 * (duplicate-delivery cleanup pops it) and its session (LRU eviction of an
 * idle paying client), so the snapshot carries everything needed to deliver
 * the eventual result.
 */
export interface RouteSnapshot {
  /** Copy of the route at capture time. */
  route: EventRoute;
  /** Shallow copy of the session at capture time, if one existed. */
  session?: ClientSession;
  expiresAtMs: number;
}

/**
 * Options for configuring the CorrelationStore.
 */
export interface CorrelationStoreOptions {
  /** Maximum number of event routes to keep in memory */
  maxEventRoutes?: number;
  /** Callback invoked when an event route is evicted */
  onEventRouteEvicted?: (eventId: string, route: EventRoute) => void;
  /** Callback invoked when an event route is removed by any lifecycle path */
  onEventRouteRemoved?: (eventId: string, route: EventRoute) => void;
}

/**
 * Internal store for managing request/response correlation and progress routing.
 *
 * @remarks
 * Uses a combination of LRU cache for event routes (to bound memory) and
 * plain Map for progress tokens. Progress tokens use a Map because they
 * are lifecycle-coupled to event routes - when a route is removed, its
 * progress token mapping is also removed. This eliminates LRU overhead
 * (no timestamp tracking, no reordering on access) while maintaining O(1)
 * lookups and automatic cleanup.
 */
export class CorrelationStore {
  private readonly eventRoutes: LruCache<EventRoute>;
  private readonly routeSnapshots: LruCache<RouteSnapshot>;
  private readonly progressTokenToEventId: Map<string, string>;
  private readonly clientEventIds: Map<string, Set<string>>;
  private readonly onEventRouteRemoved?: (
    eventId: string,
    route: EventRoute,
  ) => void;

  constructor(options: CorrelationStoreOptions = {}) {
    const {
      maxEventRoutes = DEFAULT_LRU_SIZE,
      onEventRouteEvicted,
      onEventRouteRemoved,
    } = options;

    this.progressTokenToEventId = new Map<string, string>();
    this.clientEventIds = new Map<string, Set<string>>();
    this.onEventRouteRemoved = onEventRouteRemoved;
    this.routeSnapshots = new LruCache<RouteSnapshot>(maxEventRoutes);

    this.eventRoutes = new LruCache<EventRoute>(
      maxEventRoutes,
      (eventId, route) => {
        // Clean up progress token mapping when event route is evicted
        if (route.progressToken) {
          this.progressTokenToEventId.delete(
            this.getProgressTokenKey(route.clientPubkey, route.progressToken),
          );
        }
        // Clean up client index when event route is evicted
        const clientSet = this.clientEventIds.get(route.clientPubkey);
        if (clientSet) {
          clientSet.delete(eventId);
          if (clientSet.size === 0) {
            this.clientEventIds.delete(route.clientPubkey);
          }
        }
        this.onEventRouteRemoved?.(eventId, route);
        onEventRouteEvicted?.(eventId, route);
      },
    );
  }

  private getProgressTokenKey(
    clientPubkey: string,
    progressToken: string,
  ): string {
    return `${clientPubkey}:${progressToken}`;
  }

  private removeRoute(eventId: string, route: EventRoute): void {
    if (route.progressToken) {
      this.progressTokenToEventId.delete(
        this.getProgressTokenKey(route.clientPubkey, route.progressToken),
      );
    }

    const clientSet = this.clientEventIds.get(route.clientPubkey);
    if (clientSet) {
      clientSet.delete(eventId);
      if (clientSet.size === 0) {
        this.clientEventIds.delete(route.clientPubkey);
      }
    }

    this.eventRoutes.delete(eventId);
    // Note: route snapshots deliberately survive route removal here — the
    // snapshot IS the fallback for routes removed by duplicate-delivery
    // cleanup or session eviction. It is consumed only via takeRouteSnapshot()
    // or dropped by the response router once the live route has been used.
    this.onEventRouteRemoved?.(eventId, route);
  }

  /**
   * Snapshots the current route for an event, plus the session at capture
   * time, so the response can still be delivered after the route or session
   * is gone (priced requests, CEP-8). No-op when no route exists.
   */
  captureRouteSnapshot(
    eventId: string,
    session: ClientSession | undefined,
    ttlMs: number,
  ): void {
    const route = this.eventRoutes.get(eventId);
    if (!route) {
      return;
    }
    this.routeSnapshots.set(eventId, {
      route: { ...route },
      session: session ? { ...session } : undefined,
      expiresAtMs: Date.now() + ttlMs,
    });
  }

  /**
   * Drops a route snapshot without returning it. Called by the response
   * router once a response was routed through the live route, so a later
   * duplicate response cannot be delivered from the leftover snapshot.
   */
  dropRouteSnapshot(eventId: string): void {
    this.routeSnapshots.delete(eventId);
  }

  /**
   * Atomically consumes an unexpired route snapshot, if any.
   *
   * @param eventId The Nostr event ID
   * @returns The snapshot, or undefined when absent or expired
   */
  takeRouteSnapshot(eventId: string): RouteSnapshot | undefined {
    const snapshot = this.routeSnapshots.get(eventId);
    if (!snapshot) {
      return undefined;
    }
    this.routeSnapshots.delete(eventId);
    if (snapshot.expiresAtMs <= Date.now()) {
      return undefined;
    }
    return snapshot;
  }

  /**
   * Puts a consumed snapshot back after a failed delivery attempt, so a retry
   * can still deliver through it (route + session copy + remaining TTL).
   * Restoring only the live route is not enough when the session was evicted:
   * a retry would find the route but no session anywhere and drop the result.
   */
  restoreRouteSnapshot(eventId: string, snapshot: RouteSnapshot): void {
    this.routeSnapshots.set(eventId, snapshot);
  }

  /**
   * Registers a new event route for an incoming request.
   *
   * @param eventId The Nostr event ID (used as the request ID)
   * @param clientPubkey The client's public key
   * @param originalRequestId The original JSON-RPC request ID
   * @param progressToken Optional progress token for this request
   */
  registerEventRoute(
    eventId: string,
    clientPubkey: string,
    originalRequestId: string | number,
    progressToken?: string,
    wrapKind?: number,
    requestEvent?: NostrEvent,
  ): void {
    const route: EventRoute = {
      clientPubkey,
      originalRequestId,
      progressToken,
      wrapKind,
      requestEvent,
    };

    this.eventRoutes.set(eventId, route);

    // Update client index
    let clientSet = this.clientEventIds.get(clientPubkey);
    if (!clientSet) {
      clientSet = new Set();
      this.clientEventIds.set(clientPubkey, clientSet);
    }
    clientSet.add(eventId);

    if (progressToken) {
      this.progressTokenToEventId.set(
        this.getProgressTokenKey(clientPubkey, progressToken),
        eventId,
      );
    }
  }

  /**
   * Gets the route for a given event ID.
   *
   * @param eventId The Nostr event ID
   * @returns The event route, or undefined if not found
   */
  getEventRoute(eventId: string): EventRoute | undefined {
    return this.eventRoutes.get(eventId);
  }

  /**
   * Finds the active route for a client's original JSON-RPC request ID.
   * Returns undefined if no route matches or if the client reused the ID
   * for multiple active requests.
   */
  getEventIdByOriginalRequestId(
    clientPubkey: string,
    originalRequestId: string | number,
  ): string | undefined {
    const eventIds = this.clientEventIds.get(clientPubkey);
    if (!eventIds) {
      return undefined;
    }

    let match: string | undefined;
    for (const eventId of eventIds) {
      const route = this.eventRoutes.peek(eventId);
      if (
        route &&
        route.clientPubkey === clientPubkey &&
        route.originalRequestId === originalRequestId
      ) {
        if (match !== undefined) {
          return undefined;
        }
        match = eventId;
      }
    }
    return match;
  }

  /**
   * Gets the inbound Nostr request event for a given event ID.
   *
   * @param eventId The Nostr event ID
   * @returns The inbound Nostr request event, or undefined if not found
   */
  getRequestEvent(eventId: string): NostrEvent | undefined {
    return this.eventRoutes.get(eventId)?.requestEvent;
  }

  /**
   * Atomically gets and removes the route for a given event ID.
   *
   * This is used to ensure responses are only routed once, even if
   * concurrent send operations occur for the same response id.
   */
  popEventRoute(eventId: string): EventRoute | undefined {
    const route = this.eventRoutes.get(eventId);
    if (!route) {
      return undefined;
    }

    this.removeRoute(eventId, route);
    return route;
  }

  /**
   * Gets the event ID for a given progress token.
   *
   * @param progressToken The progress token
   * @param clientPubkey Optional client pubkey for direct lookup
   * @returns The event ID, or undefined if not found
   */
  getEventIdByProgressToken(
    progressToken: string,
    clientPubkey?: string,
  ): string | undefined {
    if (clientPubkey) {
      return this.progressTokenToEventId.get(
        this.getProgressTokenKey(clientPubkey, progressToken),
      );
    }

    const suffix = `:${progressToken}`;
    for (const [key, eventId] of this.progressTokenToEventId.entries()) {
      if (key.endsWith(suffix)) {
        return eventId;
      }
    }

    return undefined;
  }

  /**
   * Removes all event routes for a specific client.
   * This is called when a session is evicted or closed.
   *
   * @param clientPubkey The client's public key
   * @returns The number of routes removed
   */
  removeRoutesForClient(clientPubkey: string): number {
    let removed = 0;

    // Get the set of event IDs for this client (O(1) lookup)
    const eventIds = this.clientEventIds.get(clientPubkey);
    if (!eventIds) {
      return 0;
    }

    // Remove each event route (O(k) where k is the number of active requests for this client)
    const toRemove = Array.from(eventIds);
    for (const eventId of toRemove) {
      if (this.popEventRoute(eventId)) {
        removed++;
      }
    }

    // The client index should now be empty, but ensure it's cleaned up
    this.clientEventIds.delete(clientPubkey);

    return removed;
  }

  /**
   * Checks if an event route exists.
   *
   * @param eventId The Nostr event ID
   * @returns true if the route exists, false otherwise
   */
  hasEventRoute(eventId: string): boolean {
    return this.eventRoutes.has(eventId);
  }

  /**
   * Checks if a progress token mapping exists.
   *
   * @param progressToken The progress token
   * @returns true if the mapping exists, false otherwise
   */
  hasProgressToken(clientPubkey: string, progressToken: string): boolean {
    return this.progressTokenToEventId.has(
      this.getProgressTokenKey(clientPubkey, progressToken),
    );
  }

  /**
   * Checks if a client has any active event routes.
   *
   * @param clientPubkey The client's public key
   * @returns true if the client has active routes, false otherwise
   */
  hasActiveRoutesForClient(clientPubkey: string): boolean {
    const eventIds = this.clientEventIds.get(clientPubkey);
    return eventIds !== undefined && eventIds.size > 0;
  }

  /**
   * Gets the current number of event routes.
   */
  get eventRouteCount(): number {
    return this.eventRoutes.size;
  }

  /**
   * Gets the current number of progress token mappings.
   */
  get progressTokenCount(): number {
    return this.progressTokenToEventId.size;
  }

  /**
   * Clears all event routes and progress token mappings.
   */
  clear(): void {
    this.eventRoutes.clear();
    this.routeSnapshots.clear();
    this.progressTokenToEventId.clear();
    this.clientEventIds.clear();
  }
}
