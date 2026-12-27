import { describe, expect, test } from 'bun:test';
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  type EventTemplate,
  type NostrEvent,
} from 'nostr-tools';
import { parseAuthorizationTag } from '../../core/authorization/authorization-event.js';
import { AUTHORIZATION_FRESHNESS_WINDOW_SECONDS } from '../../core/authorization/constants.js';
import { EncryptionMode, type NostrSigner } from '../../core/interfaces.js';
import { createLogger } from '../../core/utils/logger.js';
import {
  ClientAuthorizationManager,
  SIGNER_FAILURE_COOLDOWN_SECONDS,
  type ClientAuthorizationOptions,
} from './authorization-manager.js';

const identityKey = generateSecretKey();
const serverPubkey = getPublicKey(generateSecretKey());
const transportPubkey = getPublicKey(generateSecretKey());

class TestSigner implements NostrSigner {
  public calls = 0;
  public failWith?: Error;

  async getPublicKey(): Promise<string> {
    return getPublicKey(identityKey);
  }

  async signEvent(event: EventTemplate): Promise<NostrEvent> {
    this.calls += 1;
    if (this.failWith) throw this.failWith;
    return finalizeEvent(event, identityKey);
  }
}

function createManager(
  signer: TestSigner,
  options: Partial<ClientAuthorizationOptions> = {},
  clock = { now: 1_765_300_000 },
) {
  const presented: string[][] = [];
  const manager = new ClientAuthorizationManager({
    options: { signer, ...options },
    serverPubkey,
    encryptionMode: EncryptionMode.OPTIONAL,
    getTransportPubkey: async () => transportPubkey,
    getServerName: () => 'Your Wallet',
    getServerMaxLifetime: () => undefined,
    presentTag: async (tag) => {
      presented.push(tag);
      return true;
    },
    logger: createLogger('test', { level: 'silent' }),
    now: () => clock.now,
  });
  return { manager, presented, clock };
}

describe('ClientAuthorizationManager', () => {
  test('coalesces concurrent rounds into one prompt', async () => {
    const signer = new TestSigner();
    const { manager, presented } = createManager(signer);
    const results = await Promise.all([
      manager.ensureAuthorized(),
      manager.ensureAuthorized(),
    ]);
    expect(results).toEqual([true, true]);
    expect(signer.calls).toBe(1);
    expect(presented).toHaveLength(1);
    expect(manager.hasAuthorization()).toBe(true);
  });

  test('a refusal stops prompts until reset', async () => {
    const signer = new TestSigner();
    signer.failWith = new Error('User rejected the request');
    const { manager } = createManager(signer);
    expect(await manager.ensureAuthorized()).toBe(false);
    expect(await manager.ensureAuthorized()).toBe(false);
    expect(signer.calls).toBe(1);

    signer.failWith = undefined;
    manager.reset();
    expect(await manager.ensureAuthorized()).toBe(true);
  });

  test('a transient signer failure only pauses prompts briefly', async () => {
    const signer = new TestSigner();
    signer.failWith = new Error('timeout waiting for bunker');
    const { manager, clock } = createManager(signer);
    expect(await manager.ensureAuthorized()).toBe(false);
    expect(await manager.ensureAuthorized()).toBe(false);
    expect(signer.calls).toBe(1);

    signer.failWith = undefined;
    clock.now += SIGNER_FAILURE_COOLDOWN_SECONDS;
    expect(await manager.ensureAuthorized()).toBe(true);
    expect(signer.calls).toBe(2);
  });

  test('the default prompt shows the server key fingerprint next to its name', async () => {
    const signer = new TestSigner();
    const { manager, presented } = createManager(signer);
    await manager.ensureAuthorized();
    const parsed = parseAuthorizationTag([presented[0]!]);
    const content = (parsed as { event: { content: string } }).event.content;
    expect(content).toContain('"Your Wallet" (npub1');
  });

  test('caps the lifetime at the server maximum', async () => {
    const signer = new TestSigner();
    const { manager, presented, clock } = createManager(signer, {
      lifetimeSeconds: 99_999,
    });
    await manager.ensureAuthorized({ maxLifetime: 600 });
    const event = (
      parseAuthorizationTag([presented[0]!]) as {
        event: { tags: string[][] };
      }
    ).event;
    expect(event.tags).toContainEqual(['exp', String(clock.now + 600)]);
  });

  test('renews once 80% of the lifetime has passed', async () => {
    const signer = new TestSigner();
    const { manager, clock } = createManager(signer, { lifetimeSeconds: 100 });
    await manager.ensureAuthorized();
    clock.now += 79;
    expect(manager.shouldRenew()).toBe(false);
    clock.now += 1;
    expect(manager.shouldRenew()).toBe(true);
  });

  test('discards an approval that exceeded the freshness window without presenting it', async () => {
    const signer = new TestSigner();
    const clock = { now: 1_765_300_000 };
    let presentedCount = 0;
    const slowSigner: NostrSigner = {
      getPublicKey: () => signer.getPublicKey(),
      signEvent: async (template) => {
        clock.now += AUTHORIZATION_FRESHNESS_WINDOW_SECONDS + 1;
        return signer.signEvent(template);
      },
    };
    const manager = new ClientAuthorizationManager({
      options: { signer: slowSigner },
      serverPubkey,
      encryptionMode: EncryptionMode.OPTIONAL,
      getTransportPubkey: async () => transportPubkey,
      getServerName: () => undefined,
      getServerMaxLifetime: () => undefined,
      presentTag: async () => {
        presentedCount += 1;
        return true;
      },
      logger: createLogger('test', { level: 'silent' }),
      now: () => clock.now,
    });

    expect(await manager.ensureAuthorized()).toBe(false);
    expect(presentedCount).toBe(0);
    expect(manager.hasAuthorization()).toBe(false);
    // Paused after a failed presentation: no second prompt right away.
    expect(await manager.ensureAuthorized()).toBe(false);
    expect(signer.calls).toBe(1);
  });

  test('re-authorization after reset gets a fresh created_at and event id', async () => {
    const signer = new TestSigner();
    const { manager, presented } = createManager(signer);
    expect(await manager.ensureAuthorized()).toBe(true);
    manager.reset();
    expect(await manager.ensureAuthorized()).toBe(true);
    expect(signer.calls).toBe(2);
    const first = JSON.parse(presented[0]![1]) as NostrEvent;
    const second = JSON.parse(presented[1]![1]) as NostrEvent;
    expect(second.created_at).toBe(first.created_at + 1);
    expect(second.id).not.toBe(first.id);
  });

  test('does not send the tag in plaintext without consent', async () => {
    const signer = new TestSigner();
    const manager = new ClientAuthorizationManager({
      options: { signer },
      serverPubkey,
      encryptionMode: EncryptionMode.DISABLED,
      getTransportPubkey: async () => transportPubkey,
      getServerName: () => undefined,
      getServerMaxLifetime: () => undefined,
      presentTag: async () => true,
      logger: createLogger('test', { level: 'silent' }),
    });
    expect(await manager.ensureAuthorized()).toBe(false);
    expect(signer.calls).toBe(0);
  });
});
