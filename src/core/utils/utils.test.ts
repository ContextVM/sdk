import { describe, expect, spyOn, test } from 'bun:test';
import type { NostrEvent } from 'nostr-tools';
import type {
  JSONRPCMessage,
  JSONRPCRequest,
} from '@contextvm/mcp-sdk/types.js';
import {
  injectClientPubkey,
  injectRequestEventId,
  nowSeconds,
  queryTags,
  sleep,
  sleepWithAbort,
  validateMessage,
  withTimeout,
} from './utils.js';

function createEventWithTags(tags: string[][]): NostrEvent {
  return {
    id: 'a'.repeat(64),
    pubkey: 'b'.repeat(64),
    created_at: 1700000000,
    kind: 25910,
    tags,
    content: '',
    sig: 'c'.repeat(128),
  };
}

describe('sleep', () => {
  test('resolves after at least the requested delay', async () => {
    const start = Date.now();
    await sleep(15);

    expect(Date.now() - start).toBeGreaterThanOrEqual(10);
  });

  test('resolves cleanly for zero milliseconds', async () => {
    await expect(sleep(0)).resolves.toBeUndefined();
  });
});

describe('validateMessage', () => {
  test('accepts valid JSON-RPC requests, notifications, and responses', () => {
    const request: JSONRPCMessage = { jsonrpc: '2.0', id: 1, method: 'ping' };
    const notification: JSONRPCMessage = {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    };
    const response: JSONRPCMessage = {
      jsonrpc: '2.0',
      id: 1,
      result: { ok: true },
    };
    const errorResponse: JSONRPCMessage = {
      jsonrpc: '2.0',
      id: 1,
      error: { code: -32600, message: 'Invalid Request' },
    };

    expect(validateMessage(request)).toEqual(request);
    expect(validateMessage(notification)).toEqual(notification);
    expect(validateMessage(response)).toEqual(response);
    expect(validateMessage(errorResponse)).toEqual(errorResponse);
  });

  test('returns null for invalid messages and non-object inputs', () => {
    expect(validateMessage(null)).toBeNull();
    expect(validateMessage(undefined)).toBeNull();
    expect(validateMessage('hello')).toBeNull();
    expect(validateMessage(123)).toBeNull();
    expect(validateMessage({})).toBeNull();
    expect(
      validateMessage({ jsonrpc: '1.0', id: 1, method: 'ping' }),
    ).toBeNull();
    expect(validateMessage({ jsonrpc: '2.0', id: 1 })).toBeNull();
  });

  test('rejects batch arrays and result responses missing id while allowing error responses without id', () => {
    expect(
      validateMessage([{ jsonrpc: '2.0', id: 1, method: 'ping' }]),
    ).toBeNull();
    expect(
      validateMessage({ jsonrpc: '2.0', result: { ok: true } }),
    ).toBeNull();
    // @contextvm/mcp-sdk's JSONRPCErrorResponseSchema marks `id` optional.
    const errorWithoutId = {
      jsonrpc: '2.0' as const,
      error: { code: -32600, message: 'Invalid Request' },
    };
    expect(validateMessage(errorWithoutId)).toEqual(errorWithoutId);
  });
});

describe('injectClientPubkey', () => {
  test('does nothing when request has no params', () => {
    const request: JSONRPCRequest = {
      jsonrpc: '2.0',
      id: 1,
      method: 'ping',
    };

    injectClientPubkey(request, 'pubkey-1');

    expect(request.params).toBeUndefined();
  });

  test('creates _meta with clientPubkey when params exists without _meta', () => {
    const request: JSONRPCRequest = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {},
    };

    injectClientPubkey(request, 'pubkey-1');

    expect(request.params?._meta).toEqual({ clientPubkey: 'pubkey-1' });
  });

  test('preserves existing _meta fields and overwrites clientPubkey in place', () => {
    const meta: Record<string, unknown> = {
      progressToken: 'tok-1',
      clientPubkey: 'old-pubkey',
    };
    const params = {
      name: 'echo',
      _meta: meta,
    };
    const request: JSONRPCRequest = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params,
    };

    injectClientPubkey(request, 'new-pubkey');

    expect(request.params).toBe(params);
    expect(request.params?._meta).toBe(meta);
    expect(request.params?._meta).toEqual({
      progressToken: 'tok-1',
      clientPubkey: 'new-pubkey',
    });
  });
});

describe('injectRequestEventId', () => {
  test('does nothing when request has no params', () => {
    const request: JSONRPCRequest = {
      jsonrpc: '2.0',
      id: 1,
      method: 'ping',
    };

    injectRequestEventId(request, 'event-1');

    expect(request.params).toBeUndefined();
  });

  test('creates _meta with requestEventId when params exists without _meta', () => {
    const request: JSONRPCRequest = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {},
    };

    injectRequestEventId(request, 'event-1');

    expect(request.params?._meta).toEqual({ requestEventId: 'event-1' });
  });

  test('preserves existing _meta fields and overwrites requestEventId in place', () => {
    const meta: Record<string, unknown> = {
      clientPubkey: 'pubkey-1',
      requestEventId: 'old-event',
    };
    const params = {
      name: 'echo',
      _meta: meta,
    };
    const request: JSONRPCRequest = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params,
    };

    injectRequestEventId(request, 'new-event');

    expect(request.params).toBe(params);
    expect(request.params?._meta).toBe(meta);
    expect(request.params?._meta).toEqual({
      clientPubkey: 'pubkey-1',
      requestEventId: 'new-event',
    });
  });
});

describe('withTimeout', () => {
  test('resolves when the promise completes before timeout', async () => {
    const result = await withTimeout(Promise.resolve('done'), 100);

    expect(result).toBe('done');
  });

  test('propagates rejection when the promise rejects before timeout', async () => {
    const failing = Promise.reject(new Error('source failed'));

    await expect(withTimeout(failing, 100)).rejects.toThrow('source failed');
  });

  test('rejects with default message when timeout expires', async () => {
    const neverEnding = new Promise<string>(() => {});

    await expect(withTimeout(neverEnding, 15)).rejects.toThrow(
      'Operation timed out',
    );
  });

  test('rejects with custom message when timeout expires', async () => {
    const neverEnding = new Promise<string>(() => {});

    await expect(
      withTimeout(neverEnding, 15, 'Custom timeout'),
    ).rejects.toThrow('Custom timeout');
  });

  test('clears timer when promise settles before timeoutMs 0 fires', async () => {
    const clearTimeoutSpy = spyOn(globalThis, 'clearTimeout');
    try {
      await expect(withTimeout(Promise.resolve('fast'), 0)).resolves.toBe(
        'fast',
      );
      expect(clearTimeoutSpy).toHaveBeenCalledTimes(1);

      await expect(
        withTimeout(Promise.reject(new Error('boom')), 0),
      ).rejects.toThrow('boom');
      expect(clearTimeoutSpy).toHaveBeenCalledTimes(2);
    } finally {
      clearTimeoutSpy.mockRestore();
    }
  });
});

describe('nowSeconds', () => {
  test('returns the current Unix timestamp in whole seconds', () => {
    const before = Math.floor(Date.now() / 1000);
    const value = nowSeconds();
    const after = Math.floor(Date.now() / 1000);

    expect(Number.isInteger(value)).toBe(true);
    expect(value).toBeGreaterThanOrEqual(before);
    expect(value).toBeLessThanOrEqual(after);
  });
});

describe('sleepWithAbort', () => {
  test('resolves normally when abortSignal is undefined', async () => {
    await expect(
      sleepWithAbort({ ms: 10, abortSignal: undefined }),
    ).resolves.toBeUndefined();
  });

  test('resolves normally when abortSignal is not aborted before completion', async () => {
    const controller = new AbortController();

    await expect(
      sleepWithAbort({ ms: 10, abortSignal: controller.signal }),
    ).resolves.toBeUndefined();
  });

  test('rejects immediately when abortSignal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(
      sleepWithAbort({ ms: 1000, abortSignal: controller.signal }),
    ).rejects.toThrow('sleep aborted');
  });

  test('rejects when abortSignal aborts during the sleep', async () => {
    const controller = new AbortController();
    const pending = sleepWithAbort({
      ms: 1000,
      abortSignal: controller.signal,
    });
    const start = Date.now();

    setTimeout(() => controller.abort(), 15);

    await expect(pending).rejects.toThrow('sleep aborted');
    expect(Date.now() - start).toBeLessThan(500);
  });
});

describe('queryTags', () => {
  test('queries firstValue, allValues, and isFlag from a NostrEvent', () => {
    const event = createEventWithTags([
      ['p', 'pk-1'],
      ['p', ''],
      ['p'],
      ['p', 'pk-2'],
      ['flag'],
      ['e', 'ev-1'],
    ]);

    const pQuery = queryTags(event, 'p');
    expect(pQuery.firstValue).toBe('pk-1');
    expect(pQuery.allValues).toEqual(['pk-1', 'pk-2']);
    expect(pQuery.isFlag).toBe(true);

    const flagQuery = queryTags(event, 'flag');
    expect(flagQuery.firstValue).toBeUndefined();
    expect(flagQuery.allValues).toEqual([]);
    expect(flagQuery.isFlag).toBe(true);

    const eQuery = queryTags(event, 'e');
    expect(eQuery.firstValue).toBe('ev-1');
    expect(eQuery.allValues).toEqual(['ev-1']);
    expect(eQuery.isFlag).toBe(false);
  });

  test('works with raw tag arrays and returns empty defaults for missing tags', () => {
    const tags = [
      ['t', 'bitcoin'],
      ['t', 'nostr'],
    ];

    const tQuery = queryTags(tags, 't');
    expect(tQuery.firstValue).toBe('bitcoin');
    expect(tQuery.allValues).toEqual(['bitcoin', 'nostr']);
    expect(tQuery.isFlag).toBe(false);

    const missingQuery = queryTags(tags, 'd');
    expect(missingQuery.firstValue).toBeUndefined();
    expect(missingQuery.allValues).toEqual([]);
    expect(missingQuery.isFlag).toBe(false);
  });

  test('handles undefined source safely', () => {
    const query = queryTags(undefined, 'p');

    expect(query.firstValue).toBeUndefined();
    expect(query.allValues).toEqual([]);
    expect(query.isFlag).toBe(false);
  });

  test('handles empty source array and ignores empty inner tag arrays', () => {
    const emptyQuery = queryTags([], 'p');
    expect(emptyQuery.firstValue).toBeUndefined();
    expect(emptyQuery.allValues).toEqual([]);
    expect(emptyQuery.isFlag).toBe(false);

    const innerEmptyQuery = queryTags([[], ['p', 'pk-1']], 'p');
    expect(innerEmptyQuery.firstValue).toBe('pk-1');
    expect(innerEmptyQuery.allValues).toEqual(['pk-1']);
    expect(innerEmptyQuery.isFlag).toBe(false);
  });

  test('handles duplicate flag and valued tags with the same name', () => {
    const query = queryTags([['flag'], ['flag', 'val']], 'flag');

    expect(query.firstValue).toBeUndefined();
    expect(query.allValues).toEqual(['val']);
    expect(query.isFlag).toBe(true);
  });

  test('returns empty defaults when event tags is not an array', () => {
    const malformedEvent = {
      ...createEventWithTags([]),
      tags: 'not-an-array' as unknown as string[][],
    };

    const query = queryTags(malformedEvent, 'p');
    expect(query.firstValue).toBeUndefined();
    expect(query.allValues).toEqual([]);
    expect(query.isFlag).toBe(false);
  });
});
