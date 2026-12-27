import { RESUBSCRIBE_SINCE_GUARD_SECONDS } from '../core/constants.js';

/**
 * Age-bounded event deduplication cache keyed on verified event `created_at`
 * timestamps (Unix seconds).
 *
 * Retention tracks a monotonic high-water mark (`newestVerifiedCreatedAt`)
 * rather than wall-clock time so quiet periods never expire IDs that a relay
 * will still replay on reconnect. The mark never rises above the local clock,
 * so a future-dated event cannot prune live IDs or disable deduplication.
 * Entries with `createdAt < newest - maxAgeSeconds` are pruned amortized O(1)
 * per event via timestamp-indexed buckets ordered by a min-heap. At
 * `maxEntries` the cache fails closed: new IDs are rejected instead of evicting
 * retained live IDs. Senders can also be limited to their own footprint so
 * one sender cannot fill the shared cache and lock out everyone else; over
 * that per-sender cap only that sender's oldest IDs are evicted.
 */
export class EventDedupCache {
  private static readonly DEFAULT_MAX_ENTRIES = 100_000;
  private static readonly DEFAULT_MAX_ENTRIES_PER_SENDER = 5_000;

  private readonly maxAgeSeconds: number;
  private readonly maxEntries: number;
  private readonly maxEntriesPerSender: number;
  private readonly seenIds = new Map<
    string,
    { senderKey: string | undefined; createdAt: number }
  >();
  private readonly senderIds = new Map<string, Set<string>>();
  private readonly buckets = new Map<number, Set<string>>();
  private readonly bucketHeap: number[] = [];
  private newestVerifiedCreatedAt: number | undefined;

  /**
   * Creates a new age-bounded event deduplication cache.
   *
   * @param maxAgeSeconds - Maximum age in seconds behind the newest verified
   *   `created_at` to retain event IDs. Defaults to {@link RESUBSCRIBE_SINCE_GUARD_SECONDS}.
   * @param maxEntries - Hard upper bound on retained event IDs as a DoS backstop.
   *   New IDs are rejected at capacity. Defaults to `100_000`.
   * @param maxEntriesPerSender - Upper bound on retained event IDs per sender
   *   when a sender key is provided to {@link add}; exceeding it evicts only
   *   that sender's oldest IDs. Defaults to `5_000`.
   */
  constructor(
    maxAgeSeconds: number = RESUBSCRIBE_SINCE_GUARD_SECONDS,
    maxEntries: number = EventDedupCache.DEFAULT_MAX_ENTRIES,
    maxEntriesPerSender: number = EventDedupCache.DEFAULT_MAX_ENTRIES_PER_SENDER,
  ) {
    if (!Number.isFinite(maxAgeSeconds) || maxAgeSeconds < 0) {
      throw new RangeError(
        `maxAgeSeconds must be a non-negative finite number, received ${maxAgeSeconds}`,
      );
    }
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new RangeError(
        `maxEntries must be a positive finite integer, received ${maxEntries}`,
      );
    }
    if (!Number.isInteger(maxEntriesPerSender) || maxEntriesPerSender < 1) {
      throw new RangeError(
        `maxEntriesPerSender must be a positive finite integer, received ${maxEntriesPerSender}`,
      );
    }
    this.maxAgeSeconds = maxAgeSeconds;
    this.maxEntries = maxEntries;
    this.maxEntriesPerSender = maxEntriesPerSender;
  }

  /**
   * Returns true if the event ID is currently retained in the cache.
   *
   * @param eventId - Verified Nostr event ID to look up.
   * @returns True when `eventId` is present in the cache.
   */
  public has(eventId: string): boolean {
    return this.seenIds.has(eventId);
  }

  /**
   * Records a verified event ID with its `created_at` timestamp (Unix seconds),
   * advances the monotonic high-water mark (clamped to the local clock, same
   * rule as the relay pool's resume watermark), and prunes entries older than
   * `newestVerifiedCreatedAt - maxAgeSeconds`.
   *
   * @param eventId - Verified Nostr event ID to record.
   * @param createdAt - Verified event `created_at` timestamp in Unix seconds.
   * @param senderKey - Optional sender identity for per-sender footprint accounting.
   * @returns True when the ID is retained; false for duplicates, invalid or
   *   already-expired timestamps, or when the global cache is at capacity.
   */
  public add(
    eventId: string,
    createdAt: number,
    senderKey?: string,
  ): boolean {
    if (!Number.isFinite(createdAt) || this.seenIds.has(eventId)) {
      return false;
    }

    // A future-dated event must not move the mark: it would prune every live
    // ID and stop storing new ones, which disables replay protection for
    // everyone on this transport.
    const candidate = Math.min(createdAt, Math.floor(Date.now() / 1000));
    if (
      this.newestVerifiedCreatedAt === undefined ||
      candidate > this.newestVerifiedCreatedAt
    ) {
      this.newestVerifiedCreatedAt = candidate;
    }

    const cutoff = this.newestVerifiedCreatedAt - this.maxAgeSeconds;
    this.pruneExpired(cutoff);

    if (createdAt < cutoff) {
      return false;
    }

    // Bound per-sender footprint without throttling the sender's live traffic:
    // only its own oldest IDs are evicted, never another sender's.
    const senderIds =
      senderKey !== undefined ? this.senderIds.get(senderKey) : undefined;
    if (
      senderKey !== undefined &&
      senderIds !== undefined &&
      senderIds.size >= this.maxEntriesPerSender
    ) {
      const oldestId = senderIds.values().next().value;
      if (oldestId !== undefined) {
        this.remove(oldestId);
      }
    }

    // Fail closed at the DoS backstop: never evict live IDs within the window.
    if (this.seenIds.size >= this.maxEntries) {
      return false;
    }

    this.seenIds.set(eventId, { senderKey, createdAt });
    if (senderKey !== undefined) {
      const ids = this.senderIds.get(senderKey) ?? new Set<string>();
      ids.add(eventId);
      this.senderIds.set(senderKey, ids);
    }
    let bucket = this.buckets.get(createdAt);
    if (bucket === undefined) {
      bucket = new Set<string>();
      this.buckets.set(createdAt, bucket);
      this.pushBucketTimestamp(createdAt);
    }
    bucket.add(eventId);
    return true;
  }

  /**
   * Clears all retained event IDs and resets the high-water mark.
   */
  public clear(): void {
    this.seenIds.clear();
    this.senderIds.clear();
    this.buckets.clear();
    this.bucketHeap.length = 0;
    this.newestVerifiedCreatedAt = undefined;
  }

  /**
   * Returns the number of event IDs currently retained in the cache.
   */
  public get size(): number {
    return this.seenIds.size;
  }

  /**
   * Returns the highest verified `created_at` timestamp (Unix seconds) observed
   * since construction or the last {@link clear}, or `undefined` if empty.
   */
  public get newestCreatedAt(): number | undefined {
    return this.newestVerifiedCreatedAt;
  }

  private remove(id: string): void {
    const entry = this.seenIds.get(id);
    if (!entry) {
      return;
    }
    this.seenIds.delete(id);
    this.buckets.get(entry.createdAt)?.delete(id);
    if (entry.senderKey !== undefined) {
      const ids = this.senderIds.get(entry.senderKey);
      ids?.delete(id);
      if (ids?.size === 0) {
        this.senderIds.delete(entry.senderKey);
      }
    }
  }

  private pruneExpired(cutoff: number): void {
    while (this.bucketHeap.length > 0 && this.bucketHeap[0] < cutoff) {
      const expiredTimestamp = this.popBucketTimestamp();
      const expiredIds = this.buckets.get(expiredTimestamp);
      this.buckets.delete(expiredTimestamp);
      if (expiredIds !== undefined) {
        for (const id of expiredIds) {
          this.remove(id);
        }
      }
    }
  }

  private pushBucketTimestamp(timestamp: number): void {
    this.bucketHeap.push(timestamp);
    let index = this.bucketHeap.length - 1;
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (this.bucketHeap[parent] <= this.bucketHeap[index]) {
        break;
      }
      const temp = this.bucketHeap[parent];
      this.bucketHeap[parent] = this.bucketHeap[index];
      this.bucketHeap[index] = temp;
      index = parent;
    }
  }

  private popBucketTimestamp(): number {
    const min = this.bucketHeap[0];
    const last = this.bucketHeap.pop();
    if (this.bucketHeap.length > 0 && last !== undefined) {
      this.bucketHeap[0] = last;
      let index = 0;
      const length = this.bucketHeap.length;
      while (true) {
        const left = index * 2 + 1;
        const right = left + 1;
        let smallest = index;
        if (
          left < length &&
          this.bucketHeap[left] < this.bucketHeap[smallest]
        ) {
          smallest = left;
        }
        if (
          right < length &&
          this.bucketHeap[right] < this.bucketHeap[smallest]
        ) {
          smallest = right;
        }
        if (smallest === index) {
          break;
        }
        const temp = this.bucketHeap[index];
        this.bucketHeap[index] = this.bucketHeap[smallest];
        this.bucketHeap[smallest] = temp;
        index = smallest;
      }
    }
    return min;
  }
}
