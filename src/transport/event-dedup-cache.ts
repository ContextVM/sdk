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
 * retained live IDs.
 */
export class EventDedupCache {
  private static readonly DEFAULT_MAX_ENTRIES = 100_000;

  private readonly maxAgeSeconds: number;
  private readonly maxEntries: number;
  private readonly seenIds = new Set<string>();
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
   */
  constructor(
    maxAgeSeconds: number = RESUBSCRIBE_SINCE_GUARD_SECONDS,
    maxEntries: number = EventDedupCache.DEFAULT_MAX_ENTRIES,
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
    this.maxAgeSeconds = maxAgeSeconds;
    this.maxEntries = maxEntries;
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
   * @returns True when the ID is retained; false for duplicates, invalid or
   *   already-expired timestamps, or when the cache is at capacity.
   */
  public add(eventId: string, createdAt: number): boolean {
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

    // Fail closed at the DoS backstop: never evict live IDs within the window.
    if (this.seenIds.size >= this.maxEntries) {
      return false;
    }

    this.seenIds.add(eventId);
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

  private pruneExpired(cutoff: number): void {
    while (this.bucketHeap.length > 0 && this.bucketHeap[0] < cutoff) {
      const expiredTimestamp = this.popBucketTimestamp();
      const expiredIds = this.buckets.get(expiredTimestamp);
      this.buckets.delete(expiredTimestamp);
      if (expiredIds !== undefined) {
        for (const id of expiredIds) {
          this.seenIds.delete(id);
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
