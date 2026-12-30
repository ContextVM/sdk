import { afterAll, describe, expect, test } from 'bun:test';
import {
  CallToolRequestSchema,
  type JSONRPCMessage,
  isJSONRPCNotification,
} from '@contextvm/mcp-sdk/types.js';
import { Server } from '@contextvm/mcp-sdk/server.js';
import type { NostrEvent } from 'nostr-tools';
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
} from 'nostr-tools/pure';
import { CTXVM_MESSAGES_KIND } from '../core/constants.js';
import { EncryptionMode, type RelayHandler } from '../core/interfaces.js';
import { waitFor } from '../core/utils/test.utils.js';
import { PrivateKeySigner } from '../signer/private-key-signer.js';
import { NostrServerTransport } from './nostr-server-transport.js';
import { buildOversizedTransferFrames } from './oversized-transfer/index.js';

const serverSk = '1'.repeat(64);
const serverPubkey = getPublicKey(Buffer.from(serverSk, 'hex'));
const alice = generateSecretKey();
const bob = generateSecretKey();

describe('NostrServerTransport request cancellation', () => {
  const cleanups: Array<() => Promise<void>> = [];
  let nonce = 0;

  afterAll(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  function setup(allowedPublicKeys?: string[]): {
    transport: NostrServerTransport;
    received: JSONRPCMessage[];
    send: (
      message: Record<string, unknown>,
      client?: Uint8Array,
    ) => Promise<NostrEvent>;
    request: (id: string | number, client?: Uint8Array) => Promise<NostrEvent>;
    cancel: (id: string | number, client?: Uint8Array) => Promise<NostrEvent>;
    oversized: (
      message: Record<string, unknown>,
      client?: Uint8Array,
    ) => Promise<void>;
    flushed: () => Promise<JSONRPCMessage[]>;
  } {
    const relayHandler = {
      async connect() {},
      async disconnect() {},
      async publish() {},
      async subscribe() {
        return () => {};
      },
      getRelayUrls() {
        return [];
      },
    } as unknown as RelayHandler;
    const transport = new NostrServerTransport({
      signer: new PrivateKeySigner(serverSk),
      relayHandler,
      encryptionMode: EncryptionMode.DISABLED,
      allowedPublicKeys,
    });
    const received: JSONRPCMessage[] = [];
    transport.onmessage = (message) => {
      received.push(message);
    };
    cleanups.push(() => transport.close());

    const send = async (
      message: Record<string, unknown>,
      client: Uint8Array = alice,
    ): Promise<NostrEvent> => {
      nonce += 1;
      const event = finalizeEvent(
        {
          kind: CTXVM_MESSAGES_KIND,
          created_at: Math.floor(Date.now() / 1000),
          tags: [
            ['p', serverPubkey],
            ['nonce', String(nonce)],
          ],
          content: JSON.stringify({ jsonrpc: '2.0', ...message }),
        },
        client,
      );
      await transport['processIncomingEvent'](event);
      return event;
    };

    const request = (
      id: string | number,
      client: Uint8Array = alice,
    ): Promise<NostrEvent> =>
      send(
        { id, method: 'tools/call', params: { name: 'work', arguments: {} } },
        client,
      );

    const cancel = (
      id: string | number,
      client: Uint8Array = alice,
    ): Promise<NostrEvent> =>
      send(
        {
          method: 'notifications/cancelled',
          params: { requestId: id, reason: 'no longer needed' },
        },
        client,
      );

    const oversized = async (
      message: Record<string, unknown>,
      client: Uint8Array = alice,
    ): Promise<void> => {
      nonce += 1;
      const frames = await buildOversizedTransferFrames(
        JSON.stringify({ jsonrpc: '2.0', ...message }),
        { progressToken: 'transfer-' + String(nonce), chunkSizeBytes: 40 },
      );
      for (const frame of [
        frames.startFrame,
        ...frames.chunkFrames,
        frames.endFrame,
      ]) {
        await send({ method: 'notifications/progress', params: frame }, client);
      }
    };

    const flushed = async (): Promise<JSONRPCMessage[]> => {
      nonce += 1;
      const marker = 'marker-' + String(nonce);
      await send({
        method: 'notifications/test-marker',
        params: { marker },
      });
      await waitFor({
        produce: () =>
          received.find(
            (m) =>
              isJSONRPCNotification(m) &&
              m.method === 'notifications/test-marker' &&
              m.params?.marker === marker,
          ),
        timeoutMs: 2000,
        intervalMs: 1,
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      const result = received.filter(
        (m) =>
          !(
            isJSONRPCNotification(m) && m.method === 'notifications/test-marker'
          ),
      );
      received.length = 0;
      return result;
    };

    return { transport, received, send, request, cancel, oversized, flushed };
  }

  function cancellations(messages: JSONRPCMessage[]): JSONRPCMessage[] {
    return messages.filter(
      (m) => isJSONRPCNotification(m) && m.method === 'notifications/cancelled',
    );
  }

  test.each<string | number>([0, 7, '', '0', 'request-a', '__proto__'])(
    'maps cancellation of client request id %p to the server request id',
    async (id) => {
      const t = setup();
      const target = await t.request(id);
      await t.request('other');
      await t.send({
        method: 'notifications/cancelled',
        params: {
          requestId: id,
          reason: 'user stopped',
          _meta: { custom: 'value' },
        },
      });

      expect(cancellations(await t.flushed())).toEqual([
        {
          jsonrpc: '2.0',
          method: 'notifications/cancelled',
          params: {
            requestId: target.id,
            reason: 'user stopped',
            _meta: { custom: 'value' },
          },
        },
      ]);
    },
  );

  test('aborts only the cancelled tool call in a connected MCP server', async () => {
    const t = setup();
    const server = new Server(
      { name: 'test-server', version: '1.0.0' },
      { capabilities: { tools: {} } },
    );
    const signals: AbortSignal[] = [];
    const release: Array<() => void> = [];
    server.setRequestHandler(CallToolRequestSchema, async (_req, extra) => {
      signals.push(extra.signal);
      await new Promise<void>((resolve) => {
        release.push(resolve);
        extra.signal.addEventListener('abort', () => resolve(), {
          once: true,
        });
      });
      return { content: [] };
    });
    await server.connect(t.transport);
    cleanups.push(async () => {
      for (const done of release) done();
      await server.close();
    });

    const first = await t.request(0);
    await waitFor({
      produce: () => (signals.length === 1 ? true : undefined),
      intervalMs: 1,
    });
    await t.request(1);
    await waitFor({
      produce: () => (signals.length === 2 ? true : undefined),
      intervalMs: 1,
    });

    await t.cancel(0, bob);
    await t.cancel(first.id, bob);
    await t.cancel(1, alice);
    await waitFor({
      produce: () => (signals[1]?.aborted ? true : undefined),
      timeoutMs: 2000,
      intervalMs: 1,
    });
    expect(signals[1]?.reason).toBe('no longer needed');
    expect(signals[0]?.aborted).toBe(false);

    await t.cancel(0, alice);
    await waitFor({
      produce: () => (signals[0]?.aborted ? true : undefined),
      timeoutMs: 2000,
      intervalMs: 1,
    });
  });

  test('restricts cancellation to the sending client and distinguishes string and numeric ids', async () => {
    const t = setup();
    const a = await t.request(5, alice);
    const aString = await t.request('5', alice);
    const b = await t.request(5, bob);

    await t.cancel(5, bob);
    await t.cancel('5', alice);
    await t.cancel(a.id, bob);
    await t.cancel(99, bob);
    await t.cancel(5, alice);

    const ids = cancellations(await t.flushed()).map((m) =>
      isJSONRPCNotification(m) ? m.params?.requestId : undefined,
    );
    expect(ids).toEqual([b.id, aString.id, a.id]);
  });

  test('drops unknown, completed, evicted, and cleared request cancellations', async () => {
    const t = setup();
    const completed = await t.request('completed');
    await t.flushed();
    await t.transport.send({
      jsonrpc: '2.0',
      id: completed.id,
      result: {},
    });
    await t.cancel('completed');

    await t.request('evicted', bob);
    await t.flushed();
    t.transport
      .getInternalStateForTesting()
      .correlationStore.removeRoutesForClient(getPublicKey(bob));
    await t.cancel('evicted', bob);

    await t.cancel('early');
    const late = await t.request('early');
    await t.cancel(late.id, bob);

    t.transport.getInternalStateForTesting().correlationStore.clear();
    await t.cancel('early');

    expect(cancellations(await t.flushed())).toEqual([]);
  });

  test('maps cancellation after a completed client id is reused to the new request', async () => {
    const t = setup();
    const first = await t.request(3);
    await t.flushed();
    await t.transport.send({ jsonrpc: '2.0', id: first.id, result: {} });
    const second = await t.request(3);
    await t.cancel(3);

    const forwarded = cancellations(await t.flushed());
    expect(forwarded).toHaveLength(1);
    expect(forwarded[0]).toMatchObject({ params: { requestId: second.id } });
  });

  test('drops cancellation when the same client has duplicate active request ids', async () => {
    const t = setup();
    const first = await t.request('duplicate');
    const second = await t.request('duplicate');
    await t.cancel('duplicate');
    expect(cancellations(await t.flushed())).toEqual([]);

    await t.transport.send({ jsonrpc: '2.0', id: first.id, result: {} });
    await t.cancel('duplicate');
    expect(cancellations(await t.flushed())).toMatchObject([
      { params: { requestId: second.id } },
    ]);
  });

  test.each<Record<string, unknown>>([
    { method: 'notifications/cancelled' },
    { method: 'notifications/cancelled', params: {} },
    { method: 'notifications/cancelled', params: { requestId: null } },
    { method: 'notifications/cancelled', params: { requestId: { id: 1 } } },
    { method: 'notifications/cancelled', params: { requestId: [1] } },
    { method: 'notifications/cancelled', params: { requestId: 1.5 } },
  ])('drops malformed cancellation %#', async (message) => {
    const t = setup();
    await t.request(1);
    await t.send(message);
    expect(cancellations(await t.flushed())).toEqual([]);
  });

  test('translates cancellations and requests delivered through oversized transfers', async () => {
    const t = setup();
    await t.oversized({
      id: 'large',
      method: 'tools/call',
      params: { name: 'work', arguments: {} },
    });
    const delivered = await t.flushed();
    expect(delivered).toHaveLength(1);
    const target = delivered[0] as JSONRPCMessage & { id: string };
    expect(target.id).not.toBe('large');

    await t.oversized({
      method: 'notifications/cancelled',
      params: { requestId: 'large', reason: 'x'.repeat(100) },
    });
    await t.oversized(
      {
        method: 'notifications/cancelled',
        params: { requestId: target.id },
      },
      bob,
    );
    await t.cancel('large');

    expect(cancellations(await t.flushed())).toEqual([
      {
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: target.id, reason: 'x'.repeat(100) },
      },
      {
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: target.id, reason: 'no longer needed' },
      },
    ]);
  });

  test('does not forward cancellation from an unauthorized client', async () => {
    const t = setup([getPublicKey(alice)]);
    const target = await t.request(1, alice);
    await t.cancel(1, bob);
    await t.cancel(target.id, bob);
    expect(cancellations(await t.flushed())).toEqual([]);

    const allowed = await t.cancel(1, alice);
    await t.transport['processIncomingEvent'](allowed);
    expect(cancellations(await t.flushed())).toHaveLength(1);
  });

  test('preserves middleware control and response routing to the original request id', async () => {
    const t = setup();
    const published: unknown[] = [];
    t.transport['relayHandler'].publish = async (event: NostrEvent) => {
      published.push(JSON.parse(event.content));
    };
    const seen: unknown[] = [];
    t.transport.addInboundMiddleware(async (message, _ctx, forward) => {
      if (
        isJSONRPCNotification(message) &&
        message.method === 'notifications/cancelled'
      ) {
        seen.push(message.params?.requestId);
        return;
      }
      await forward(message);
    });
    const onContext: unknown[] = [];
    t.transport.onmessageWithContext = (message, ctx) => {
      if (
        isJSONRPCNotification(message) &&
        message.method === 'notifications/test-marker'
      ) {
        return;
      }
      onContext.push({ message, clientPubkey: ctx.clientPubkey });
    };

    const target = await t.request('keep');
    await t.cancel('keep');
    expect(cancellations(await t.flushed())).toEqual([]);
    expect(seen).toEqual([target.id]);
    expect(onContext).toHaveLength(1);

    await t.transport.send({ jsonrpc: '2.0', id: target.id, result: {} });
    expect(published).toContainEqual({
      jsonrpc: '2.0',
      id: 'keep',
      result: {},
    });
  });
});
