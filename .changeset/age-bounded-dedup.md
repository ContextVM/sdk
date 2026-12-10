---
'@contextvm/sdk': patch
---

Retain verified event ids by age instead of by count (#125).

Both transports now keep two dedup caches: a small count-bounded LRU for outer gift-wrap envelopes, and an age-bounded cache for verified inner and plaintext events that retains ids within `RESUBSCRIBE_SINCE_GUARD_SECONDS` (30 minutes) of the newest verified `created_at`. Previously a single 40,000-entry cache held about 20,000 encrypted requests, so a transport busier than that inside the replay window evicted ids the relay could still replay and completed tool calls ran again on reconnect.

Retention follows the newest verified event, never the local clock, so a quiet period cannot expire ids the relay will still replay, and no incoming event is dropped by age. The watermark is capped at the local clock, so a future-dated event cannot prune live ids. Unverified events never enter the cache or move the watermark. A hard cap of 100,000 ids remains as a DoS backstop.

`RESUBSCRIBE_SINCE_GUARD_SECONDS` now lives in `src/core/constants.ts` and is still re-exported from `ApplesauceRelayPool`. `DEFAULT_DEDUP_CACHE_SIZE` is deprecated and no longer used by the transports.

Replay suppression stays best-effort and bounded: a relay that was offline longer than the guard window can replay further back than the transports remember, and a flood of 100,000 valid events inside the window can still evict ids.
