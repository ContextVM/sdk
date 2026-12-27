import {
  type InitializeResult,
  InitializeResultSchema,
} from '@contextvm/mcp-sdk/types.js';
import { type NostrEvent } from 'nostr-tools';
import { NOSTR_TAGS } from '../../core/constants.js';
import { getNostrEventTag } from '../../core/utils/serializers.js';
import { queryTags } from '../../core/utils/utils.js';
import type { PaymentInteractionMode } from '../../payments/types.js';
import type { AuthorizationSupport } from '../../core/authorization/constants.js';

export type ListEnvelopeType = 'tools' | 'resources' | 'templates' | 'prompts';

/**
 * Stores server discovery metadata learned by the client transport.
 */
export class ServerMetadataStore {
  private serverInitializeEvent: NostrEvent | undefined;
  private serverToolsListEvent: NostrEvent | undefined;
  private serverPromptsListEvent: NostrEvent | undefined;
  private serverResourcesListEvent: NostrEvent | undefined;
  private serverResourceTemplatesListEvent: NostrEvent | undefined;
  private supportsOversizedTransfer = false;
  private supportsOpenStream = false;
  private learnedServerName?: string;
  private supportAuthorization?: AuthorizationSupport;
  private authorizationMaxLifetime?: number;
  private effectivePaymentInteraction?: PaymentInteractionMode;

  public setEffectivePaymentInteraction(mode: PaymentInteractionMode): void {
    this.effectivePaymentInteraction = mode;
  }

  public getEffectivePaymentInteraction(): PaymentInteractionMode | undefined {
    return this.effectivePaymentInteraction;
  }

  public clear(): void {
    this.serverInitializeEvent = undefined;
    this.serverToolsListEvent = undefined;
    this.serverPromptsListEvent = undefined;
    this.serverResourcesListEvent = undefined;
    this.serverResourceTemplatesListEvent = undefined;
    this.supportsOversizedTransfer = false;
    this.supportsOpenStream = false;
    this.learnedServerName = undefined;
    this.supportAuthorization = undefined;
    this.authorizationMaxLifetime = undefined;
    this.effectivePaymentInteraction = undefined;
  }

  public setServerInitializeEvent(event: NostrEvent): void {
    this.serverInitializeEvent = event;
  }

  public getServerInitializeEvent(): NostrEvent | undefined {
    return this.serverInitializeEvent;
  }

  public setSupportsOversizedTransfer(supported: boolean): void {
    this.supportsOversizedTransfer ||= supported;
  }

  public setSupportsOpenStream(supported: boolean): void {
    this.supportsOpenStream ||= supported;
  }

  public getServerSupportsOversizedTransfer(): boolean {
    return this.supportsOversizedTransfer;
  }

  public getServerSupportsOpenStream(): boolean {
    return this.supportsOpenStream;
  }

  public updateListEnvelopeState(
    type: ListEnvelopeType,
    event: NostrEvent,
  ): void {
    switch (type) {
      case 'tools':
        this.serverToolsListEvent = event;
        break;
      case 'resources':
        this.serverResourcesListEvent = event;
        break;
      case 'templates':
        this.serverResourceTemplatesListEvent = event;
        break;
      case 'prompts':
        this.serverPromptsListEvent = event;
        break;
      default:
        break;
    }
  }

  public getServerToolsListEvent(): NostrEvent | undefined {
    return this.serverToolsListEvent;
  }

  public getServerResourcesListEvent(): NostrEvent | undefined {
    return this.serverResourcesListEvent;
  }

  public getServerResourceTemplatesListEvent(): NostrEvent | undefined {
    return this.serverResourceTemplatesListEvent;
  }

  public getServerPromptsListEvent(): NostrEvent | undefined {
    return this.serverPromptsListEvent;
  }

  public getServerInitializeResult(): InitializeResult | undefined {
    if (!this.serverInitializeEvent) {
      return undefined;
    }

    try {
      const content = JSON.parse(this.serverInitializeEvent.content) as {
        result?: unknown;
      };
      const parse = InitializeResultSchema.safeParse(content.result);
      return parse.success ? parse.data : undefined;
    } catch {
      return undefined;
    }
  }

  public serverSupportsEncryption(): boolean {
    return queryTags(this.serverInitializeEvent, NOSTR_TAGS.SUPPORT_ENCRYPTION)
      .isFlag;
  }

  public serverSupportsEphemeralEncryption(): boolean {
    return queryTags(
      this.serverInitializeEvent,
      NOSTR_TAGS.SUPPORT_ENCRYPTION_EPHEMERAL,
    ).isFlag;
  }

  public getServerInitializeName(): string | undefined {
    return getNostrEventTag(
      this.serverInitializeEvent?.tags ?? [],
      NOSTR_TAGS.NAME,
    );
  }

  /**
   * Learns CEP-75 first-message discovery hints (`name`, `support_authorization`,
   * `authorization_max_lifetime`) from the first direct server message, including
   * a `-32044` rejection. The first value seen wins.
   */
  public learnAuthorizationDiscoveryTags(
    tags: readonly (readonly string[])[],
  ): void {
    const lookup = (name: string) =>
      tags.find((tag) => tag[0] === name)?.[1];
    if (this.learnedServerName === undefined) {
      this.learnedServerName = lookup(NOSTR_TAGS.NAME);
    }
    if (this.supportAuthorization === undefined) {
      const value = lookup(NOSTR_TAGS.SUPPORT_AUTHORIZATION);
      if (value === 'required' || value === 'optional') {
        this.supportAuthorization = value;
      }
    }
    if (this.authorizationMaxLifetime === undefined) {
      const raw = lookup(NOSTR_TAGS.AUTHORIZATION_MAX_LIFETIME);
      const seconds = raw === undefined ? NaN : Number(raw);
      if (Number.isSafeInteger(seconds) && seconds > 0) {
        this.authorizationMaxLifetime = seconds;
      }
    }
  }

  /**
   * CEP-75 `support_authorization` value learned from the server, if any.
   */
  public getServerAuthorizationSupport(): AuthorizationSupport | undefined {
    return this.supportAuthorization;
  }

  /**
   * CEP-75 `authorization_max_lifetime` in seconds learned from the server, if any.
   */
  public getServerAuthorizationMaxLifetime(): number | undefined {
    return this.authorizationMaxLifetime;
  }

  /**
   * Server display name from initialize tags or the first direct message.
   */
  public getServerName(): string | undefined {
    return this.getServerInitializeName() ?? this.learnedServerName;
  }

  public getServerInitializeAbout(): string | undefined {
    return getNostrEventTag(
      this.serverInitializeEvent?.tags ?? [],
      NOSTR_TAGS.ABOUT,
    );
  }

  public getServerInitializeWebsite(): string | undefined {
    return getNostrEventTag(
      this.serverInitializeEvent?.tags ?? [],
      NOSTR_TAGS.WEBSITE,
    );
  }

  public getServerInitializePicture(): string | undefined {
    return getNostrEventTag(
      this.serverInitializeEvent?.tags ?? [],
      NOSTR_TAGS.PICTURE,
    );
  }
}
