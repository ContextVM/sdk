---
'@contextvm/sdk': patch
---

Fix NWC notification-based payment verification when the invoice's payment hash is not cached, for example when the wallet's `make_invoice` result has no `payment_hash`. The processor now reads the hash from the BOLT11 invoice instead of failing, and `decodeBolt11()` returns `paymentHash`.
