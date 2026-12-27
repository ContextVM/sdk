import { type NostrEvent } from 'nostr-tools';
import { verifyEvent } from 'nostr-tools/pure';
import { type NostrSigner, GiftWrapMode } from '../../core/interfaces.js';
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
import { type EventDedupCache } from '../event-dedup-cache.js';
import {
  type EventFreshness,
  isAddressedTo,
  isFreshEvent,
} from '../inbound-event-validation.js';

/** Dependencies for the client-side event decryption and verification pipeline. */
export interface ClientEventPipelineDeps {
  signer: NostrSigner;
  /** Tier 1 count-bounded LRU for pre-decrypt outer gift-wrap envelope IDs. */
  seenOuterEventIds: LruCache<true>;
  /** Tier 2 age-bounded dedup cache for verified inner and unencrypted events. */
  seenEventIds: EventDedupCache;
  serverPubkey: string;
  getClientPubkey: () => Promise<string>;
  getStartedAt: () => number;
  freshness: EventFreshness;
  giftWrapMode: GiftWrapMode;
  logger: Logger;
  onerror?: (error: Error) => void;
}

/** Result of successfully unwrapping an inbound Nostr event on the client. */
export interface UnwrappedClientEvent {
  event: NostrEvent;
}

/** Handles gift-wrap decryption, validation, and sender/recipient gating for the client transport. */
export class ClientEventPipeline {
  constructor(private deps: ClientEventPipelineDeps) {}

  /**
   * Decrypts and verifies an inbound event, checking against the expected server pubkey.
   * Returns the inner event or null if invalid/duplicate.
   *
   * Deduplication is keyed on the outer event id (the gift-wrap envelope for
   * encrypted events, the bare event for unencrypted events) and applied before
   * any expensive decryption. Decrypted inner events are additionally
   * deduplicated by their own id as defense-in-depth against the same inner
   * request arriving in distinct envelopes. This mirrors the server pipeline.
   */
  public async unwrap(event: NostrEvent): Promise<UnwrappedClientEvent | null> {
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

      const clientPubkey = await this.deps.getClientPubkey();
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

        if (!isAddressedTo(event, clientPubkey)) {
          this.deps.logger.debug('Skipping gift wrap not addressed to client', {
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

        return await this.handleEncryptedEvent(event, clientPubkey);
      }
      return this.handleUnencryptedEvent(event, clientPubkey);
    } catch (error) {
      this.deps.logger.error('Error in event pipeline unwrap (client)', {
        error: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
        eventId: event.id,
        pubkey: event.pubkey,
        kind: event.kind,
      });
      this.deps.onerror?.(
        error instanceof Error
          ? error
          : new Error('Failed to handle incoming Nostr event'),
      );
      return null;
    }
  }

  private async handleEncryptedEvent(
    event: NostrEvent,
    clientPubkey: string,
  ): Promise<UnwrappedClientEvent | null> {
    try {
      const decryptedContent = await withTimeout(
        decryptMessage(event, this.deps.signer),
        DEFAULT_TIMEOUT_MS,
        'Decrypt message timed out',
      );
      const nostrEvent = JSON.parse(decryptedContent) as NostrEvent;

      // Verify the inner event's cryptographic signature to prevent
      // identity forgery. Without this check an attacker can place the
      // server's pubkey inside the plaintext and spoof responses. (Fixes #64)
      if (!verifyEvent(nostrEvent)) {
        this.deps.logger.error(
          'Rejecting decrypted inner event with invalid signature',
          {
            innerEventId: nostrEvent.id,
            innerPubkey: nostrEvent.pubkey,
            outerEventId: event.id,
          },
        );
        return null;
      }

      if (!this.isFromExpectedServer(nostrEvent)) return null;

      if (nostrEvent.kind !== CTXVM_MESSAGES_KIND) {
        this.deps.logger.debug('Skipping inner event with unsupported kind', {
          outerEventId: event.id,
          innerEventId: nostrEvent.id,
          kind: nostrEvent.kind,
        });
        return null;
      }

      if (!isAddressedTo(nostrEvent, clientPubkey)) {
        this.deps.logger.debug('Skipping inner event not addressed to client', {
          outerEventId: event.id,
          innerEventId: nostrEvent.id,
          innerPubkey: nostrEvent.pubkey,
        });
        return null;
      }

      if (!this.isFresh(nostrEvent)) {
        this.deps.logger.warn(
          'Skipping stale or future-dated inner event',
          {
            outerEventId: event.id,
            innerEventId: nostrEvent.id,
            createdAt: nostrEvent.created_at,
          },
        );
        return null;
      }

      // Tier 2: age-bounded dedup keyed on the verified inner event's created_at.
      if (this.deps.seenEventIds.has(nostrEvent.id)) {
        this.deps.logger.debug('Skipping duplicate decrypted inner event', {
          outerEventId: event.id,
          innerEventId: nostrEvent.id,
        });
        return null;
      }
      if (
        !this.deps.seenEventIds.add(nostrEvent.id, nostrEvent.created_at)
      ) {
        this.deps.logger.warn('Dropping inbound event: dedup cache rejected it', {
          outerEventId: event.id,
          innerEventId: nostrEvent.id,
          createdAt: nostrEvent.created_at,
          cacheSize: this.deps.seenEventIds.size,
        });
        return null;
      }

      return { event: nostrEvent };
    } catch (decryptError) {
      this.deps.logger.error('Failed to decrypt gift-wrapped event', {
        error:
          decryptError instanceof Error
            ? decryptError.message
            : String(decryptError),
        stack: decryptError instanceof Error ? decryptError.stack : undefined,
        eventId: event.id,
        pubkey: event.pubkey,
      });
      this.deps.onerror?.(
        decryptError instanceof Error
          ? decryptError
          : new Error('Failed to decrypt gift-wrapped event'),
      );
      return null;
    }
  }

  private handleUnencryptedEvent(
    event: NostrEvent,
    clientPubkey: string,
  ): UnwrappedClientEvent | null {
    if (!this.isFromExpectedServer(event)) return null;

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

    if (!isAddressedTo(event, clientPubkey)) {
      this.deps.logger.debug('Skipping event not addressed to client', {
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

    // Deduplicate plain inbound deliveries before dispatch. The id is marked
    // only after the signature check so a bad-signature copy delivered first
    // cannot suppress the genuine event (same ordering as the server).
    if (this.deps.seenEventIds.has(event.id)) {
      this.deps.logger.debug('Skipping duplicate inbound event', {
        eventId: event.id,
      });
      return null;
    }
    if (!this.deps.seenEventIds.add(event.id, event.created_at)) {
      this.deps.logger.warn('Dropping inbound event: dedup cache rejected it', {
        eventId: event.id,
        createdAt: event.created_at,
        cacheSize: this.deps.seenEventIds.size,
      });
      return null;
    }

    return { event };
  }

  private isFresh(event: NostrEvent): boolean {
    return isFreshEvent(
      event,
      Math.floor(Date.now() / 1000),
      this.deps.getStartedAt(),
      this.deps.freshness,
    );
  }

  /**
   * Returns true if the event's pubkey matches the expected server pubkey;
   * otherwise logs and returns false. Applies to both decrypted inner events
   * and unencrypted events.
   */
  private isFromExpectedServer(event: NostrEvent): boolean {
    if (event.pubkey === this.deps.serverPubkey) return true;
    this.deps.logger.debug('Skipping event from unexpected server pubkey:', {
      receivedPubkey: event.pubkey,
      expectedPubkey: this.deps.serverPubkey,
      eventId: event.id,
    });
    return false;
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
}
