import { afterEach, describe, expect, test } from 'bun:test';
import { Client } from '@contextvm/mcp-sdk/client';
import { McpServer } from '@contextvm/mcp-sdk/server/mcp';
import { McpError } from '@contextvm/mcp-sdk/types.js';
import type { EventTemplate, NostrEvent } from 'nostr-tools';
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
} from 'nostr-tools/pure';
import { bytesToHex, hexToBytes } from 'nostr-tools/utils';
import { MockRelayHub } from '../__mocks__/mock-relay-handler.js';
import { AUTHORIZATION_REQUIRED_ERROR_CODE } from '../core/authorization/constants.js';
import { EncryptionMode, type NostrSigner } from '../core/interfaces.js';
import { FakePaymentProcessor } from '../payments/fake-payment-processor.js';
import { withServerPayments } from '../payments/server-transport-payments.js';
import { PrivateKeySigner } from '../signer/private-key-signer.js';
import {
  NostrClientTransport,
  type ClientAuthorizationOptions,
} from './nostr-client-transport.js';
import {
  NostrServerTransport,
  type NostrServerTransportOptions,
} from './nostr-server-transport.js';

type SeenMeta = { clientPubkey?: string; authPubkey?: string };

/** Identity signer that counts prompts and can decline. */
class CountingSigner implements NostrSigner {
  public signCalls = 0;

  constructor(
    private readonly privateKey: string,
    private readonly decline = false,
  ) {}

  async getPublicKey(): Promise<string> {
    return getPublicKey(hexToBytes(this.privateKey));
  }

  async signEvent(event: EventTemplate): Promise<NostrEvent> {
    this.signCalls += 1;
    if (this.decline) throw new Error('user rejected the request');
    return finalizeEvent(event, hexToBytes(this.privateKey));
  }
}

const relayHubs: MockRelayHub[] = [];
const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of closers.splice(0)) {
    await close().catch(() => undefined);
  }
  for (const hub of relayHubs.splice(0)) hub.clear();
});

async function setup(params: {
  server?: Partial<NostrServerTransportOptions>;
  authorization?: Omit<ClientAuthorizationOptions, 'signer'> & {
    decline?: boolean;
  };
  withPayments?: boolean;
  identityKey?: string;
}) {
  const relayHub = new MockRelayHub();
  relayHubs.push(relayHub);
  const serverKey = bytesToHex(generateSecretKey());
  const serverPubkey = getPublicKey(hexToBytes(serverKey));
  const identityKey = params.identityKey ?? bytesToHex(generateSecretKey());
  const identityPubkey = getPublicKey(hexToBytes(identityKey));
  const transportKey = bytesToHex(generateSecretKey());
  const transportPubkey = getPublicKey(hexToBytes(transportKey));

  const seen: SeenMeta[] = [];
  const mcpServer = new McpServer({ name: 'Auth Server', version: '1.0.0' });
  mcpServer.registerTool(
    'whoami',
    { description: 'Reports the caller identity' },
    async (extra) => {
      const meta = (extra._meta ?? {}) as SeenMeta;
      seen.push({
        clientPubkey: meta.clientPubkey,
        authPubkey: meta.authPubkey,
      });
      return { content: [{ type: 'text', text: meta.authPubkey ?? 'none' }] };
    },
  );

  let serverTransport = new NostrServerTransport({
    signer: new PrivateKeySigner(serverKey),
    relayHandler: relayHub.createRelayHandler(),
    serverInfo: { name: 'Auth Server' },
    injectClientPubkey: true,
    ...params.server,
  });
  if (params.withPayments) {
    serverTransport = withServerPayments(serverTransport, {
      processors: [new FakePaymentProcessor({ pmi: 'fake' })],
      pricedCapabilities: [
        {
          method: 'tools/call',
          name: 'whoami',
          amount: 1,
          currencyUnit: 'test',
        },
      ],
    });
  }
  await mcpServer.connect(serverTransport);
  closers.push(() => mcpServer.close());

  const identitySigner = new CountingSigner(
    identityKey,
    params.authorization?.decline,
  );
  const clientTransport = new NostrClientTransport({
    signer: new PrivateKeySigner(transportKey),
    relayHandler: relayHub.createRelayHandler(),
    serverPubkey,
    encryptionMode: EncryptionMode.OPTIONAL,
    authorization: params.authorization
      ? { ...params.authorization, signer: identitySigner }
      : undefined,
  });
  const client = new Client({ name: 'Auth Client', version: '1.0.0' });
  closers.unshift(() => client.close());

  return {
    client,
    clientTransport,
    serverTransport,
    identitySigner,
    identityPubkey,
    transportPubkey,
    seen,
  };
}

async function expectAuthorizationError(promise: Promise<unknown>) {
  const error = await promise.then(
    () => undefined,
    (err: unknown) => err,
  );
  expect(error).toBeInstanceOf(McpError);
  expect((error as McpError).code).toBe(AUTHORIZATION_REQUIRED_ERROR_CODE);
}

describe.serial('CEP-75 transport key authorization', () => {
  test('authorizes after -32044 and exposes authPubkey to the tool', async () => {
    const ctx = await setup({
      server: { authorization: { mode: 'required' } },
      authorization: {},
    });

    await ctx.client.connect(ctx.clientTransport);
    const result = await ctx.client.callTool({ name: 'whoami' });

    expect(result.content).toEqual([
      { type: 'text', text: ctx.identityPubkey },
    ]);
    expect(ctx.seen).toEqual([
      { clientPubkey: ctx.transportPubkey, authPubkey: ctx.identityPubkey },
    ]);
    expect(ctx.identitySigner.signCalls).toBe(1);
    expect(ctx.clientTransport.hasAuthorization()).toBe(true);
    expect(ctx.clientTransport.getServerAuthorizationSupport()).toBe(
      'required',
    );
    expect(ctx.serverTransport.getAuthorizedIdentity(ctx.transportPubkey)).toBe(
      ctx.identityPubkey,
    );
  }, 15000);

  test('a proactive client authorizes before its first request', async () => {
    const ctx = await setup({
      server: { authorization: { mode: 'required' } },
      authorization: { proactive: true },
    });
    const methods: string[] = [];
    ctx.serverTransport.addInboundMiddleware(async (message, mctx, forward) => {
      if ('method' in message && mctx.authPubkey) methods.push(message.method);
      await forward(message);
    });

    await ctx.client.connect(ctx.clientTransport);
    await ctx.client.callTool({ name: 'whoami' });

    expect(methods[0]).toBe('ping');
    expect(methods).toContain('initialize');
    expect(ctx.identitySigner.signCalls).toBe(1);
  }, 15000);

  test('concurrent -32044 responses share one signer prompt', async () => {
    const ctx = await setup({
      server: {
        authorization: {
          mode: 'required',
          requiresAuthorization: (message) =>
            'method' in message && message.method === 'tools/call',
        },
      },
      authorization: {},
    });

    await ctx.client.connect(ctx.clientTransport);
    const results = await Promise.all([
      ctx.client.callTool({ name: 'whoami' }),
      ctx.client.callTool({ name: 'whoami' }),
      ctx.client.callTool({ name: 'whoami' }),
    ]);

    for (const result of results) {
      expect(result.content).toEqual([
        { type: 'text', text: ctx.identityPubkey },
      ]);
    }
    expect(ctx.identitySigner.signCalls).toBe(1);
  }, 15000);

  test('a declined prompt returns -32044 without prompting again', async () => {
    const ctx = await setup({
      server: {
        authorization: {
          mode: 'required',
          requiresAuthorization: (message) =>
            'method' in message && message.method === 'tools/call',
        },
      },
      authorization: { decline: true },
    });

    await ctx.client.connect(ctx.clientTransport);
    await expectAuthorizationError(ctx.client.callTool({ name: 'whoami' }));
    await expectAuthorizationError(ctx.client.callTool({ name: 'whoami' }));
    expect(ctx.identitySigner.signCalls).toBe(1);
    expect(ctx.seen).toEqual([]);
  }, 15000);

  test('a client without authorization support receives -32044', async () => {
    const ctx = await setup({
      server: {
        authorization: {
          mode: 'required',
          requiresAuthorization: (message) =>
            'method' in message && message.method === 'tools/call',
        },
      },
    });

    await ctx.client.connect(ctx.clientTransport);
    await expectAuthorizationError(ctx.client.callTool({ name: 'whoami' }));
    expect(ctx.seen).toEqual([]);
  }, 15000);

  test('an identity allowlist admits a throwaway transport key once bound', async () => {
    const identityKey = bytesToHex(generateSecretKey());
    const identityPubkey = getPublicKey(hexToBytes(identityKey));
    const ctx = await setup({
      server: {
        authorization: { mode: 'optional' },
        allowedPublicKeys: [identityPubkey],
      },
      authorization: {},
      identityKey,
    });

    await ctx.client.connect(ctx.clientTransport);
    const result = await ctx.client.callTool({ name: 'whoami' });
    expect(result.content).toEqual([{ type: 'text', text: identityPubkey }]);
    expect(ctx.identitySigner.signCalls).toBe(1);
  }, 15000);

  test('strips a client-planted authPubkey when authorization is configured', async () => {
    const ctx = await setup({
      server: { authorization: { mode: 'optional' } },
    });
    await ctx.client.connect(ctx.clientTransport);
    await ctx.client.callTool({
      name: 'whoami',
      _meta: { authPubkey: 'forged' },
    });
    expect(ctx.seen).toEqual([
      { clientPubkey: ctx.transportPubkey, authPubkey: undefined },
    ]);
  }, 15000);

  test('strips a client-planted authPubkey when authorization is not configured', async () => {
    const ctx = await setup({});
    await ctx.client.connect(ctx.clientTransport);
    await ctx.client.callTool({
      name: 'whoami',
      _meta: { authPubkey: 'forged' },
    });
    expect(ctx.seen).toEqual([
      { clientPubkey: ctx.transportPubkey, authPubkey: undefined },
    ]);
  }, 15000);

  test('-32044 comes before any CEP-8 payment request', async () => {
    const ctx = await setup({
      server: {
        authorization: {
          mode: 'required',
          requiresAuthorization: (message) =>
            'method' in message && message.method === 'tools/call',
        },
      },
      withPayments: true,
    });
    const notifications: string[] = [];
    await ctx.client.connect(ctx.clientTransport);
    ctx.clientTransport.onmessageWithContext = (message) => {
      if ('method' in message) notifications.push(message.method);
    };

    await expectAuthorizationError(ctx.client.callTool({ name: 'whoami' }));
    expect(notifications).not.toContain('notifications/payment_required');
  }, 15000);
});
