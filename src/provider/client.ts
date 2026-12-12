/**
 * Provider API client (docs/provider-api.md). Only the calls this system needs are modelled:
 * token handling and order/create. Everything else (usage, profile, terminate) is out of scope.
 */

export interface ProviderEnvelope<T = unknown> {
  code: string;
  msg: string;
  subCode?: string;
  subMsg?: string;
  data?: T;
}

export interface CreateOrderRequest {
  productCode: string;
  /** Our per-eSIM order number, echoed back by the provider (max 100 characters). */
  channelOrderNo: string;
  /** Re-sent unchanged on every retry of the same purchase. */
  idempotencyKey: string;
  email?: string;
}

export interface ProviderClient {
  createOrder(request: CreateOrderRequest): Promise<ProviderEnvelope<{ orderNo: string }>>;
}

/** The call may or may not have reached the provider: the caller must retry with the SAME key. */
export class ProviderTimeoutError extends Error {
  constructor(message = 'Provider request timed out') {
    super(message);
    this.name = 'ProviderTimeoutError';
  }
}

export const PROVIDER_OK = '0000';
const TOKEN_EXPIRED = '2003';
const TOKEN_UNKNOWN = '2004';
const REQUEST_TIMEOUT_MS = 10_000;
const TOKEN_SAFETY_MARGIN_MS = 60_000;
const MS_PER_SECOND = 1000;

type FetchFn = typeof fetch;

export interface HttpProviderOptions {
  baseUrl: string;
  accountId: string;
  secret: string;
  fetchFn?: FetchFn;
  now?: () => number;
}

/** Real HTTP client. Not exercised against a live provider: there is no sandbox. */
export class HttpProviderClient implements ProviderClient {
  private token: { value: string; expiresAt: number } | null = null;
  private readonly fetchFn: FetchFn;
  private readonly now: () => number;

  constructor(private readonly options: HttpProviderOptions) {
    this.fetchFn = options.fetchFn ?? fetch;
    this.now = options.now ?? Date.now;
  }

  async createOrder(request: CreateOrderRequest) {
    let response = await this.post<{ orderNo: string }>('/eSIMApi/v2/order/create', request);
    if (response.code === TOKEN_EXPIRED || response.code === TOKEN_UNKNOWN) {
      this.token = null;
      response = await this.post<{ orderNo: string }>('/eSIMApi/v2/order/create', request);
    }
    return response;
  }

  private async accessToken(): Promise<string> {
    if (this.token && this.token.expiresAt > this.now()) return this.token.value;
    const response = await this.send<{ accessToken: string; expires: number }>('/oauth/token', {
      accountId: this.options.accountId,
      secret: this.options.secret,
    });
    if (response.code !== PROVIDER_OK || !response.data) {
      throw new Error(`Provider token request failed: ${response.code} ${response.msg}`);
    }
    this.token = {
      value: response.data.accessToken,
      expiresAt: this.now() + response.data.expires * MS_PER_SECOND - TOKEN_SAFETY_MARGIN_MS,
    };
    return this.token.value;
  }

  private async post<T>(path: string, body: unknown): Promise<ProviderEnvelope<T>> {
    return this.send<T>(path, body, await this.accessToken());
  }

  private async send<T>(path: string, body: unknown, token?: string): Promise<ProviderEnvelope<T>> {
    try {
      const response = await this.fetchFn(`${this.options.baseUrl}${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json;charset=UTF-8',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      return (await response.json()) as ProviderEnvelope<T>;
    } catch (error) {
      throw new ProviderTimeoutError(error instanceof Error ? error.message : String(error));
    }
  }
}
