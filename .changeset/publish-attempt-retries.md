---
'@contextvm/sdk': patch
---

`ApplesauceRelayPool` no longer retries inside a single publish attempt by default (`publishOptions.retries` defaults to `0` instead of `1`). With applesauce-relay 7 an in-attempt retry waits one second before giving up, while the pool already retries an unanswered attempt every 500ms, so the extra retry only delayed recovery by about a second per attempt during a relay outage. Callers that set `publishOptions.retries` explicitly are unaffected.
