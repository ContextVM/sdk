import { describe, test, expect } from 'bun:test';
import { RESUBSCRIBE_SINCE_GUARD_SECONDS } from '../core/constants.js';
import { EventDedupCache } from './event-dedup-cache.js';

describe('EventDedupCache', () => {
  test('validates maxAgeSeconds and maxEntries in constructor', () => {
    expect(() => new EventDedupCache(-1)).toThrow(RangeError);
    expect(() => new EventDedupCache(Number.NaN)).toThrow(RangeError);
    expect(() => new EventDedupCache(Number.POSITIVE_INFINITY)).toThrow(
      RangeError,
    );
    expect(() => new EventDedupCache(0)).not.toThrow();

    expect(() => new EventDedupCache(100, 0)).toThrow(RangeError);
    expect(() => new EventDedupCache(100, -5)).toThrow(RangeError);
    expect(() => new EventDedupCache(100, 1.5)).toThrow(RangeError);
    expect(() => new EventDedupCache(100, Number.NaN)).toThrow(RangeError);
    expect(() => new EventDedupCache(100, Number.POSITIVE_INFINITY)).toThrow(
      RangeError,
    );
    expect(() => new EventDedupCache(100, 1)).not.toThrow();

    expect(() => new EventDedupCache(100, 10, 0)).toThrow(RangeError);
    expect(() => new EventDedupCache(100, 10, -1)).toThrow(RangeError);
    expect(() => new EventDedupCache(100, 10, 1.5)).toThrow(RangeError);
    expect(() => new EventDedupCache(100, 10, Number.NaN)).toThrow(RangeError);
    expect(() => new EventDedupCache(100, 10, 5)).not.toThrow();
  });

  test('evicts only a sender\'s own oldest IDs past its per-sender cap without throttling it', () => {
    const cache = new EventDedupCache(100, 10, 2);
    const t0 = 1_700_000_000;

    // A burst well past the per-sender quota stays fully admitted.
    for (let i = 0; i < 6; i++) {
      expect(cache.add(`a-${i}`, t0, 'sender-a')).toBe(true);
    }
    expect(cache.add('b-1', t0, 'sender-b')).toBe(true);
    expect(cache.add('b-2', t0, 'sender-b')).toBe(true);

    expect(cache.size).toBe(4);
    expect(cache.has('a-0')).toBe(false);
    expect(cache.has('a-4')).toBe(true);
    expect(cache.has('a-5')).toBe(true);
    expect(cache.has('b-1')).toBe(true);

    // Expiring old entries keeps per-sender and global counts consistent.
    expect(cache.add('b-3', t0 + 101, 'sender-b')).toBe(true);
    expect(cache.size).toBe(1);
    expect(cache.has('b-1')).toBe(false);
    expect(cache.has('b-2')).toBe(false);
    expect(cache.has('a-5')).toBe(false);
    expect(cache.has('b-3')).toBe(true);

    // Freed per-sender slots are usable by their original senders again.
    expect(cache.add('a-6', t0 + 102, 'sender-a')).toBe(true);
    expect(cache.add('a-7', t0 + 103, 'sender-a')).toBe(true);
    expect(cache.size).toBe(3);
  });

  test('fails closed at maxEntries without evicting retained entries', () => {
    const cache = new EventDedupCache(RESUBSCRIBE_SINCE_GUARD_SECONDS, 3);
    const t0 = 1_700_000_000;

    // Two events share t0, one at t0 + 1 -> fills cap of 3.
    expect(cache.add('evt-1', t0)).toBe(true);
    expect(cache.add('evt-2', t0)).toBe(true);
    expect(cache.add('evt-3', t0 + 1)).toBe(true);
    expect(cache.size).toBe(3);

    // At capacity new events are rejected; retained live IDs are never evicted.
    expect(cache.add('evt-4', t0 + 2)).toBe(false);
    expect(cache.add('evt-5', t0 + 3)).toBe(false);
    expect(cache.size).toBe(3);
    expect(cache.has('evt-1')).toBe(true);
    expect(cache.has('evt-2')).toBe(true);
    expect(cache.has('evt-3')).toBe(true);
    expect(cache.has('evt-4')).toBe(false);
    expect(cache.has('evt-5')).toBe(false);

    // Once the watermark prunes expired entries, new IDs are admitted again.
    expect(
      cache.add(
        'evt-6',
        t0 + RESUBSCRIBE_SINCE_GUARD_SECONDS + 2,
      ),
    ).toBe(true);
    expect(cache.size).toBe(1);
    expect(cache.has('evt-1')).toBe(false);
    expect(cache.has('evt-2')).toBe(false);
    expect(cache.has('evt-3')).toBe(false);
    expect(cache.has('evt-6')).toBe(true);
  });

  test('retains >20,000 events within the 30-minute window without count-based eviction', () => {
    const cache = new EventDedupCache();
    const baseTime = 1_700_000_000;
    const totalEvents = 45_000;

    for (let i = 0; i < totalEvents; i++) {
      // Spread events evenly across the 30-minute guard window (inclusive).
      const createdAt =
        baseTime +
        Math.floor((i * RESUBSCRIBE_SINCE_GUARD_SECONDS) / totalEvents);
      cache.add(`evt-${i}`, createdAt);
    }

    expect(cache.size).toBe(totalEvents);
    expect(cache.has('evt-0')).toBe(true);
    expect(cache.has(`evt-${totalEvents - 1}`)).toBe(true);
    expect(cache.newestCreatedAt).toBeLessThanOrEqual(
      baseTime + RESUBSCRIBE_SINCE_GUARD_SECONDS,
    );
  });

  test('does not expire retained IDs when wall clock advances during quiet periods', () => {
    const cache = new EventDedupCache();
    const originalNow = Date.now;
    const baseWallMs = 1_700_000_000_000;
    let fakeNowMs = baseWallMs;
    Date.now = () => fakeNowMs;

    try {
      const eventTime = Math.floor(baseWallMs / 1000);
      cache.add('quiet-event', eventTime);
      expect(cache.has('quiet-event')).toBe(true);

      // Advance wall clock by 3 hours with no new events arriving.
      fakeNowMs = baseWallMs + 3 * 60 * 60 * 1000;

      expect(cache.has('quiet-event')).toBe(true);
      expect(cache.size).toBe(1);
    } finally {
      Date.now = originalNow;
    }
  });

  test('prunes entries once newestVerifiedCreatedAt advances past createdAt + maxAgeSeconds', () => {
    const cache = new EventDedupCache(RESUBSCRIBE_SINCE_GUARD_SECONDS);
    const t0 = 1_700_000_000;

    cache.add('old-event', t0);
    cache.add('boundary-event', t0 + 1);
    expect(cache.size).toBe(2);

    // Exactly at t0 + 1800: t0 === cutoff, so t0 is still retained (inclusive).
    cache.add('at-boundary', t0 + RESUBSCRIBE_SINCE_GUARD_SECONDS);
    expect(cache.has('old-event')).toBe(true);
    expect(cache.size).toBe(3);

    // Advance by 1 more second: cutoff = t0 + 1, so t0 is pruned while t0 + 1 stays.
    cache.add('past-boundary', t0 + RESUBSCRIBE_SINCE_GUARD_SECONDS + 1);
    expect(cache.has('old-event')).toBe(false);
    expect(cache.has('boundary-event')).toBe(true);
    expect(cache.has('at-boundary')).toBe(true);
    expect(cache.has('past-boundary')).toBe(true);
    expect(cache.size).toBe(3);
  });

  test('prunes out-of-order timestamps in exact chronological order', () => {
    const cache = new EventDedupCache(100);

    cache.add('e-200', 200);
    cache.add('e-120', 120);
    cache.add('e-180', 180);
    cache.add('e-150', 150);
    expect(cache.size).toBe(4);

    // Cutoff becomes 250 - 100 = 150 -> e-120 (< 150) is pruned; 150, 180, 200, 250 remain.
    cache.add('e-250', 250);
    expect(cache.has('e-120')).toBe(false);
    expect(cache.has('e-150')).toBe(true);
    expect(cache.has('e-180')).toBe(true);
    expect(cache.has('e-200')).toBe(true);
    expect(cache.has('e-250')).toBe(true);
    expect(cache.size).toBe(4);

    // Cutoff becomes 300 - 100 = 200 -> 150 and 180 are pruned; 200, 250, 300 remain.
    cache.add('e-300', 300);
    expect(cache.has('e-150')).toBe(false);
    expect(cache.has('e-180')).toBe(false);
    expect(cache.has('e-200')).toBe(true);
    expect(cache.has('e-250')).toBe(true);
    expect(cache.has('e-300')).toBe(true);
    expect(cache.size).toBe(3);
  });

  test('does not retain already-expired skewed-clock events or regress watermark', () => {
    const cache = new EventDedupCache(RESUBSCRIBE_SINCE_GUARD_SECONDS);
    const tNow = 1_700_010_000;

    cache.add('fresh', tNow);
    const skewedCreatedAt = tNow - RESUBSCRIBE_SINCE_GUARD_SECONDS - 600;

    expect(cache.has('skewed-old')).toBe(false);
    cache.add('skewed-old', skewedCreatedAt);

    expect(cache.newestCreatedAt).toBe(tNow);
    expect(cache.has('fresh')).toBe(true);
    expect(cache.has('skewed-old')).toBe(false);
    expect(cache.size).toBe(1);
  });

  test('ignores duplicate adds and non-finite timestamps', () => {
    const cache = new EventDedupCache(100);
    cache.add('evt-1', 1000);
    cache.add('evt-1', 1000);
    cache.add('bad-nan', Number.NaN);
    cache.add('bad-inf', Number.POSITIVE_INFINITY);

    expect(cache.size).toBe(1);
    expect(cache.newestCreatedAt).toBe(1000);
    expect(cache.has('bad-nan')).toBe(false);
    expect(cache.has('bad-inf')).toBe(false);
  });

  test('clear() empties entries and resets newestCreatedAt', () => {
    const cache = new EventDedupCache(100);
    cache.add('evt-1', 5000);
    cache.add('evt-2', 5050);
    expect(cache.size).toBe(2);
    expect(cache.newestCreatedAt).toBe(5050);

    cache.clear();
    expect(cache.size).toBe(0);
    expect(cache.newestCreatedAt).toBeUndefined();
    expect(cache.has('evt-1')).toBe(false);
    expect(cache.has('evt-2')).toBe(false);

    // After clear, older timestamps start a fresh watermark.
    cache.add('evt-3', 100);
    expect(cache.size).toBe(1);
    expect(cache.newestCreatedAt).toBe(100);
    expect(cache.has('evt-3')).toBe(true);
  });
  test('a future-dated event does not advance the watermark or disable dedup', () => {
    const cache = new EventDedupCache();
    const now = Math.floor(Date.now() / 1000);

    cache.add('legit', now);
    cache.add('future', now + 365 * 24 * 60 * 60);

    expect(cache.newestCreatedAt).toBe(now);
    expect(cache.has('legit')).toBe(true);
    expect(cache.has('future')).toBe(true);

    cache.add('later', now + 1);
    expect(cache.has('later')).toBe(true);
    expect(cache.size).toBe(3);
  });
});
