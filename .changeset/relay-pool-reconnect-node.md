---
'@contextvm/sdk': patch
---

`ApplesauceRelayPool` no longer goes deaf on a relay after losing its connection under Node. Two ways it did: an abnormal drop raises `error` before `close` there, the subscription was retried inside that error dispatch, and the old attempt's `CLOSE` then landed on the new socket right behind the new `REQ` (same subscription id), so the relay dropped the subscription it had just been given; and a relay that closed the connection cleanly (a restart with 1001, a proxy recycling sockets) was never subscribed to again, since a clean close completes the subscription instead of failing it. Either way the pool looked connected and heard nothing from that relay until the next rebuild. Subscriptions now reconnect after the failed attempt is torn down, and a relay that closes cleanly is dialled again with the pool's backoff. Bun reports both kinds of close as an abnormal `close` with no `error`, which is why the existing tests did not catch this.
