import {
  type JSONRPCMessage,
  type JSONRPCNotification,
  type JSONRPCRequest,
  isJSONRPCRequest,
  isJSONRPCNotification,
} from '@contextvm/mcp-sdk/types.js';
import { type NostrEvent } from 'nostr-tools';
import { type Logger } from '../../core/utils/logger.js';
import {
  OpenStreamReceiver,
  OpenStreamWriter,
} from '../open-stream/index.js';
import { OversizedTransferReceiver } from '../oversized-transfer/index.js';
import { type CorrelationStore } from './correlation-store.js';
import { type ClientSession } from './session-store.js';
import { sendAcceptFrame } from './oversized-server-handler.js';
import {
  injectAuthPubkey,
  injectClientPubkey,
  injectRequestEventId,
  stripAuthPubkey,
} from '../../core/utils/utils.js';

/**
 * Dependencies for the Server InboundNotificationDispatcher.
 */
export interface InboundNotificationDispatcherDeps {
  openStreamReceiver: OpenStreamReceiver;
  oversizedReceiver: OversizedTransferReceiver;
  openStreamFactory: {
    getWriter: (eventId: string) => OpenStreamWriter | undefined;
    sendAccept: (clientPubkey: string, progressToken: string) => Promise<void>;
    isInputStream: (clientPubkey: string, progressToken: string) => boolean;
  };
  correlationStore: CorrelationStore;
  sendNotification: (
    clientPubkey: string,
    notification: JSONRPCMessage,
    correlatedEventId?: string,
    wrapKindHint?: number,
  ) => Promise<void>;
  handleIncomingRequest: (
    event: NostrEvent,
    eventId: string,
    request: JSONRPCRequest,
    clientPubkey: string,
    wrapKind?: number,
    authPubkey?: string,
  ) => void;
  handleIncomingNotification: (
    clientPubkey: string,
    notification: JSONRPCMessage,
  ) => void;
  authorizeReassembledMessage: (
    event: NostrEvent,
    isEncrypted: boolean,
    message: JSONRPCMessage,
    wrapKind?: number,
    authPubkey?: string,
  ) => Promise<boolean>;
  cleanupDroppedRequest: (message: JSONRPCMessage) => void;
  shouldInjectRequestEventId: boolean;
  injectClientPubkey: boolean;
  logger: Logger;
  onerror?: (error: Error) => void;
}

/**
 * Intercepts incoming transport-level notifications (CEP-22, CEP-41) for the server.
 */
export class InboundNotificationDispatcher {
  constructor(private deps: InboundNotificationDispatcherDeps) {}

  /**
   * Returns true if the notification was intercepted (CEP-22 or CEP-41).
   * Returns false if it should fall through to normal middleware dispatch.
   */
  public tryIntercept(
    inboundMessage: JSONRPCNotification,
    ctx: {
      event: NostrEvent;
      session: ClientSession;
      shouldSendAccept: boolean;
      isEncrypted: boolean;
      wrapKind?: number;
      /** CEP-75 identity of the frame's transport key, if any. */
      authPubkey?: string;
    },
    dispatch: (msg: JSONRPCMessage) => Promise<boolean>,
  ): boolean {
    const {
      event,
      session,
      shouldSendAccept,
      isEncrypted,
      wrapKind,
      authPubkey,
    } = ctx;

    if (
      inboundMessage.method === 'notifications/progress' &&
      OpenStreamReceiver.isOpenStreamFrame(inboundMessage)
    ) {
      const frame = inboundMessage.params?.cvm as
        | { frameType?: string; reason?: string }
        | undefined;

      // Client-started input streams own their keepalive and input lifecycle
      // through the receiver session; the request's reserved output writer
      // must not intercept their pings, pongs or aborts.
      const inputToken = String(inboundMessage.params?.progressToken ?? '');
      const inputOwned = this.deps.openStreamFactory.isInputStream(
        event.pubkey,
        inputToken,
      );

      if (frame?.frameType === 'abort') {
        const progressToken = String(
          inboundMessage.params?.progressToken ?? '',
        );
        const writer = inputOwned
          ? undefined
          : this.resolveWriter(progressToken, event.pubkey);

        if (writer) {
          void writer.abort(frame.reason).catch((err: unknown) => {
            this.deps.logger.error(
              'Open stream abort propagation failed (server)',
              {
                error: err instanceof Error ? err.message : String(err),
                pubkey: event.pubkey,
                progressToken,
              },
            );
            this.deps.onerror?.(
              err instanceof Error ? err : new Error(String(err)),
            );
          });

          return true;
        }

        // No output writer handled it (e.g. a client-started input stream):
        // fall through so the abort reaches the receiver session and the
        // tool's input iterator unblocks.
      }

      if (frame?.frameType === 'ping') {
        const progressToken = String(
          inboundMessage.params?.progressToken ?? '',
        );
        const nonce =
          'nonce' in frame && typeof frame.nonce === 'string'
            ? frame.nonce
            : '';
        const writer = inputOwned
          ? undefined
          : this.resolveWriter(progressToken, event.pubkey);

        if (writer) {
          void writer.pong(nonce).catch((err: unknown) => {
            this.deps.logger.error(
              'Open stream ping handling failed (server)',
              {
                error: err instanceof Error ? err.message : String(err),
                pubkey: event.pubkey,
                progressToken,
              },
            );
            this.deps.onerror?.(
              err instanceof Error ? err : new Error(String(err)),
            );
          });

          return true;
        }
      }

      if (frame?.frameType === 'pong') {
        // Peer acknowledging our sender-side keepalive probe. Feed it to the
        // writer so its idle/probe cycle resets; only intercept when a writer
        // exists (server->client stream). Client->server streams fall through
        // to the receiver below.
        const progressToken = String(
          inboundMessage.params?.progressToken ?? '',
        );
        const nonce =
          'nonce' in frame && typeof frame.nonce === 'string'
            ? frame.nonce
            : '';
        const writer = inputOwned
          ? undefined
          : this.resolveWriter(progressToken, event.pubkey);

        if (writer) {
          writer.ackProbe(nonce);
          return true;
        }
      }

      this.deps.openStreamReceiver
        .processFrame(inboundMessage, event.pubkey)
        .then(async () => {
          const frameType = frame?.frameType;

          if (frameType === 'start' && session.supportsOpenStream) {
            // Accept joins the token's shared per-sender sequence; the
            // frame's signer is the bootstrap peer even without a route.
            await this.deps.openStreamFactory.sendAccept(
              event.pubkey,
              String(inboundMessage.params?.progressToken ?? ''),
            );
          }
        })
        .catch((err: unknown) => {
          this.deps.logger.error('Open stream error (server)', {
            error: err instanceof Error ? err.message : String(err),
            pubkey: event.pubkey,
          });
          this.deps.onerror?.(
            err instanceof Error ? err : new Error(String(err)),
          );
        });
      return true;
    }

    if (
      inboundMessage.method === 'notifications/progress' &&
      OversizedTransferReceiver.isOversizedFrame(inboundMessage)
    ) {
      this.deps.oversizedReceiver
        .processFrame(inboundMessage)
        .then(async (synthetic) => {
          if (synthetic === null) {
            if (
              (inboundMessage.params?.cvm as { frameType?: string } | undefined)
                ?.frameType === 'start' &&
              shouldSendAccept
            ) {
              await sendAcceptFrame(
                {
                  clientPubkey: event.pubkey,
                  progressToken: String(
                    inboundMessage.params?.progressToken ?? '',
                  ),
                  // Mirror the oversized request's wrap kind onto the accept
                  // frame — no correlated route exists yet at start-frame time.
                  wrapKind,
                },
                {
                  sendNotification: this.deps.sendNotification,
                },
              ).catch((err: unknown) => {
                this.deps.logger.error('Failed to send oversized accept', {
                  error: err instanceof Error ? err.message : String(err),
                });
              });
            }
            return;
          }

          // The reassembled payload is client-controlled like any message.
          stripAuthPubkey(synthetic);

          const authorized = await this.deps.authorizeReassembledMessage(
            event,
            isEncrypted,
            synthetic,
            wrapKind,
            authPubkey,
          );
          if (!authorized) return;


          if (isJSONRPCRequest(synthetic)) {
            this.deps.handleIncomingRequest(
              event,
              event.id,
              synthetic,
              event.pubkey,
              wrapKind,
              authPubkey,
            );

            if (this.deps.shouldInjectRequestEventId) {
              injectRequestEventId(synthetic, event.id);
            }

            if (this.deps.injectClientPubkey) {
              injectClientPubkey(synthetic, event.pubkey);
            }
          } else if (isJSONRPCNotification(synthetic)) {
            this.deps.handleIncomingNotification(event.pubkey, synthetic);
          }

          if (authPubkey) {
            injectAuthPubkey(synthetic, authPubkey);
          }

          void dispatch(synthetic)
            .then((forwarded) => {
              if (!forwarded) {
                this.deps.cleanupDroppedRequest(synthetic);
              }
            })
            .catch((err: unknown) => {
              this.deps.logger.error(
                'Error dispatching reassembled oversized message',
                {
                  error: err instanceof Error ? err.message : String(err),
                  pubkey: event.pubkey,
                },
              );
              this.deps.onerror?.(
                err instanceof Error
                  ? err
                  : new Error('oversized dispatch failed'),
              );
            });
        })
        .catch((err: unknown) => {
          this.deps.logger.error('Oversized transfer error (server)', {
            error: err instanceof Error ? err.message : String(err),
          });
          this.deps.onerror?.(
            err instanceof Error ? err : new Error(String(err)),
          );
        });
      return true;
    }

    return false;
  }

  /** Resolves the server-side writer for an inbound control frame, if any. */
  private resolveWriter(
    progressToken: string,
    clientPubkey: string,
  ): OpenStreamWriter | undefined {
    const eventId = this.deps.correlationStore.getEventIdByProgressToken(
      progressToken,
      clientPubkey,
    );
    return eventId ? this.deps.openStreamFactory.getWriter(eventId) : undefined;
  }
}
