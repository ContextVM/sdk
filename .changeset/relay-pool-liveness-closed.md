---
'@contextvm/sdk': patch
---

`ApplesauceRelayPool`'s liveness check now takes `CLOSED` as an answer to its ping, not only `EOSE`. A relay that turns the ping's filter away (some only serve filters that name an author or a `#p`) was read as unresponsive, so every ping round timed out and rebuilt the whole pool: every relay's connection was dropped and remade, every `pingFrequencyMs`, for as long as that one relay was in the list, and a request arriving during a rebuild was lost.
