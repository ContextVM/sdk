import {
  AUTHORIZATION_FRESHNESS_WINDOW_SECONDS,
  DEFAULT_AUTHORIZATION_MAX_LIFETIME_SECONDS,
} from '../../core/authorization/constants.js';
import {
  buildAuthorizationTemplate,
  checkSignedAuthorization,
  createAuthorizationTag,
} from '../../core/authorization/authorization-event.js';
import { nip19 } from 'nostr-tools';
import { EncryptionMode, type NostrSigner } from '../../core/interfaces.js';
import type { Logger } from '../../core/utils/logger.js';

/** Default lifetime the client requests, in seconds, before the server cap. */
export const DEFAULT_CLIENT_AUTHORIZATION_LIFETIME_SECONDS = 3600;

/** Fraction of a binding's lifetime after which the client renews it. */
const RENEWAL_THRESHOLD = 0.8;

/** Pause after a signer failure that was not a refusal, in seconds. */
export const SIGNER_FAILURE_COOLDOWN_SECONDS = 30;

const DECLINE_PATTERN = /reject|denied|deny|declin|cancel|refus|not allowed/i;

/**
 * Default refusal check: NIP-07 extensions and NIP-46 signers report a user
 * refusal with an error mentioning rejection, denial or cancellation.
 */
function defaultIsDeclineError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return DECLINE_PATTERN.test(message);
}

/**
 * Context passed to {@link ClientAuthorizationOptions.describe}.
 */
export interface AuthorizationDescriptionContext {
  serverPubkey: string;
  /** Server display name learned from discovery tags, if any. */
  serverName?: string;
  /** Expiry in Unix seconds. */
  exp: number;
}

/**
 * CEP-75 transport key authorization options for `NostrClientTransport`.
 */
export interface ClientAuthorizationOptions {
  /**
   * The user's identity signer (NIP-07, NIP-46 or a napplet shell). It signs
   * only kind 27519 authorization events; the transport key signs traffic.
   */
  signer: NostrSigner;
  /** Expected identity pubkey. Defaults to `signer.getPublicKey()`. */
  identityPubkey?: string;
  /** Requested lifetime in seconds, capped by the server maximum. @default 3600 */
  lifetimeSeconds?: number;
  /** Authorize before the first request instead of waiting for `-32044`. @default false */
  proactive?: boolean;
  /** Builds the human-readable `content` shown by the user's signer. */
  describe?: (ctx: AuthorizationDescriptionContext) => string;
  /**
   * Whether a `signEvent` error means the user refused. A refusal stops all
   * prompts until `authorize()` is called; other failures (timeouts, a remote
   * signer blip) only pause prompts for 30 seconds.
   * @default matches messages mentioning rejection, denial or cancellation
   */
  isDeclineError?: (error: unknown) => boolean;
  /**
   * Allow sending the authorization tag unencrypted, which publishes the link
   * between identity and transport key. Only set this with user consent.
   * @default false
   */
  allowPlaintext?: boolean;
}

/**
 * Dependencies for {@link ClientAuthorizationManager}.
 */
export interface ClientAuthorizationManagerDeps {
  options: ClientAuthorizationOptions;
  serverPubkey: string;
  encryptionMode: EncryptionMode;
  getTransportPubkey: () => Promise<string>;
  getServerName: () => string | undefined;
  getServerMaxLifetime: () => number | undefined;
  /**
   * Presents an `authorization` tag to the server on an ordinary request and
   * resolves true once any non-`-32044` response confirms the binding.
   */
  presentTag: (tag: string[]) => Promise<boolean>;
  logger: Logger;
  /** Clock in Unix seconds; injectable for tests. */
  now?: () => number;
}

/**
 * Obtains CEP-75 authorizations from the user's signer and presents them.
 *
 * Concurrent requests share one authorization round, so the user sees one
 * signer prompt. After the user declines, no further prompts happen until
 * {@link reset} is called.
 */
export class ClientAuthorizationManager {
  private round?: Promise<boolean>;
  private binding?: { createdAt: number; exp: number };
  private declined = false;
  private failedUntil = 0;
  private identityPubkey?: string;
  private bindingGeneration = 0;
  private lastRequestedCreatedAt?: number;
  private readonly now: () => number;

  constructor(private readonly deps: ClientAuthorizationManagerDeps) {
    this.identityPubkey = deps.options.identityPubkey;
    this.now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  }

  /** Whether the client should authorize before its first request. */
  public get isProactive(): boolean {
    return this.deps.options.proactive ?? false;
  }

  /**
   * Counter bumped each time the server accepts an authorization. A request
   * sent under an older generation predates the current binding.
   */
  public get generation(): number {
    return this.bindingGeneration;
  }

  /** Whether the server has accepted an authorization that has not expired. */
  public hasAuthorization(): boolean {
    return this.binding !== undefined && this.binding.exp > this.now();
  }

  /** Whether the current binding is old enough to renew. */
  public shouldRenew(): boolean {
    if (!this.binding || this.round || this.isPaused()) return false;
    const { createdAt, exp } = this.binding;
    const now = this.now();
    return (
      now < exp && now >= createdAt + (exp - createdAt) * RENEWAL_THRESHOLD
    );
  }

  /** Forgets the binding and any earlier decline, allowing new prompts. */
  public reset(): void {
    this.binding = undefined;
    this.declined = false;
    this.failedUntil = 0;
  }

  /** Records that the server no longer accepts the binding (it sent `-32044`). */
  public markBindingLost(): void {
    this.binding = undefined;
  }

  /**
   * Runs (or joins) an authorization round: asks the user's signer, checks the
   * result, and presents it. Resolves true when the server accepted it.
   * @param hint `max_lifetime` from a `-32044` error, if any.
   */
  public ensureAuthorized(hint?: { maxLifetime?: number }): Promise<boolean> {
    if (this.round) return this.round;
    if (this.isPaused()) return Promise.resolve(false);
    this.round = this.runRound(hint).finally(() => {
      this.round = undefined;
    });
    return this.round;
  }

  private async runRound(hint?: { maxLifetime?: number }): Promise<boolean> {
    const { options, logger } = this.deps;
    if (
      this.deps.encryptionMode === EncryptionMode.DISABLED &&
      !options.allowPlaintext
    ) {
      logger.warn(
        'Not sending CEP-75 authorization: encryption is disabled and allowPlaintext is not set',
      );
      return false;
    }

    try {
      this.identityPubkey ??= await options.signer.getPublicKey();
    } catch (error) {
      logger.warn('Identity signer did not provide a pubkey', {
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }

    const transportPubkey = await this.deps.getTransportPubkey();
    const maxLifetime =
      hint?.maxLifetime ??
      this.deps.getServerMaxLifetime() ??
      DEFAULT_AUTHORIZATION_MAX_LIFETIME_SECONDS;
    const lifetime = Math.min(
      options.lifetimeSeconds ?? DEFAULT_CLIENT_AUTHORIZATION_LIFETIME_SECONDS,
      maxLifetime,
    );
    // Strictly increasing `created_at` so a re-authorization in the same second
    // never produces an identical Nostr event id (which would be on a server's
    // ended-event list, or dropped as a duplicate).
    const createdAt = Math.max(
      this.now(),
      (this.lastRequestedCreatedAt ?? 0) + 1,
    );
    this.lastRequestedCreatedAt = createdAt;
    const exp = createdAt + lifetime;
    const describe = options.describe ?? defaultDescription;
    const template = buildAuthorizationTemplate({
      serverPubkey: this.deps.serverPubkey,
      transportPubkey,
      lifetimeSeconds: lifetime,
      now: createdAt,
      content: describe({
        serverPubkey: this.deps.serverPubkey,
        serverName: this.deps.getServerName(),
        exp,
      }),
    });

    let signed;
    try {
      signed = await options.signer.signEvent(template);
    } catch (error) {
      const isDecline = (options.isDeclineError ?? defaultIsDeclineError)(
        error,
      );
      if (isDecline) {
        // A refusal must not be retried without further user action.
        this.declined = true;
      } else {
        this.failedUntil = this.now() + SIGNER_FAILURE_COOLDOWN_SECONDS;
      }
      logger.info(
        isDecline
          ? 'User declined CEP-75 authorization'
          : 'Identity signer failed; pausing CEP-75 authorization',
        { error: error instanceof Error ? error.message : String(error) },
      );
      return false;
    }

    if (!checkSignedAuthorization(signed, template, this.identityPubkey)) {
      logger.warn('Discarded authorization event that does not match request');
      return false;
    }
    if (this.now() - createdAt > AUTHORIZATION_FRESHNESS_WINDOW_SECONDS) {
      this.failedUntil = this.now() + SIGNER_FAILURE_COOLDOWN_SECONDS;
      logger.warn('Authorization took too long to approve; not presenting it');
      return false;
    }

    const accepted = await this.deps.presentTag(createAuthorizationTag(signed));
    if (accepted) {
      this.binding = { createdAt, exp };
      this.bindingGeneration += 1;
    } else {
      // A failed or timed-out presentation must not trigger an immediate second
      // prompt on the next `-32044` (for example after proactive auth).
      this.failedUntil = this.now() + SIGNER_FAILURE_COOLDOWN_SECONDS;
    }
    return accepted;
  }

  private isPaused(): boolean {
    return this.declined || this.now() < this.failedUntil;
  }
}

function defaultDescription(ctx: AuthorizationDescriptionContext): string {
  // The name comes from the server, so always show the key it is bound to.
  const npub = nip19.npubEncode(ctx.serverPubkey);
  const fingerprint = `${npub.slice(0, 12)}…${npub.slice(-6)}`;
  const server = ctx.serverName
    ? `"${ctx.serverName}" (${fingerprint})`
    : `server ${fingerprint}`;
  const until = new Date(ctx.exp * 1000)
    .toISOString()
    .replace('T', ' ')
    .slice(0, 16);
  return `Allow this app to use ${server} as you until ${until} UTC`;
}
