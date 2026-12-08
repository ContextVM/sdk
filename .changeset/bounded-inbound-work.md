---
'@contextvm/sdk': patch
---

Bound inbound work before it is queued: relay event content over 1 MiB is dropped before decryption and parsing, at most 100 transport tasks may wait behind the five running ones, and a payment-required error carrying more than 100 payment options is rejected before its entries are inspected or the payment callback runs. Update Zod to 4.6.7 and refresh the dependency graph; `bun audit` now reports no advisories.
