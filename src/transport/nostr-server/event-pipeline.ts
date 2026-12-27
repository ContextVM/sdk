import { type NostrEvent } from 'nostr-tools';
import { verifyEvent } from 'nostr-tools/pure';
import {
  type NostrSigner,
  EncryptionMode,
  GiftWrapMode,
} from '../../core/interfaces.js';
import { type LruCache } from '../../core/utils/lru-cache.js';
import { type Logger } from '../../core/utils/logger.js';
import {
  decryptMessage,
  DEFAULT_TIMEOUT_MS,
  EPHEMERAL_GIFT_WRAP_KIND,
  GIFT_WRAP_KIND,
  CTXVM_MESSAGES_KIND,
} from '../../core/index.js';
import { withTimeout } from '../../core/utils/utils.js';
import {
  type EventFreshness,
  isAddressedTo,
  isFreshEvent,
} from '../inbound-event-validation.js';

/** Dependencies for the server-side event decryption and verification pipeline. */
export interface ServerEventPipelineDeps {
  signer: NostrSigner;
  /** Tier 1 count-bounded LRU for pre-decrypt outer gift-wrap envelope IDs. */
  seenOuterEventIds: LruCache<true>;
  encryptionMode: EncryptionMode;
  giftWrapMode: GiftWrapMode;
  getServerPubkey: () => Promise<string>;
  getStartedAt: () => number;
  freshness: EventFreshness;
  logger: Logger;
  onerror?: (error: Error) => void;
}

/** Result of successfully unwrapping an inbound Nostr event. */
export interface UnwrappedEvent {
  event: NostrEvent;
  isEncrypted: boolean;
  wrapKind?: number;
}

/** Handles gift-wrap decryption, validation, and signature verification for the server transport. */
export class ServerEventPipeline {
  constructor(private deps: ServerEventPipelineDeps) {}

  /**
   * Decrypts and verifies an inbound event, returning the inner event or null if invalid.
   */
  public async unwrap(event: NostrEvent): Promise<UnwrappedEvent | null> {
    try {
      if (
        event.kind !== CTXVM_MESSAGES_KIND &&
        event.kind !== GIFT_WRAP_KIND &&
        event.kind !== EPHEMERAL_GIFT_WRAP_KIND
      ) {
        this.deps.logger.debug('Skipping unsupported outer event kind', {
          eventId: event.id,
          kind: event.kind,
        });
        return null;
      }

      const serverPubkey = await this.deps.getServerPubkey();
      if (
        event.kind === GIFT_WRAP_KIND ||
        event.kind === EPHEMERAL_GIFT_WRAP_KIND
      ) {
        if (!this.isGiftWrapKindAllowed(event.kind)) {
          this.deps.logger.debug(
            'Skipping gift wrap due to GiftWrapMode policy',
            {
              eventId: event.id,
              kind: event.kind,
            },
          );
          return null;
        }

        if (!isAddressedTo(event, serverPubkey)) {
          this.deps.logger.debug('Skipping gift wrap not addressed to server', {
            eventId: event.id,
            pubkey: event.pubkey,
          });
          return null;
        }

        // Tier 1: deduplicate gift-wrap envelopes before expensive decryption
        // (count-bounded because NIP-59 randomizes outer created_at).
        if (this.deps.seenOuterEventIds.has(event.id)) {
          this.deps.logger.debug('Skipping duplicate gift-wrapped event', {
            eventId: event.id,
          });
          return null;
        }
        this.deps.seenOuterEventIds.set(event.id, true);

        return await this.handleEncryptedEvent(event, serverPubkey);
      } else {
        return this.handleUnencryptedEvent(event, serverPubkey);
      }
    } catch (error) {
      this.deps.logger.error('Error in event pipeline unwrap', {
        error: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
        eventId: event.id,
        eventKind: event.kind,
      });
      this.deps.onerror?.(
        error instanceof Error ? error : new Error(String(error)),
      );
      return null;
    }
  }

  private isGiftWrapKindAllowed(kind: number): boolean {
    if (this.deps.giftWrapMode === GiftWrapMode.PERSISTENT) {
      return kind === GIFT_WRAP_KIND;
    }
    if (this.deps.giftWrapMode === GiftWrapMode.EPHEMERAL) {
      return kind === EPHEMERAL_GIFT_WRAP_KIND;
    }
    return true;
  }

  private async handleEncryptedEvent(
    event: NostrEvent,
    serverPubkey: string,
  ): Promise<UnwrappedEvent | null> {
    if (this.deps.encryptionMode === EncryptionMode.DISABLED) {
      this.deps.logger.error(
        `Received encrypted message from ${event.pubkey} but encryption is disabled. Ignoring.`,
      );
      return null;
    }
    try {
      const decryptedJson = await withTimeout(
        decryptMessage(event, this.deps.signer),
        DEFAULT_TIMEOUT_MS,
        'Decrypt message timed out',
      );
      const currentEvent = JSON.parse(decryptedJson) as NostrEvent;

      // Verify the inner event's cryptographic signature to prevent identity
      // forgery. Without this check an attacker can place any pubkey inside
      // the plaintext and bypass allowlists. (Fixes #64)
      if (!verifyEvent(currentEvent)) {
        this.deps.logger.error(
          'Rejecting decrypted inner event with invalid signature',
          {
            innerEventId: currentEvent.id,
            innerPubkey: currentEvent.pubkey,
            outerEventId: event.id,
          },
        );
        return null;
      }

      if (currentEvent.kind !== CTXVM_MESSAGES_KIND) {
        this.deps.logger.debug('Skipping inner event with unsupported kind', {
          outerEventId: event.id,
          innerEventId: currentEvent.id,
          kind: currentEvent.kind,
        });
        return null;
      }

      if (!isAddressedTo(currentEvent, serverPubkey)) {
        this.deps.logger.debug('Skipping inner event not addressed to server', {
          outerEventId: event.id,
          innerEventId: currentEvent.id,
          innerPubkey: currentEvent.pubkey,
        });
        return null;
      }

      if (!this.isFresh(currentEvent)) {
        this.deps.logger.warn(
          'Skipping stale or future-dated inner event',
          {
            outerEventId: event.id,
            innerEventId: currentEvent.id,
            createdAt: currentEvent.created_at,
          },
        );
        return null;
      }

      return { event: currentEvent, isEncrypted: true, wrapKind: event.kind };
    } catch (error) {
      this.deps.logger.error('Failed to handle encrypted Nostr event', {
        error: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
        eventId: event.id,
        pubkey: event.pubkey,
      });
      this.deps.onerror?.(
        error instanceof Error
          ? error
          : new Error('Failed to handle encrypted Nostr event'),
      );
      return null;
    }
  }

  private handleUnencryptedEvent(
    event: NostrEvent,
    serverPubkey: string,
  ): UnwrappedEvent | null {
    if (this.deps.encryptionMode === EncryptionMode.REQUIRED) {
      this.deps.logger.error(
        `Received unencrypted message from ${event.pubkey} but encryption is required. Ignoring.`,
      );
      return null;
    }
    if (!verifyEvent(event)) {
      this.deps.logger.error(
        'Rejecting unencrypted event with invalid signature',
        {
          eventId: event.id,
          pubkey: event.pubkey,
        },
      );
      return null;
    }

    if (!isAddressedTo(event, serverPubkey)) {
      this.deps.logger.debug('Skipping event not addressed to server', {
        eventId: event.id,
        pubkey: event.pubkey,
      });
      return null;
    }

    if (!this.isFresh(event)) {
      this.deps.logger.warn(
        'Skipping stale or future-dated unencrypted event',
        {
          eventId: event.id,
          createdAt: event.created_at,
        },
      );
      return null;
    }

    return { event, isEncrypted: false };
  }

  private isFresh(event: NostrEvent): boolean {
    return isFreshEvent(
      event,
      Math.floor(Date.now() / 1000),
      this.deps.getStartedAt(),
      this.deps.freshness,
    );
  }
}
