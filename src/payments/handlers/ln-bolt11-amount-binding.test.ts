import { afterEach, describe, expect, test } from 'bun:test';
import type { RelayHandler } from '../../core/interfaces.js';
import { testBolt11 } from '../../__mocks__/bolt11-fixtures.js';
import { Bolt11ValidationError } from '../bolt11.js';
import { PMI_BITCOIN_LIGHTNING_BOLT11 } from '../pmis.js';
import type { PaymentHandlerRequest } from '../types.js';
import { LnBolt11LnbitsPaymentHandler } from './ln-bolt11-lnbits-payment-handler.js';
import { LnBolt11NwcPaymentHandler } from './ln-bolt11-nwc-payment-handler.js';

const NWC_CONNECTION =
  'nostr+walletconnect://' +
  'a'.repeat(64) +
  '?relay=wss://relay.example&secret=' +
  'b'.repeat(64);

const request = (amount: number, payReq: string): PaymentHandlerRequest => ({
  amount,
  pay_req: payReq,
  pmi: PMI_BITCOIN_LIGHTNING_BOLT11,
  requestEventId: 'e'.repeat(64),
});

/** Any relay use means the handler reached the wallet; it must not. */
const forbiddenRelay = new Proxy(
  {},
  {
    get() {
      throw new Error('wallet must not be contacted');
    },
  },
) as RelayHandler;

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('BOLT11 amount binding in built-in handlers', () => {
  test('NWC handler declines an invoice encoding another amount before any wallet action', async () => {
    globalThis.fetch = (() => {
      throw new Error('wallet must not be contacted');
    }) as unknown as typeof fetch;
    const handler = new LnBolt11NwcPaymentHandler({
      nwcConnectionString: NWC_CONNECTION,
      relayHandler: forbiddenRelay,
    });
    const oversized = testBolt11({ sats: 5000, expirySeconds: 600 });

    expect(handler.canHandle(request(5, oversized))).toBe(false);
    await expect(handler.handle(request(5, oversized))).rejects.toThrow(
      Bolt11ValidationError,
    );
  });

  test('NWC handler declines an expired invoice and accepts a matching one', () => {
    const handler = new LnBolt11NwcPaymentHandler({
      nwcConnectionString: NWC_CONNECTION,
      relayHandler: forbiddenRelay,
    });

    expect(
      handler.canHandle(
        request(
          5,
          testBolt11({
            sats: 5,
            timestamp: Math.floor(Date.now() / 1000) - 120,
            expirySeconds: 60,
          }),
        ),
      ),
    ).toBe(false);
    expect(
      handler.canHandle(request(5, testBolt11({ sats: 5, expirySeconds: 600 }))),
    ).toBe(true);
  });

  test('LNbits handler declines an invoice encoding another amount before any wallet action', async () => {
    globalThis.fetch = (() => {
      throw new Error('wallet must not be contacted');
    }) as unknown as typeof fetch;
    const handler = new LnBolt11LnbitsPaymentHandler({
      lnbitsUrl: 'https://lnbits.example',
      lnbitsAdminKey: 'key',
    });
    const oversized = testBolt11({ sats: 5000, expirySeconds: 600 });

    expect(handler.canHandle(request(5, oversized))).toBe(false);
    await expect(handler.handle(request(5, oversized))).rejects.toThrow(
      Bolt11ValidationError,
    );
  });

  test('LNbits handler declines an invoice for another network when configured', () => {
    const handler = new LnBolt11LnbitsPaymentHandler({
      lnbitsUrl: 'https://lnbits.example',
      lnbitsAdminKey: 'key',
      network: 'bitcoin',
    });

    expect(
      handler.canHandle(
        request(5, testBolt11({ sats: 5, network: 'tb', expirySeconds: 600 })),
      ),
    ).toBe(false);
  });
});
