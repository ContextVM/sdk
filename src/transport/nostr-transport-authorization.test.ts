import { afterEach, describe, expect, test } from 'bun:test';
import { Client } from '@contextvm/mcp-sdk/client';
import { McpServer } from '@contextvm/mcp-sdk/server/mcp';
import { McpError, type JSONRPCMessage } from '@contextvm/mcp-sdk/types.js';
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
  type NostrTransportOptions,
} from './nostr-client-transport.js';
import {
  NostrServerTransport,
  type NostrServerTransportOptions,
  type ServerMessageContext,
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
  client?: Partial<NostrTransportOptions>;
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
    ...params.client,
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

  test('learns server name and support_authorization from the first -32044', async () => {
    let seenSupport: string | undefined;
    let seenName: string | undefined;
    const ctxRef: { current?: { clientTransport: NostrClientTransport } } = {};
    const ctx = await setup({
      server: { authorization: { mode: 'required', maxLifetimeSeconds: 7200 } },
      authorization: {
        describe: (info) => {
          seenSupport = ctxRef.current?.clientTransport.getServerAuthorizationSupport();
          seenName = info.serverName;
          return `${info.serverName} until ${info.exp}`;
        },
      },
    });
    ctxRef.current = ctx;

    await ctx.client.connect(ctx.clientTransport);

    expect(seenSupport).toBe('required');
    expect(seenName).toBe('Auth Server');
    expect(ctx.clientTransport.getServerAuthorizationSupport()).toBe('required');
  }, 15000);

  test('endAuthorizationBinding allows an immediate fresh authorization', async () => {
    const ctx = await setup({
      server: { authorization: { mode: 'required' } },
      authorization: {},
    });

    await ctx.client.connect(ctx.clientTransport);
    await ctx.client.callTool({ name: 'whoami' });
    expect(ctx.identitySigner.signCalls).toBe(1);

    expect(
      ctx.serverTransport.endAuthorizationBinding(ctx.transportPubkey),
    ).toBe(true);
    expect(await ctx.clientTransport.authorize()).toBe(true);
    expect(ctx.identitySigner.signCalls).toBe(2);
  }, 15000);

  test('an oversized first request establishes a binding before sending frames', async () => {
    const ctx = await setup({
      server: { authorization: { mode: 'required' } },
      authorization: {},
      client: { oversizedTransfer: { enabled: true, thresholdBytes: 512 } },
    });

    await ctx.client.connect(ctx.clientTransport);
    const result = await ctx.client.callTool(
      { name: 'whoami', arguments: { pad: 'x'.repeat(4_000) } },
      undefined,
      { onprogress: () => {} },
    );
    expect(ctx.clientTransport.hasAuthorization()).toBe(true);
    expect(ctx.identitySigner.signCalls).toBe(1);
    expect(result.isError).not.toBe(true);
  }, 20000);

  test('an oversized request passes an identity allowlist after reassembly', async () => {
    const identityKey = bytesToHex(generateSecretKey());
    const identityPubkey = getPublicKey(hexToBytes(identityKey));
    const ctx = await setup({
      identityKey,
      server: {
        allowedPublicKeys: [identityPubkey],
        authorization: { mode: 'required' },
      },
      authorization: {},
      client: { oversizedTransfer: { enabled: true, thresholdBytes: 512 } },
    });

    await ctx.client.connect(ctx.clientTransport);
    const result = await ctx.client.callTool(
      { name: 'whoami', arguments: { pad: 'x'.repeat(4_000) } },
      undefined,
      { onprogress: () => {} },
    );

    expect(result.isError).not.toBe(true);
    expect(result.content).toEqual([
      { type: 'text', text: identityPubkey },
    ]);
    expect(ctx.seen).toEqual([
      { clientPubkey: ctx.transportPubkey, authPubkey: identityPubkey },
    ]);
    expect(ctx.identitySigner.signCalls).toBe(1);
  }, 20000);

  test('an allowlisted direct-identity client works on a required server without CEP-75', async () => {
    const identityKey = bytesToHex(generateSecretKey());
    const identityPubkey = getPublicKey(hexToBytes(identityKey));
    const ctx = await setup({
      identityKey,
      server: {
        allowedPublicKeys: [identityPubkey],
        authorization: { mode: 'required' },
      },
      client: { signer: new PrivateKeySigner(identityKey) },
    });

    await ctx.client.connect(ctx.clientTransport);
    const result = await ctx.client.callTool({ name: 'whoami' });

    expect(result.content).toEqual([
      { type: 'text', text: identityPubkey },
    ]);
    expect(ctx.identitySigner.signCalls).toBe(0);
    expect(ctx.clientTransport.hasAuthorization()).toBe(false);
    expect(ctx.seen).toEqual([
      { clientPubkey: identityPubkey, authPubkey: identityPubkey },
    ]);
  }, 15000);

  test('an oversized request sends no frames when pre-fragmented authorization is declined', async () => {
    const ctx = await setup({
      server: { authorization: { mode: 'required' } },
      authorization: { decline: true },
      client: {
        isStateless: true,
        oversizedTransfer: { enabled: true, thresholdBytes: 512 },
      },
    });

    await ctx.client.connect(ctx.clientTransport);
    expect(ctx.identitySigner.signCalls).toBe(0);

    const error = await ctx.client
      .callTool(
        { name: 'whoami', arguments: { pad: 'x'.repeat(4_000) } },
        undefined,
        { onprogress: () => {} },
      )
      .then(
        () => undefined,
        (err: unknown) => err,
      );

    expect(error).toBeDefined();
    expect(String((error as Error)?.message ?? error)).toContain(
      'CEP-75 authorization required before starting an oversized request',
    );
    expect(ctx.identitySigner.signCalls).toBe(1);
    expect(ctx.clientTransport.hasAuthorization()).toBe(false);
    expect(ctx.seen).toHaveLength(0);
    expect(ctx.serverTransport.getAuthorizedIdentity(ctx.transportPubkey)).toBeUndefined();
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

  describe('client-supplied authPubkey', () => {
    // Well-formed, so a format check alone would not catch it.
    const FORGED = 'f'.repeat(64);

    type Delivered = { message: JSONRPCMessage; ctx: ServerMessageContext };

    /** Records what the server transport hands to the application. */
    function captureDelivered(serverTransport: NostrServerTransport) {
      const delivered: Delivered[] = [];
      serverTransport.onmessageWithContext = (message, ctx) => {
        delivered.push({ message: JSON.parse(JSON.stringify(message)), ctx });
      };
      return delivered;
    }

    async function waitForDelivery(
      delivered: Delivered[],
      method: string,
    ): Promise<Delivered> {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const found = delivered.find(
          (d) => 'method' in d.message && d.message.method === method,
        );
        if (found) return found;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error(`${method} was not delivered to the application`);
    }

    /** Plants a forged identity in `params._meta`, and optionally top-level `_meta`. */
    function forged<T extends object>(
      message: T,
      options: { topLevel?: boolean } = {},
    ): JSONRPCMessage {
      const record = message as {
        params?: { _meta?: Record<string, unknown> };
      };
      return {
        ...message,
        params: {
          ...record.params,
          _meta: { ...record.params?._meta, authPubkey: FORGED },
        },
        ...(options.topLevel ? { _meta: { authPubkey: FORGED } } : {}),
      } as unknown as JSONRPCMessage;
    }

    function paramsMeta(message: JSONRPCMessage) {
      return (message as { params?: { _meta?: Record<string, unknown> } })
        .params?._meta;
    }

    test('is stripped from requests and notifications of an unbound key', async () => {
      const ctx = await setup({
        server: { authorization: { mode: 'optional' } },
      });
      await ctx.client.connect(ctx.clientTransport);
      const delivered = captureDelivered(ctx.serverTransport);

      await ctx.clientTransport.send(
        forged({
          jsonrpc: '2.0',
          id: 'raw-request',
          method: 'ping',
          params: { _meta: { keep: 'yes' } },
        }),
      );
      await ctx.clientTransport.send(
        forged({ jsonrpc: '2.0', method: 'notifications/roots/list_changed' }),
      );

      const request = await waitForDelivery(delivered, 'ping');
      const notification = await waitForDelivery(
        delivered,
        'notifications/roots/list_changed',
      );

      expect(paramsMeta(request.message)).toEqual({
        keep: 'yes',
        clientPubkey: ctx.transportPubkey,
      });
      expect(paramsMeta(notification.message)).toEqual({});
      for (const d of [request, notification]) {
        expect(d.ctx.authPubkey).toBeUndefined();
        expect(JSON.stringify(d.message)).not.toContain(FORGED);
      }
    }, 15000);

    test('is replaced by the bound identity on requests and notifications', async () => {
      const ctx = await setup({
        server: { authorization: { mode: 'required' } },
        authorization: { proactive: true },
      });
      await ctx.client.connect(ctx.clientTransport);
      expect(ctx.identitySigner.signCalls).toBe(1);
      const delivered = captureDelivered(ctx.serverTransport);

      await ctx.clientTransport.send(
        forged({ jsonrpc: '2.0', id: 'raw-request', method: 'ping' }),
      );
      await ctx.clientTransport.send(
        forged({ jsonrpc: '2.0', method: 'notifications/roots/list_changed' }),
      );

      const request = await waitForDelivery(delivered, 'ping');
      const notification = await waitForDelivery(
        delivered,
        'notifications/roots/list_changed',
      );

      for (const d of [request, notification]) {
        expect(paramsMeta(d.message)?.authPubkey).toBe(ctx.identityPubkey);
        expect(d.ctx.authPubkey).toBe(ctx.identityPubkey);
        expect(JSON.stringify(d.message)).not.toContain(FORGED);
      }
    }, 15000);

    test('never delivers a message with a top-level _meta', async () => {
      const ctx = await setup({
        server: { authorization: { mode: 'optional' } },
      });
      await ctx.client.connect(ctx.clientTransport);
      const delivered = captureDelivered(ctx.serverTransport);

      // The MCP message schema is strict, so the server drops these at
      // validation (inbound events and CEP-22 reassembly alike), before
      // stripping; stripping the top level is defense in depth.
      await ctx.clientTransport.send(
        forged(
          { jsonrpc: '2.0', id: 'raw-request', method: 'ping' },
          { topLevel: true },
        ),
      );
      await ctx.clientTransport.send(
        forged(
          { jsonrpc: '2.0', method: 'notifications/roots/list_changed' },
          { topLevel: true },
        ),
      );
      // Sent last, so once it arrives the earlier messages had their chance.
      await ctx.clientTransport.send({
        jsonrpc: '2.0',
        method: 'notifications/progress',
        params: { progressToken: 'marker', progress: 1 },
      });
      await waitForDelivery(delivered, 'notifications/progress');

      const methods = delivered.map(
        (d) => 'method' in d.message && d.message.method,
      );
      expect(methods).not.toContain('ping');
      expect(methods).not.toContain('notifications/roots/list_changed');
    }, 15000);

    test('is stripped from a reassembled oversized request', async () => {
      const ctx = await setup({
        server: {
          authorization: { mode: 'optional' },
          oversizedTransfer: { enabled: true },
        },
        client: {
          oversizedTransfer: { enabled: true, thresholdBytes: 1024 },
        },
      });
      await ctx.client.connect(ctx.clientTransport);
      const delivered = captureDelivered(ctx.serverTransport);

      await ctx.clientTransport.send(
        forged({
          jsonrpc: '2.0',
          id: 'raw-oversized',
          method: 'tools/call',
          params: {
            name: 'whoami',
            arguments: { padding: 'x'.repeat(4096) },
          },
        }),
      );

      const request = await waitForDelivery(delivered, 'tools/call');
      expect(paramsMeta(request.message)?.authPubkey).toBeUndefined();
      expect(request.ctx.authPubkey).toBeUndefined();
      expect(JSON.stringify(request.message)).not.toContain(FORGED);
    }, 15000);
  });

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
