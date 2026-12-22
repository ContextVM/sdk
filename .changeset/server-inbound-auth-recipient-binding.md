---
'@contextvm/sdk': patch
---

Harden inbound Nostr event validation, replay protection, and recipient binding on both transports.

`NostrServerTransport` now rejects plaintext events, outer gift wraps, and decrypted inner events that do not carry a `p` tag matching the server public key, preventing misdelivered messages and cross-server gift-wrap re-forwarding. `NostrClientTransport` applies the same recipient binding against its own public key. Both transports now require kind `25910` for inner and plaintext events and reject other outer kinds.

Inbound signed events must have a `created_at` within `eventFreshness` (defaults: 30-minute max age, 60-second future/start clock skew) and must not predate transport startup by more than the clock skew. Outer gift-wrap timestamps remain exempt because NIP-59 randomizes them.

Deduplication now fails closed at capacity instead of evicting live IDs, so floods cannot reopen previously processed events. The server claims Tier-2 IDs only after authorization, preventing unauthorized senders from filling or flushing the cache. CEP-22 oversized-transfer and CEP-41 open-stream control frames can no longer bypass the public-key allowlist through capability exclusions, and reassembled CEP-22 messages are re-authorized before route registration or dispatch. Clients must include the server's `p` tag on kind 25910 messages and servers must include the client's `p` tag on replies; the bundled transports already do.
