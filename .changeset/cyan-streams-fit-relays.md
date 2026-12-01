---
'@contextvm/sdk': patch
---

Fragment oversized CEP-41 writes into ordered chunks sized against the complete published Nostr event, including gift-wrap encryption and counter growth, on both client and server transports. Also reject EVENT frames above the relay pool's configurable 128 KiB default limit before entering the transient publish retry loop.
