import { describe, expect, test } from 'bun:test';
import { TransportKeyBindingStore } from './transport-key-binding-store.js';

const now = 1_000;

function binding(identity: string, eventId: string, createdAt = now) {
  return { identity, exp: createdAt + 100, eventId, createdAt };
}

describe('TransportKeyBindingStore', () => {
  test('returns a binding until it expires', () => {
    const store = new TransportKeyBindingStore();
    store.bind('t1', binding('u1', 'e1'), now);
    expect(store.getValidBinding('t1', now)?.identity).toBe('u1');
    expect(store.getValidBinding('t1', now + 100)).toBeUndefined();
  });

  test('renews a binding for the same identity', () => {
    const store = new TransportKeyBindingStore();
    store.bind('t1', binding('u1', 'e1'), now);
    const result = store.bind('t1', binding('u1', 'e2', now + 50), now + 50);
    expect(result.ok).toBe(true);
    expect(store.getValidBinding('t1', now + 120)?.eventId).toBe('e2');
  });

  test('rejects a second identity for the same transport key, even after expiry', () => {
    const store = new TransportKeyBindingStore();
    store.bind('t1', binding('u1', 'e1'), now);
    const result = store.bind('t1', binding('u2', 'e2', now + 200), now + 200);
    expect(result.ok).toBe(false);
    expect(store.getValidBinding('t1', now + 200)).toBeUndefined();
  });

  test('evicts the least recently used binding when full', () => {
    const store = new TransportKeyBindingStore(2);
    store.bind('t1', binding('u1', 'e1'), now);
    store.bind('t2', binding('u2', 'e2'), now);
    store.bind('t3', binding('u3', 'e3'), now);
    expect(store.getValidBinding('t1', now)).toBeUndefined();
    expect(store.size).toBe(2);
  });

  test('an ended binding cannot be restored with the event that created it', () => {
    const store = new TransportKeyBindingStore();
    store.bind('t1', binding('u1', 'e1'), now);
    expect(store.endBinding('t1', now + 1)).toBe(true);
    expect(store.getValidBinding('t1', now + 1)).toBeUndefined();
    expect(store.bind('t1', binding('u1', 'e1'), now + 2).ok).toBe(false);
  });

  test('an ended binding cannot be restored with an earlier renewal event', () => {
    const store = new TransportKeyBindingStore();
    store.bind('t1', binding('u1', 'e1'), now);
    store.bind('t1', binding('u1', 'e2', now + 10), now + 10);
    store.endBinding('t1', now + 20);
    expect(store.bind('t1', binding('u1', 'e1'), now + 30).ok).toBe(false);
    expect(store.bind('t1', binding('u1', 'e2', now + 10), now + 30).ok).toBe(
      false,
    );
  });

  test('a fresh authorization issued after the end binds again', () => {
    const store = new TransportKeyBindingStore();
    store.bind('t1', binding('u1', 'e1'), now);
    store.endBinding('t1', now + 20);
    expect(store.bind('t1', binding('u1', 'e3', now + 21), now + 21).ok).toBe(
      true,
    );
  });

  test('an end survives eviction of the binding record', () => {
    const store = new TransportKeyBindingStore(1);
    store.bind('t1', binding('u1', 'e1'), now);
    store.endBinding('t1', now + 1);
    store.bind('t2', binding('u2', 'e2'), now + 1);
    expect(store.bind('t1', binding('u1', 'e1'), now + 2).ok).toBe(false);
  });

  test('ends every binding for an identity', () => {
    const store = new TransportKeyBindingStore();
    store.bind('t1', binding('u1', 'e1'), now);
    store.bind('t2', binding('u1', 'e2'), now);
    store.bind('t3', binding('u2', 'e3'), now);
    expect(store.endBindingsForIdentity('u1', now).sort()).toEqual([
      't1',
      't2',
    ]);
    expect(store.getValidBinding('t3', now)?.identity).toBe('u2');
  });
});
