---
'@contextvm/sdk': patch
---

Require server-side recipient binding and harden transport-frame authorization.

`NostrServerTransport` now rejects plaintext events, outer gift wraps, and decrypted inner events that do not carry a `p` tag matching the server public key, preventing misdelivered messages and cross-server gift-wrap re-forwarding. CEP-22 oversized-transfer and CEP-41 open-stream control frames can no longer bypass the public-key allowlist through capability exclusions, and reassembled CEP-22 messages are re-authorized before route registration or dispatch. Existing stream owners may still send `ping`, `pong`, and `abort` control frames so public streaming tools keep working; new transfers from unlisted keys remain blocked. Clients must include the server's `p` tag on kind 25910 messages; the bundled client already does.
