---
'@contextvm/sdk': minor
---

Implement CEP-75 transport key authorization (reference implementation for ContextVM/contextvm-docs#61).

A client's transport key can now act for the user's identity key with one server. The user's signer signs a short-lived kind `27519` authorization event (`aud` = server, `cnf` = transport key, `exp`). The client presents it once, and later messages need no user signature.

- **Server:** the new `authorization` option on `NostrServerTransport` (`mode: 'required' | 'optional'`) verifies `authorization` tags, binds transport keys to identities until `exp`, and injects `params._meta.authPubkey`. It also passes `authPubkey` to inbound middleware and `onmessageWithContext`. In `required` mode, requests from keys with no identity get `-32044 Authorization Required`, which carries the discovery baseline. Pubkey allowlists now see the effective identity, and the check runs before CEP-8 payment middleware. Bindings are LRU-bounded (`maxBindings`). `-32044` replies are rate-limited per key and overall. `endAuthorizationBinding()` and `endAuthorizationForIdentity()` end bindings early, and no previously presented event can restore them. `support_authorization` and `authorization_max_lifetime` are advertised in announcements and on first messages.
- **Client:** the new `authorization` option on `NostrClientTransport` takes the user's identity `signer`. On `-32044` the transport asks the signer once, presents the event on an internal `ping`, then retries the original request once. Concurrent rejections share one prompt. A user refusal stops prompting until `authorize()` is called, and other signer failures pause prompts for 30 seconds. Bindings are renewed at 80% of their lifetime. With `proactive: true` the client authorizes before its first request. The tag is never sent unencrypted unless `allowPlaintext` is set.
- **All servers:** a client-supplied `authPubkey` is always stripped from inbound `_meta`, even when authorization is not configured.

The shared helpers (`buildAuthorizationTemplate`, `verifyAuthorizationEvent`, `createAuthorizationRequiredError` and others) are exported from `@contextvm/sdk/core`.
