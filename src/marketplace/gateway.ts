import type { IngestOrderInput } from '../services/orders.js';

/**
 * Outbound side of Shopee and Lazada. These are our own narrow interfaces: the real adapters
 * (OAuth, signing, platform field names) are not built because there are no credentials and the
 * platform payloads were not verified. See README "What is stubbed".
 */

export interface PushPriceRequest {
  channel: 'SHOPEE' | 'LAZADA';
  sku: string;
  /** The platform's own id for the variation, once the listing is published. */
  externalId: string | null;
  priceSen: number;
}

export interface MarketplaceGateway {
  pushPrice(request: PushPriceRequest): Promise<void>;
  /** Polling fallback: orders created since a time, already mapped to our input shape. */
  fetchOrders(channel: 'SHOPEE' | 'LAZADA', since: Date): Promise<IngestOrderInput[]>;
}

export class InMemoryMarketplaceGateway implements MarketplaceGateway {
  readonly pushed: PushPriceRequest[] = [];
  readonly polled: IngestOrderInput[] = [];
  failPushes = 0;

  async pushPrice(request: PushPriceRequest): Promise<void> {
    if (this.failPushes > 0) {
      this.failPushes -= 1;
      throw new Error('marketplace unavailable');
    }
    this.pushed.push(request);
  }

  async fetchOrders(channel: 'SHOPEE' | 'LAZADA', since: Date): Promise<IngestOrderInput[]> {
    return this.polled.filter((o) => o.channel === channel && (o.placedAt ?? since) >= since);
  }
}
