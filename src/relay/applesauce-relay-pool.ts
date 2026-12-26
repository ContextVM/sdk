import {
  Relay,
  type PublishOptions,
  type RelayOptions,
} from 'applesauce-relay';
import type { NostrEvent, Filter } from 'nostr-tools';
import { RESUBSCRIBE_SINCE_GUARD_SECONDS } from '../core/constants.js';
import { RelayHandler } from '../core/interfaces.js';
import { createLogger } from '../core/utils/logger.js';
import { sleep } from '../core/utils/utils.js';
import { ensureWebSocket } from '../core/utils/websocket.js';
import {
  defer,
  lastValueFrom,
  merge,
  NEVER,
  of,
  Subscription,
  catchError,
  repeat,
  takeUntil,
  tap,
  timer,
  timeout,
  type Observable,
  Subject,
  filter,
  take,
} from 'rxjs';

const logger = createLogger('applesauce-relay');
const RELAY_REJECTED_PUBLISH_ERROR = 'Relay rejected publish';

/** Dummy filter that returns no results, used for liveness ping */
export const PING_FILTER: Filter = {
  ids: ['aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'],
  limit: 0,
};

export { RESUBSCRIBE_SINCE_GUARD_SECONDS };

/**
 * Advances `since` on filters that already carry one so a restored
 * subscription re-requests only the guard window instead of the whole
 * session (whole-session relay replay after reconnect re-dispatched every
 * stored request past the transport dedup horizon — issue #105). Filters
 * without `since` are history-seeking and pass through unchanged.
 */
function buildResumeFilters(
  filters: Filter[],
  resumeWatermark: number | undefined,
): Filter[] {
  if (resumeWatermark === undefined) {
    return filters;
  }
  return filters.map((filter) =>
    filter.since === undefined
      ? filter
      : {
          ...filter,
          since: Math.max(
            filter.since,
            resumeWatermark - RESUBSCRIBE_SINCE_GUARD_SECONDS,
          ),
        },
  );
}

/**
 * Whether a rejected `relay.publish()` means "no answer" rather than an
 * explicit relay verdict. applesauce-relay 7 rejects publish timeouts with its
 * own `RelayEventTimeoutError` or a bare `Error('Timeout has occurred')`
 * instead of the rxjs `TimeoutError` v6 threw; classifying those as rejections
 * would turn a half-open socket into a terminal publish failure.
 */
function isPublishTimeout(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === 'TimeoutError' ||
      error.name === 'RelayEventTimeoutError' ||
      error.message === 'Timeout has occurred')
  );
}

/** Subscription intent stored for replay after rebuild */
type SubscriptionDescriptor = {
  id: string;
  filters: Filter[];
  onEvent: (event: NostrEvent) => void;
  onEose?: () => void;
};

type SubscriptionState = SubscriptionDescriptor & {
  /** Runtime unsubscribe handle for the currently active RxJS subscription (if started). */
  unsubscribe?: () => void;
  /** Newest `created_at` at or below the local clock; drives the `since` used on restore. */
  resumeWatermark?: number;
};

/** How one relay's per-attempt publish ladder settled. */
type RelayPublishSettlement =
  /** Relay explicitly accepted the event (OK: true). */
  | { kind: 'accepted'; url: string }
  /** Relay explicitly rejected the event (OK: false), or failed non-timeout while connected. */
  | { kind: 'rejected'; url: string; message?: string }
  /** No answer: ladder timed out (e.g. half-open socket) or relay dropped while disconnected. */
  | { kind: 'no-answer'; url: string };

/** Aggregated outcome of one publish attempt across all relays. */
type RelayPublishOutcome = {
  acceptedCount: number;
  rejectedCount: number;
  /** Settlements that produced an explicit relay answer (accepted + rejected). */
  responseCount: number;
  status: 'acknowledged' | 'rejected' | 'no-answer';
  /** Per-relay settlements observed by the time the attempt resolved. */
  settlements: RelayPublishSettlement[];
};

/** Configuration options for ApplesauceRelayPool */
export interface ApplesauceRelayPoolOptions {
  pingFrequencyMs?: number;
  /** Ping timeout in ms (default: 20000) */
  pingTimeoutMs?: number;
  /** Reconnect backoff base delay in ms (default: 3000) */
  reconnectBaseDelayMs?: number;
  /** Reconnect backoff max delay in ms (default: 30000) */
  reconnectMaxDelayMs?: number;
  /** Options passed through to each underlying applesauce Relay instance. */
  relayOptions?: Omit<
    RelayOptions,
    'keepAlive' | 'enablePing' | 'pingFrequency' | 'pingTimeout'
  >;
  /**
   * Per-attempt publish options.
   *
   * `ackMode` controls when `publish()` resolves:
   * - `'first-ack'` (default): the first accepted `OK` wins. Every relay
   *   receives the EVENT frame up front; slower relays are never waited on
   *   (their acknowledgements are discarded), so one half-open relay cannot
   *   set the latency floor for the pool.
   * - `'all'`: wait for every relay to settle (pre-0.14 semantics).
   *
   * `retries` defaults to `0`: applesauce 7 retries inside `publish()` with a
   * 1s linear backoff, and the pool already retries an unanswered attempt every
   * 500ms, so an in-attempt retry only delays recovery during an outage.
   */
  publishOptions?: Pick<PublishOptions, 'timeout' | 'retries'> & {
    ackMode?: 'first-ack' | 'all';
  };
  /** Maximum serialized EVENT frame bytes before failing permanently. */
  maxPublishedEventBytes?: number;
}

/**
 * RelayHandler implementation backed by applesauce-relay.
 */
export class ApplesauceRelayPool implements RelayHandler {
  private readonly relayUrls: string[];
  private readonly subscriptions = new Map<string, SubscriptionState>();
  private relayGeneration = 0;
  /** Aborted by {@link disconnect}: the pool's infinite publish retry loop is
   * cancelled by its own teardown, not left spinning on dead sockets. */
  private readonly lifecycle = new AbortController();

  // Outbound publish policy
  private static readonly DEFAULT_PUBLISH_ATTEMPT_TIMEOUT_MS = 10_000;
  private static readonly DEFAULT_PUBLISH_ATTEMPT_RETRIES = 0;
  private static readonly PUBLISH_RETRY_INTERVAL_MS = 500;
  private static readonly PUBLISH_ERROR_LOG_INTERVAL_MS = 10_000;
  private static readonly DEFAULT_MAX_PUBLISHED_EVENT_BYTES = 128 * 1024;

  // Reconnect backoff policy (instance-configurable)
  private readonly reconnectBaseDelayMs: number;
  private readonly reconnectMaxDelayMs: number;

  // Liveness ping policy (instance-configurable)
  private readonly pingFrequencyMs: number;
  private readonly pingTimeoutMs: number;
  private readonly relayOptions?: ApplesauceRelayPoolOptions['relayOptions'];
  private readonly publishOptions: Pick<PublishOptions, 'timeout' | 'retries'>;
  private readonly publishAckMode: 'first-ack' | 'all';
  private readonly maxPublishedEventBytes: number;

  private static readonly DISCONNECT_CLOSE_TIMEOUT_MS = 2_000;

  // Liveness tracking
  private pingSubscription?: Subscription;
  private readonly destroy$ = new Subject<void>();
  private rebuildInFlight?: Promise<void>;
  /** Single-flight for {@link probe}: concurrent callers share one probe. */
  private probeInFlight?: Promise<boolean>;
  private relayObservers: Subscription[] = [];
  private relays: Relay[] = [];

  /**
   * Terminates a relay for discard. `Relay.close()` (applesauce-relay >= 6.2.1)
   * is terminal: it cancels the reconnect timer, tears down internal watchers,
   * and completes the watchTower source (`_ready$`).
   */
  private discardRelay(relay: Relay): void {
    try {
      relay.close();
    } catch (error) {
      logger.warn('Error during relay close', {
        url: relay.url,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Bounded exponential backoff before dialling a relay again. */
  private reconnectDelayMs(tries: number): number {
    return Math.min(
      Math.pow(1.5, tries) * this.reconnectBaseDelayMs,
      this.reconnectMaxDelayMs,
    );
  }

  private createRelay(url: string): Relay {
    ensureWebSocket();

    // NOTE: applesauce-relay uses `keepAlive` as the delay before tearing down the
    // websocket after the last subscription is unsubscribed.
    //
    // We set it to slightly larger than our liveness
    // cadence so that short gaps don't cause unnecessary disconnect/reconnect.
    const relay = new Relay(url, {
      ...this.relayOptions,
      keepAlive: this.pingFrequencyMs + this.pingTimeoutMs + 5_000,
    });

    // Ensure reconnect attempts continue at a bounded cadence even after many
    // failures, so a relay coming back online is picked up quickly.
    relay.reconnectTimer = (
      _error: Error | CloseEvent,
      tries = 0,
    ): Observable<number> => timer(this.reconnectDelayMs(tries));

    // Observability for connection state monitoring (tracked for cleanup on rebuild)
    const connectedSub = relay.connected$.subscribe((connected) => {
      logger.debug('Connection status changed', {
        relayUrl: relay.url,
        connected,
      });
    });

    const errorSub = relay.error$.subscribe((error) => {
      if (!error) return;
      logger.error('Relay connection error', {
        relayUrl: relay.url,
        error: error instanceof Error ? error.message : String(error),
      });
    });

    this.relayObservers.push(connectedSub, errorSub);

    return relay;
  }

  /**
   * Creates a new ApplesauceRelayPool instance.
   * @param relayUrls - An array of relay URLs to connect to.
   * @param opts - Optional configuration for ping behavior.
   */
  constructor(relayUrls: string[], opts?: ApplesauceRelayPoolOptions) {
    this.relayUrls = relayUrls;
    this.pingFrequencyMs = opts?.pingFrequencyMs ?? 120_000;
    this.pingTimeoutMs = opts?.pingTimeoutMs ?? 20_000;
    this.reconnectBaseDelayMs = opts?.reconnectBaseDelayMs ?? 3_000;
    this.reconnectMaxDelayMs = opts?.reconnectMaxDelayMs ?? 30_000;
    this.relayOptions = opts?.relayOptions;
    this.publishOptions = {
      timeout:
        opts?.publishOptions?.timeout ??
        ApplesauceRelayPool.DEFAULT_PUBLISH_ATTEMPT_TIMEOUT_MS,
      retries:
        opts?.publishOptions?.retries ??
        ApplesauceRelayPool.DEFAULT_PUBLISH_ATTEMPT_RETRIES,
    };
    this.publishAckMode = opts?.publishOptions?.ackMode ?? 'first-ack';
    this.maxPublishedEventBytes =
      opts?.maxPublishedEventBytes ??
      ApplesauceRelayPool.DEFAULT_MAX_PUBLISHED_EVENT_BYTES;

    this.relays = relayUrls.map((url) => this.createRelay(url));
  }

  /**
   * Connects to the configured relays.
   * Validates relay URLs and initializes the relay group.
   */
  async connect(): Promise<void> {
    logger.debug('Connecting to relays', { relayUrls: this.relayUrls });

    for (const url of this.relayUrls) {
      try {
        new URL(url);
      } catch (error) {
        logger.error('Invalid relay URL', { url, error });
        throw new Error(`Invalid relay URL: ${url}`);
      }
    }

    logger.debug('Relay group initialized', { relayUrls: this.relayUrls });
  }

  /**
   * Publishes a Nostr event to the relay group.
   *
   * In the default `'first-ack'` mode every relay receives the EVENT frame up
   * front, and the publish resolves as soon as the first relay accepts —
   * slower relays are never waited on; their acknowledgements are simply
   * discarded whenever they arrive. In `'all'` mode the publish waits for
   * every relay to settle instead. Either way an attempt with no acceptance
   * is retried indefinitely (MCP round-trips cannot complete otherwise),
   * while an explicit rejection (`OK: false`) from a connected relay is
   * terminal.
   *
   * @param event - The Nostr event to publish.
   */
  async publish(
    event: NostrEvent,
    opts?: { abortSignal?: AbortSignal },
  ): Promise<void> {
    const publishedEventBytes = new TextEncoder().encode(
      JSON.stringify(['EVENT', event]),
    ).byteLength;
    if (publishedEventBytes > this.maxPublishedEventBytes) {
      throw new Error(
        `Published event size ${publishedEventBytes} exceeds configured limit ${this.maxPublishedEventBytes}`,
      );
    }

    logger.debug('Publishing event', { eventId: event.id, kind: event.kind });

    // NOTE: Publishing is intentionally retried indefinitely.
    // MCP JSON-RPC round-trips cannot complete without delivering responses.
    let lastLogAt = 0;
    let attempt = 0;

    while (true) {
      if (opts?.abortSignal?.aborted || this.lifecycle.signal.aborted) {
        throw new Error('Publish aborted');
      }
      attempt += 1;
      const publishGeneration = this.relayGeneration;
      try {
        const outcome = await this.publishToRelays(event);

        logger.debug('Publish attempt completed', {
          eventId: event.id,
          kind: event.kind,
          attempt,
          ackMode: this.publishAckMode,
          acceptedCount: outcome.acceptedCount,
          rejectedCount: outcome.rejectedCount,
          responseCount: outcome.responseCount,
          settlements: outcome.settlements,
        });

        const rebuildDisruptedAttempt =
          publishGeneration !== this.relayGeneration ||
          this.rebuildInFlight !== undefined;

        if (
          outcome.status === 'no-answer' &&
          outcome.responseCount === 0 &&
          rebuildDisruptedAttempt
        ) {
          logger.warn(
            'Publish acknowledgement ambiguous during relay rebuild',
            {
              eventId: event.id,
              kind: event.kind,
              attempt,
              publishGeneration,
              currentGeneration: this.relayGeneration,
            },
          );

          if (this.rebuildInFlight) {
            await this.rebuildInFlight.catch(() => undefined);
          }

          await sleep(ApplesauceRelayPool.PUBLISH_RETRY_INTERVAL_MS);
          continue;
        }

        if (outcome.status === 'acknowledged') {
          logger.debug('Event published successfully', {
            eventId: event.id,
            acceptedCount: outcome.acceptedCount,
            rejectedCount: outcome.rejectedCount,
          });
          return;
        }

        if (outcome.status === 'rejected') {
          throw new Error(RELAY_REJECTED_PUBLISH_ERROR);
        }

        throw new Error('Failed to publish event');
      } catch (error) {
        if (
          error instanceof Error &&
          error.message === RELAY_REJECTED_PUBLISH_ERROR
        ) {
          throw error;
        }

        const now = Date.now();
        if (
          now - lastLogAt >=
          ApplesauceRelayPool.PUBLISH_ERROR_LOG_INTERVAL_MS
        ) {
          lastLogAt = now;
          logger.error('Publish failed; will retry', {
            eventId: event.id,
            kind: event.kind,
            attempt,
            error,
          });
        }

        await sleep(ApplesauceRelayPool.PUBLISH_RETRY_INTERVAL_MS);
      }
    }
  }

  /**
   * Runs one publish attempt across all relays and resolves with the
   * aggregated outcome. The EVENT frame is sent to every relay eagerly; in
   * `'first-ack'` mode the attempt settles at the first acceptance and later
   * settlements are ignored (delivery still completes per relay in the
   * background), while `'all'` mode waits for every relay's ladder to
   * settle.
   */
  private publishToRelays(event: NostrEvent): Promise<RelayPublishOutcome> {
    const relays = this.relays;
    if (relays.length === 0) {
      return Promise.resolve({
        acceptedCount: 0,
        rejectedCount: 0,
        responseCount: 0,
        status: 'no-answer',
        settlements: [],
      });
    }

    return new Promise<RelayPublishOutcome>((resolve) => {
      const settlements: RelayPublishSettlement[] = [];
      let pending = relays.length;
      let finished = false;

      const finish = (): void => {
        if (finished) return;
        finished = true;
        const acceptedCount = settlements.filter(
          (s) => s.kind === 'accepted',
        ).length;
        const rejectedCount = settlements.filter(
          (s) => s.kind === 'rejected',
        ).length;
        resolve({
          acceptedCount,
          rejectedCount,
          responseCount: acceptedCount + rejectedCount,
          status:
            acceptedCount > 0
              ? 'acknowledged'
              : rejectedCount > 0
                ? 'rejected'
                : 'no-answer',
          settlements,
        });
      };

      const record = (settlement: RelayPublishSettlement): void => {
        if (finished) return;
        settlements.push(settlement);
        pending -= 1;

        if (
          this.publishAckMode === 'first-ack' &&
          settlement.kind === 'accepted'
        ) {
          // Stop waiting at the first acceptance. Rejections never finish
          // early: another relay may still accept, so they classify only when
          // every ladder has settled (matching wait-for-all semantics).
          finish();
          return;
        }

        if (pending === 0) finish();
      };

      for (const relay of relays) {
        relay
          .publish(event, {
            timeout: this.publishOptions.timeout,
            retries: this.publishOptions.retries,
          })
          .then((response) => {
            record(
              response.ok
                ? { kind: 'accepted', url: relay.url }
                : {
                    kind: 'rejected',
                    url: relay.url,
                    message: response.message,
                  },
            );
          })
          .catch((error: unknown) => {
            // A ladder timeout means "no answer yet" (e.g. a half-open socket)
            // and must never be classified as a relay rejection; ditto any
            // error on a relay that is no longer connected. Everything else
            // counts as an explicit negative answer from a connected relay.
            record(
              isPublishTimeout(error) || !relay.connected
                ? { kind: 'no-answer', url: relay.url }
                : {
                    kind: 'rejected',
                    url: relay.url,
                    message:
                      error instanceof Error ? error.message : String(error),
                  },
            );
          });
      }
    });
  }

  /**
   * Creates a subscription wrapper around each relay's subscription method.
   * @param state - Subscription descriptor; its filters are re-evaluated on
   * every REQ send so restores pick up the advanced `since`.
   * @returns Object with unsubscribe method.
   */
  private createSubscription(state: SubscriptionState): () => void {
    logger.debug('Creating subscription', { filters: state.filters });

    // NOTE: applesauce-relay 7 turned `req()` into a one-shot primitive without
    // reconnect/resubscribe policy, so we use each relay's high-level
    // `subscription()` (policy: reconnect + resubscribe forever) and merge them
    // ourselves. Per-relay rather than `RelayGroup.subscription()` because the
    // group drops EOSE, dedupes by default and errors out when every relay fails.
    //
    // We forward EVERY event without deduplication. Dedup is intentionally NOT
    // performed at the relay layer:
    //   - The transport layer already deduplicates gift-wrap envelopes,
    //     decrypted inner events and unencrypted events via its own
    //     `seenEventIds` cache, with protocol-aware semantics.
    //   - Payment retries re-sign the request (floored at `minRetryDelayMs` in
    //     `client-payments` so a sub-second retry never reuses an event id),
    //     and rely on the server re-observing it. Relay-layer dedup by event id
    //     (whether applesauce's own dedup or a local `Set`) silently
    //     swallows that retry and deadlocks the flow.
    const trackResumeWatermark = (event: NostrEvent): void => {
      // Only timestamps at or below the local clock advance the watermark:
      // a rejected envelope with a near-future created_at must not push the
      // restore point past unseen requests from slower clocks.
      const now = Math.floor(Date.now() / 1000);
      if (event.created_at <= now) {
        state.resumeWatermark = Math.max(
          state.resumeWatermark ?? 0,
          event.created_at,
        );
      }
      state.onEvent(event);
    };

    // Deferred filter stream: applesauce-relay re-subscribes the filter input
    // on every attempt — initial send, retry after a connection drop,
    // resubscribe after CLOSED, rebuild — so each REQ (re)send picks up the
    // current resume point.
    const filtersInput = merge(
      defer(() => of(buildResumeFilters(state.filters, state.resumeWatermark))),
      NEVER,
    );

    /** Clean closes in a row, per relay, since it last sent anything. */
    const cleanCloses = new Map<Relay, number>();

    const sub = merge(
      ...this.relays.map((relay) =>
        relay
          .subscription(filtersInput, {
            // Not a bare `Infinity`: without a delay applesauce retries inside
            // the socket's error dispatch, before the failed attempt is torn
            // down. Where `error` precedes `close` (Node), the new REQ then
            // goes out first and the old attempt's CLOSE, same subscription
            // id, lands right behind it on the new socket.
            reconnect: { count: Infinity, delay: 0 },
            resubscribe: Infinity,
          })
          .pipe(
            // A clean close (a relay restarting with 1001, a proxy recycling
            // the socket) is no error to applesauce: the subscription just
            // completes, and nothing above subscribes again. Dial again here,
            // with the pool's backoff, counted from the last message heard.
            tap(() => {
              cleanCloses.set(relay, 0);
            }),
            repeat({
              delay: () => {
                const closes = cleanCloses.get(relay) ?? 0;
                cleanCloses.set(relay, closes + 1);
                logger.debug('Relay closed the connection; subscribing again', {
                  relayUrl: relay.url,
                  closes: closes + 1,
                });
                return timer(this.reconnectDelayMs(closes));
              },
            }),
            // One relay failing (auth-required CLOSED, malformed CLOSED, ...)
            // must not tear down the other relays' subscriptions; it stays down
            // until the next rebuild, as it did when the group emitted ERROR.
            catchError((error: unknown) => {
              logger.error('Relay subscription error', {
                relayUrl: relay.url,
                error,
              });
              return NEVER;
            }),
          ),
      ),
    ).subscribe({
      next: (message) => {
        if (message === 'EOSE') {
          state.onEose?.();
        } else {
          trackResumeWatermark(message);
        }
      },
      complete: () => {
        logger.debug('Subscription complete');
      },
      error: (error) => {
        logger.error('Subscription error', {
          error,
          relayUrls: this.relayUrls,
        });
      },
    });

    return () => sub.unsubscribe();
  }

  /**
   * Subscribes to events from the configured relays.
   * @param filters - Array of filters to subscribe to.
   * @param onEvent - Callback function for received events.
   * @param onEose - Optional callback function for end-of-stream events.
   */
  async subscribe(
    filters: Filter[],
    onEvent: (event: NostrEvent) => void,
    onEose?: () => void,
  ): Promise<() => void> {
    const id = `sub:${Date.now()}:${Math.random().toString(16).slice(2)}`;

    const state: SubscriptionState = { id, filters, onEvent, onEose };
    state.unsubscribe = this.createSubscription(state);
    this.subscriptions.set(id, state);

    // Start ping monitor lazily on first subscription
    logger.debug('Starting ping monitor from subscribe', {
      activeSubscriptions: this.subscriptions.size,
    });
    this.startPingMonitor();

    // Return a per-subscription unsubscribe that also cleans up replay intent.
    return (): void => {
      try {
        this.subscriptions.get(id)?.unsubscribe?.();
      } finally {
        this.subscriptions.delete(id);

        // If nothing is subscribed, stop pinging (otherwise liveness can
        // incorrectly rebuild a perfectly healthy-but-idle pool).
        if (this.subscriptions.size === 0) {
          this.stopPingMonitor();
        }
      }
    };
  }

  /**
   * Disconnects from all relays and cleans up resources.
   */
  async disconnect(): Promise<void> {
    // Cancel in-flight publishes first: their infinite retry loop must not
    // outlive the pool (each iteration fails instantly on closed sockets and
    // would otherwise spin forever).
    this.lifecycle.abort();
    this.destroy$.next();
    this.destroy$.complete();

    // If a rebuild is in flight, await it (bounded) so we don't leave timers/subscriptions
    // created during rebuild alive past disconnect.
    if (this.rebuildInFlight) {
      await Promise.race([
        this.rebuildInFlight.catch(() => undefined),
        sleep(ApplesauceRelayPool.DISCONNECT_CLOSE_TIMEOUT_MS),
      ]);
    }
    this.unsubscribe();

    // Clean up relay observers
    for (const sub of this.relayObservers) sub.unsubscribe();
    this.relayObservers = [];

    // Terminal teardown of each relay (see discardRelay).
    for (const relay of this.relays) {
      this.discardRelay(relay);
    }
    this.relays = [];

    logger.debug('Disconnected from all relays');
  }

  /**
   * Stops all active subscriptions without clearing subscription descriptors.
   * Used internally during rebuild to preserve subscription intent for replay.
   */
  private stopActiveSubscriptions(): void {
    logger.debug('Stopping active subscriptions (preserving descriptors)');

    try {
      for (const sub of this.subscriptions.values()) {
        sub.unsubscribe?.();
        sub.unsubscribe = undefined;
      }
    } catch (error) {
      logger.error('Error while stopping active subscriptions', { error });
    }
  }

  /**
   * Unsubscribes from all active subscriptions and clears subscription descriptors.
   */
  unsubscribe(): void {
    logger.debug('Unsubscribing from all subscriptions');

    try {
      for (const sub of this.subscriptions.values()) {
        sub.unsubscribe?.();
      }
      this.subscriptions.clear();
      // If nothing is subscribed, stop pinging (otherwise liveness can
      // incorrectly rebuild a perfectly healthy-but-idle pool).
      this.stopPingMonitor();
    } catch (error) {
      logger.error('Error while unsubscribing from subscriptions', { error });
    }
  }

  /**
   * Returns the list of relay URLs configured for this relay pool.
   * @returns An array of relay URLs.
   */
  getRelayUrls(): string[] {
    return [...this.relayUrls];
  }

  /** Stops the liveness ping monitor */
  private stopPingMonitor(): void {
    if (this.pingSubscription) {
      this.pingSubscription.unsubscribe();
      this.pingSubscription = undefined;
    }
  }

  /** Starts the liveness ping monitor (called lazily on first subscribe) */
  private startPingMonitor(): void {
    if (this.pingSubscription) {
      logger.debug('Ping monitor already started, skipping');
      return;
    }

    // Add jitter to prevent thundering herd: ±5 seconds (but ensure it's reasonable for small intervals)
    const jitter =
      Math.random() * Math.min(10_000, this.pingFrequencyMs) -
      Math.min(5_000, this.pingFrequencyMs / 2);
    const initialDelay = Math.max(0, this.pingFrequencyMs + jitter);

    this.pingSubscription = timer(initialDelay, this.pingFrequencyMs)
      .pipe(
        // Stop on destroy
        takeUntil(this.destroy$),
      )
      .subscribe({
        next: () => {
          void this.checkLiveness();
        },
        error: (err) => {
          logger.error('Ping monitor error', { error: err });
        },
      });
  }

  /**
   * Performs a liveness check and triggers rebuild on failure.
   * @param timeoutMs - Per-relay probe timeout (default: configured pingTimeoutMs).
   * @returns true when every connected relay answered (or the check was
   * skipped because no subscriptions are active); false when a rebuild was
   * triggered.
   */
  private async checkLiveness(
    timeoutMs: number = this.pingTimeoutMs,
  ): Promise<boolean> {
    // If there are no active subscriptions, don't perform liveness checks.
    // applesauce-relay may legitimately close sockets after `keepAlive` when
    // nothing is subscribed, and that should not trigger a rebuild.
    if (this.subscriptions.size === 0) {
      logger.debug('Skipping liveness check: no active subscriptions');
      return true;
    }

    logger.debug('Running liveness check', {
      activeSubscriptions: this.subscriptions.size,
      relayCount: this.relays.length,
    });

    const relays = this.relays;

    // If no relays in group, trigger rebuild
    if (relays.length === 0) {
      logger.warn('No relays in group, triggering rebuild');
      this.rebuild('no-relays');
      return false;
    }

    const connectedRelays = relays.filter((relay) => relay.connected);

    // If relays exist but none connected, trigger rebuild
    if (connectedRelays.length === 0) {
      logger.warn('No connected relays, triggering rebuild', {
        totalRelays: relays.length,
        relayStates: relays.map((r) => ({
          url: r.url,
          connected: r.connected,
        })),
      });
      void this.rebuild('no-connected-relays');
      return false;
    }

    try {
      await Promise.all(
        connectedRelays.map(async (relay, index) => {
          const pingId = `ping:${Date.now()}:${index}`;

          try {
            relay.send(['REQ', pingId, PING_FILTER]);

            await lastValueFrom(
              relay.message$.pipe(
                filter(
                  (msg) =>
                    Array.isArray(msg) &&
                    msg[0] === 'EOSE' &&
                    msg[1] === pingId,
                ),
                take(1),
                timeout(timeoutMs),
              ),
            );
          } finally {
            try {
              relay.send(['CLOSE', pingId]);
            } catch {
              // best-effort cleanup
            }
          }
        }),
      );
      return true;
    } catch (error) {
      if (error instanceof Error && error.name === 'TimeoutError') {
        logger.warn('Liveness check timed out - no response from relays', {
          pingTimeoutMs: timeoutMs,
          connectedRelays: connectedRelays.length,
        });
      } else {
        logger.warn('Liveness check failed, triggering rebuild', { error });
      }
      this.rebuild('liveness-timeout');
      return false;
    }
  }

  /**
   * Probes pool liveness on demand: every connected relay must answer a
   * PING_FILTER round-trip within {@link timeoutMs}. Any failure triggers a
   * rebuild (subscriptions are replayed; in-flight publishes ride the
   * ambiguous-rebuild retry path). Read-only when healthy; safe alongside
   * in-flight calls and the periodic liveness monitor.
   *
   * Resolves `false` (never throws) so callers can count failures, and only
   * resolves after a triggered rebuild has completed, so the caller's next
   * call lands on fresh sockets. Resolves `true` when healthy — including the
   * vacuous case of no active subscriptions (an idle pool legitimately has no
   * live sockets). Always resolves `false` after {@link disconnect}.
   *
   * Typical use: fire on app "attention events" (visibilitychange, resume)
   * to convert a post-suspend 8-20s first-RPC failure into a
   * `pingTimeoutMs`-bounded background heal.
   *
   * @param timeoutMs - Per-relay probe timeout (default: configured pingTimeoutMs).
   */
  async probe(timeoutMs: number = this.pingTimeoutMs): Promise<boolean> {
    if (this.lifecycle.signal.aborted) return false;
    if (this.rebuildInFlight) {
      await this.rebuildInFlight.catch(() => undefined);
    }
    if (this.probeInFlight) return this.probeInFlight;

    const run = (async (): Promise<boolean> => {
      const healthy = await this.checkLiveness(timeoutMs);
      if (!healthy) {
        // Heal before reporting failure so the caller's next call lands on
        // fresh sockets rather than the ambiguous-rebuild retry path.
        const rebuild = this.rebuildInFlight;
        if (rebuild) await rebuild.catch(() => undefined);
      }
      return healthy;
    })();

    this.probeInFlight = run;
    try {
      return await run;
    } finally {
      this.probeInFlight = undefined;
    }
  }

  /** Rebuilds the relay group and replays all subscriptions (single-flight) */
  private rebuild(reason: string): void {
    // A pending liveness probe can time out after terminal disconnect(); the
    // pool must never resurrect (same lifecycle signal publish() honors).
    if (this.lifecycle.signal.aborted || this.rebuildInFlight) return;

    this.rebuildInFlight = (async () => {
      this.relayGeneration += 1;
      logger.info('Rebuilding relay pool', { reason });

      // Pause ping monitor during rebuild to avoid redundant checks
      this.stopPingMonitor();

      // Clean up old relay subscriptions BEFORE creating new ones to prevent leaks
      for (const sub of this.relayObservers) sub.unsubscribe();
      this.relayObservers = [];

      // Best-effort close old relays; rebuild must not block on network teardown.
      for (const relay of this.relays) {
        this.discardRelay(relay);
      }

      // Stop current subscriptions (preserve descriptors for replay)
      this.stopActiveSubscriptions();

      // Create new relays
      this.relays = this.relayUrls.map((url) => this.createRelay(url));

      // Replay all stored subscription descriptors
      // Note: New subscriptions added during rebuild will be replayed after this completes
      for (const sub of this.subscriptions.values()) {
        sub.unsubscribe = this.createSubscription(sub);
      }

      logger.info('Relay pool rebuilt successfully');

      // Resume ping monitor
      this.startPingMonitor();
    })()
      .catch((error: unknown) => {
        // Rebuild is fire-and-forget at every call site; a throw from relay
        // or subscription reconstruction must not escape as an unhandled
        // rejection and kill the host process.
        logger.error('Relay pool rebuild failed', { reason, error });
      })
      .finally(() => {
        this.rebuildInFlight = undefined;
      });
  }
}
