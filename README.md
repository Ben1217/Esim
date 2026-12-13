# eSIM product and order management

A TypeScript backend that groups a 570-product eSIM catalogue into listings for three channels
(own website, Shopee MY, Lazada MY), prices them, takes orders, buys eSIMs from a provider,
delivers them, handles refunds and reports profit.

Everything the provider, Shopee and Lazada would do is **stubbed** (no credentials were
available): see [What is stubbed](#what-is-stubbed). The business logic, the database and the
HTTP API are real and tested against a real PostgreSQL.

## Contents

1. [Quick start](#quick-start)
2. [Tests](#tests)
3. [Stack and why](#stack-and-why)
4. [Catalogue profile](#catalogue-profile)
5. [Listing grouping](#listing-grouping)
6. [Database structure](#database-structure)
7. [Orders, idempotency and fulfilment](#orders-idempotency-and-fulfilment)
8. [Refunds](#refunds)
9. [Profit and reporting](#profit-and-reporting)
10. [API](#api)
11. [What is stubbed](#what-is-stubbed)
12. [Assumptions](#assumptions)
13. [Known gaps and next steps](#known-gaps-and-next-steps)

## Quick start

Requirements: Node 24 (developed on v24.14) and npm. Docker is optional.

```bash
npm install
cp .env.example .env          # local-dev placeholders only; edit if you like
npm run db:generate           # generate the Prisma client into src/generated

# PostgreSQL, one of:
docker compose up -d          # postgres:16 on port 5433 (user/password/db: esim), also creates esim_test
npm run db:up                 # no Docker: starts a local PostgreSQL from the embedded-postgres package

npm run db:migrate            # prisma migrate deploy
npm run db:seed               # loads the 570 products, builds listings for all 3 channels (idempotent)
npm run dev                   # http://localhost:3000, GET /health
```

Environment variables (names only, see `.env.example`): `DATABASE_URL`, `TEST_DATABASE_URL`,
`PORT`, `PRICING_MARKUP` (1.5), `PRICING_USD_MYR_RATE` (4.00), `PROVIDER_BASE_URL`,
`PROVIDER_ACCOUNT_ID`, `PROVIDER_SECRET`, `PROVIDER_WEBHOOK_SECRET`, `MARKETPLACE_WEBHOOK_SECRET`,
`ADMIN_API_KEY`, `REFUND_USED_PERCENT` (50). The pricing values only seed the database on the
first run; after that the admin API changes them.

If `npm run db:up` says port 5433 is already in use, a PostgreSQL is already running there (an earlier
`db:up`, or the Docker container): use it, or stop it first.

If `PROVIDER_SECRET` is empty the server uses the in-memory provider stub, so nothing is bought.

Useful scripts:

| Script                                                | What it does                                                                                                                    |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `npm run catalogue:profile`                           | Profiles `data/provider-products.json` (counts, allowances, days, cost spread, absent fields)                                   |
| `npm run listings:print`                              | Prints the generated listings of every channel as Markdown, with limit violations (none). `-- --channel=SHOPEE`, `-- --summary` |
| `npm run typecheck`, `npm run lint`, `npm run format` | TypeScript strict, ESLint, Prettier                                                                                             |

## Tests

```bash
npm test                 # all tests
npm run test:coverage    # with coverage (about 91% statements, 81% branches when last run)
```

The database tests need no setup: `tests/globalSetup.ts` uses `TEST_DATABASE_URL` if a server
answers there, otherwise it starts a throwaway embedded PostgreSQL in `.pgdata-test`, then applies
the real migrations. Files run one after another because they share that database.

| File                                         | Covers                                                                                                                                                                                                                                                                     |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `money`, `catalogue`, `pricing`, `signature` | Integer money and rounding, catalogue parsing and anomalies, override rules, the provider's MD5 signature                                                                                                                                                                  |
| `grouping`                                   | Every listing of every channel stays within its limits, all 570 products placed exactly once, Unlimited isolated on marketplaces, every listing a full Data × Days grid even when the catalogue has a hole                                                                 |
| `schema`                                     | The database itself rejects bad data: partial unique index (one live purchase per unit), CHECK constraints, unique keys                                                                                                                                                    |
| `pricingService`                             | Stored listings, overrides per channel, the 7× rule under concurrency, price pushes with retry (a retried older change never overwrites a newer price), markup and rate changes                                                                                            |
| `orders`                                     | Order intake, duplicate and concurrent identical orders, website key reuse, poll plus webhook, purchase retry with the same key, backoff, definitive failure, admin retry                                                                                                  |
| `providerWebhook`                            | Success and failure events, the same webhook five times in parallel, replay after delivery, webhook before the create call returns, a repeated failure during an admin retry, bad signature, unknown order, out-of-order status events, a slow or failing delivery channel |
| `refunds`                                    | The three required cases, partial refund, unit choice, Shopee and Lazada callbacks, duplicate and racing refunds, refund while the purchase is pending or in flight, write-once provider credit, who may see an eSIM                                                       |
| `profit`                                     | Hand-computed profit fixtures, estimated versus settled, settlement that already includes refunds, the report adds up to the orders                                                                                                                                        |
| `http`                                       | The API: status codes, the single error shape, signatures, the admin key, no email in logs                                                                                                                                                                                 |

## Stack and why

- **TypeScript (strict, `noUncheckedIndexedAccess`) on Node, Fastify, zod.** Fastify gives schema-first
  routes with little ceremony and raw-body access, which marketplace signatures need. zod validates
  every request with `.strict()` objects, so unknown fields are rejected, and validates the
  environment at start-up.
- **PostgreSQL, Prisma 7.10.1 (pinned) with the `pg` driver adapter.** Orders, refunds and purchases need
  transactions, row locks (`FOR UPDATE`, `SKIP LOCKED`), partial unique indexes and CHECK constraints.
  I pinned Prisma 7.10.1 because the npm `latest` tag was an 8.0.0 release candidate. Prisma cannot
  express partial indexes or CHECK constraints, so they live in a hand-written second migration
  (`20261211000100_integrity_constraints`) next to the generated one.
- **Money is an integer in minor units** (USD cents for provider cost, MYR sen for prices), never a float. Rounding is
  half-up and done with BigInt on scaled decimals; the markup and rate are stored as decimal strings.
- **Vitest** for tests, **embedded-postgres** so a reviewer without Docker can still run everything,
  ESLint and Prettier.
- Dependencies added with approval: `embedded-postgres` (a Docker-free PostgreSQL, dev only), and
  `@prisma/adapter-pg`, `pg`, `@types/pg` (Prisma 7 requires a driver adapter).

## Catalogue profile

`npm run catalogue:profile` prints this from the data:

| Destination                         | Day passes                                          | Data plans                   | Notes                                       |
| ----------------------------------- | --------------------------------------------------- | ---------------------------- | ------------------------------------------- |
| China, Thailand, Singapore, Vietnam | 60 each (1GB, 2GB, 3GB, Unlimited × 15 day options) | 42 each (1–50GB × 3–30 days) |                                             |
| Hong Kong & Macau                   | 120 (1GB, 2GB, 3GB, 100GB × days 1–30)              | 42                           | No Unlimited; the 100GB day pass is numeric |

Total 570. Cost ranges from 0.78 to 87.76 USD. Five fields the API document lists (`mccList`,
`periodType`, `limitSpeed`, `cardType`, `lastModifiedTime`) are **absent from the data**; the code
treats them as optional and detects catalogue changes with a content hash instead of
`lastModifiedTime`. Unlimited rows have no `highSpeed` value, so the allowance comes from `ruleDesc`.
One price anomaly: the China 1GB data plan costs 1.46 USD for 5 days but 1.40 USD for 7 days.
Both products are kept as given (see Assumptions).

## Listing grouping

Full generated tables: [`docs/listings.md`](docs/listings.md), reproducible with
`npm run listings:print`.

| Channel   | Listings | Products placed | Limit violations |
| --------- | -------- | --------------- | ---------------- |
| Website   | 10       | 570 / 570       | none             |
| Shopee MY | 35       | 570 / 570       | none             |
| Lazada MY | 15       | 570 / 570       | none             |

**Nothing is dropped.** Every product has a variation on every channel (SKU = channel prefix
`WEB-`/`SHP-`/`LZD-` plus the provider product code), so an admin can price and sell any of them anywhere.

**How a listing is built.** A listing is one destination and one type. Its variations form a full
grid: a contiguous run of allowances × a contiguous run of day options, with every cell present.
That is what the two-tier selector on Shopee and Lazada shows, so a buyer never picks a
combination that does not exist. Tier layout: day pass = Tier 1 _Data_, Tier 2 _Days_; data plan = Tier 1
_Days_, Tier 2 _Data_. Every listing has exactly 2 tiers.

**Within each platform's limits.** For each destination and type the grouper searches (dynamic
programming) for the split into rectangles that **minimises the number of listings**, then minimises the
sum of squared SKU counts (so the listings are balanced). A rectangle is valid only if:

| Rule                         | Website | Shopee                             | Lazada |
| ---------------------------- | ------- | ---------------------------------- | ------ |
| Tiers                        | 2       | 2                                  | 2      |
| SKUs per listing             | none    | ≤ 50                               | ≤ 60   |
| Highest ÷ lowest price       | none    | ≤ 7 (integer comparison, no float) | none   |
| Unlimited in its own listing | no      | yes                                | yes    |
| Full grid (no empty cell)    | yes     | yes                                | yes    |

The 7× rule is the one that forces Shopee splits: a 1–30 day pass spans roughly 40–80× in price, so it
is cut into day ranges (for example China 1–4, 5–9 and 10–30 days). Lazada has no ratio limit, so
it is limited only by 60 SKUs, which is why Hong Kong & Macau (120 day passes) needs two listings
and the other destinations one per type. The website has no limits, so it gets one listing per
destination and type: the simplest page for a shopper.

**Why Unlimited is its own listing on marketplaces.** An Unlimited pass is a different product to a
buyer (no daily cap) and is priced well above the 1–3GB passes for the same days, so mixing them would use up
the 7× budget on Shopee. I isolate it on both marketplaces for consistency and keep it inside the grid on the website.

Titles follow the pack's example style (for example `China Data Plan 1–5GB, 3–30 Days`, 18 SKUs, 4.3×). My
Shopee splits for China day passes differ from the pack's example: the grouper's balanced split is
equally valid, and the pack says the grouping does not have to match.

The grid rule matters once the catalogue has a hole (for example a delisted product): the grouper
then splits the listing rather than offer a Data × Days choice with no product behind it. With
today's catalogue every bucket is already a full grid, so the listings above are unaffected.

`findListingViolations` and `findPlanViolations` re-check a plan independently of the grouper
(limits, coverage and the full grid). They run in the tests and again when listings are written to
the database, so an invalid plan cannot be stored.

## Database structure

Schema: `prisma/schema.prisma`. Plain-language walk-through:

**Catalogue and prices**

- `ProviderProduct` — one row per provider product (570), with USD cost in cents, destination key
  (country codes sorted and joined, for example `HK-MO`), type, allowance, days and a content hash.
  Products that disappear from the provider are marked `DELISTED`, never deleted.
- `Listing` / `Variation` — a listing per channel and a variation per product per channel
  (unique `(channel, productId)` and unique `sku`). A variation points at exactly one product.
- `PricingConfig` — a single row (`id = 1`, CHECK) with markup and USD→MYR rate.
- `PriceOverride` — an admin price per `(channel, product)`. The default price is computed, not stored,
  so a rate change re-prices everything without an update storm. The effective price is
  `override ?? default`.
- `PriceSync` — an outbox of Shopee/Lazada price changes (`PENDING`/`SENT`) so a failed push is retried.
  Each run pushes a variation's **current** price once and marks all its pending changes sent, so a
  retried older change can never overwrite a newer price on the platform.

**Orders**

- `Order` — unique `(channel, externalOrderId)`. Stores a request hash, the exchange rate at the time
  of the order (`fxUsdMyrRate`) and the total in sen. Website `externalOrderId` is the client's `Idempotency-Key`.
- `OrderItem` — SKU, quantity and the unit price actually charged (the platform's amount on marketplaces).
- `OrderUnit` — **one row per eSIM** (`quantity` rows per item), with its own `channelOrderNo`
  (`<orderNo>-<unitNo>`), the cost snapshot, `iccid`, `qrCode` (the LPA string, so it is stored against the
  item it belongs to) and the provider's status.
- `ProviderPurchase` — an outbox row per buy attempt. Its UUID `idempotencyKey` is written **before**
  the provider is called. A partial unique index allows only one live (`PENDING`/`SENT`/`ISSUED`) purchase per unit.
- `Delivery` — unique `unitId`: a second delivery of the same eSIM cannot exist.
- `InboundEvent` — unique `(source, eventKey)`: every webhook is recorded once, with its signature result.

**Refunds and money**

- `Refund` — one request, unique `(source, requestKey)`.
- `RefundLine` — one row per refunded eSIM, unique `unitId`. Holds `buyerRefundSen` (what the buyer
  got back) and, separately, `providerCreditUsdCents` (what the provider credited us), which is `NULL` until an
  admin records it. `NULL` means "not recorded yet", `0` means "the provider credited nothing".
- `OrderSettlement` — what the channel actually pays for an order (a Shopee escrow, a Lazada finance row),
  for profit.

CHECK constraints enforce the real rules in the database (positive markup and rate, positive prices and
quantities, non-negative refund amounts), so a bug in the service cannot store nonsense.

## Orders, idempotency and fulfilment

**Receiving orders.** Website: `POST /api/v1/website/orders` with an `Idempotency-Key` header.
Shopee and Lazada: **webhook push** (`POST /api/v1/webhooks/{shopee|lazada}/orders`, HMAC-signed) **and**
a polling function (`pollMarketplaceOrders`) that reads a gateway. Both go through the same
`ingestOrder`, so an order seen by both is one order. Push is fast; polling catches missed pushes.
The polling function is tested but the running server does not schedule it, because the gateway is a stub.

**The same order twice.** `ingestOrder` inserts the order and relies on the unique
`(channel, externalOrderId)`: a second insert returns the existing order. On the website a reused key with a
**different** body answers `409` (the request hash differs). On marketplaces the platform's order id is the identity, so
a repeat returns the existing order whatever the body. Ten identical concurrent requests produce
one order, one set of units and one set of purchases (tested).

**Buying one eSIM per unit.** Order creation writes the units and a `PENDING` purchase for each, in
one transaction. A worker (`processPendingPurchases`) claims rows with `FOR UPDATE SKIP LOCKED` and a
lease, so two workers never take the same row, calls `order/create` with the stored idempotency key, and
records the result.

- **Timeout, network error or a non-definitive provider error:** the purchase stays `PENDING` and is retried with the
  **same key** after an exponential backoff. The provider treats the key as an idempotency key, so an eSIM it did buy is not bought twice.
- **Definitive failure** (provider code `1003` or `2001`, or `5000` with sub-code `4001`, `4009`, `4010`, `4013` or
  `5013`, for example an insufficient balance): the purchase and unit are marked `FAILED` and the order
  `NEEDS_ATTENTION`. Not retried automatically, since it would repeat the failure. An admin retries with
  `POST /admin/units/:id/retry-purchase`, which creates a **new** purchase with a **new** key, only when the unit has no live purchase.

**The provider webhook** (`eventType 1`). The signature is verified first (`401` on failure, nothing
changes). The event is matched to a purchase by `idempotencyKey`, then by `channelOrderNo`. The purchase row
is locked `FOR UPDATE`; an already `ISSUED` purchase is a duplicate and changes nothing. Success stores
`iccid` and the QR code on the unit and creates one `Delivery`. Failure marks the unit failed, but only
for a purchase still in flight: a repeated failure for an attempt that already failed or was cancelled
changes nothing, so it cannot undo an admin's newer retry of the same eSIM. The
response is always `{"code":"0000","msg":"success"}`, including for unknown orders and unparseable events
(so the provider does not retry forever); the raw event is kept in `InboundEvent`. A webhook that
arrives before our `order/create` call has returned is accepted, and the worker then does not buy again.
`eventType 5` status events update the provider status, and an older event never overwrites a newer one.

**Delivery.** `processDeliveries` sends each `Delivery` once through a `Notifier`: email for the website,
chat message for Shopee/Lazada (stubs). It is at-least-once towards the notifier: a crash between sending and
committing can repeat one message, never create a second eSIM. Each delivery has its own short transaction
(explicit 15 s timeout, 10 s limit per send), so a slow channel cannot push a batch past Prisma's 5 s
default, roll back the messages already sent and send them again. A failed send stays pending and the
worker logs why (never the QR code or address).

## Refunds

Supported on every channel: **before activation**, **after use** (the provider credits less) and
**partial** (1 of 3, the other 2 stay active). Entry points: Shopee/Lazada refund webhooks (signed) and the
buyer on the website (`POST /website/orders/:orderNo/refunds`).

- **Two separate amounts on every refund line.** `buyerRefundSen` is set when the refund is made.
  `providerCreditUsdCents` starts `NULL`; an admin records it later after asking the provider manually
  (`POST /admin/refund-lines/:id/provider-credit`). It can be `0`. It is **write-once** (the same value
  again is accepted as a retry, a different value gets `409`), and cannot exceed the eSIM's cost. A refund stays
  `AWAITING_PROVIDER_CREDIT` until every line has one, then becomes `SETTLED`.
- **Buyer amount.** Marketplaces must send the amount; it is split across the refunded eSIMs and cannot exceed
  what was paid. On the website, an eSIM not yet activated is refunded in full, an activated one gets
  `REFUND_USED_PERCENT` (default 50%) of the price; an admin can override the amount.
- **Which eSIMs.** Either named explicitly (`unitIds`) or by `quantity`, preferring eSIMs that have not been
  activated and then the newest, so the buyer keeps the ones in use.
- **Stopped from delivery and display.** A refunded unit becomes `REFUNDED`: a never-sent purchase is
  `CANCELLED` (the provider is never asked to sell it), a queued delivery is `CANCELLED`, and the buyer-facing
  endpoint returns `qrCode: null`. The QR code stays stored for audit but is never shown. If the provider
  issues the eSIM after the refund (it was already in flight), the eSIM is stored and the cost is real, but it is never delivered or shown.
- **Safe against duplicates.** A repeated request key returns the same refund; `RefundLine.unitId` is
  unique, so an eSIM cannot be refunded twice even by two requests racing; refunds on one order are serialised
  with `FOR UPDATE`.

## Profit and reporting

**Per order** (`GET /admin/orders/:orderNo/profit`). Currency **MYR**. Every number says where it came from:

| Number          | Source                                                                                                                                                                                                                                   |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Revenue         | `OrderSettlement` if the channel reported what it pays (Shopee escrow, Lazada finance, website payment); otherwise the order total (`revenueSource: ORDER_TOTAL`, status `ESTIMATED` on marketplaces; website `SETTLED`, no fee assumed) |
| Buyer refunds   | `RefundLine.buyerRefundSen`, skipped when the settlement is flagged `refundsReflected` (the platform already deducted them)                                                                                                              |
| Provider cost   | The cost snapshot on each unit **that was actually issued** (has an `iccid`), converted USD→MYR at the order's own `fxUsdMyrRate`                                                                                                        |
| Provider credit | `RefundLine.providerCreditUsdCents`, at the same rate; pending credits are counted and mark the profit `ESTIMATED`                                                                                                                       |

It is computed per unit so a partial refund only removes the refunded unit's revenue and cost. Rounding
remainders go to the first unit so the parts add up exactly to the order. A later exchange-rate change does not
alter old orders.

**Report** (`GET /admin/reports/profit?from=&to=&channel=`): profit and refund rate by **channel × destination**. I chose
it because the question this data answers is whether each destination is worth listing on each marketplace
after fees, refunds and the provider credits that never come back. Rows add up exactly to the sum of the order
profits (tested).

## API

JSON everywhere; every error is `{ "message": "...", "errors": { "field": ["..."] } }` (`401`, `404`,
`409`, `422`, `500`). Admin endpoints need `X-Admin-Key`.

| Endpoint                                                                       | Purpose                                                                                   |
| ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| `GET /health`                                                                  | Liveness and DB check                                                                     |
| `GET /api/v1/listings?channel=`                                                | Listings with variations and effective prices                                             |
| `POST /api/v1/website/orders`                                                  | Place an order (`Idempotency-Key` header, body `{email, name?, items:[{sku, quantity}]}`) |
| `GET /api/v1/website/orders/:orderNo/esims?email=`                             | The buyer's eSIMs (refunded ones have no QR code)                                         |
| `POST /api/v1/website/orders/:orderNo/refunds`                                 | Buyer refund (`Idempotency-Key`; `quantity` or `unitIds`)                                 |
| `POST /api/v1/webhooks/provider`                                               | Provider webhook (MD5 signature)                                                          |
| `POST /api/v1/webhooks/{shopee,lazada}/orders` and `/refunds`                  | Marketplace pushes (HMAC-SHA256 of the raw body in `X-Signature`)                         |
| `PUT / DELETE /api/v1/admin/prices/:channel/:sku`                              | Set or clear a price override                                                             |
| `PUT /api/v1/admin/pricing`                                                    | Change markup / exchange rate                                                             |
| `POST /api/v1/admin/refund-lines/:id/provider-credit`                          | Record what the provider credited                                                         |
| `POST /api/v1/admin/units/:id/retry-purchase`                                  | Retry a failed purchase                                                                   |
| `PUT /api/v1/admin/orders/:orderNo/settlement`                                 | Record a channel settlement                                                               |
| `GET /api/v1/admin/orders/:orderNo/profit`, `GET /api/v1/admin/reports/profit` | Profit                                                                                    |

**Pricing.** Default price = `round_half_up(cost_cents × markup × rate)` in sen. An override can be set per
channel and variation; Shopee overrides that would break the 7× limit are rejected with `422` (checked inside
a transaction with the listing row locked, so two simultaneous overrides cannot jointly break it). Every Shopee
or Lazada price change (override, clear, markup or rate change) writes a `PriceSync` row, and
`processPriceSyncs` pushes the variation's current effective price (not the stored one) and retries on failure.
Variations with an override keep it when the rate changes.

## What is stubbed

- **Provider:** `HttpProviderClient` implements the documented API (token cache, signing, 2003/2004 refresh) but
  has **never been run against a live provider** (no sandbox). Tests and the default server use
  `StubProviderClient`, which supports failure injection, timeouts that did or did not reach the provider, and idempotent buying.
- **Shopee and Lazada:** I did **not** verify their real endpoints or payloads. The code defines its own narrow
  `MarketplaceGateway` (`pushPrice`, `fetchOrders`) with an in-memory implementation, and a normalised webhook payload signed
  with HMAC-SHA256. A real integration is one adapter per platform behind the same interface plus mapping
  to their documented payloads and signatures.
- **Delivery:** a `Notifier` interface with an in-memory implementation; the server logs that a delivery happened without
  the QR code or address.
- **Payment:** website orders are accepted as paid; there is no payment step.

## Assumptions

1. **Missing fields.** `mccList`, `periodType`, `limitSpeed`, `cardType` and `lastModifiedTime` are absent from the data, so they are optional, and change detection uses a content hash.
2. **Hong Kong + Macau is one destination** (`HK-MO`), listed once. Its `100GB` day pass is treated as a numeric allowance, not Unlimited.
3. **Unlimited** has no `highSpeed` value; the allowance is read from `ruleDesc`.
4. **Full-grid listings** (rectangles of contiguous allowances × days): no empty cells, so a buyer cannot choose a combination that does not exist.
5. **Unlimited is isolated** on Shopee and Lazada, not on the website.
6. **No product is dropped**; the 7× limit is met by splitting, not by removing the expensive tail.
7. **The China 1GB 5-day versus 7-day price anomaly** (1.46 vs 1.40 USD) is kept as the provider sent it. It could be flagged to the provider.
8. **Money** is integer minor units; the default price rounds half up; the exchange rate used for an order's profit is the one at the time of the order.
9. **Idempotency rules:** website identity is the `Idempotency-Key` (reuse with a different body is `409`); marketplace identity is the platform order id. A **timeout** is retried with the same key; a **definitive failure** is not retried automatically and needs an admin (new key). The list of definitive codes comes from my reading of the API document.
10. **Provider failure webhooks** are matched by `idempotencyKey` first, then `channelOrderNo`, because I do not know whether failure payloads carry the key. Arrays in the signed payload are flattened by index in the dot path (my reading of the document).
11. **The provider's MD5 signature is mandated by its API.** I implement it as specified, with a timing-safe comparison. Our own marketplace and admin checks use HMAC-SHA256 and a constant-time key comparison.
12. **Provider cost is counted only for an eSIM that was actually issued**, at the order's exchange rate.
13. **Website refund policy:** full price if not activated, `REFUND_USED_PERCENT` (50%) after activation; admin can override. Marketplace refunds use the platform's amount.
14. **Unit choice for partial refunds:** not-activated first, then newest.
15. **The website buyer proves ownership with the order number and email.** That is weak for production (use a session or magic link), but it fits a take-home without accounts. A wrong email and an unknown order give the same `404`.
16. **Profit:** website fee assumed 0; marketplace profit is `ESTIMATED` from the order total until a settlement is recorded; `refundsReflected` stops a refund being deducted twice.
17. **Regrouping listings is refused once orders exist** for the channel, so historical SKUs never change meaning.
18. **Delivery is at-least-once** to the notifier; there is never a second eSIM.
19. **An eSIM that arrives after its refund** is stored (the cost is real) but never delivered or shown.
20. **Dependency audit:** `npm audit` reports 3 high-severity items, a ReDoS in `effect` pulled in by `@prisma/config` through the Prisma CLI (dev tooling, not in the request path). The only automated fix downgrades Prisma to 6.12, which I did not apply.

## Known gaps and next steps

- Run the provider client against its sandbox; verify Shopee and Lazada payloads, signatures and
  pagination, and write the real adapters.
- Real payment capture for the website; buyer sessions instead of email + order number.
- Rate limiting and security headers on the public endpoints (not added: it needs a new dependency such as
  `@fastify/rate-limit`, which I did not add without approval).
- Move the worker loop to a proper queue or separate process; schedule marketplace polling; add metrics and
  alerting on `NEEDS_ATTENTION`, stuck purchases and unrecorded provider credits.
- Reconcile purchases stuck in `SENT` (no webhook after the provider's 2-hour retry window) with the
  provider's `order/orders` lookup.
- Give failed deliveries a backoff and an attempt cap (needs a `nextAttemptAt` column, so a migration).
- Scheduled settlement and escrow import, so marketplace profit leaves `ESTIMATED` automatically.
- Alert when a provider price changes so overrides and listings can be reviewed.
- A UI for the admin tasks (overrides, provider credits, retries).
