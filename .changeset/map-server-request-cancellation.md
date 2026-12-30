---
'@contextvm/sdk': patch
---

Map client cancellation notifications to the server's rewritten request IDs so cancelling an active request aborts the corresponding MCP handler. Clients can only cancel their own requests; unknown, completed, malformed, and ambiguous cancellations are ignored.
