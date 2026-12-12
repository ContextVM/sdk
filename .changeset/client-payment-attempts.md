---
'@contextvm/sdk': patch
---

Stop client payments from paying twice or retrying after a request has ended.

Offers and client options are validated before any wallet call, and each offer is attempted at most once: an attempt whose outcome is in flight or unknown stays pinned and is never paid again automatically, while handled and declined attempts are evicted oldest first under pressure. Retries and awaited wallet callbacks are cancelled when a request completes, is cancelled, reaches its deadline or the transport closes; `PaymentHandlerRequest.abortSignal` lets handlers check this before paying. New optional `limits` (`maxAmountByPmi`, `maxAttempts`, `timeoutMs`) cap one invocation across replacement offers.
