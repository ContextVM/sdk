---
'@contextvm/sdk': patch
---

Finish MCP transport cleanup and mark the gateway inactive even if relay disconnect or an earlier transport close fails. Gateway shutdown still rejects with the first error.
