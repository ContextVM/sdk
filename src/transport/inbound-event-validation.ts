import { type NostrEvent } from 'nostr-tools';
import {
  CTXVM_MESSAGES_KIND,
  DEFAULT_CLOCK_SKEW_SECONDS,
  RESUBSCRIBE_SINCE_GUARD_SECONDS,
} from '../core/constants.js';

/**
 * Options controlling inbound signed-event timestamp validation.
 */
export interface EventFreshnessOptions {
  /**
   * Maximum accepted age in seconds behind the local clock.
   * @default RESUBSCRIBE_SINCE_GUARD_SECONDS
   */
  maxAgeSeconds?: number;
  /**
   * Accepted clock skew in seconds for future timestamps and the startup floor.
   * @default 60
   */
  maxClockSkewSeconds?: number;
}

/**
 * Resolved inbound event freshness bounds.
 */
export interface EventFreshness {
  maxAgeSeconds: number;
  maxClockSkewSeconds: number;
}

/**
 * Resolves and validates freshness options.
 *
 * @param options - Optional freshness overrides.
 * @returns Resolved freshness bounds.
 */
export function resolveEventFreshness(
  options?: EventFreshnessOptions,
): EventFreshness {
  const maxAgeSeconds =
    options?.maxAgeSeconds ?? RESUBSCRIBE_SINCE_GUARD_SECONDS;
  const maxClockSkewSeconds =
    options?.maxClockSkewSeconds ?? DEFAULT_CLOCK_SKEW_SECONDS;

  if (!Number.isFinite(maxAgeSeconds) || maxAgeSeconds < 0) {
    throw new RangeError(
      `maxAgeSeconds must be a non-negative finite number, received ${maxAgeSeconds}`,
    );
  }
  if (!Number.isFinite(maxClockSkewSeconds) || maxClockSkewSeconds < 0) {
    throw new RangeError(
      `maxClockSkewSeconds must be a non-negative finite number, received ${maxClockSkewSeconds}`,
    );
  }

  return { maxAgeSeconds, maxClockSkewSeconds };
}

// Accept any matching recipient tag for compatibility with multi-recipient senders.
/**
 * Returns true when the event has a `p` tag matching the given public key.
 *
 * @param event - Nostr event to inspect.
 * @param pubkey - Expected recipient public key.
 */
export function isAddressedTo(event: NostrEvent, pubkey: string): boolean {
  return event.tags.some((tag) => tag[0] === 'p' && tag[1] === pubkey);
}

/**
 * Returns true when `kind` is the CTXVM message kind.
 *
 * @param kind - Nostr event kind.
 */
export function isCtxvmMessageKind(kind: number): boolean {
  return kind === CTXVM_MESSAGES_KIND;
}

/**
 * Returns true when the verified event timestamp is within the freshness window
 * and not older than the transport startup floor minus clock skew.
 *
 * @param event - Verified Nostr event.
 * @param nowSeconds - Current local Unix timestamp in seconds.
 * @param startedAtSeconds - Transport startup timestamp in seconds.
 * @param freshness - Resolved freshness bounds.
 */
export function isFreshEvent(
  event: NostrEvent,
  nowSeconds: number,
  startedAtSeconds: number,
  freshness: EventFreshness,
): boolean {
  const { created_at: createdAt } = event;
  if (!Number.isFinite(createdAt)) {
    return false;
  }
  if (createdAt > nowSeconds + freshness.maxClockSkewSeconds) {
    return false;
  }
  if (createdAt < nowSeconds - freshness.maxAgeSeconds) {
    return false;
  }
  if (createdAt < startedAtSeconds - freshness.maxClockSkewSeconds) {
    return false;
  }
  return true;
}
