import { describe, expect, test } from 'bun:test';
import type { JSONRPCMessage } from '@contextvm/mcp-sdk/types.js';
import { injectAuthPubkey, stripAuthPubkey } from './utils.js';

describe('stripAuthPubkey', () => {
  test('removes authPubkey from params._meta and top-level _meta', () => {
    const message = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'x', _meta: { authPubkey: 'forged', keep: 1 } },
      _meta: { authPubkey: 'forged' },
    } as unknown as JSONRPCMessage;
    stripAuthPubkey(message);
    expect(message).toEqual({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'x', _meta: { keep: 1 } },
      _meta: {},
    } as unknown as JSONRPCMessage);
  });

  test('leaves messages without _meta untouched', () => {
    const message: JSONRPCMessage = {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    };
    stripAuthPubkey(message);
    expect(message).toEqual({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });
  });
});

describe('injectAuthPubkey', () => {
  test('creates params._meta when the request has no params', () => {
    const message: JSONRPCMessage = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
    };
    injectAuthPubkey(message, 'user');
    expect(message).toEqual({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: { _meta: { authPubkey: 'user' } },
    });
  });

  test('adds to an existing _meta', () => {
    const message: JSONRPCMessage = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'x', _meta: { clientPubkey: 'transport' } },
    };
    injectAuthPubkey(message, 'user');
    expect(
      (message as { params: { _meta: Record<string, unknown> } }).params._meta,
    ).toEqual({ clientPubkey: 'transport', authPubkey: 'user' });
  });
});
