import { describe, expect, test } from 'bun:test';
import type { NostrEvent } from 'nostr-tools';
import type { JSONRPCMessage } from '@contextvm/mcp-sdk/types.js';
import {
  getNostrEventTag,
  mcpToNostrEvent,
  nostrEventToMcpMessage,
} from './serializers.js';

const SAMPLE_PUBKEY = 'a'.repeat(64);
const SAMPLE_EVENT_ID = 'b'.repeat(64);
const SAMPLE_SIG = 'c'.repeat(128);

function createNostrEvent(
  content: string,
  tags: NostrEvent['tags'] = [],
): NostrEvent {
  return {
    id: SAMPLE_EVENT_ID,
    pubkey: SAMPLE_PUBKEY,
    created_at: 1700000000,
    kind: 25910,
    tags,
    content,
    sig: SAMPLE_SIG,
  };
}

describe('mcpToNostrEvent', () => {
  test('serializes an MCP request into an unsigned Nostr event with default empty tags', () => {
    const request: JSONRPCMessage = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
    };
    const before = Math.floor(Date.now() / 1000);
    const event = mcpToNostrEvent(request, SAMPLE_PUBKEY, 25910);
    const after = Math.floor(Date.now() / 1000);

    expect(event.pubkey).toBe(SAMPLE_PUBKEY);
    expect(event.kind).toBe(25910);
    expect(event.tags).toEqual([]);
    expect(event.content).toBe(JSON.stringify(request));
    expect(event.created_at).toBeGreaterThanOrEqual(before);
    expect(event.created_at).toBeLessThanOrEqual(after);
    expect('id' in event).toBe(false);
    expect('sig' in event).toBe(false);
  });

  test('preserves provided tags and serializes response payloads', () => {
    const response: JSONRPCMessage = {
      jsonrpc: '2.0',
      id: 'req-42',
      result: { ok: true },
    };
    const tags = [
      ['p', SAMPLE_PUBKEY],
      ['e', SAMPLE_EVENT_ID],
    ];
    const event = mcpToNostrEvent(response, SAMPLE_PUBKEY, 25910, tags);

    expect(event.tags).toEqual(tags);
    expect(JSON.parse(event.content)).toEqual(response);
  });

  test('serializes JSON-RPC notifications without an id', () => {
    const notification: JSONRPCMessage = {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    };
    const event = mcpToNostrEvent(notification, SAMPLE_PUBKEY, 25910);

    expect(JSON.parse(event.content)).toEqual(notification);
  });
});

describe('nostrEventToMcpMessage', () => {
  test('deserializes valid JSON event content into an MCP message', () => {
    const request: JSONRPCMessage = {
      jsonrpc: '2.0',
      id: 7,
      method: 'ping',
    };
    const event = createNostrEvent(JSON.stringify(request));

    expect(nostrEventToMcpMessage(event)).toEqual(request);
  });

  test('round-trips a message serialized with mcpToNostrEvent', () => {
    const original: JSONRPCMessage = {
      jsonrpc: '2.0',
      id: 'round-trip',
      method: 'tools/call',
      params: { name: 'echo', arguments: { text: 'hello' } },
    };
    const unsigned = mcpToNostrEvent(original, SAMPLE_PUBKEY, 25910);
    const signed: NostrEvent = {
      ...unsigned,
      id: SAMPLE_EVENT_ID,
      sig: SAMPLE_SIG,
    };

    expect(nostrEventToMcpMessage(signed)).toEqual(original);
  });

  test('returns null for malformed JSON content', () => {
    const event = createNostrEvent('{not valid json');

    expect(nostrEventToMcpMessage(event)).toBeNull();
  });

  test('returns null for empty string content', () => {
    const event = createNostrEvent('');

    expect(nostrEventToMcpMessage(event)).toBeNull();
  });

  test('returns parsed non-object valid JSON values without schema validation', () => {
    expect(nostrEventToMcpMessage(createNostrEvent('null'))).toBeNull();
    expect(nostrEventToMcpMessage(createNostrEvent('42')) as unknown).toBe(42);
  });
});

describe('getNostrEventTag', () => {
  test('returns the value of a matching tag', () => {
    const tags: NostrEvent['tags'] = [
      ['e', 'event-1'],
      ['p', 'pubkey-1'],
      ['d', 'identifier-1'],
    ];

    expect(getNostrEventTag(tags, 'e')).toBe('event-1');
    expect(getNostrEventTag(tags, 'p')).toBe('pubkey-1');
    expect(getNostrEventTag(tags, 'd')).toBe('identifier-1');
  });

  test('returns the first matching tag value when duplicates exist', () => {
    const tags: NostrEvent['tags'] = [
      ['p', 'first-pubkey'],
      ['p', 'second-pubkey'],
    ];

    expect(getNostrEventTag(tags, 'p')).toBe('first-pubkey');
  });

  test('returns undefined when the tag is missing or tags array is empty', () => {
    expect(getNostrEventTag([], 'p')).toBeUndefined();
    expect(getNostrEventTag([['e', 'event-1']], 'p')).toBeUndefined();
  });

  test('returns undefined when a matching flag tag has no value', () => {
    expect(getNostrEventTag([['flag']], 'flag')).toBeUndefined();
  });

  test('returns an empty string when a matching tag has an empty value', () => {
    expect(getNostrEventTag([['p', '']], 'p')).toBe('');
  });
});
