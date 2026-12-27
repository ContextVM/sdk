import { LruCache } from '../../core/utils/lru-cache.js';

/** Default cap on bindings kept in memory. */
export const DEFAULT_MAX_AUTHORIZATION_BINDINGS = 10_000;

/**
 * A CEP-75 binding: the transport key acts for `identity` until `exp`.
 */
export interface TransportKeyBinding {
  /** The user's identity pubkey (the authorization event's `pubkey`). */
  identity: string;
  /** Expiry in Unix seconds. */
  exp: number;
  /** Id of the authorization event that created or last renewed the binding. */
  eventId: string;
  /** `created_at` of that authorization event. */
  createdAt: number;
}

/** Stored binding record, kept after expiry or ending until evicted. */
interface BindingRecord extends TransportKeyBinding {
  /** Set when the server ended the binding before `exp`. */
  ended: boolean;
  /** Latest `exp` of any event presented for this key. */
  maxExp: number;
  /** Latest `created_at` of any event presented for this key. */
  maxCreatedAt: number;
}

/**
 * Per-key record of an early end. Ended event ids are rejected until their `exp`
 * (CEP-75 Ending a Session), and events older than the last one presented before
 * the end cannot restore it either (so pre-signed renewals cannot undo a logout).
 */
interface EndedKey {
  eventIds: Set<string>;
  maxCreatedAt: number;
  until: number;
}

/** Result of {@link TransportKeyBindingStore.bind}. */
export type BindResult =
  { ok: true; binding: TransportKeyBinding } | { ok: false; error: string };

/**
 * Stores CEP-75 transport key bindings for the server.
 *
 * Bindings live in a bounded LRU. Evicting one has the same effect as a server
 * restart: the client gets `-32044` and authorizes again. Each record also
 * remembers the key's identity after `exp`, so one transport key can never be
 * rebound to a second identity while the server still holds the record.
 *
 * Ending a binding early remembers the ended event's id until its `exp` and
 * blocks older events the key had already presented (such as a pre-signed
 * renewal), without blocking freshly signed authorizations.
 */
export class TransportKeyBindingStore {
  private readonly bindings: LruCache<BindingRecord>;
  /** Ended keys; separate from the LRU so eviction cannot lift an end. */
  private readonly endedKeys = new Map<string, EndedKey>();

  constructor(maxBindings: number = DEFAULT_MAX_AUTHORIZATION_BINDINGS) {
    this.bindings = new LruCache<BindingRecord>(Math.max(1, maxBindings));
  }

  /**
   * Returns the transport key's binding when it has not expired or been ended.
   */
  public getValidBinding(
    transportPubkey: string,
    now: number,
  ): TransportKeyBinding | undefined {
    const record = this.bindings.get(transportPubkey);
    if (!record || record.ended || record.exp <= now) {
      return undefined;
    }
    return record;
  }

  /**
   * Creates or renews the binding for a verified authorization event.
   * Rejects an identity that differs from the one the key is already bound
   * to (even after expiry), and any event issued before an early end.
   */
  public bind(
    transportPubkey: string,
    binding: TransportKeyBinding,
    now: number,
  ): BindResult {
    const ended = this.endedKeys.get(transportPubkey);
    if (ended && ended.until <= now) {
      this.endedKeys.delete(transportPubkey);
    } else if (
      ended &&
      (ended.eventIds.has(binding.eventId) ||
        binding.createdAt < ended.maxCreatedAt)
    ) {
      return { ok: false, error: 'authorization was ended by the server' };
    }
    const existing = this.bindings.get(transportPubkey);
    if (existing && existing.identity !== binding.identity) {
      return {
        ok: false,
        error: 'transport key is bound to a different identity',
      };
    }
    if (
      existing &&
      !existing.ended &&
      existing.exp > now &&
      (binding.createdAt < existing.createdAt || binding.exp < existing.exp)
    ) {
      // Only a newer event replaces an active binding (CEP-75 Bindings): an
      // older or shorter presentation must not shorten it.
      return {
        ok: true,
        binding: {
          identity: existing.identity,
          exp: existing.exp,
          eventId: existing.eventId,
          createdAt: existing.createdAt,
        },
      };
    }
    // The binding follows the newest presented event.
    const record: BindingRecord = {
      ...binding,
      ended: false,
      maxExp: Math.max(existing?.maxExp ?? 0, binding.exp),
      maxCreatedAt: Math.max(existing?.maxCreatedAt ?? 0, binding.createdAt),
    };
    this.bindings.set(transportPubkey, record);
    return { ok: true, binding: { ...binding } };
  }

  /**
   * Ends a transport key's binding before `exp`. No event the key presented
   * so far can restore it; only a newer authorization can.
   * @param now Current time in Unix seconds.
   * @returns true when a binding was ended.
   */
  public endBinding(transportPubkey: string, now: number): boolean {
    const record = this.bindings.get(transportPubkey);
    if (!record || record.ended || record.exp <= now) return false;
    // Keep the record so the key stays tied to this identity.
    record.ended = true;
    for (const [key, entry] of this.endedKeys) {
      if (entry.until <= now) this.endedKeys.delete(key);
    }
    const previous = this.endedKeys.get(transportPubkey);
    const eventIds = new Set(previous?.eventIds);
    eventIds.add(record.eventId);
    this.endedKeys.set(transportPubkey, {
      eventIds,
      maxCreatedAt: Math.max(record.maxCreatedAt, previous?.maxCreatedAt ?? 0),
      until: Math.max(record.maxExp, previous?.until ?? 0),
    });
    return true;
  }

  /**
   * Ends every binding that acts for an identity.
   * @returns The transport keys whose bindings were ended.
   */
  public endBindingsForIdentity(identity: string, now: number): string[] {
    const ended: string[] = [];
    for (const [transportPubkey, record] of [...this.bindings.entries()]) {
      if (
        record.identity === identity &&
        this.endBinding(transportPubkey, now)
      ) {
        ended.push(transportPubkey);
      }
    }
    return ended;
  }

  /** Number of bindings on record, including expired ones not yet evicted. */
  public get size(): number {
    return this.bindings.size;
  }

  /** Drops all bindings and ended-key records. */
  public clear(): void {
    this.bindings.clear();
    this.endedKeys.clear();
  }

}
