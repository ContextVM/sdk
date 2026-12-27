import type { JSONRPCErrorResponse } from '@contextvm/mcp-sdk/types.js';
import type { EventTemplate, NostrEvent } from 'nostr-tools';
import { verifyEvent } from 'nostr-tools/pure';
import { NOSTR_TAGS } from '../constants.js';
import {
  AUTHORIZATION_CLOCK_SKEW_SECONDS,
  AUTHORIZATION_EVENT_TAGS,
  AUTHORIZATION_FRESHNESS_WINDOW_SECONDS,
  AUTHORIZATION_REQUIRED_ERROR_CODE,
  AUTHORIZATION_REQUIRED_ERROR_MESSAGE,
  TRANSPORT_AUTHORIZATION_KIND,
  type AuthorizationRequiredErrorData,
  type AuthorizationRequiredReason,
} from './constants.js';

/**
 * Parameters for building an unsigned CEP-75 authorization event.
 */
export interface AuthorizationTemplateParams {
  /** Hex pubkey of the server the transport key may use (`aud`). */
  serverPubkey: string;
  /** Hex pubkey of the transport key being authorized (`cnf`). */
  transportPubkey: string;
  /** Requested lifetime in seconds; `exp` is `created_at` plus this. */
  lifetimeSeconds: number;
  /** Human-readable description shown to the user by their signer. */
  content?: string;
  /** Issuance time in Unix seconds. Defaults to now. */
  now?: number;
}

/**
 * Builds an unsigned CEP-75 authorization event (kind 27519) for the user's signer.
 */
export function buildAuthorizationTemplate(
  params: AuthorizationTemplateParams,
): EventTemplate {
  const createdAt = params.now ?? Math.floor(Date.now() / 1000);
  const lifetime = Math.max(1, Math.floor(params.lifetimeSeconds));
  return {
    kind: TRANSPORT_AUTHORIZATION_KIND,
    created_at: createdAt,
    content: params.content ?? '',
    tags: [
      ['typ', 'cep-75'],
      ['aud', params.serverPubkey],
      ['cnf', params.transportPubkey],
      ['exp', String(createdAt + lifetime)],
    ],
  };
}

/**
 * Options for verifying a presented authorization event on the server.
 */
export interface VerifyAuthorizationOptions {
  /** The verifying server's own pubkey; must equal `aud`. */
  serverPubkey: string;
  /** Pubkey of the kind 25910 event carrying the tag; must equal `cnf`. */
  transportPubkey: string;
  /** Longest accepted lifetime (`exp - created_at`) in seconds. */
  maxLifetimeSeconds: number;
  /** Current time in Unix seconds. Defaults to now. */
  now?: number;
  /** Freshness window in seconds. Defaults to {@link AUTHORIZATION_FRESHNESS_WINDOW_SECONDS}. */
  freshnessWindowSeconds?: number;
}

/**
 * Result of verifying an authorization event.
 */
export type AuthorizationVerificationResult =
  | {
      ok: true;
      identity: string;
      exp: number;
      eventId: string;
      createdAt: number;
    }
  | { ok: false; error: string };

function isNostrEventShape(value: unknown): value is NostrEvent {
  if (typeof value !== 'object' || value === null) return false;
  const event = value as Record<string, unknown>;
  return (
    typeof event.id === 'string' &&
    typeof event.pubkey === 'string' &&
    typeof event.sig === 'string' &&
    typeof event.kind === 'number' &&
    typeof event.created_at === 'number' &&
    typeof event.content === 'string' &&
    Array.isArray(event.tags) &&
    event.tags.every(
      (tag) =>
        Array.isArray(tag) && tag.every((part) => typeof part === 'string'),
    )
  );
}

function singleTagValue(
  event: NostrEvent,
  name: string,
): string | undefined | null {
  const matches = event.tags.filter((tag) => tag[0] === name);
  if (matches.length !== 1) return null;
  return matches[0]?.[1];
}

function parseExp(value: string | undefined): number | undefined {
  if (value === undefined || !/^\d+$/.test(value)) return undefined;
  const exp = Number(value);
  return Number.isSafeInteger(exp) ? exp : undefined;
}

/**
 * Verifies a presented CEP-75 authorization event (checks 1-5 of Server Verification).
 * The ended-bindings check (6) belongs to the binding store.
 */
export function verifyAuthorizationEvent(
  event: unknown,
  options: VerifyAuthorizationOptions,
): AuthorizationVerificationResult {
  if (!isNostrEventShape(event)) {
    return { ok: false, error: 'malformed event' };
  }
  if (event.kind !== TRANSPORT_AUTHORIZATION_KIND) {
    return { ok: false, error: `unexpected kind ${event.kind}` };
  }
  if (singleTagValue(event, 'typ') !== 'cep-75') {
    return { ok: false, error: 'missing or invalid typ' };
  }

  // Reject unknown tags (including `scope`) so a restriction this server does
  // not understand never becomes an unrestricted binding.
  const allowed = new Set<string>(AUTHORIZATION_EVENT_TAGS);
  const unknownTag = event.tags.find((tag) => !allowed.has(tag[0] ?? ''));
  if (unknownTag) {
    return { ok: false, error: `unsupported tag ${unknownTag[0]}` };
  }

  const aud = singleTagValue(event, 'aud');
  if (aud !== options.serverPubkey) {
    return { ok: false, error: 'aud does not name this server' };
  }
  const cnf = singleTagValue(event, 'cnf');
  if (cnf !== options.transportPubkey) {
    return { ok: false, error: 'cnf does not match the transport key' };
  }
  const expValue = singleTagValue(event, 'exp');
  const exp = parseExp(expValue ?? undefined);
  if (exp === undefined) {
    return { ok: false, error: 'missing or malformed exp' };
  }

  const now = options.now ?? Math.floor(Date.now() / 1000);
  const freshness =
    options.freshnessWindowSeconds ?? AUTHORIZATION_FRESHNESS_WINDOW_SECONDS;
  if (exp <= event.created_at || exp <= now) {
    return { ok: false, error: 'authorization expired' };
  }
  if (exp - event.created_at > options.maxLifetimeSeconds) {
    return { ok: false, error: 'lifetime exceeds server maximum' };
  }
  if (event.created_at < now - freshness) {
    return { ok: false, error: 'authorization is stale' };
  }
  if (event.created_at > now + AUTHORIZATION_CLOCK_SKEW_SECONDS) {
    return { ok: false, error: 'created_at is in the future' };
  }

  // Signature last: it is the most expensive check.
  let validSignature = false;
  try {
    validSignature = verifyEvent(event);
  } catch {
    validSignature = false;
  }
  if (!validSignature) {
    return { ok: false, error: 'invalid id or signature' };
  }

  return {
    ok: true,
    identity: event.pubkey,
    exp,
    eventId: event.id,
    createdAt: event.created_at,
  };
}

/**
 * Result of reading the `authorization` tag from a kind 25910 event.
 * - `absent`: no tag.
 * - `present`: exactly one tag; `event` is its parsed JSON (unverified).
 * - `invalid`: more than one tag, or a value that is not JSON.
 */
export type AuthorizationTagParseResult =
  | { kind: 'absent' }
  | { kind: 'present'; event: unknown }
  | { kind: 'invalid'; error: string };

/**
 * Reads the CEP-75 `authorization` tag from a set of event tags.
 */
export function parseAuthorizationTag(
  tags: readonly (readonly string[])[],
): AuthorizationTagParseResult {
  const matches = tags.filter((tag) => tag[0] === NOSTR_TAGS.AUTHORIZATION);
  if (matches.length === 0) return { kind: 'absent' };
  if (matches.length > 1) {
    return { kind: 'invalid', error: 'more than one authorization tag' };
  }
  const value = matches[0]?.[1];
  if (typeof value !== 'string') {
    return { kind: 'invalid', error: 'authorization tag has no value' };
  }
  try {
    return { kind: 'present', event: JSON.parse(value) as unknown };
  } catch {
    return { kind: 'invalid', error: 'authorization tag is not JSON' };
  }
}

/**
 * Creates the `authorization` tag carrying a signed authorization event.
 */
export function createAuthorizationTag(event: NostrEvent): string[] {
  return [NOSTR_TAGS.AUTHORIZATION, JSON.stringify(event)];
}

/**
 * Checks that a signer returned the event the client requested (client step 4):
 * signed by the expected identity, with `typ` `cep-75` and unchanged `aud`,
 * `cnf` and `exp`.
 */
export function checkSignedAuthorization(
  signed: NostrEvent,
  template: EventTemplate,
  expectedIdentity?: string,
): boolean {
  if (signed.kind !== TRANSPORT_AUTHORIZATION_KIND) return false;
  if (expectedIdentity !== undefined && signed.pubkey !== expectedIdentity) {
    return false;
  }
  for (const name of AUTHORIZATION_EVENT_TAGS) {
    const requested = template.tags.find((tag) => tag[0] === name)?.[1];
    if (singleTagValue(signed, name) !== requested) return false;
  }
  if (signed.tags.length !== template.tags.length) return false;
  try {
    return verifyEvent(signed);
  } catch {
    return false;
  }
}

/**
 * Builds a CEP-75 `-32044 Authorization Required` JSON-RPC error response.
 */
export function createAuthorizationRequiredError(
  id: string | number,
  reason: AuthorizationRequiredReason,
  maxLifetimeSeconds?: number,
): JSONRPCErrorResponse {
  const data: AuthorizationRequiredErrorData = { reason };
  if (maxLifetimeSeconds !== undefined) {
    data.max_lifetime = maxLifetimeSeconds;
  }
  return {
    jsonrpc: '2.0',
    id,
    error: {
      code: AUTHORIZATION_REQUIRED_ERROR_CODE,
      message: AUTHORIZATION_REQUIRED_ERROR_MESSAGE,
      data,
    },
  };
}

/**
 * Returns the `-32044` error data when `message` is a CEP-75 authorization error.
 */
export function getAuthorizationRequiredError(
  message: unknown,
): AuthorizationRequiredErrorData | undefined {
  if (typeof message !== 'object' || message === null) return undefined;
  const error = (message as { error?: unknown }).error;
  if (typeof error !== 'object' || error === null) return undefined;
  const { code, data } = error as { code?: unknown; data?: unknown };
  if (code !== AUTHORIZATION_REQUIRED_ERROR_CODE) return undefined;
  const raw = (typeof data === 'object' && data !== null ? data : {}) as {
    reason?: unknown;
    max_lifetime?: unknown;
  };
  // Unknown or missing reasons are treated as `missing`.
  const reason = typeof raw.reason === 'string' ? raw.reason : 'missing';
  const maxLifetime =
    typeof raw.max_lifetime === 'number' && raw.max_lifetime > 0
      ? raw.max_lifetime
      : undefined;
  return maxLifetime === undefined
    ? { reason }
    : { reason, max_lifetime: maxLifetime };
}
