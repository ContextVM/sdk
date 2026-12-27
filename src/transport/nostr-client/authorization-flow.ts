import {
  type JSONRPCMessage,
  type JSONRPCRequest,
  isJSONRPCErrorResponse,
  isJSONRPCRequest,
} from '@contextvm/mcp-sdk/types.js';
import { getAuthorizationRequiredError } from '../../core/authorization/authorization-event.js';
import type { AuthorizationRequiredErrorData } from '../../core/authorization/constants.js';
import { DEFAULT_TIMEOUT_MS } from '../../core/constants.js';
import type { EncryptionMode } from '../../core/interfaces.js';
import type { Logger } from '../../core/utils/logger.js';
import {
  ClientAuthorizationManager,
  type ClientAuthorizationOptions,
} from './authorization-manager.js';
import type {
  ClientCorrelationStore,
  PendingRequest,
} from './correlation-store.js';
import type { OutboundSendOptions } from './outbound-sender.js';

/** Context delivered with a message the flow hands back to the consumer. */
export interface AuthorizationFlowMessageContext {
  eventId: string;
  correlatedEventId?: string;
}

/**
 * Dependencies for {@link ClientAuthorizationFlow}.
 */
export interface ClientAuthorizationFlowDeps {
  options: ClientAuthorizationOptions;
  serverPubkey: string;
  encryptionMode: EncryptionMode;
  correlationStore: ClientCorrelationStore;
  sendRequest: (
    message: JSONRPCMessage,
    options?: OutboundSendOptions,
  ) => Promise<string>;
  deliverMessage: (
    message: JSONRPCMessage,
    ctx: AuthorizationFlowMessageContext,
  ) => void;
  getTransportPubkey: () => Promise<string>;
  getServerName: () => string | undefined;
  getServerMaxLifetime: () => number | undefined;
  logger: Logger;
  /** Timeout for the presentation `ping`, in ms. @default DEFAULT_TIMEOUT_MS */
  presentTimeoutMs?: number;
}

/**
 * Client-side CEP-75 workflow: proactive authorization and renewal at send
 * time, `-32044` interception with a single retry, and presentation of the
 * signed authorization on an internal `ping` request.
 *
 * The authorization rides on a `ping` rather than on the rejected request, so
 * waiting requests never stall behind a slow tool call and oversized (CEP-22)
 * requests, whose frames cannot carry the tag, need no special case. Every
 * waiting request is then resent without the tag under the new binding.
 */
export class ClientAuthorizationFlow {
  public readonly manager: ClientAuthorizationManager;

  constructor(private readonly deps: ClientAuthorizationFlowDeps) {
    this.manager = new ClientAuthorizationManager({
      options: deps.options,
      serverPubkey: deps.serverPubkey,
      encryptionMode: deps.encryptionMode,
      getTransportPubkey: deps.getTransportPubkey,
      getServerName: deps.getServerName,
      getServerMaxLifetime: deps.getServerMaxLifetime,
      presentTag: (tag) => this.presentTag(tag),
      logger: deps.logger,
    });
  }

  /**
   * Send-time work: authorize before the first request in proactive mode,
   * and renew a binding near expiry in the background.
   */
  public async prepareOutbound(message: JSONRPCMessage): Promise<void> {
    if (!isJSONRPCRequest(message)) return;
    if (this.manager.isProactive && !this.manager.hasAuthorization()) {
      await this.manager.ensureAuthorized();
      return;
    }
    if (this.manager.shouldRenew()) {
      void this.manager.ensureAuthorized();
    }
  }

  /**
   * Ensures a binding exists before a fragmented (CEP-22) request starts, since
   * its frames cannot carry the authorization tag (CEP-75).
   */
  public async ensureAuthorizationBeforeFragmented(): Promise<boolean> {
    if (this.manager.hasAuthorization()) return true;
    return this.manager.ensureAuthorized();
  }

  /**
   * Intercepts a response before normal delivery.
   * @returns true when the flow took ownership of the response.
   */
  public interceptResponse(
    pending: PendingRequest | undefined,
    message: JSONRPCMessage,
    ctx: { eventId: string; correlatedEventId: string },
  ): boolean {
    if (pending?.internalResponseHandler) {
      this.deps.correlationStore.removePendingRequest(ctx.correlatedEventId);
      pending.internalResponseHandler(message);
      return true;
    }

    const authError = isJSONRPCErrorResponse(message)
      ? getAuthorizationRequiredError(message)
      : undefined;
    if (!authError || !pending?.originalMessage || pending.authRetried) {
      return false;
    }

    this.deps.correlationStore.removePendingRequest(ctx.correlatedEventId);
    // A request sent before the current binding existed was rejected for a
    // reason the binding already fixed: resend it without prompting again.
    const predatesBinding =
      this.manager.hasAuthorization() &&
      (pending.authGeneration ?? 0) < this.manager.generation;
    void this.retryAfterAuthorization(
      pending.originalMessage,
      message,
      authError,
      pending.originalRequestId,
      ctx,
      predatesBinding,
    );
    return true;
  }

  /**
   * Presents an `authorization` tag on an internal `ping` request. Any response
   * other than `-32044` confirms the binding (including a JSON-RPC error such as
   * `-32601`); only `-32044`, a send failure or a timeout fails it.
   */
  private presentTag(tag: string[]): Promise<boolean> {
    const ping: JSONRPCRequest = {
      jsonrpc: '2.0',
      id: `cep75-${crypto.randomUUID()}`,
      method: 'ping',
    };
    return new Promise<boolean>((resolve) => {
      let eventId: string | undefined;
      const timer = setTimeout(() => {
        if (eventId) this.deps.correlationStore.removePendingRequest(eventId);
        this.deps.logger.warn('Timed out presenting CEP-75 authorization');
        resolve(false);
      }, this.deps.presentTimeoutMs ?? DEFAULT_TIMEOUT_MS);

      this.deps
        .sendRequest(ping, {
          extraTags: [tag],
          internalResponseHandler: (response) => {
            clearTimeout(timer);
            resolve(
              !isJSONRPCErrorResponse(response) ||
                !getAuthorizationRequiredError(response),
            );
          },
        })
        .then((id) => {
          eventId = id;
        })
        .catch((error: unknown) => {
          clearTimeout(timer);
          this.deps.logger.warn('Failed to present CEP-75 authorization', {
            error: error instanceof Error ? error.message : String(error),
          });
          resolve(false);
        });
    });
  }

  /**
   * Runs (or joins) one authorization round, then resends the request once.
   * Delivers the original error when authorization does not succeed.
   */
  private async retryAfterAuthorization(
    request: JSONRPCRequest,
    errorResponse: JSONRPCMessage,
    errorData: AuthorizationRequiredErrorData,
    originalRequestId: string | number | null,
    ctx: AuthorizationFlowMessageContext,
    predatesBinding: boolean,
  ): Promise<void> {
    let resent = false;
    try {
      let authorized = predatesBinding;
      if (!authorized) {
        this.manager.markBindingLost();
        authorized = await this.manager.ensureAuthorized({
          maxLifetime: errorData.max_lifetime,
        });
      }
      if (authorized) {
        // A fresh JSON-RPC id gives the retry a new event id; an identical
        // event signed in the same second would be dropped as a replay.
        await this.deps.sendRequest(
          { ...request, id: `cep75-retry-${crypto.randomUUID()}` },
          {
            authRetried: true,
            originalRequestId: originalRequestId ?? request.id,
          },
        );
        resent = true;
      }
    } catch (error) {
      this.deps.logger.error('Failed to retry request after authorization', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    if (!resent) {
      if (originalRequestId !== null) {
        (errorResponse as { id: string | number }).id = originalRequestId;
      }
      this.deps.deliverMessage(errorResponse, ctx);
    }
  }
}
