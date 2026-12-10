# @contextvm/sdk

## 0.14.5

### Patch Changes

- 5d12f14: Retain verified event ids by age instead of by count (#125).

  Both transports now keep two dedup caches: a small count-bounded LRU for outer gift-wrap envelopes, and an age-bounded cache for verified inner and plaintext events that retains ids within `RESUBSCRIBE_SINCE_GUARD_SECONDS` (30 minutes) of the newest verified `created_at`. Previously a single 40,000-entry cache held about 20,000 encrypted requests, so a transport busier than that inside the replay window evicted ids the relay could still replay and completed tool calls ran again on reconnect.

  Retention follows the newest verified event, never the local clock, so a quiet period cannot expire ids the relay will still replay, and no incoming event is dropped by age. The watermark is capped at the local clock, so a future-dated event cannot prune live ids. Unverified events never enter the cache or move the watermark. A hard cap of 100,000 ids remains as a DoS backstop.

  `RESUBSCRIBE_SINCE_GUARD_SECONDS` now lives in `src/core/constants.ts` and is still re-exported from `ApplesauceRelayPool`. `DEFAULT_DEDUP_CACHE_SIZE` is deprecated and no longer used by the transports.

  Replay suppression stays best-effort and bounded: a relay that was offline longer than the guard window can replay further back than the transports remember, and a flood of 100,000 valid events inside the window can still evict ids.

- 1c99c59: Upgrade `applesauce-relay` to v7 and `nostr-tools` to 2.26. The relay pool now opens one `Relay.subscription()` per relay instead of a single `RelayGroup.req()`: applesauce 7 turned `req()` into a one-shot primitive with no reconnect or resubscribe policy, and the group subscription drops EOSE, deduplicates by default and errors when every relay fails. Event delivery stays un-deduplicated, EOSE still reaches `onEose`, and a relay whose subscription errors no longer tears down the others. Publish timeouts from applesauce 7 (`RelayEventTimeoutError`, bare `Timeout has occurred`) are classified as "no answer" and retried instead of being read as a terminal relay rejection. The bump also collapses the duplicate `nostr-tools` copies applesauce 6 pinned, and the package now declares `node >= 22`.
- 61d4a55: Bind BOLT11 invoices to the offered amount before any wallet or issuer side effect.

  `LnBolt11NwcPaymentHandler` and `LnBolt11LnbitsPaymentHandler` now decline, through `canHandle` and again in `handle`, invoices that are malformed, amountless, expired, or whose encoded amount differs from the offer's `amount` in sats. Previously only the advertised `amount` was checked against client limits while the wallet paid the invoice's encoded amount. An optional `network` option also refuses invoices for another network.

  The NWC, LNbits, and zap processors refuse a provider-issued invoice that does not encode the quoted amount or has already expired, instead of advertising it. This matters most for zaps, where the invoice comes from a remote LNURL service.

- 240344c: Bound inbound work before it is queued: relay event content over 1 MiB is dropped before decryption and parsing, at most 100 transport tasks may wait behind the five running ones, and a payment-required error carrying more than 100 payment options is rejected before its entries are inspected or the payment callback runs. Update Zod to 4.6.7 and refresh the dependency graph; `bun audit` now reports no advisories.
- 07d4d36: Bound relay-reconnect replay (#105): a restored subscription re-requests only the newest 30 minutes of stored events instead of the whole session.

  Replay suppression stays best-effort and bounded. A request whose `created_at` trails the newest event seen by more than the 30-minute guard may not be re-observed after a reconnect (slow sender clock or lagging relay), and same-event transparent retries (CEP-8) older than the guard may be missed.

- 4d13196: Require `@contextvm/mcp-sdk` 1.30.1, which fixes a command injection in Windows process spawning, binds tool input validation to a configurable element budget, and stops one session from reading, listing, cancelling or overwriting another session's experimental tasks. `bun audit` reports no advisories for the dependency tree.
- 1c99c59: `ApplesauceRelayPool` no longer retries inside a single publish attempt by default (`publishOptions.retries` defaults to `0` instead of `1`). With applesauce-relay 7 an in-attempt retry waits one second before giving up, while the pool already retries an unanswered attempt every 500ms, so the extra retry only delayed recovery by about a second per attempt during a relay outage. Callers that set `publishOptions.retries` explicitly are unaffected.
- d4b2182: Reject unknown payment-interaction modes without changing the negotiated session mode.

## 0.14.4

### Patch Changes

- e50d579: Fragment oversized CEP-41 writes into ordered chunks sized against the complete published Nostr event, including gift-wrap encryption and counter growth, on both client and server transports. Also reject EVENT frames above the relay pool's configurable 128 KiB default limit before entering the transient publish retry loop.

## 0.14.3

### Patch Changes

- 3383631: `NostrClientTransport` now exposes `getOperationalRelayUrls()`, returning the current handler's relay URLs: configured URLs before `start()`, and the final set after relay resolution (server-identity hints, kind-10002 discovery, fallback probe) once `start()` resolves. Callers can read the resolved set once and persist it, so future sessions construct a plain configured client without re-paying discovery.

## 0.14.2

### Patch Changes

- fb54b36: `NostrClientTransport` records an unencrypted inbound event id only after its signature verifies, matching the server pipeline and the client's own encrypted path. Previously a copy with a corrupted signature that arrived first would mark the id, and the genuine copy would then be dropped as a duplicate.
- 892fcfa: De-duplicate unencrypted inbound events by id on `NostrServerTransport`, as gift-wrapped events already were. The relay pool deliberately forwards every copy, so a plaintext request published to N relays was processed N times, and a non-idempotent tool ran N times for one call. The id is recorded only after the signature check, so a copy with a bad signature cannot suppress the genuine request. Retries that sign a new event in a later second get a new id and are unaffected; a byte-identical repeat of a request within the same second is dropped, the same edge case encrypted requests already had. The same dedup also protects against re-delivery on relay reconnects: subscriptions keep their original `since`, so resubscribes replay events the transport has already processed.
- 6a59bb3: Floor the explicit-gating `-32042` payment retry at `minRetryDelayMs` (default 1s), mirroring the `-32043` retry. An instantly-satisfied payment callback could retry within the same second as the original request, producing a byte-identical Nostr event that servers de-duplicate by id, leaving the paid request unexecuted.
- a1bb655: Tighten the resource-subscription lifecycle on `NostrServerTransport`. `resources/subscribe`/`resources/unsubscribe` are now recorded only after the request is actually forwarded to the server, so middleware-dropped requests can no longer leave phantom subscription state behind (and a dropped unsubscribe can never re-add a subscription that never existed). A client's subscriptions are also cleared as soon as the authorization policy rejects it, so a revoked client stops receiving resource updates immediately instead of lingering until session eviction.
- f2146be: Route `notifications/resources/updated` only to clients subscribed to the matching resource URI. Servers can configure matching for parent/sub-resource relationships.

## 0.14.1

### Patch Changes

- c66cbb5: Fix a fatal `unhandledRejection` in the CEP-41 server-side `OpenStreamWriter` keepalive path (process exit 1, every ~9h under load in the reported deployment). When a dead client had multiple open streams, the first writer's probe-timeout teardown evicted the client session; every sibling writer's probe-timeout abort then rejected with `No active session found for client` from `sendNotification`, and the timer callback discarded that rejection. Both keepalive timer callbacks now attach `.catch(() => undefined)`, mirroring `OpenStreamSession` — teardown state is complete before the abort publish, so dropping the rejection is safe. Also fixes the adjacent livelock: an undeliverable keepalive ping (evicted session, relays rejecting the event, transport closing — the relay pool already retries transient failures internally) used to re-arm the idle timer forever, hanging the stream and its deferred response; the writer now aborts with `Failed to send keepalive ping`, matching the client session's policy, while a rejection for a probe the peer already acked still recovers on the next idle cycle. Hardens `ApplesauceRelayPool.rebuild` the same way: a synchronous throw from relay/subscription reconstruction is logged instead of escaping the fire-and-forget rebuild as an unhandled rejection.

## 0.14.0

### Minor Changes

- 2f3ed05: Add pool-level liveness probing and first-ack publish to `ApplesauceRelayPool`.

  - **New public `probe(timeoutMs?): Promise<boolean>`** — runs the same PING_FILTER round-trip the periodic liveness monitor uses, on demand. Any failing relay triggers a rebuild (subscriptions replayed) that completes before `false` resolves, so the caller's next call lands on fresh sockets. Resolves `true` when healthy (vacuously when no subscriptions are active), `false` on failure or after `disconnect()`, never throws, and shares a single in-flight probe across concurrent callers. Intended for app "attention events" (visibilitychange / resume) to convert post-suspend first-RPC failures into a `pingTimeoutMs`-bounded background heal — no more guarded casts to the private `checkLiveness` that silently fail open on SDK renames.
  - **`publish()` now resolves on the first accepted `OK` (first-ack)** instead of waiting for every relay to settle. Every relay still receives the `EVENT` frame up front; slower relays are never waited on — their deliveries complete in the background and their acknowledgements are discarded — so one half-open relay can no longer set the latency floor for every RPC on the pool (matches nostr-tools semantics). Restore the previous wait-for-all behavior with `publishOptions: { ackMode: 'all' }`.
  - **Behavior fix in both modes:** a publish-ladder timeout ("no answer", e.g. a half-open socket) is no longer misclassified as a relay rejection. Previously, when all connected relays timed out, `publish()` could throw a fatal, never-retried `'Relay rejected publish'` for a pure liveness problem. Timeouts now retry; only an explicit `OK: false` (or non-timeout error) from a connected relay is terminal, exactly as before when relays explicitly rejected.

### Patch Changes

- ab0d479: Cancel in-flight payment verification on `NostrServerTransport.close()`. The transport now exposes a `closeSignal: AbortSignal` getter, aborted at the top of `close()` before any teardown, and `withServerPayments` passes it to both payment middlewares as an `abortSignal` factory option. Each request bridges it to its own per-verify controller (listener added on start, removed once the verify settles), so `processor.verifyPayment` polls stop immediately instead of running to `verifyTimeoutMs`, and a verify that settles after shutdown no longer forwards the tool call, publishes `payment_accepted`, or grants explicit-gating authorization. Cancel-not-drain: the transparent pending entry is left to expire on its own TTL per CEP-8 so redelivery dedup is unaffected; the explicit-gating pending entry is cleared exactly as a failed verify would. No change when `close()` is never called. The LNbits processor now polls with `sleepWithAbort` so it wakes on abort instead of finishing its poll interval.

## 0.13.17

### Patch Changes

- 9ece580: Align the CEP-41 open-stream `accept` frame with per-sender progress semantics: the server now sends `accept` at `progress: 1`, the first frame on its own outbound sequence, instead of the client's `start` progress + 1 (the shared cross-peer sequence reading, clarified away in CEP-41). No SDK receiver consumes the old value; the bootstrap e2e assertion pins the new numbering. The counter-unification limit this changeset originally carried is resolved by the accompanying `cep-41-client-started-streams` changeset in the same release: all server frames for a stream (bootstrap `accept`, writer frames, session control frames) now share one per-sender counter.
- f92e799: Make CEP-41 client-to-server streams work end to end and close the per-sender sequence gaps left by the accept-numbering fix:

  - One shared per-sender outbound counter per stream on both transports. The server's bootstrap `accept`, writer frames (`start`/`chunk`/`close`/`ping`/`pong`/`abort`) and session control frames now draw from a single monotonic sequence, so a receiver enforcing per-sender monotonicity no longer sees duplicate progress values from the server (previously `accept@1` then `pong@1`).
  - Keepalive pings on bootstrap tokens without a correlation route are answered instead of silently dropped; session control frames resolve their recipient from the authenticated session owner (the stream's signer), with the request route as a fallback.
  - A stream that fails on an inbound frame now publishes `abort` to the peer instead of dying silently, so the peer stops streaming into a dead stream (CEP-41).
  - Every client session for a token now draws control-frame numbers from one shared per-sender sequence (sessions created through `getOrCreateOpenStreamSession` included), instead of an isolated per-session counter.
  - New `NostrClientTransport.startOpenStream(progressToken)`: starts a client-to-server stream on a request's progress token — publishes `start` on the client's own outbound sequence, waits for the server's `accept` (CEP-41), and returns the paired session and payload writer sharing one per-sender sequence.
  - Tool-side consumption: requests whose token carries a client-started stream expose a lazy chunk iterator as `_meta.inputStream` on the tool handler's `extra`, symmetric to the existing output `_meta.stream` writer. It resolves when the client's `start` arrives and ends when the client closes, including streams that complete before the tool starts reading.
  - Client isolation and lifecycle hardening from review: server-side stream identity is (authenticated sender, progress token), so two clients may legitimately reuse the same client-local token and get fully independent sessions, accept frames and per-sender outbound sequences — while control frames always resolve their recipient from the authenticated session owner, never from a token-only route lookup another client could capture. The request's reserved output writer no longer intercepts a client-started stream's ping/pong/abort frames (which previously killed responsive uploads on probe timeout and hid client aborts from the tool), input-stream aborts reach the tool's iterator, per-sender counters and registry slots are cleaned up even when an abort publish or hook fails, a failed `start` publish no longer leaks an active session, the payload writer is terminated when the session dies, and the input-session cache never evicts an active stream (capped, evicted on read and when the request responds).

- bfd4f2f: Stop signing throwaway events during CEP-22 oversized size probing. `measurePublishedMcpMessageSize` built and signed the real event via the configured signer just to measure its serialized length, so every progress-token request paid an extra `getPublicKey`+`signEvent` round trip (an approval prompt for NIP-07/NIP-55 users, a billed remote operation for NIP-46 bunkers), and the oversized chunk-size binary search multiplied that ~16x; the server response path had the same problem. Sizing now builds a placeholder event — pubkey/id/sig are fixed-length hex and NIP-44 v2 padding is deterministic given plaintext length, so the measured size is byte-identical without touching the signer. Also splits oversized chunks on UTF-8 byte boundaries instead of per-character encoding (~60x faster on MB-scale payloads).

## 0.13.16

### Patch Changes

- 4e62352: Fix `OpenStreamSession` aborting an acknowledged stream when a keepalive ping's publication rejects late: if a matching pong already reconciled the probe (or a newer probe superseded it), the late publication error is now ignored. Streams with proven liveness survive relay acknowledgement failures that resolve after the pong; probes that are still unacknowledged abort exactly as before.

## 0.13.15

### Patch Changes

- fe4c0c1: Fix `ApplesauceRelayPool` resurrection after `disconnect()`: a liveness probe pending across terminal teardown could time out afterwards and run `rebuild()` on the dead pool, recreating `Relay` objects, observers, and an immortal ping-monitor interval (created after `destroy$.complete()`, so `takeUntil` never stops it). `rebuild()` now guards on the lifecycle `AbortController` signal that `disconnect()` aborts, so late probe timeouts are no-ops.

## 0.13.14

### Patch Changes

- chore(deps): bump dependencies within ranges and clear all `bun audit` findings

  - @noble/hashes 2.2.0 → 2.4.0 (perf + security fixes)
  - nostr-tools 2.23.9 → 2.25.2
  - zod 4.4.3 → 4.5.4
  - ws 8.21.0 → 8.21.3
  - dev tooling minors; lockfile regenerated (fast-uri 3.1.7, nanoid 5.1.16, brace-expansion 1.1.18, js-yaml 3.15.2)

## 0.13.13

### Patch Changes

- 23f8560: Payment hardening follow-ups to the transparent-payment-durability work (adversarial review findings, low-risk subset).

  - **Explicit gating fails closed at capacity:** `AuthorizationStore` no longer silently LRU-evicts live pending entries — an evicted live payment disarms the dedup and a retry would mint a second invoice (the same class the transparent middleware already guards against). At capacity it purges expired entries and then refuses; the middleware distinguishes refusal reasons via the pending TTL, so a **same-identity retry still answers `-32043` (keep polling)** even when the store is full, while a _new_ identity gets a terminal `-32000` "Payment capacity reached, retry later" before any invoice is minted. `grant()` purges expired grants before falling back to LRU eviction, so a live unconsumed grant survives capacity pressure.
  - **NWC response subscriptions no longer leak on wallet timeouts:** a `NwcClient.request()` whose response timed out (or whose publish failed) before `subscribe()` resolved left the subscription open for the process lifetime. Every failure path now releases it, including late-resolving subscriptions.
  - **NWC notification subscription race fixed:** concurrent first verifications could each subscribe for `payment_received` notifications, leaking every handle but the last. The in-flight subscribe is now memoized (and retried on failure).
  - **Probe-eviction blacklist lifts on reconnect:** a CEP-41 open-stream probe timeout blacklists the client pubkey until its pending response routes; if that response never routes, `sendNotification` threw forever — permanently breaking notification delivery (including `payment_required`) for a client that had re-established a session. The blacklist now lifts as soon as a live session exists again.
  - **Open-stream writer reuse on duplicate delivery:** a duplicate delivery of the same request event re-entered the inbound path and overwrote the writer reservation, orphaning the writer bound to the already-forwarded request (its keepalive timers could later evict the client's session via probe timeout). The existing reservation is now reused, and `releaseUnusedWriter` never disposes a writer the running invocation has already started streaming to — a suppressed duplicate's drop-cleanup must not kill the live stream (the writer's own lifecycle reaps it).
  - `LruCache.entries()` JSDoc corrected: iteration is least- to most-recently-used (capacity-pressure scans rely on the real order).

- 47f514b: Transparent payment robustness (CEP-8): prevent double charges and lost paid results.

  - **No double charge on redelivery:** the pending-payment entry is now retained until TTL once an invoice has been issued, instead of being deleted on every failure. Previously a `verifyPayment` timeout (or any post-invoice failure) disarmed the dedup, so a spec-blessed client retry of the same request event minted a second invoice that the client auto-paid — violating CEP-8's "MUST NOT charge more than once for the same transparent request event". Pre-invoice failures still delete the entry so retries are free.
  - **No paid-but-undelivered:** a failed `payment_accepted` publish (relay error, or the idle paying client's session LRU-evicted mid-payment) no longer aborts the forward. The acceptance notification is a SHOULD; the capability result is the point.
  - **Pending capacity fails closed:** at `maxPendingPayments` capacity the middleware purges expired entries and then refuses new priced requests (best-effort `payment_rejected`, no invoice minted) instead of silently evicting a live payment's dedup entry. `maxPendingPayments: 0` now refuses all priced requests.
  - **Route survival for paid requests:** the correlation route (and session) is snapshotted when an invoice is issued; the response router falls back to that snapshot on route miss, so paid results still reach the client after duplicate-delivery cleanup popped the route or the paying client's session was evicted. The dead "recreate session if active routes" guard in the eviction handler was removed (snapshots make it unnecessary, and re-inserting into the session LRU from inside its own eviction callback would corrupt capacity accounting).
  - **No leaked open-stream writers on dropped requests:** a request dropped by middleware (payment gating, policy) or failed by a throwing middleware chain never produces the normal-path response that would reap its writer, so its `OpenStreamWriter` reservation leaked until transport teardown. Drop cleanup now releases the writer alongside the correlation route.
  - **Non-positive TTLs fall back to the default:** `paymentTtlMs: 0` (both lifecycles) and invoice `ttl: 0` (explicit gating) previously birth-expired the pending/grant entry while the invoice stayed payable, disarming the redelivery dedup. They now fall back to the default window, matching the guard `getVerificationTimeoutMs` already applied.
  - **Double registration refuses:** calling `withServerPayments` twice on the same transport used to silently register a second middleware pair with its own dedup closures, minting two invoices and double-charging every priced request. It now throws.
  - **Client handler failures resolve the request:** a throwing in-band payment handler previously surfaced only on `onerror` — the pending MCP request hung until the server TTL, while policy/handler _declines_ resolved it with a synthesized error. Handler crashes now synthesize the same decline error (and still surface on `onerror`).
  - **Verify-task crash cleanup:** the detached explicit-gating verification task's outer catch now clears the pending identity (belt-and-suspenders; idempotent), so a store failure inside the inner catch cannot pin the identity as pending for the whole TTL.
  - **Gating errors carry the client's request id:** `-32042`/`-32043` responses previously leaked the server's internal routing key (the Nostr event id) into the JSON-RPC `id` field, because the targeted-response exit path skipped the id restore the normal response path performs. The restore now runs on both exit paths, so the wire conforms to JSON-RPC 2.0 and CEP-8's examples. SDK clients are unaffected either way (the client transport restores ids independently).
  - **Snapshot delivery retry:** when a response was routed through a payment route snapshot (live route and session both gone) and the publish failed, the failure path restored only the live route — a retry then found the route but no session anywhere and dropped the already-paid result. The snapshot (route + session copy + remaining TTL) is now restored instead, so retries deliver. (Reported by the rs-sdk maintainers.)
  - **Client: double-wrap guard, retry floor, bounded retry counters, type-aware cache keys** (reported by the rs-sdk maintainers): `withClientPayments` now refuses a second wrap of the same transport (a chained double-wrap double-paid every offer through two independent pipelines with separate dedup sets); `-32043` retries are floored at `minRetryDelayMs` (default 1 s — `retry_after: 0` could otherwise re-send a byte-identical Nostr event, which relays and servers swallow as a duplicate, silently losing the retry); retry counters are bounded by the same LRU capacity as the raw-request cache; and the raw-request cache plus retry counters key by `JSON.stringify(id)` so numeric `5` and string `"5"` no longer collide (a collision retried the wrong request's payload).
  - **New exported helper types:** `TransportWithContext` and `MessageContext` are now exported from the client transport module, replacing three private duplicates of the `onmessageWithContext` context shape (type-only; no runtime change).

## 0.13.12

### Patch Changes

- 64a27dc: Mirror the request's gift-wrap kind on all server send paths in `GiftWrapMode.OPTIONAL`.

  Previously only `route()` mirrored the wrap kind recorded for the client's request; `routeTargeted()`, `sendNotification()` (progress notifications), and the CEP-22 oversized accept frame all defaulted to the persistent gift wrap (kind 1059). A client that sent its request as an ephemeral gift wrap (kind 21059) without advertising the `support_encryption_ephemeral` capability tag could therefore get relay-stored replies — including the `-32042`/`-32043` explicit-gating errors that are frequently the first message a stateless client receives. Content was already NIP-44 encrypted either way; the divergence only affected relay persistence and metadata exposure.

  All server outbound forms now mirror: targeted and correlated-notification paths look up the wrap kind from the recorded request route, and the accept frame threads the inbound wrap kind directly (no route exists at start-frame time). Also: `route()`'s send-failure retry now restores the full route including the signed request event, duplicated wrap-kind ternaries in the inbound coordinator were extracted into one `mirrorRequestWrapKind()` helper, and a debug-level tripwire logs hint-less encrypted sends in OPTIONAL mode so future unmirrored paths are grep-visible. No behavior change for sessions with the ephemeral capability tag, pinned `EPHEMERAL`/`PERSISTENT` policies, or unencrypted transports.

## 0.13.11

### Patch Changes

- fix(relay): cancel in-flight publish retries on pool disconnect

  - Abort lifecycle controller in disconnect() so infinite publish retry
    loops die with the pool instead of spinning on dead sockets
  - Attach no-op catch to orphaned callTool() promise in callToolStream()
    to prevent unhandled rejection when stream setup fails
  - Regression test: disconnect() cancels in-flight publish retries

- 5d0034d: Move `typescript` from `peerDependencies` to `devDependencies`. The package ships pre-compiled `dist` (`.js` + `.d.ts`) and consumers never compile its sources, so `typescript` is a build-time concern, not a peer requirement. The peer range was emitting unmet-peer warnings for consumers on TS versions outside `^5.9.3` (e.g. TS 6.x) with no functional effect.

## 0.13.10

### Patch Changes

- fix(open-stream): arm keepalive probe before the ping publish and expose session staleness

  The CEP-41 open-stream keepalive armed its probe timer only _after_ the ping
  publish resolved, on both `OpenStreamSession` and `OpenStreamWriter`. A slow
  or unhealthy Nostr relay whose publish retries indefinitely parked the probe
  window forever: the probe timer never armed, the idle timer (one-shot) never
  rescheduled, the async iterator blocked on its waiter with no rejection, and
  the stream died silently — most acutely for long-lived browser clients
  consuming server→client `subscribe` streams. The writer gained sender-side
  keepalive in 0.13.8 (`2aaa38a`), which exposed the pre-existing symmetric
  receiver weakness.

  - `OpenStreamSession.handleIdleTimeout` and `OpenStreamWriter.handleIdleTimeout`
    now arm the probe timer **before** awaiting the ping publish. A stuck publish
    can no longer suppress liveness detection: if the relay cannot deliver a
    control frame within `probeTimeoutMs`, that is itself treated as a probe
    failure. Late pong/resolve is reconciled by existing guards (the nonce match
    in `handlePong`/`ackProbe`, `clearTimers`/`clearKeepalive` on finalize). The
    writer's "publish-failed ⇒ re-arm idle" policy is preserved.
  - `OpenStreamSession` now exposes `lastActivityAt` (wall-clock ms of the last
    received frame) and `isStale(marginMs = 0)`, which returns true when
    `idleTimeoutMs + probeTimeoutMs` (+ margin) has elapsed without any inbound
    frame. The threshold uses the session's own client-driven cadence, so it does
    not depend on the peer's keepalive policy. Consumers in timer-throttled
    environments (e.g. browser background tabs, where the session's own
    `setTimeout` may not fire) can read `isStale()` from a reliable trigger they
    own (e.g. Page Visibility) to build an app-level watchdog. Read-only and
    additive; no transport, handshake, or browser coupling added.

## 0.13.9

### Patch Changes

- 0ac22c6: refactor: remove deprecated NIP-04, unused queue methods, simplify base64

  - Remove deprecated NIP-04 encryption support from NostrSigner interface.
  - Remove unused getQueueSize() and getRunningCount() methods from TaskQueue.
  - Replace custom base64 encoding with native btoa, using TextEncoder for UTF-8 support.
  - Update docs submodule pointer.

- Fix unhandled promise rejection from `OpenStreamSession.closed` and add async-iterator cleanup on early break.

  - Attach an internal no-op rejection handler to `OpenStreamSession.closed` so an abandoned session (e.g. a `callToolStream` consumer that iterates the stream but never touches `closed`) no longer surfaces as "Uncaught (in promise)" when the stream aborts. The public contract is unchanged: callers that attach their own handler still observe the rejection.
  - Add `return()` to `OpenStreamSession`'s async iterator, so `for await...of` with an early `break` now aborts the stream and notifies the peer instead of relying on an explicit `abort()` call.

## 0.13.8

### Patch Changes

- fix(open-stream): abort server writers on silent client disconnect + add `getOpenStreams()` and a writer `signal`

  Server-side `OpenStreamWriter`s leaked when a client silently disappeared
  (crash/sleep/network drop). CEP-41 mandates that each peer maintain an idle
  timeout and probe the other with `ping`/`pong`, but the writer had no
  sender-side keepalive: only the receiver session ran timers, and only for
  inbound (client→server) streams. So on a server→client stream nothing detected
  a dead client, the writer lived forever, `extra.signal`/`isActive` never
  flipped, and producer loops keyed on them leaked (subscription sets, relay
  publishes) until throughput collapsed.

  - `OpenStreamWriter` now arms an idle timer once it starts streaming, probes the
    peer on idle, and aborts with reason `'Probe timeout'` when no matching `pong`
    arrives within the probe window. This activates the previously-dead
    `handleProbeTimeout` path (client-session eviction + pending-response flush).
    Added `ackProbe(nonce)` (fed by inbound `pong`) and `dispose()`.
  - `OpenStreamWriter` now exposes a public `signal: AbortSignal` — the reactive
    counterpart to `isActive`. It aborts on any termination (explicit
    `close()`/`abort()`, keepalive probe timeout, or transport teardown), so
    long-lived producers can tear down upstream sources
    (`addEventListener(..., { signal })`, `fetch(url, { signal })`) the moment a
    client goes silent, instead of polling `isActive` only when the next event
    arrives. Web Platform API; browser-safe.
  - The server inbound dispatcher now routes inbound `pong` frames for a stream
    that has a writer to `writer.ackProbe`, completing the keepalive round trip.
  - `NostrServerTransport.getOpenStreams()` returns a read-only list of open
    server streams with resolved context (`eventId`, `clientPubkey`,
    `progressToken`, `startedAt`, `isActive`), so consumers no longer need to
    reach into `@internal` accessors or the correlation store to inspect streams.
    `ServerOpenStreamInfo` is exported from the transport barrel.
  - Transport `close()` now disposes writer keepalive timers so they do not leak.

## 0.13.7

### Patch Changes

- b05fa0c: feat(gateway): add optional CEP-8 payment gating support

  The NostrMCPGateway now accepts an optional `paymentOptions` field in its
  options. When provided, the internal NostrServerTransport is wrapped with
  `withServerPayments` to enable CEP-8 payment gating, capability advertisement,
  and payment interaction negotiation. This mirrors the client-side
  `withClientPayments` in NostrMCPProxy. Omitting the option keeps the server
  free (non-gated).

- 9a723e9: feat(payments): renegotiable `payment_interaction` (mid-session upsert + reset-on-initialize)

  A client's `payment_interaction` mode was previously latched for the entire
  server-side session lifetime (LRU eviction / restart). Once a pubkey negotiated
  `explicit_gating`, it could not downgrade to `transparent` — a reconnect
  requesting a different mode was silently ignored and priced tools kept
  returning `-32042`. This was an underspecified session-boundary gap between
  CEP-8 and CEP-35.

  The server now treats `payment_interaction` as an updatable session preference
  (aligned with the CEP-8 "Mid-session payment-interaction update" amendment):

  - **Mid-session upsert**: a `payment_interaction` tag on any direct
    client→server message (not only the first) updates the session's effective
    mode; an absent tag inherits the current effective mode. The effective mode is
    re-disclosed on the next response only when it actually changes.
  - **Reset-on-initialize**: a fresh `initialize` request resets the session's
    negotiated payment state (CEP-35 local policy), so stateful clients that omit
    the tag on reconnect (older clients, or clients that omit the option)
    downgrade to the transparent default instead of staying latched.

  Client side: `NostrClientTransport` / `withClientPayments` now advertises
  `payment_interaction=transparent` (not only `explicit_gating`), so a downgrade
  intent is distinguishable from "no preference." `setPaymentInteraction(mode)`
  resets the send latch when the mode changes, so the tag is re-emitted on the
  next outbound request (transport-level mid-session upsert).

  The transparent and explicit-gating lifecycles use disjoint correlation stores
  by design, so a paid authorization under one lifecycle is not consumed by a
  request handled under the other after a mode flip.

## 0.13.6

### Patch Changes

- feat(proxy): wrap NostrMCPProxy's internal transport with withClientPayments

  `NostrMCPProxy` previously relayed MCP messages blind: it never negotiated the
  CEP-8 `payment_interaction` tag, dropped `payment_required` notifications on
  agent hosts that can't pay them, and could not surface priced-tool errors. The
  internal `NostrClientTransport` is now wrapped with `withClientPayments`, so the
  proxy handles payments exactly like a direct client (e.g. `call`).

  `NostrMCPProxyOptions` gains an optional `paymentOptions?: ClientPaymentsOptions`
  field, forwarded verbatim to `withClientPayments`. For agent hosts, pass
  `{ paymentInteraction: 'explicit_gating' }`: a priced tool call surfaces a clean
  `-32042` JSON-RPC error carrying `payment_options` instead of streaming an
  invoice that no human is watching. Pass `handlers` to let the proxy settle
  invoices in-band. Omit for the transparent, PMI-agnostic default.

  Bumped `nostr-tools` to ^2.23.9

## 0.13.5

### Patch Changes

- feat(payments): export constants module

## 0.13.4

### Patch Changes

- feat(payments): support out-of-band payments by making handlers optional

Allow clients to omit payment handlers entirely to operate in an
out-of-band payment mode. When no matching handler is found, the
original request is not failed and synthetic progress notifications
keep the request alive while the application settles the payment
externally.

Also add test to verify this behavior.

fix(relay): bump applesauce-relay to 6.2.1 and simplify discardRelay

With applesauce-relay 6.2.1, `Relay.close()` is terminal: it cancels the reconnect timer, tears down internal watchers, and completes the watchTower source. This eliminates the previous workaround for manually completing `_ready$` and avoids potential race conditions during relay disposal.

## 0.13.3

### Patch Changes

- fix(transport): preserve discovery tags on responses routed through oversized measurement

A progress token on the request (e.g. callTool with onprogress) routed
responses through the oversized-measurement branch in OutboundResponseRouter.
That branch built startFrameTags via buildOutboundTags(), which consumes the
per-session discovery-tag latch (hasSentCommonTags) as a side effect. Those
tags were fed only to measurePublishedMcpMessageSize() — a throwaway
measurement, never published.

When the response fit in a single event, control fell through to the normal
send path, which called buildOutboundTags() again — now the latch was already
consumed, so it returned [] and the real response shipped with no
name/about/website/picture or capability tags. Stateless clients therefore
never learned server identity (getServerInitializeName() always undefined),
violating CEP-35 first-direct-message discovery.

Fix: reuse the tags already built for measurement instead of rebuilding.

Also corrects stale JSDoc on AnnouncementManager.getCommonTags/
getServerInfoTags/getCapabilityTags that claimed server metadata is excluded
from per-session discovery — the code includes it per CEP-35, and the old
wording would mislead non-SDK implementers.

## 0.13.2

### Patch Changes

- fix(client): deliver stateless emulated initialize response through both transport handlers

  `NostrClientTransport.emulateInitializeResponse()` (stateless mode) fired only
  `onmessage`, while every other response producer fires both `onmessage` and
  `onmessageWithContext`. The `withClientPayments` wrapper relies on that two-path
  invariant to dedupe delivery, so in `stateless + withClientPayments` the emulated
  `initialize` result was dropped — the MCP handshake hung and failed with
  `MCP error -32001: Request timed out`, breaking every call (free or paid).

  The emulated response now mirrors `handleResponse`, calling both handlers with an
  `'emulated'` event-id sentinel. Real capabilities are still learned from the
  first real server response per CEP-35 first-message discovery, so the synthetic
  response content is unchanged.

## 0.13.1

### Patch Changes

- feat(identity): exclude params.\_meta from canonical invocation hash

  - Add test verifying that `_meta` properties (e.g. progressToken, stream) are ignored during hash computation.
  - Bump applesauce-relay dependency to ^6.2.0.

## 0.13.0

### Minor Changes

- b469912: feat: CEP-8 Explicit Payment Gating lifecycle

  Add full support for the CEP-8 Explicit Gating payment interaction mode (`explicit_gating`),
  enabling servers to strictly gate priced MCP capabilities behind verifiable payments before
  execution.

  **Protocol**

  - Servers and clients negotiate `payment_interaction` mode via Nostr event tags on the first
    direct message. Servers disclose their effective mode on the first response event.
  - `-32042 Payment Required`: returned with structured `payment_options` (PMI, amount, pay_req,
    description, TTL) when a priced capability is invoked without authorization.
  - `-32043 Payment Pending`: returned with `retry_after` backoff when a retry races against
    active payment verification, preventing invoice-generation spam.
  - `-32602 Invalid Params`: returned with `{ requested, supported }` when a client requests
    `explicit_gating` on a transparent-only server.

  **Server**

  - New `createExplicitGatingMiddleware` with TTL-bounded `AuthorizationStore` for single-use,
    atomic check-and-set execution grants scoped by canonical invocation identity
    (SHA-256 over JCS-canonicalized method + params + client pubkey).
  - Shared `resolveAndInitiatePayment` pipeline eliminates duplication between transparent and
    explicit-gating server middlewares.
  - New `PaymentInteractionPolicy` type (`'optional' | 'transparent'`) separates the server-side
    policy from the wire-level `PaymentInteractionMode`. `withServerPayments` now defaults to
    `'optional'`: a server that accepts payments advertises `explicit_gating` support and mirrors
    each client's requested lifecycle, so explicit-gating clients are gated while transparent
    clients keep the notification flow. Pass `paymentInteraction: 'transparent'` for a
    transparent-only server.

  **Client**

  - `withClientPayments` intercepts `-32042`/`-32043` upstream, delegates to the user's
    `onPaymentRequired` handler, and auto-retries the original request with configurable
    `maxPendingRetries` and exponential backoff.
  - Effective-mode guard prevents auto-satisfying transparent payments when the server rejected
    explicit gating—synthesizes a local `-32000` decline instead.
  - An inbound `payment_interaction` tag on a server response is now recorded as the session's
    effective mode only when the client itself requested `explicit_gating`. Otherwise the tag is
    treated as a server availability advertisement, preventing a transparent client from
    incorrectly believing it is on the explicit-gating lifecycle.

  **Backward Compatibility**

  - Wire and client compatible: legacy clients not advertising the new mode continue using the
    default `transparent` flow. Per-session middleware guards ensure explicit-gating behavior
    only activates for sessions that opted in.
  - The new `'optional'` server default is a behavioral change for server operators who relied on
    the previous implicit transparent-only default: their server now also accepts
    `explicit_gating` requests from clients that ask for it. Set `paymentInteraction: 'transparent'`
    to restore transparent-only behavior.

## 0.12.5

### Patch Changes

- 25eb39d: fix: use req() to avoid dedup deadlock after applesauce-relay 6.0.3

  The applesauce-relay 6.0.3 upgrade changed `RelayGroup.subscription()` to emit
  only deduplicated NostrEvents and removed EOSE markers. This broke our explicit-
  gating payment flow, which re-sends identical request event IDs after payment and
  relies on the server re-observing them. Relay-layer dedup would swallow the retry
  and deadlock the flow.

  Switch to subscribing to the raw `RelayGroup.req()` message stream (EVENT/EOSE)
  to preserve the previous behavior:
  - Forward every event without deduplication (dedup is handled at the transport
    layer with protocol-aware semantics).
  - Restore EOSE callbacks for accurate completion tracking.

  Also update tests to match the new implementation and remove the `eoseTimeout`
  test (no longer supported in applesauce-relay 6.0.3).

## 0.12.4

### Patch Changes

- fix(transport): attach open-stream writer for oversized (CEP-22) requests

  Move the `_meta.stream` attachment from `authorizeAndProcessEvent()` into
  `handleIncomingRequest()`, the single funnel both inbound request paths flow
  through. Oversized (CEP-22) reassembly re-injects the synthetic request via
  `handleIncomingRequest` without passing back through
  `authorizeAndProcessEvent`, so attaching the writer only at the creation site
  guarantees every request path exposes `ctx.stream` to the tool. Previously,
  a `callToolStream` whose published request exceeded the oversized threshold
  silently lost its stream (tool saw `_meta.stream === undefined`); the response
  was sent normally, but streaming was unavailable.

  - `ServerOpenStreamFactory.createWriterIfEnabled` now returns the created
    writer so the coordinator binds it without a redundant `getWriter` lookup.
  - Add e2e regression test covering open-stream tool invoked through an
    oversized request (fails on pre-fix code, passes with the fix).

  Also bump `@contextvm/mcp-sdk` 1.29.1 -> 1.30.0

## 0.12.3

### Patch Changes

- fix(transport): handle encryption size limits in chunk sizing and response routing

  - Binary search for chunk size now catches encryption rejections (e.g., NIP-44 plaintext cap) and treats them as "too large" to converge safely.
  - Outbound response router treats measurement failures as infinite size, forcing fragmentation for oversized encrypted payloads.
  - Added e2e tests for oversized gift-wrap scenarios to verify robust handling.

## 0.12.2

### Patch Changes

- 26fa051: fix(transport): resolve open-stream and progress token conflicts

  Address a conflict where standard MCP progress tokens could be
  incorrectly bound to existing open streams.

  - Bind progress tokens synchronously in `ClientOutboundSender` to ensure
    deterministic behavior.
  - Update `ServerOpenStreamFactory` to only defer responses if the
    `OpenStreamWriter` has actually started streaming.
  - Add `hasStarted` to `OpenStreamWriter` to distinguish between an active
    writer and one that has emitted frames.

## 0.12.1

### Patch Changes

- 37430bd: fix: forward progress notifications for oversized transfer timeout

  Forward progress notifications before processing oversized frames so that
  resetTimeoutOnProgress works (CEP-22 timeout semantics). Also fix e2e tests
  to filter only result responses, preventing progress notifications from
  being incorrectly captured as responses.

## 0.12.0

### Minor Changes

- d90bb9e: chore(deps): replace @modelcontextprotocol/sdk with @contextvm/mcp-sdk

## 0.11.14

### Patch Changes

- feat(gateway): add dedicated announcement transport for per-client mode

  Add support for a dedicated MCP transport to handle announcement messages in per-client mode. When using `createMcpClientTransport`, internal announcement messages are now forwarded to the optional `announcementMcpTransport` instead of being dropped, enabling public server announcements to be captured and processed.

## 0.11.13

### Patch Changes

- fix(relay): prioritize CEP-17 discovered relays over fallback relays

  Change relay resolution to always await CEP-17 discovery before using fallback
  relays. Previously, a race condition between discovery and fallback could cause
  fallback relays to be used even when discovery would return relays. Now
  discovery is awaited first, ensuring CEP-17 discovered relays always take
  precedence. Fallback relays are only used when discovery returns no operational
  relays.

## 0.11.12

### Patch Changes

- feat(relay): add relayOptions and publishOptions configuration

  Add support for configuring relayOptions and publishOptions through the ApplesauceRelayPool constructor. The relayOptions are passed through to each underlying Relay instance, while publishOptions (timeout and retries) are forwarded to RelayGroup.publish(). Includes tests verifying both options are correctly applied.

## 0.11.11

### Patch Changes

- 4610f71: fix(transport): add client-side event deduplication and improve open-stream error handling
  - Add duplicate detection for plain inbound events in nostr-client event pipeline to prevent reprocessing
  - Move lastChunkIndex validation earlier in close frame processing to reject malformed frames before marking stream closed
  - Ensure writer lifecycle callbacks (onClose, onAbort) run even when frame publish fails
  - Add tests for client deduplication, malformed close validation, and writer failure scenarios

## 0.11.10

### Patch Changes

- 0324e0b: feat(transport): add category tag support to common schema announcements

  Add optional categories parameter to CommonToolSchemasOptions that enables
  including CEP-15 category tags in tools/list event announcements. Categories
  are normalized (trimmed whitespace) and deduplicated before being appended
  as 't' tags after the common-schema meta namespace tag. Includes unit and
  integration tests for the new functionality.

## 0.11.9

### Patch Changes

- fix: make open-stream browser-safe and remove production Buffer usage
  - replace CEP-41 stream byte accounting in [`OpenStreamSession`](src/transport/open-stream/session.ts:55) with `TextEncoder`-based UTF-8 measurement
  - make internal open-stream processing failures terminate sessions so consumers observe iterator/`closed` errors
  - add regression coverage for browser-safe byte accounting and failure propagation in [`session.test.ts`](src/transport/open-stream/session.test.ts) and [`registry.test.ts`](src/transport/open-stream/registry.test.ts)
  - add runtime-neutral Base64 helper in [`base64.ts`](src/core/utils/base64.ts) and use it in LNBits payment modules
  - document Node/browser compatibility rules in [`AGENTS.md`](AGENTS.md) to prevent future Node-only globals in production paths

## 0.11.8

### Patch Changes

- fix(transport): publish abort frame before running abort hook

## 0.11.7

### Patch Changes

- 81840e7: refactor(transport): measure final published event size for oversized transfer decisions

  Instead of checking the logical JSON-RPC message size, the transport now measures the final published Nostr event size (including encryption, gift wrapping, and tags) when deciding to switch to oversized transfer and calculating safe chunk sizes. This ensures accurate threshold enforcement and prevents relay rejections due to oversized events.
  - Add `buildPublishedMcpEvent`, `buildPublishedEventFromSignedEvent`, `measurePublishedMcpMessageSize`, and `resolveSafeOversizedChunkSize` methods to base transport
  - Update client and server transports to use published event size for threshold checking
  - Use binary search in `resolveSafeOversizedChunkSize` to derive optimal per-chunk budget
  - Add tests verifying published event size measurement and chunk size derivation

## 0.11.6

### Patch Changes

- fix(relay): improve publish retry logic for different relay response types
  - Don't treat duplicate relay responses as success-equivalent
  - Don't retry terminal relay rejections like "mute"
  - Don't retry unknown negative responses once a connected relay answered
  - Throw specific error for relay-rejected publishes vs ambiguous failures
  - Update tests to match new behavior
  - Fix subscription to return early on EOSE instead of continuing to process

## 0.11.5

### Patch Changes

- fix(relay): treat duplicate publish responses as success-equivalent

## 0.11.4

### Patch Changes

- fix(transport): flush pending open-stream responses on probe-timeout eviction

  Refactors session eviction logic for CEP-41 open streams to immediately remove the session while retaining enough state to flush pending responses. Adds an evicted client pubkeys set to prevent new notifications while allowing deferred final responses to be sent. Includes test coverage for the flush behavior.

## 0.11.3

### Patch Changes

- fix(relay): handle ambiguous publish acknowledgements during relay rebuild

  When a relay rebuild occurs during a publish attempt, the zero acknowledgements received could be ambiguous - either the publish failed or the relays were temporarily unavailable. This change introduces a generation counter to track relay rebuilds and retries the publish if it was interrupted by a rebuild, ensuring reliable event publication.

## 0.11.2

### Patch Changes

- feat(transport): forward open-stream progress notifications to upstream handlers

  Add support for forwarding progress notifications from open-stream sessions to
  upstream transport handlers. The NostrClientTransport now invokes onmessage and
  onmessageWithContext callbacks for progress notifications, and the callToolStream
  function accepts a custom onprogress handler to allow consumers to receive and
  handle progress updates.

## 0.11.1

### Patch Changes

- refactor(transport): delegate progress-token generation to upstream MCP SDK

  Improve CEP-41 open-stream tool calls by delegating progress-token generation to the upstream MCP SDK instead of manually injecting tokens in the client helper. This enables proper timeout reset behavior during long-running streamed tool calls and keeps the transport aligned with the SDK's `onprogress` flow.

  Harden server-side progress-token correlation by scoping lookups to the originating client pubkey, preventing collisions when different clients reuse the same SDK-generated token. Update the transport routing and regression coverage accordingly.

  Tighten the client open-stream bridge so pending outbound stream session preparation rejects cleanly if the transport closes before the SDK-generated progress token is observed.

## 0.11.0

### Minor Changes

- a9e0433: Add CEP-41 open-ended stream transfer support over ContextVM transport.

  This introduces open-stream framing over MCP [`notifications/progress`](docs/cep-41.md:10) using the request `progressToken` as the stream identifier, with support for `start`, `accept`, `chunk`, `ping`, `pong`, `close`, and `abort` frames.

  It also adds SDK support for:
  - client and server open-stream transport handling
  - stream session lifecycle management, buffering, and keepalive timeouts
  - ergonomic tool streaming via [`callToolStream()`](src/transport/call-tool-stream.ts:28)
  - CEP-41 coverage across unit and end-to-end transport tests

### Patch Changes

- cda331b: fix(transport): ensure session cleanup and proper ordering in open streams
  - Fix registry to remove sessions even when onClose/onAbort callbacks throw
  - Add queuedBytes tracking to count unread chunks against buffer limits
  - Release queued byte budget when chunks are consumed by iterator
  - Add operation queue to writer to serialize concurrent writes before close
  - Add tests for concurrent chunk/close processing and callback error handling

- 109f1dc: refactor(relay): process relay pings individually with proper cleanup

  Refactor the ping mechanism to process each relay separately instead of using a merged stream. Each relay now gets a unique ping ID and its own subscription that is properly cleaned up with a CLOSE message in a finally block. This ensures better isolation between relay pings and prevents potential race conditions when multiple relays respond.

## 0.10.0

### Minor Changes

- 864257f: Add CEP-15 common schema support for `tools/list`, including schema hash metadata for compatible tools and `i`/`k` discovery tags in public announcement events.

### Patch Changes

- 762bab0: fix(nostr): verify signatures for decrypted and unencrypted events and dedupe inner event ids

## 0.9.1

### Patch Changes

- 1737128: refactor(relay): make getRelayUrls required in RelayHandler interface

  Changed getRelayUrls from optional to required method in RelayHandler interface.
  Updated mock implementation and removed optional chaining in transport layer.

- 8137fd4: fix(transport): deduplicate decrypted inner events before processing
- 570de79: Fix stale timestamp in queued NWC requests by capturing `nowSeconds()` inside the `run()` closure so the `created_at` field reflects when the event is actually built and signed, not when it was enqueued.
- 9e3667d: Fix NWC relay subscriptions not being cleaned up when a request times out by moving the `.finally()` cleanup onto the `withTimeout()` promise instead of the inner promise, so the subscription is closed regardless of whether the timeout or the relay response wins the race.
- c8f44dd: fix(payments): drop uncorrelated payment_required notifications on Nostr transports
- 22c311a: fix(transport): drop correlated notifications with unknown e-tag
- b408930: feat(transport): expose inbound Nostr request event id in MCP requests

  Add support for injecting and accessing the inbound Nostr request event ID in MCP request messages via the \_meta field. This enables middleware and tools to access the original Nostr event that triggered the request, including the event's pubkey and full event data through a request-scoped context store.

- 5f773a2: fix(transport): recover response route after publish failure
- 523a474: refactor(transport): stop merging later response tags into learned server discovery baseline

## 0.9.0

### Minor Changes

- 8f70313: feat(transport): add optional NIP-01 kind:0 profile metadata publication (CEP-23) for `NostrServerTransport`.

  Also improves discoverability relay publication behavior in local/non-websocket relay environments and stabilizes related transport tests.

### Patch Changes

- 89d58f0: fix(transport): make discoverability relay publication deterministic for local and memory relay environments.
  - Skip default bootstrap relays when operational relays are local/memory and no explicit bootstrap list is configured.
  - Fallback to direct publish when discoverability targets are non-websocket relay URLs.
  - Stabilize oversized transfer event assertions and add focused announcement manager coverage for relay target selection.

- 9eba731: feat(transport): simplify NostrSigner initialization to accept hex string
- 5736ad2: Post-merge cleanup for #35 (oversized-payloads). Extracts focused submodules from the two largest
  transport files without changing any public API or behavior.

## 0.8.0

### Minor Changes

- ddcfba8: Add oversized payload transfer support for the Nostr transport layer.

  This prerelease includes the new oversized transfer protocol, sender and
  receiver flows, sequencing and out-of-order chunk handling, and UTF-8-safe
  chunk splitting improvements for large payload delivery.

### Patch Changes

- a0562ab: refactor(transport): extract outbound tag composition into base class

  Extract the logic for composing outbound Nostr tags into a reusable
  `composeOutboundTags` method in BaseNostrTransport. This standardizes
  tag ordering across client and server transports (base tags first,
  then discovery tags, then negotiation tags).

  Refactor NostrClientTransport and NostrServerTransport to use the
  shared composition method, and add `chooseServerOutboundGiftWrapKind`

- a0562ab: refactor(transport): extract discovery tags into dedicated module and add client capability advertisement

  Extract discovery tag parsing and merging logic into a new discovery-tags.ts module. Add client-side capability advertisement so clients can proactively advertise support for encryption, ephemeral gift wraps, and oversized transfers without waiting for server discovery. Also fix a race condition in the oversized transfer receiver where accept could arrive before waiter registration.

  BREAKING CHANGE: The hasKnownDiscoveryTag function has been removed from nostr-client-transport.ts in favor of the new hasDiscoveryTags and parseDiscoveredPeerCapabilities functions.

## 0.8.0-next.2

### Patch Changes

- refactor(transport): extract outbound tag composition into base class

  Extract the logic for composing outbound Nostr tags into a reusable
  `composeOutboundTags` method in BaseNostrTransport. This standardizes
  tag ordering across client and server transports (base tags first,
  then discovery tags, then negotiation tags).

  Refactor NostrClientTransport and NostrServerTransport to use the
  shared composition method, and add `chooseServerOutboundGiftWrapKind`

## 0.8.0-next.1

### Patch Changes

- refactor(transport): extract discovery tags into dedicated module and add client capability advertisement

  Extract discovery tag parsing and merging logic into a new discovery-tags.ts module. Add client-side capability advertisement so clients can proactively advertise support for encryption, ephemeral gift wraps, and oversized transfers without waiting for server discovery. Also fix a race condition in the oversized transfer receiver where accept could arrive before waiter registration.

  BREAKING CHANGE: The hasKnownDiscoveryTag function has been removed from nostr-client-transport.ts in favor of the new hasDiscoveryTags and parseDiscoveredPeerCapabilities functions.

## 0.8.0-next.0

### Minor Changes

- Add oversized payload transfer support for the Nostr transport layer.

  This prerelease includes the new oversized transfer protocol, sender and
  receiver flows, sequencing and out-of-order chunk handling, and UTF-8-safe
  chunk splitting improvements for large payload delivery.

## 0.7.8

### Patch Changes

- refactor: fallback is now a true parallel connection-path candidate rather than only a relay-connectivity probe.

## 0.7.7

### Patch Changes

- feat(transport): add fallback operational relays support for NostrClientTransport

Introduces a new `fallbackOperationalRelayUrls` option that provides operational relays to use when CEP-17 discovery fails to resolve any relays. These fallback relays are probed in parallel with discovery, and the first available source is used. If discovery returns no results, the fallback relays are used as a secondary option.

## 0.7.6

### Patch Changes

- 8b1ea20: feat(transport): add dynamic pubkey and capability exclusion authorization

  Add support for dynamic authorization in NostrServerTransport through two new optional callbacks: isPubkeyAllowed for runtime pubkey validation and isCapabilityExcluded for dynamic capability exclusion. These async callbacks complement the existing static allowlist and exclusion configurations, enabling more flexible authorization policies. The authorization policy methods have been made async to support these new dynamic checks.

- cd7f411: refactor(transport): rename isPublicServer to isAnnouncedServer

  Rename the `isPublicServer` option to `isAnnouncedServer` to better reflect its purpose of publishing public announcement events on Nostr for relay-based discovery. The old option is deprecated but still supported for backward compatibility.

## 0.7.5

### Patch Changes

- feat(transport): enable stateless clients to learn discovery tags from first response

Previously, stateless clients couldn't receive server discovery tags (name, about, website, picture, encryption support) because they skip the initialize handshake. This change adds logic for the server to include discovery tags in its first response to a client, and for the client to learn and store these tags from that initial response. A new test verifies this behavior works correctly.

## 0.7.4

### Patch Changes

- feat(relay): add websocket support for relay connections

  Adds the `ws` package as a dependency and implements websocket utilities to enable websocket connections in the relay pool. The new `src/core/utils/websocket.ts` module provides the `ensureWebSocket` function which is called when creating relays in `ApplesauceRelayPool`.

## 0.7.3

### Patch Changes

- feat(transport): expose server initialize event convenience accessors

## 0.7.2

### Patch Changes

- feat(nostr-client): default discovery to bootstrap relays and make relayHandler optional

## 0.7.1

### Patch Changes

- refactor(relay): downgrade publish log level to debug

## 0.7.0

### Minor Changes

- feat(transport): implement CEP-17 relay list metadata for discoverability

  Add NIP-65 relay list metadata (kind 10002) support to enable server relay discoverability. Servers can now publish their operational relays, and clients can discover them via nprofile relay hints or by querying discovery relays.

  Add RELAY_LIST_METADATA_KIND (10002) and DEFAULT_BOOTSTRAP_RELAY_URLS constants

  Add server-identity.ts to parse npub/nprofile and extract relay hints

  Add server-relay-discovery.ts to fetch and parse server relay lists

  Update NostrClientTransport to resolve operational relays from hints or discovery

  Update NostrServerTransport to publish relay list metadata for public servers

  Add tests for npub/nprofile parsing, relay discovery, and server relay list publication

## 0.6.2

### Patch Changes

- fix(payments): tighten settled invoice detection logic

## 0.6.1

### Patch Changes

- refactor(transport): capability tags on first response for stateless ephemeral discovery

## 0.6.0

### Minor Changes

- feat(core,transport): add support for ephemeral gift wraps (CEP-19 kind 21059)

  Add GiftWrapMode enum to control gift wrap kind selection:
  - OPTIONAL: accept both 1059 and 21059, select based on peer capability
  - EPHEMERAL: only accept/send 21059
  - PERSISTENT: only accept/send 1059

  Introduce EPHEMERAL_GIFT_WRAP_KIND constant (21059) and SUPPORT_ENCRYPTION_EPHEMERAL tag.
  Update encryption layer to encrypt/decrypt both gift wrap kinds.
  Modify transport subscription filters and inbound routing to handle both kinds.
  Server responses in OPTIONAL mode mirror the inbound wrap kind.

## 0.5.0

### Minor Changes

- Add client-side payment policy hook for LLM-aware payment consent
  - Added `paymentPolicy` hook to `ClientPaymentsOptions` for consent/authorization before payment execution
  - Extended `PaymentHandlerRequest` to include `pmi` field for rail identification
  - Added `OriginalRequestContext` type (`{ method, capability }`) stored in correlation store
  - `NostrClientTransport` now captures minimal request context for tools/prompts/resources
  - Both `paymentPolicy` decline and `canHandle === false` now synthesize JSON-RPC errors with code `-32000` when correlation exists (fail-fast behavior)
  - Error `data` includes `{ pmi, amount, capability, method }` for programmatic handling
  - Synthetic progress lifecycle documented: starts on `payment_required`, stops on all terminal outcomes (accept/reject/client decline)

## 0.4.14

### Patch Changes

- feat(payments): allow resolvePrice to waive payment and forward immediately

  Add ResolvePriceWaiver type and waivePrice helper to enable resolvePrice
  callbacks to signal that payment is waived, causing the middleware to
  forward the request without requiring payment verification. This supports
  use cases where payment is covered externally or dynamically determined
  to be unnecessary. Includes test coverage for the waiver flow.

## 0.4.13

### Patch Changes

- feat(payments): synthesize JSON-RPC error on payment_rejected and add default TTL

  Add support for synthesizing a JSON-RPC error response when the server sends
  payment_rejected, allowing the MCP request to fail immediately instead of
  hanging until the timeout. Also add defaultPaymentTtlMs option to keep the
  client-side request alive for the same duration the server will wait when
  the payment_required notification omits the ttl field.

  Add rejectPrice() and quotePrice() helper factories to types.ts for safer
  price resolution. Add duplicate PMI handler/processor warnings. Include ttl
  and \_meta fields in PaymentHandlerRequest for full CEP-8 transparency.

## 0.4.12

### Patch Changes

- fix(payments): ensure onmessageWithContext is own property for NostrClientTransport

## 0.4.11

### Patch Changes

- fix(payments): emit immediate synthetic progress heartbeat on payment_required receipt

## 0.4.10

### Patch Changes

- feat(payments): add synthetic progress for CEP-8 payment timeout handling

  Implements synthetic progress notifications to keep MCP requests alive during
  payment settlement, preventing upstream timeout races when CEP-8 TTL exceeds
  the default MCP request timeout.

  Transport changes:
  - B1: Fix server progress routing (params.progressToken not params.\_meta.progressToken)
  - B2: Add taskQueue.shutdown() to NostrClientTransport.close()
  - S1: Fix double lookup in getOrCreateClientSession

  Cleanup:
  - D1: Remove dead removeEventRoute from correlation-store
  - D2: Simplify processor lookup in server-payments
  - D3: Remove dead lastActivity/updateActivity from session-store
  - D4: Refactor shouldEvictSession to not re-insert inside eviction callback
  - D5: Refactor publishEvent to use shared withTimeout helper
  - S2: Remove redundant stopAllSyntheticProgress from wrapped.close()

## 0.4.9

### Patch Changes

- perf(transport): deduplicate inbound events including decrypted inner requests

## 0.4.8

### Patch Changes

- fix(transport): prevent duplicate response publishing on concurrent sends

  Add popEventRoute method to CorrelationStore that atomically retrieves and removes
  the event route, replacing the previous getEventRoute + removeEventRoute pattern.
  This ensures responses are only routed once, even when send() is called concurrently
  with the same response id, preventing duplicate publishes.

## 0.4.7

### Patch Changes

- perf(transport): deduplicate inbound gift-wrap envelopes before decryption

Add LRU-based deduplication to both NostrClientTransport and NostrServerTransport
to skip expensive decrypt operations for duplicate gift-wrap event deliveries.
This prevents redundant processing when the same gift-wrap event is received
multiple times from relays, improving throughput under high message volume.

## 0.4.6

### Patch Changes

- feat(payments): add NIP-47 notification support for payment verification

Add support for NWC notifications (NIP-47) to enable push-based payment
verification instead of polling. This includes:

- New `fetchInfoNotificationTypes()` and `subscribeNotifications()` methods
  in NwcClient to query and subscribe to wallet notifications
- New `enableNotificationVerification` option in LnBolt11NwcPaymentProcessor
  to control notification-based verification
- Auto-detection of notification support via wallet info event when option
  is undefined (best-effort mode)
- Notification-based verifyPayment that waits for payment_received events

## 0.4.5

### Patch Changes

- refactor(relay): consolidate subscription state into Map
- feat(payments): add NIP-57 Lightning Zaps support

  Implement NIP-57 Lightning Zaps for CEP-8 payment processing. This adds:
  - New `nip57/lnurl` module for LNURL-pay (LUD-16) support
  - New `nip57/zap-events` module for kind 9734/9735 zap events
  - New `LnBolt11ZapPaymentProcessor` that issues BOLT11 invoices via LNURL-pay and verifies settlement via zap receipts
  - Enhanced `LnBolt11NwcPaymentProcessor` with deduplication and caching for concurrent invoice verifications
  - New `sleepWithAbort` utility function

  Also adds documentation for NIP-57 and removes the `applesauce` submodule reference.

## 0.4.4

### Patch Changes

- fix: prevent zombie publish loops and add regression tests
  - ApplesauceRelayPool.publish() now checks abortSignal.aborted in the
    retry loop to stop infinite retries when upstream timeouts occur
  - BaseNostrTransport uses AbortController instead of withTimeout() for
    proper cancellation semantics
  - RelayHandler.subscribe() returns Promise<() => void> for per-subscription
    cleanup, fixing NWC subscription leaks
  - NwcClient.request() cleans up subscriptions on success, timeout, and error
  - Add regression tests:
    - applesauce-relay-pool.publish-abort.test.ts: unit test verifying
      publish() stops retrying when aborted
    - payments-multi-client-disconnect.e2e.test.ts: e2e test with server
      and multiple clients, some disconnecting mid-flight, ensuring
      server remains responsive (no zombie loops)

## 0.4.3

### Patch Changes

- fix: avoid global unsibscribe for nwc-client

## 0.4.2

### Patch Changes

- feat(payments): add payments exports and logging

This commit adds the payments module to the package exports, including
subpaths, making it available for import. It also adds logging to the client
and server payment flows for better observability.

## 0.4.1

### Patch Changes

- feat(transport): capture list response envelopes and attach pricing tags

  This change enables the client to access CEP-8 cap tags (pricing) from list responses without fetching announcement events.

  The server now attaches pricing tags to list responses, and the client captures the event envelopes to expose them. This allows consumers to inspect Nostr tags (e.g. CEP-8 `cap` tags) that are not present in the JSON-RPC payload.

## 0.4.0

### Minor Changes

- feat(payments): implement CEP-8 invoice-based payment flow
  - Add server-side payment gating middleware (createServerPaymentsMiddleware)
  - Add client-side payment handler wrapper (withClientPayments)
  - Implement PMI discovery and selection (client preference wins)
  - Add correlated notifications (payment_required, payment_accepted)
  - Support dynamic pricing via resolvePrice callback
  - Add CEP-8 cap tags for capability pricing advertisement
  - Add CEP-8 pmi tags for payment method identification
  - Implement idempotency by request event id
  - Add TTL-based verification timeout handling
  - Implement fail-closed error handling for payment operations
  - Add fake payment processor/handler for testing
  - Add comprehensive tests for payment flow, PMI selection, idempotency,
    client edge cases, and error handling
  - Remove unused createPmiTagsFromHandlers helper

### Patch Changes

- 9432fad: fix(gateway): detach event handlers before closing transport

## 0.3.2

### Patch Changes

- fix(gateway): recreate transport on client re-initialization

  When an initialize request is received, close any existing transport
  for the client to prevent "already initialized" errors with stateful
  transports (e.g., Streamable HTTP). Adds closeClientTransport helper
  for proper cleanup.

## 0.3.1

### Patch Changes

- refactor(gateway): make mcpClientTransport optional

  Made mcpClientTransport optional in NostrMCPGatewayOptions and added
  validation to ensure either mcpClientTransport or
  createMcpClientTransport is provided. Updated methods to handle the
  optional transport, improving flexibility for both single-client and
  per-client modes.

  BREAKING CHANGE: mcpClientTransport is now optional; provide either
  mcpClientTransport or createMcpClientTransport.

## 0.3.0

### Minor Changes

- feat(gateway): add per-client MCP routing support

  This commit introduces per-client MCP routing in the NostrMCPGateway. When a
  `createMcpClientTransport` factory is provided, the gateway will isolate MCP
  sessions per Nostr client pubkey. It uses an LRU cache to manage per-client
  transports and evicts them when the Nostr session is evicted.

  The NostrServerTransport is extended with:
  - A `maxSessions` option to control the number of client sessions.
  - An `onClientSessionEvicted` callback for cleanup.
  - A `onmessageWithContext` event to route messages with client context.

  A new test file verifies the per-client routing and eviction behavior.

## 0.2.10

### Patch Changes

- fix: ensure ApplesauceRelayPool.disconnect() exits cleanly
  - Await relay close$ with bounded timeout
  - Disable reconnect timers during shutdown to prevent Node event-loop keep-alive
  - Add regression tests for both behaviors

## 0.2.9

### Patch Changes

- fix(relay): ensure relay close handshake completes on disconnect

The disconnection process now waits for the relay close handshake (with a bounded timeout) to ensure clean shutdown and prevent memory leaks. The `safelyCloseRelay` method is now async and can optionally wait for the close handshake. The `disconnect` method also waits for any in-flight rebuild (with a timeout) before proceeding.

Additionally, tests have been updated to reflect the new async behavior and a new test verifies that disconnect waits for the close$ emission.

## 0.2.8

### Patch Changes

- chore: enhance SDK packaging and CI/CD validation
  - Add export verification script (scripts/verify-exports.ts) with:
    - File extension validation (.js/.d.ts)
    - Types field consistency check
    - Files coverage validation
  - Remove broken @arethetypeswrong/cli from CI
  - Update README with package structure docs (root vs subpath imports)
  - Simplify verify-exports.ts helpers with Array.some()
  - Export announcement-manager.js for ServerInfo type visibility
  - Add "./transport" export entry to package.json
  - Add conditional exports with types/default for proper TS support
  - Set sideEffects: false for tree-shaking

## 0.2.7

### Patch Changes

- refactor(nostr-server): optimize correlation store and client index

## 0.2.6

### Patch Changes

- refactor: update BaseNostrTransport to support string[] relayHandler option
  - Add comprehensive AGENTS.md with TypeScript and project guidelines
  - Replace RULES.md with new AGENTS.md documentation
  - Add CLAUDE.md reference file
  - Enhance tsconfig.json with stricter TypeScript compilation options

  BREAKING CHANGE: relayHandler option now accepts string[] in addition to RelayHandler

## 0.2.5

### Patch Changes

- 504ea75: fix(task-queue): make shutdown async and wait for running tasks

  The shutdown method now waits for running tasks to complete with a
  configurable timeout instead of immediately clearing them. This provides
  more graceful shutdown behavior and prevents dropping in-progress tasks.

- fix(nostr-server): prevent session eviction with active routes

  Add shouldEvictSession hook to SessionStore to check for active routes
  before evicting sessions. This prevents sessions from being removed
  while they have in-flight requests, which could cause data loss or
  errors. The CorrelationStore now provides hasActiveRoutesForClient
  to track active routes per client. Includes comprehensive tests for
  the new eviction protection logic.

  Updated dependencies:
  - @contextvm/mcp-sdk to 1.25.3
  - pino to 10.2.1
  - typescript-eslint to 8.53.1

## 0.2.4

### Patch Changes

- fix(relay): improve relay cleanup error handling and test coverage

## 0.2.3

### Patch Changes

- fix(relay): prevent memory leaks in relay pool cleanup

  Implement defensive cleanup to prevent memory leaks from incomplete RxJS
  subject completion in applesauce-relay library. Add safelyCloseRelay() and
  completeSubjectSafely() methods to properly close all relay subjects.
  - Increase ping frequency from 30s to 2min to reduce rebuild cycles
  - Configure keepAlive to prevent premature socket teardown
  - Add jitter to ping monitor to avoid thundering herd
  - Skip liveness checks when no active subscriptions exist
  - Add comprehensive tests for cleanup logic
  - Update .gitignore for development artifacts

  Addresses production memory leak analysis where Relay.close() only calls
  socket.unsubscribe() without completing internal BehaviorSubjects.

## 0.2.2

### Patch Changes

- fix: self referencing

## 0.2.1

### Patch Changes

- refactor(transport): fix import paths to use relative imports

## 0.2.0

### Minor Changes

- 0.2.0 release notes

  This release focuses on **modularity**, **robustness**, and **consistency** improvements across the transport and relay layers, drawing inspiration from production-grade patterns.

  ### Major Refactors
  - **refactor(transport): split NostrServerTransport into modular components**
    - Broken down into `announcement-manager`, `authorization-policy`, `correlation-store`, and `session-store`.
    - Improves maintainability and separation of concerns.
    - Adopts thin-facade patterns similar to the MCP TypeScript SDK.
  - **refactor(nostr-client-transport): add correlation store and stateless mode**
    - Added `ClientCorrelationStore` for request/response correlation with LRU cache.
    - Introduced `StatelessModeHandler` for stateless mode emulation.
    - Refactored `NostrClientTransport` to use new modules for better clarity.

  ### New Features & Improvements
  - **feat(relay): add liveness checks and auto-rebuild**
    - Implemented liveness monitoring in `ApplesauceRelayPool` to detect unresponsive relays.
    - Uses periodic pings with a dummy filter and triggers automatic rebuild on timeout.
    - Subscriptions are preserved and replayed after rebuild to maintain continuity.
    - Added configuration options for ping frequency and timeout.
  - **fix(relay): improve liveness check robustness**
    - Enhanced liveness check to handle edge cases (no relays or no connected relays).
    - Refactored ping mechanism to use RxJS observables for improved reliability.
  - **feat(transport): add timeout handling and graceful shutdown**
    - Added timeout wrapper utility to prevent hanging network operations.
    - Implemented graceful shutdown for task queue to prevent stale operations.
    - Fixed memory leaks in relay pool and announcement manager.
    - Improved error handling in LRU cache eviction callbacks.

  ### Bug Fixes
  - **fix(transport): optimize error handling and correlation store**
    - Changed `logAndRethrowError` to `protected` in base transport for inheritance.
    - Added `clientEventIds` map in `CorrelationStore` to track event IDs per client, enabling O(1) lookups.

  ### Maintenance
  - **build(deps): update dependencies**
    - Updated several dependencies to their latest versions.
    - Removed `pino-pretty` dependency as logging now outputs directly to stderr.

### Patch Changes

- 9a7128f: Fix package importing missing `@noble/hashes` dependency

## 0.1.48

### Patch Changes

- feat(deps): implement automated dependency checking

## 0.1.47

### Patch Changes

- build(deps): downgrade nostr-tools

## 0.1.46

### Patch Changes

- feat(relay): enhance publish method with indefinite retries and controlled logging

## 0.1.45

### Patch Changes

- feat(relay): enhance publish method with indefinite retries and controlled logging

## 0.1.44

### Patch Changes

- fix: reconnectTimer

## 0.1.43

### Patch Changes

- feat(relay): enhance publish method with indefinite retries and controlled logging

## 0.1.42

### Patch Changes

- feat: update dependencies and enhance relay pool functionality
  - Update @contextvm/mcp-sdk from 1.24.2 to 1.25.1
  - Update devDependencies: @eslint/js, @types/bun, eslint, typescript-eslint
  - Update dependencies: nostr-tools
  - Switch mock transport to use ApplesauceRelayPool
  - Add getRelayUrls method to RelayHandler interface
  - Improve relay reconnection with retries and resubscribe options
  - Update base transport logging to include relay URLs
  - Adapt server transport to new MCP SDK response types

## 0.1.41

### Patch Changes

- feat(transport): add optional client public key injection to MCP requests

## 0.1.40

### Patch Changes

- feat: implement robust relay reconnection for transports
  - Fix relay restart issue in ApplesauceRelayPool by increasing publishTimeout and leveraging Applesauce's built-in reconnection
  - Add comprehensive reconnection tests covering basic restarts, multiple restarts, and extended outages
  - Simplify logging and reduce verbosity while maintaining essential debugging
  - Ensure server transport can publish messages seamlessly after relay restarts

## 0.1.39

### Patch Changes

- refactor(async): improve reconnection handling, async architecture improvements
  - Add observability for relay connection state monitoring in ApplesauceRelayPool
  - Add test for server restart and continued request processing in NostrClientTransport
  - Update dependencies in package.json and bun.lock
  - Add TaskQueue utility for non-blocking event processing with configurable concurrency
  - Parallelize transport startup operations using Promise.all for reduced latency
  - Implement LRU cache for session and request management with fixed capacity
  - Optimize authorization lookup from O(N) to O(1) using Set
  - Update notification broadcasting to use TaskQueue for backpressure handling
  - Create reusable LruCache utility eliminating code duplication

## 0.1.38

### Patch Changes

- fix(logger): resolve browser build compatibility with Pino.js
  - Refactor logger to use Pino's built-in browser configuration
  - Add environment detection to isolate Node.js-specific code
  - Maintain file logging support in Node.js while enabling browser builds
  - Ensure consistent API across both environments without breaking changes

## 0.1.37

### Patch Changes

- fix(logger): detect enviroment

## 0.1.36

### Patch Changes

- fix(logger): lintin error, and handle pino pretty gracefully

## 0.1.35

### Patch Changes

- fix(logger): add fallback for missing pino-pretty
  - Gracefully handle missing pino-pretty dependency by implementing try-catch fallback to basic JSON logging

## 0.1.34

### Patch Changes

- refactor(logger): Improve logger configuration and instance-based logging
  - Refactor logger configuration to use singleton pattern for better performance
  - Add 'silent' log level option for complete log suppression
  - Change transport classes to use instance-specific loggers with configurable levels
  - Remove redundant environment variable handling functions
  - Simplify logger creation process and improve configuration management
  - Update all transport classes to pass module names and log levels to logger instances

## 0.1.33

### Patch Changes

- fix: pino logger in browser enviroments

## 0.1.32

### Patch Changes

- fix: pino logger in browser enviroments

## 0.1.31

### Patch Changes

- chore: bump version

## 0.1.30

### Patch Changes

- 2f8d260: fix(relay): update applesauce-relay to v4 and adapt API usage
  - Update applesauce-relay dependency from v3.1.0 to v4.0.0
  - Adapt RelayPool constructor to use new Relay API with publishTimeout
  - Add detailed logging for better debugging of relay operations
  - Add test case for handling offline relays in the pool

## 0.1.30-rc.2

### Patch Changes

- fix(transport): improve session management and error handling

## 0.1.30-rc.1

### Patch Changes

- Fix crash handling and improve error logging in Nostr transports:
  - Fix Pino buffered writes to prevent log loss during crashes
  - Add comprehensive error handlers to all async operations
  - Wrap major async flows in try-catch blocks with detailed logging
  - Add periodic cleanup of inactive client sessions to prevent memory leaks
  - Enhance error context logging with stack traces and relevant identifiers
  - Apply consistent error handling patterns across all transport layers

## 0.1.30-rc.0

### Patch Changes

- Release candidate for testing - next

## 0.1.29

### Patch Changes

- 08be76f: feat(transport): add stateless mode support for nostr client transport
- fc91d44: chore: bump versions
- 34058d4: fix(auth): handle unauthorized requests in public server

## 0.1.28

### Patch Changes

- refactor(nostr-server-transport): check if excluded capabilities have length to proceed with the validation
- f127712: chore: log new sessions just when they are created

## 0.1.27

### Patch Changes

- fix(nostr-server-transport): unauthorized errors due to not validating notifications

## 0.1.26

### Patch Changes

- feat(transport): add capability exclusion for whitelisting

  Add support for excluding specific capabilities from public key whitelisting
  requirements, allowing certain operations from disallowed public keys. This
  enhances security policy flexibility while maintaining backward compatibility.

  The implementation includes:
  - CapabilityExclusion interface and excludedCapabilities option
  - isCapabilityExcluded method for exclusion checks
  - Updated authorization logic
  - New test to verify exclusion behavior

## 0.1.25

### Patch Changes

- chore: bump applesauce-relay to latest

## 0.1.24

### Patch Changes

- fix(transport): enhance event validation and disconnect handling

## 0.1.23

### Patch Changes

- feat(transport): add announcement deletion capability and improve event filtering

## 0.1.22

### Patch Changes

- refactor(transport): improve initialization timeout handling

## 0.1.21

### Patch Changes

- refactor(transport): improve initialization process

## 0.1.20

### Patch Changes

- refactor(server-transport): improve logging with logger.info

## 0.1.19

### Patch Changes

- refactor(transport): replace bun import with internal utils

## 0.1.18

### Patch Changes

- refactor: add complete initialization lifecycle for announcements, rename mcpServerTransport to mcpClientTransport in gateway

## 0.1.17

### Patch Changes

- feat(relay): remove nostrify library integration and added ApplesauceRelayPool implementation

## 0.1.16

### Patch Changes

- feat(relay): add nostrify library integration and NostrifyRelayPool implementation

## 0.1.15

### Patch Changes

- chore: bump packages versions
- feat(private-key-signer) Allow undefined to generate new secret key

## 0.1.14

### Patch Changes

- feat(nostr): add about tag support and store initialization event in client transport, refactor tag generation

## 0.1.13

### Patch Changes

- fix: logger in browser env

## 0.1.12

### Patch Changes

- ee82a52: feat: improve relay reconnection handling with subscription persistence
- eecd6af: fix: handle malformed json content in nostr events gracefully
- dd8f444: feat: implement structured logging system with configurable levels
- c18f47c: refactor: nostr signer with nip44 encryption and remove direct secret key access
- 636b197: chore: bump deps
- d5fd1a8: feat: add message validation and relay reconnection with exponential backoff

## 0.1.11

### Patch Changes

- fix: server transport message format mirroring
