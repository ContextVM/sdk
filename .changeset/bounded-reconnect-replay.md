---
'@contextvm/sdk': patch
---

Bound relay-reconnect replay (#105): a restored subscription re-requests only the newest 30 minutes of stored events instead of the whole session, and the transports' dedup cache grows to 40,000 entries to cover that window.

Replay suppression stays best-effort and bounded. A request whose `created_at` trails the newest event seen by more than the 30-minute guard may not be re-observed after a reconnect (slow sender clock or lagging relay), and same-event transparent retries (CEP-8) older than the guard may be missed.
