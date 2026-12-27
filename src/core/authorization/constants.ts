/**
 * CEP-75 transport key authorization event kind (a Nostr Web Token).
 */
export const TRANSPORT_AUTHORIZATION_KIND = 27519;

/**
 * CEP-75 JSON-RPC error code: the request needs an authorized transport key.
 */
export const AUTHORIZATION_REQUIRED_ERROR_CODE = -32044;

/** CEP-75 JSON-RPC error message paired with {@link AUTHORIZATION_REQUIRED_ERROR_CODE}. */
export const AUTHORIZATION_REQUIRED_ERROR_MESSAGE = 'Authorization Required';

/**
 * Longest authorization lifetime, in seconds, when a server advertises none.
 */
export const DEFAULT_AUTHORIZATION_MAX_LIFETIME_SECONDS = 86_400;

/**
 * How old an authorization event's `created_at` may be at presentation, in seconds.
 */
export const AUTHORIZATION_FRESHNESS_WINDOW_SECONDS = 600;

/**
 * How far in the future an authorization event's `created_at` may be, in seconds.
 */
export const AUTHORIZATION_CLOCK_SKEW_SECONDS = 60;

/**
 * Tags a CEP-75 authorization event may carry. `scope` is reserved for a
 * scopes extension this SDK does not implement, so it is rejected.
 */
export const AUTHORIZATION_EVENT_TAGS = ['typ', 'aud', 'cnf', 'exp'] as const;

/**
 * `reason` values carried in a `-32044` error's `data`.
 * - `missing`: the transport key has no valid binding.
 * - `invalid`: the presented authorization event failed verification.
 */
export type AuthorizationRequiredReason = 'missing' | 'invalid';

/**
 * Whether a server requires authorization (`required`) or accepts it (`optional`).
 */
export type AuthorizationSupport = 'required' | 'optional';

/**
 * `data` of a CEP-75 `-32044 Authorization Required` error.
 */
export interface AuthorizationRequiredErrorData {
  reason: AuthorizationRequiredReason | (string & {});
  max_lifetime?: number;
}
