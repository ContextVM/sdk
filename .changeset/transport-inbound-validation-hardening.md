---
'@contextvm/sdk': patch
---

Harden inbound Nostr event validation, replay protection, and client recipient binding.

Both transports now require kind `25910` for inner and plaintext events and accept only kind `25910` or gift-wrap outer kinds. Inbound signed events must have a `created_at` within `eventFreshness` (defaults: 30-minute max age, 5-minute clock skew) and must not predate transport startup by more than the clock skew; stale or future-dated drops are logged as warnings. Outer gift-wrap timestamps remain exempt because NIP-59 randomizes them.

`NostrClientTransport` now requires server responses and notifications to carry a `p` tag matching the client's public key; servers must include the client's `p` tag on replies, and the bundled transports already do.

Server deduplication now bounds retained IDs per sender (5,000 by default, evicting only that sender's oldest IDs past the cap without rejecting its new events) alongside the global 100,000-entry fail-closed limit, and claims Tier-2 IDs only after authorization. A bounded denied-event cache suppresses repeated signed `Unauthorized` replies for duplicate deliveries of the same rejected request.
