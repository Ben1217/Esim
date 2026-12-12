import {
  PROVIDER_OK,
  ProviderTimeoutError,
  type CreateOrderRequest,
  type ProviderClient,
  type ProviderEnvelope,
} from './client.js';

const ORDER_NO_PREFIX = 'PV';

/**
 * In-memory provider for tests and the demo. It honours idempotency keys the way the real one
 * is documented to: the same key never buys a second eSIM.
 */
export class StubProviderClient implements ProviderClient {
  /** Every call received, including retries. */
  readonly calls: CreateOrderRequest[] = [];
  /** Distinct eSIMs "bought" (one per idempotency key). */
  readonly bought = new Map<string, { orderNo: string; request: CreateOrderRequest }>();
  private scripted: Array<
    { kind: 'envelope'; envelope: ProviderEnvelope } | { kind: 'timeout'; reachedProvider: boolean }
  > = [];
  private counter = 0;

  /** The next call answers with this error envelope instead of buying. */
  failNext(code: string, subCode?: string): this {
    this.scripted.push({ kind: 'envelope', envelope: { code, msg: 'scripted failure', subCode } });
    return this;
  }

  /** The next call times out; `reachedProvider` says whether the eSIM was bought anyway. */
  timeoutNext(reachedProvider: boolean): this {
    this.scripted.push({ kind: 'timeout', reachedProvider });
    return this;
  }

  async createOrder(request: CreateOrderRequest): Promise<ProviderEnvelope<{ orderNo: string }>> {
    this.calls.push(request);
    const next = this.scripted.shift();
    if (next?.kind === 'envelope') return next.envelope as ProviderEnvelope<{ orderNo: string }>;
    if (next?.kind === 'timeout') {
      if (next.reachedProvider) this.buy(request);
      throw new ProviderTimeoutError();
    }
    return {
      code: PROVIDER_OK,
      msg: 'success',
      data: { orderNo: this.buy(request) },
    };
  }

  private buy(request: CreateOrderRequest): string {
    const existing = this.bought.get(request.idempotencyKey);
    if (existing) return existing.orderNo;
    this.counter += 1;
    const orderNo = `${ORDER_NO_PREFIX}${String(this.counter).padStart(10, '0')}`;
    this.bought.set(request.idempotencyKey, { orderNo, request });
    return orderNo;
  }
}
