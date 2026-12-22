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
} from '../../core/index.js';
import { withTimeout } from '../../core/utils/utils.js';
import { type EventDedupCache } from '../event-dedup-cache.js';

/** Dependencies for the server-side event decryption and verification pipeline. */
export interface ServerEventPipelineDeps {
  signer: NostrSigner;
  /** Tier 1 count-bounded LRU for pre-decrypt outer gift-wrap envelope IDs. */
  seenOuterEventIds: LruCache<true>;
  /** Tier 2 age-bounded dedup cache for verified inner and unencrypted events. */
  seenEventIds: EventDedupCache;
  encryptionMode: EncryptionMode;
  giftWrapMode: GiftWrapMode;
  getServerPubkey: () => Promise<string>;
  logger: Logger;
  onerror?: (error: Error) => void;
}

/** Result of successfully unwrapping an inbound Nostr event. */
export interface UnwrappedEvent {
  event: NostrEvent;
  isEncrypted: boolean;
  wrapKind?: number;
}

// Accept any matching recipient tag for compatibility with multi-recipient senders.
function isAddressedTo(event: NostrEvent, pubkey: string): boolean {
  return event.tags.some((tag) => tag[0] === 'p' && tag[1] === pubkey);
}

/** Handles gift-wrap decryption, signature verification, and dedup for the server transport. */
export class ServerEventPipeline {
  constructor(private deps: ServerEventPipelineDeps) {}

  /**
   * Decrypts and verifies an inbound event, returning the inner event or null if invalid/duplicate.
   */
  public async unwrap(event: NostrEvent): Promise<UnwrappedEvent | null> {
    try {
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

      if (!isAddressedTo(currentEvent, serverPubkey)) {
        this.deps.logger.debug('Skipping inner event not addressed to server', {
          outerEventId: event.id,
          innerEventId: currentEvent.id,
          innerPubkey: currentEvent.pubkey,
        });
        return null;
      }

      // Tier 2: age-bounded dedup keyed on the verified inner event's created_at.
      if (this.deps.seenEventIds.has(currentEvent.id)) {
        this.deps.logger.debug('Skipping duplicate decrypted inner event', {
          outerEventId: event.id,
          innerEventId: currentEvent.id,
        });
        return null;
      }
      this.deps.seenEventIds.add(currentEvent.id, currentEvent.created_at);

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

    // Each relay delivers its own copy of a request. Mark only after the
    // signature check so a bad-signature copy cannot suppress the real one.
    if (this.deps.seenEventIds.has(event.id)) {
      this.deps.logger.debug('Skipping duplicate unencrypted event', {
        eventId: event.id,
      });
      return null;
    }
    this.deps.seenEventIds.add(event.id, event.created_at);

    return { event, isEncrypted: false };
  }
}
