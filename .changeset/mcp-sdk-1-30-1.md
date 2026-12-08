---
'@contextvm/sdk': patch
---

Require `@contextvm/mcp-sdk` 1.30.1, which fixes a command injection in Windows process spawning, binds tool input validation to a configurable element budget, and stops one session from reading, listing, cancelling or overwriting another session's experimental tasks. `bun audit` reports no advisories for the dependency tree.
