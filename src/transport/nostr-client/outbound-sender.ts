import {
  type JSONRPCMessage,
  isJSONRPCRequest,
} from '@contextvm/mcp-sdk/types.js';
import { CTXVM_MESSAGES_KIND, INITIALIZE_METHOD } from '../../core/index.js';
import { type Logger } from '../../core/utils/logger.js';
import {
  type ClientCorrelationStore,
  type OriginalRequestContext,
  type PendingRequest,
} from './correlation-store.js';
import { type ClientCapabilityNegotiator } from '../capability-negotiator.js';
import { sendOversizedClientRequest } from './oversized-client-sender.js';
import type { ResolveSafeOversizedChunkSizeParams } from '../base-nostr-transport.js';

/**
 * Per-send options for {@link ClientOutboundSender.sendRequest}.
 */
export interface OutboundSendOptions {
  /** Extra tags for a request event (for example a CEP-75 `authorization` tag). */
  extraTags?: string[][];
  /** Marks the request as already retried after a `-32044` error. */
  authRetried?: boolean;
  /** Routes the response to the transport instead of the MCP consumer. */
  internalResponseHandler?: (response: JSONRPCMessage) => void;
  /**
   * JSON-RPC id to restore on the response when the request is sent under a
   * different id (CEP-75 retries use a fresh id so their event id differs).
   */
  originalRequestId?: string | number;
}

export interface ClientOutboundSenderDeps {
  serverPubkey: string;
  correlationStore: ClientCorrelationStore;
  capabilityNegotiator: ClientCapabilityNegotiator;
  oversizedEnabled: boolean;
  oversizedThreshold: number;
  oversizedChunkSize: number;
  oversizedAcceptTimeoutMs: number;
  serverSupportsOversizedTransfer: () => boolean;
  createRecipientTags: (pubkey: string) => string[][];
  sendMcpMessage: (
    msg: JSONRPCMessage,
    pubkey: string,
    kind: number,
    tags?: string[][],
    isEncrypted?: boolean,
    onEventPublished?: (id: string) => void,
    wrapKind?: number,
  ) => Promise<string>;
  waitForAccept: (token: string, timeoutMs: number) => Promise<void>;
  getOriginalRequestContext: (
    msg: JSONRPCMessage,
  ) => OriginalRequestContext | undefined;
  resolvePendingOpenStream: (progressToken: string) => void;
  measurePublishedMcpMessageSize: (
    message: JSONRPCMessage,
    recipientPublicKey: string,
    kind: number,
    tags?: string[][],
    isEncrypted?: boolean,
    giftWrapKind?: number,
  ) => Promise<number>;
  resolveSafeOversizedChunkSize: (
    params: ResolveSafeOversizedChunkSizeParams,
  ) => Promise<number>;
  /** Keep the sent request on its pending entry so it can be retried (CEP-75). */
  retainOriginalMessages?: boolean;
  /** Current CEP-75 binding generation, recorded on each pending request. */
  getAuthGeneration?: () => number;
  /** Ensures a CEP-75 binding before starting a fragmented request. */
  ensureAuthorizationBeforeFragmented?: () => Promise<boolean>;
  logger: Logger;
}

/**
 * Encapsulates outbound client request routing, including CEP-22 oversized handling.
 */
export class ClientOutboundSender {
  constructor(private deps: ClientOutboundSenderDeps) {}

  /**
   * Sends an MCP message to the server, registering correlation when applicable.
   */
  public async sendRequest(
    message: JSONRPCMessage,
    options: OutboundSendOptions = {},
  ): Promise<string> {
    const isRequest = isJSONRPCRequest(message);
    const retryState = isRequest
      ? {
          originalMessage: this.deps.retainOriginalMessages
            ? message
            : undefined,
          authRetried: options.authRetried,
          authGeneration: this.deps.getAuthGeneration?.(),
          internalResponseHandler: options.internalResponseHandler,
        }
      : {};

    // Bind any pending CEP-41 open-stream placeholder to this request's progress
    // token SYNCHRONOUSLY, before the request is published. `callToolStream`
    // pushes the placeholder and reaches this method within the same synchronous
    // block, so binding here is deterministic and cannot be reordered relative
    // to other token-bearing `tools/call` requests (e.g. a plain `callTool` that
    // sets `onprogress`). See docs/ISSUE-open-stream-progress-token-conflict.md
    // (Part B).
    if (
      isRequest &&
      message.method === 'tools/call' &&
      message.params?._meta?.progressToken !== undefined
    ) {
      this.deps.resolvePendingOpenStream(
        String(message.params._meta.progressToken),
      );
    }

    // --- CEP-22 Oversized Transfer (proactive path) ---
    if (this.deps.oversizedEnabled && isRequest) {
      const progressToken = message.params?._meta?.progressToken;
      if (progressToken !== undefined) {
        const tags = this.deps.capabilityNegotiator.buildOutboundTags({
          baseTags: this.deps.createRecipientTags(this.deps.serverPubkey),
          includeDiscovery: isRequest,
        });

        const giftWrapKind =
          this.deps.capabilityNegotiator.chooseOutboundGiftWrapKind();

        const publishedEventSize =
          await this.deps.measurePublishedMcpMessageSize(
            message,
            this.deps.serverPubkey,
            CTXVM_MESSAGES_KIND,
            tags,
            undefined,
            giftWrapKind,
          );

        if (publishedEventSize > this.deps.oversizedThreshold) {
          if (
            this.deps.ensureAuthorizationBeforeFragmented &&
            !(await this.deps.ensureAuthorizationBeforeFragmented())
          ) {
            throw new Error(
              'CEP-75 authorization required before starting an oversized request',
            );
          }
          await this.sendOversizedRequest(
            message,
            String(progressToken),
            giftWrapKind,
            retryState,
            options.originalRequestId,
          );

          return 'oversized-transfer';
        }
      }
    }

    const tags = this.deps.capabilityNegotiator.buildOutboundTags({
      baseTags: this.deps.createRecipientTags(this.deps.serverPubkey),
      includeDiscovery: isRequest,
    });
    // CEP-75: authorization tags ride only on requests.
    if (isRequest && options.extraTags) {
      tags.push(...options.extraTags.map((tag) => [...tag]));
    }

    const giftWrapKind =
      this.deps.capabilityNegotiator.chooseOutboundGiftWrapKind();

    const eventId = await this.deps.sendMcpMessage(
      message,
      this.deps.serverPubkey,
      CTXVM_MESSAGES_KIND,
      tags,
      undefined,
      (eventId) => {
        const progressToken = isRequest
          ? message.params?._meta?.progressToken
          : undefined;
        const originalRequestContext = isRequest
          ? this.deps.getOriginalRequestContext(message)
          : undefined;
        this.deps.correlationStore.registerRequest(eventId, {
          originalRequestId: isRequest
            ? (options.originalRequestId ?? message.id)
            : null,
          isInitialize: isRequest && message.method === INITIALIZE_METHOD,
          progressToken:
            progressToken !== undefined ? String(progressToken) : undefined,
          originalRequestContext,
          ...retryState,
        });
      },
      giftWrapKind,
    );

    if (isRequest) {
      this.deps.capabilityNegotiator.markNegotiationTagsSent();
    }

    return eventId;
  }

  private async sendOversizedRequest(
    originalMessage: Extract<
      JSONRPCMessage,
      { id: string | number; method: string }
    >,
    progressToken: string,
    giftWrapKind: number,
    retryState: Partial<PendingRequest>,
    originalRequestIdOverride?: string | number,
  ): Promise<void> {
    const frameRecipientTags = this.deps.createRecipientTags(
      this.deps.serverPubkey,
    );
    const startFrameTags = this.deps.capabilityNegotiator.buildOutboundTags({
      baseTags: frameRecipientTags,
      includeDiscovery: true,
    });
    const chunkSizeBytes = await this.deps.resolveSafeOversizedChunkSize({
      desiredChunkSizeBytes: this.deps.oversizedChunkSize,
      maxPublishedEventBytes: this.deps.oversizedThreshold,
      recipientPublicKey: this.deps.serverPubkey,
      kind: CTXVM_MESSAGES_KIND,
      progressToken,
      progress: this.deps.serverSupportsOversizedTransfer() ? 2 : 3,
      tags: frameRecipientTags,
      giftWrapKind,
    });

    const serialized = JSON.stringify(originalMessage);
    const endFrameEventId = await sendOversizedClientRequest(
      serialized,
      progressToken,
      {
        chunkSizeBytes,
        acceptTimeoutMs: this.deps.oversizedAcceptTimeoutMs,
        serverPubkey: this.deps.serverPubkey,
        serverSupportsOversizedTransfer:
          this.deps.serverSupportsOversizedTransfer(),
        giftWrapKind,
        startFrameTags,
        continuationFrameTags: frameRecipientTags,
      },
      {
        sendMcpMessage: this.deps.sendMcpMessage,
        waitForAccept: this.deps.waitForAccept,
        logger: this.deps.logger,
      },
    );

    // Register the original request for correlating the final response.
    if (endFrameEventId) {
      this.deps.correlationStore.registerRequest(endFrameEventId, {
        originalRequestId: originalRequestIdOverride ?? originalMessage.id,
        isInitialize: originalMessage.method === INITIALIZE_METHOD,
        progressToken,
        originalRequestContext:
          this.deps.getOriginalRequestContext(originalMessage),
        ...retryState,
      });
    }

    this.deps.capabilityNegotiator.markNegotiationTagsSent();
  }
}
