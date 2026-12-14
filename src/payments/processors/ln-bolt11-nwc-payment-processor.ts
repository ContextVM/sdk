import type { RelayHandler } from '../../core/interfaces.js';
import type {
  PaymentProcessor,
  PaymentProcessorCreateParams,
  PaymentProcessorVerifyParams,
} from '../types.js';
import { PMI_BITCOIN_LIGHTNING_BOLT11 } from '../pmis.js';
import { parseNwcConnectionString } from '../nip47/connection.js';
import { NwcClient } from '../nip47/nwc-client.js';
import type {
  NwcConnection,
  NwcInvoiceResult,
  NwcMakeInvoiceParams,
  NwcNotificationPayload,
  NwcResponse,
} from '../nip47/types.js';
import { ApplesauceRelayPool } from '../../relay/applesauce-relay-pool.js';
import { createLogger, type Logger } from '../../core/utils/logger.js';
import { satsToMsats } from '../nip47/utils.js';
import { assertBolt11Amount, decodeBolt11 } from '../bolt11.js';
import { LruCache } from '../../core/utils/lru-cache.js';
import { sleepWithAbort } from '../../core/utils/utils.js';

export interface NwcClientLike {
  request<M extends string, P, R>(params: {
    method: M;
    request: { method: M; params: P };
    resultType: M;
  }): Promise<NwcResponse<M, R>>;
  fetchInfoNotificationTypes(): Promise<ReadonlySet<string>>;
  subscribeNotifications(params: {
    onNotification: (payload: NwcNotificationPayload) => void;
  }): Promise<() => void>;
}

export interface LnBolt11NwcPaymentProcessorOptions {
  /** NIP-47 `nostr+walletconnect://...` connection string. */
  nwcConnectionString: string;
  /** Optional pre-parsed connection for tests or advanced integrations. */
  connection?: NwcConnection;
  /** Optional relay handler to reuse; defaults to an ApplesauceRelayPool built from the connection relays. */
  relayHandler?: RelayHandler;
  /** Optional injected NWC client for tests or custom transports. */
  nwcClient?: NwcClientLike;

  /** Fallback TTL in seconds if wallet does not provide expires_at. @default 300 */
  ttlSeconds?: number;
  /** `make_invoice.expiry` in seconds. @default ttlSeconds */
  invoiceExpirySeconds?: number;
  /** Poll interval for `lookup_invoice`. @default 1500 */
  pollIntervalMs?: number;
  /** Per-request response timeout. @default 60_000 */
  responseTimeoutMs?: number;

  /**
   * Controls whether payment verification uses NWC notifications.
   *
   * - `false`: always poll using `lookup_invoice`.
   * - `true`: verify using `payment_received` notifications only.
   * - `undefined` (default): best-effort auto-detect on first use via the wallet's info event.
   */
  enableNotificationVerification?: boolean;

  /**
   * Maximum number of in-flight invoice verifications to dedupe.
   *
   * This is a scalability and relay-load guardrail.
   * @default 5000
   */
  maxInFlightVerifications?: number;

  /**
   * Maximum number of invoice->payment_hash mappings to cache.
   *
   * This reduces the need to rely on invoice-string lookups when wallets support payment_hash.
   * @default 10000
   */
  invoiceHashCacheSize?: number;
}

/**
 * CEP-8 server payment processor for PMI `bitcoin-lightning-bolt11` backed by NIP-47 (NWC).
 */
export class LnBolt11NwcPaymentProcessor implements PaymentProcessor {
  public readonly pmi = PMI_BITCOIN_LIGHTNING_BOLT11;

  private readonly nwc: NwcClientLike;
  private readonly ttlSeconds: number;
  private readonly invoiceExpirySeconds: number;
  private readonly pollIntervalMs: number;
  private readonly logger: Logger;

  private notificationVerificationEnabled: boolean;
  private initNotificationsPromise: Promise<void> | undefined;
  private notificationsSubscribePromise: Promise<void> | undefined;

  private notificationsUnsubscribe: (() => void) | undefined;
  private readonly notificationWaiters = new Map<
    string,
    Array<(paymentHash: string) => void>
  >();

  // Dedupe concurrent verifyPayment() calls for the same pay_req to avoid amplifying
  // relay + wallet load under duplicate delivery.
  private readonly inFlightVerifications: LruCache<
    Promise<{ _meta?: Record<string, unknown> }>
  >;

  // Cache invoice -> payment_hash when wallets provide it.
  private readonly invoiceHashCache: LruCache<string>;

  public constructor(options: LnBolt11NwcPaymentProcessorOptions) {
    const connection =
      options.connection ??
      parseNwcConnectionString(options.nwcConnectionString);
    const relayHandler =
      options.relayHandler ?? new ApplesauceRelayPool([...connection.relays]);

    this.nwc =
      options.nwcClient ??
      new NwcClient({
        relayHandler,
        connection,
        responseTimeoutMs: options.responseTimeoutMs,
      });

    this.ttlSeconds = options.ttlSeconds ?? 300;
    this.invoiceExpirySeconds = options.invoiceExpirySeconds ?? this.ttlSeconds;
    this.pollIntervalMs = options.pollIntervalMs ?? 1500;
    this.logger = createLogger('payments/nwc-processor');

    this.notificationVerificationEnabled =
      options.enableNotificationVerification ?? false;
    if (options.enableNotificationVerification === undefined) {
      this.notificationVerificationEnabled = false;
      this.initNotificationsPromise = this.initNotificationsBestEffort();
    }

    this.inFlightVerifications = new LruCache<
      Promise<{ _meta?: Record<string, unknown> }>
    >(options.maxInFlightVerifications ?? 5000);
    this.invoiceHashCache = new LruCache<string>(
      options.invoiceHashCacheSize ?? 10000,
    );
  }

  private async initNotificationsBestEffort(): Promise<void> {
    try {
      const types = await this.nwc.fetchInfoNotificationTypes();
      this.notificationVerificationEnabled = types.has('payment_received');
    } catch {
      this.notificationVerificationEnabled = false;
    }
  }

  private async ensureInitResolved(): Promise<void> {
    if (!this.initNotificationsPromise) return;
    await this.initNotificationsPromise;
    this.initNotificationsPromise = undefined;
  }

  private async ensureNotificationsSubscribed(): Promise<void> {
    if (!this.notificationVerificationEnabled) return;
    if (this.notificationsUnsubscribe) return;
    // Memoize the in-flight subscribe: concurrent verifications racing here
    // would each subscribe, and only the last unsubscribe handle is kept —
    // the first subscription would leak for the process lifetime.
    if (!this.notificationsSubscribePromise) {
      this.notificationsSubscribePromise = this.nwc
        .subscribeNotifications({
          onNotification: (payload) => {
            if (payload.notification_type !== 'payment_received') return;
            const paymentHash = (
              payload.notification as { payment_hash?: unknown }
            )?.payment_hash;
            if (typeof paymentHash !== 'string' || paymentHash.length === 0)
              return;

            const waiters = this.notificationWaiters.get(paymentHash);
            if (!waiters || waiters.length === 0) return;
            this.notificationWaiters.delete(paymentHash);
            for (const w of waiters) w(paymentHash);
          },
        })
        .then((unsubscribe) => {
          this.notificationsUnsubscribe = unsubscribe;
        })
        .finally(() => {
          // Always clear: on success the unsubscribe handle gates re-entry, on
          // failure the next call retries. Retaining a resolved promise would
          // make a future re-entry (after the handle is released) silently
          // skip resubscribing.
          this.notificationsSubscribePromise = undefined;
        });
    }
    await this.notificationsSubscribePromise;
  }

  private computeNextDelayMs(params: { attempt: number }): number {
    // Prefer fast early checks (most invoices settle quickly), then back off.
    // Keep a floor for legacy configs that rely on a predictable pollIntervalMs.
    const scheduleMs = [500, 750, 1000, 1500, 2500, 4000, 6500, 10_000, 15_000];

    const base = scheduleMs[Math.min(params.attempt, scheduleMs.length - 1)];
    const flooredBase = Math.max(this.pollIntervalMs, base);

    // Add small jitter to avoid stampeding on shared relay/wallet infra.
    const jitter = Math.floor(Math.random() * 250);
    return flooredBase + jitter;
  }

  private isSettledInvoice(result: NwcInvoiceResult | null): boolean {
    if (!result) return false;
    if (result.state === 'settled') return true;
    if (typeof result.settled_at === 'number' && result.settled_at > 0)
      return true;
    return false;
  }

  private getReceiptFromInvoiceResult(params: {
    result: NwcInvoiceResult | null;
    requestEventId: string;
  }): string {
    const { result, requestEventId } = params;

    // Prefer stable identifiers; avoid leaking preimage.
    if (
      typeof result?.payment_hash === 'string' &&
      result.payment_hash.length > 0
    ) {
      return result.payment_hash;
    }

    // Some wallets do not provide `payment_hash` on lookup results. Still produce a stable
    // settlement identifier string for correlation.
    const settledAt =
      typeof result?.settled_at === 'number' ? result.settled_at : undefined;
    return `settled:${requestEventId}${settledAt ? `:${settledAt}` : ''}`;
  }

  public async createPaymentRequired(
    params: PaymentProcessorCreateParams,
  ): Promise<{
    amount: number;
    pay_req: string;
    description?: string;
    pmi: string;
    ttl?: number;
  }> {
    const request: NwcMakeInvoiceParams = {
      amount: satsToMsats(params.amount),
      description: params.description,
      expiry: this.invoiceExpirySeconds,
    };

    const response = await this.nwc.request({
      method: 'make_invoice',
      resultType: 'make_invoice',
      request: { method: 'make_invoice', params: request },
    });

    if (response.error) {
      throw new Error(
        `NWC make_invoice failed: ${response.error.code} (${response.error.message})`,
      );
    }

    const invoice = (response.result as NwcInvoiceResult | null)?.invoice;
    if (!invoice) {
      throw new Error('NWC make_invoice returned no invoice');
    }
    // Never advertise an invoice the wallet issued for another amount.
    assertBolt11Amount(invoice, { amountSats: params.amount });

    const paymentHash = (response.result as NwcInvoiceResult | null)
      ?.payment_hash;
    if (typeof paymentHash === 'string' && paymentHash.length > 0) {
      this.invoiceHashCache.set(invoice, paymentHash);
    }

    // Keep TTL simple and predictable. Some providers return non-standard `expires_at`.
    const ttl = this.ttlSeconds;

    return {
      amount: params.amount,
      pay_req: invoice,
      description: params.description,
      pmi: this.pmi,
      ttl,
    };
  }

  public async verifyPayment(
    params: PaymentProcessorVerifyParams,
  ): Promise<{ _meta?: Record<string, unknown> }> {
    await this.ensureInitResolved();
    const existing = this.inFlightVerifications.get(params.pay_req);
    if (existing) {
      return await existing;
    }

    const run = this.verifyPaymentInternal(params).finally(() => {
      this.inFlightVerifications.delete(params.pay_req);
    });
    this.inFlightVerifications.set(params.pay_req, run);
    return await run;
  }

  private async verifyPaymentInternal(
    params: PaymentProcessorVerifyParams,
  ): Promise<{ _meta?: Record<string, unknown> }> {
    if (this.notificationVerificationEnabled) {
      return await this.verifyPaymentWithNotifications(params);
    }

    // Note: server-payments middleware already bounds overall time by the `ttl` it emitted.
    // We still keep this loop tight and predictable.
    let attempt = 0;
    while (true) {
      if (params.abortSignal?.aborted) {
        throw new Error('verifyPayment aborted');
      }

      const cachedPaymentHash = this.invoiceHashCache.get(params.pay_req);

      const response = await this.nwc.request({
        method: 'lookup_invoice',
        resultType: 'lookup_invoice',
        request: {
          method: 'lookup_invoice',
          params: cachedPaymentHash
            ? { payment_hash: cachedPaymentHash }
            : { invoice: params.pay_req },
        },
      });

      if (response.error) {
        // NOT_FOUND can happen if the wallet is lagging; treat as pending.
        if (response.error.code !== 'NOT_FOUND') {
          throw new Error(
            `NWC lookup_invoice failed: ${response.error.code} (${response.error.message})`,
          );
        }
      } else {
        const result = response.result as NwcInvoiceResult | null;
        this.logger.debug('lookup_invoice result', {
          requestEventId: params.requestEventId,
          state: result?.state,
          hasPreimage: Boolean(result?.preimage),
          hasSettledAt: typeof result?.settled_at === 'number',
          hasPaymentHash: Boolean(result?.payment_hash),
        });

        if (
          !cachedPaymentHash &&
          typeof result?.payment_hash === 'string' &&
          result.payment_hash.length > 0
        ) {
          this.invoiceHashCache.set(params.pay_req, result.payment_hash);
        }

        if (this.isSettledInvoice(result)) {
          // Prefer payment_hash as a stable identifier (avoid exposing preimages).
          const paymentHash = this.getReceiptFromInvoiceResult({
            result,
            requestEventId: params.requestEventId,
          });
          return { _meta: { payment_hash: paymentHash } };
        }

        const state = result?.state;
        if (state === 'expired' || state === 'failed') {
          throw new Error(`Invoice ${state}`);
        }
      }

      const delayMs = this.computeNextDelayMs({ attempt });
      attempt += 1;
      await sleepWithAbort({ ms: delayMs, abortSignal: params.abortSignal });
    }
  }

  /**
   * Reads the payment hash from the invoice itself, for wallets that omit
   * `payment_hash` from `make_invoice` or when the cache no longer holds it.
   */
  private paymentHashFromInvoice(invoice: string): string | undefined {
    try {
      const { paymentHash } = decodeBolt11(invoice);
      this.invoiceHashCache.set(invoice, paymentHash);
      return paymentHash;
    } catch {
      return undefined;
    }
  }

  private async verifyPaymentWithNotifications(
    params: PaymentProcessorVerifyParams,
  ): Promise<{ _meta?: Record<string, unknown> }> {
    await this.ensureNotificationsSubscribed();

    if (params.abortSignal?.aborted) {
      throw new Error('verifyPayment aborted');
    }

    const paymentHash =
      this.invoiceHashCache.get(params.pay_req) ??
      this.paymentHashFromInvoice(params.pay_req);
    if (!paymentHash) {
      throw new Error('NWC notification verification requires payment_hash');
    }

    const got = await new Promise<string>((resolve, reject) => {
      const existing = this.notificationWaiters.get(paymentHash);
      const waiters = existing ?? [];
      waiters.push(resolve);
      this.notificationWaiters.set(paymentHash, waiters);

      if (!params.abortSignal) return;
      const abortSignal = params.abortSignal;

      const onAbort = () => {
        abortSignal.removeEventListener('abort', onAbort);

        // Remove this waiter so future notifications don't leak memory.
        const current = this.notificationWaiters.get(paymentHash);
        if (current) {
          const next = current.filter((w) => w !== resolve);
          if (next.length === 0) this.notificationWaiters.delete(paymentHash);
          else this.notificationWaiters.set(paymentHash, next);
        }

        reject(new Error('verifyPayment aborted'));
      };
      abortSignal.addEventListener('abort', onAbort, { once: true });
    });

    return { _meta: { payment_hash: got } };
  }
}
