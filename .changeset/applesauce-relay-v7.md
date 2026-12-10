---
'@contextvm/sdk': patch
---

Upgrade `applesauce-relay` to v7 and `nostr-tools` to 2.26. The relay pool now opens one `Relay.subscription()` per relay instead of a single `RelayGroup.req()`: applesauce 7 turned `req()` into a one-shot primitive with no reconnect or resubscribe policy, and the group subscription drops EOSE, deduplicates by default and errors when every relay fails. Event delivery stays un-deduplicated, EOSE still reaches `onEose`, and a relay whose subscription errors no longer tears down the others. Publish timeouts from applesauce 7 (`RelayEventTimeoutError`, bare `Timeout has occurred`) are classified as "no answer" and retried instead of being read as a terminal relay rejection. The bump also collapses the duplicate `nostr-tools` copies applesauce 6 pinned, and the package now declares `node >= 22`.
