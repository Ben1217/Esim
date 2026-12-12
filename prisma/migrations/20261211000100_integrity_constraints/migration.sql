-- Rules the Prisma schema language cannot express. Kept in their own migration (one concern each).

-- At most one live purchase per eSIM unit. Failed and cancelled attempts do not count, so an
-- admin retry (new attempt, new idempotency key) is possible, but two live purchases never are.
CREATE UNIQUE INDEX "ProviderPurchase_one_live_per_unit"
  ON "ProviderPurchase" ("unitId")
  WHERE "status" IN ('PENDING', 'SENT', 'ISSUED');

ALTER TABLE "PricingConfig"
  ADD CONSTRAINT "PricingConfig_single_row" CHECK ("id" = 1),
  ADD CONSTRAINT "PricingConfig_positive" CHECK ("markup" > 0 AND "usdMyrRate" > 0);

ALTER TABLE "PriceOverride"
  ADD CONSTRAINT "PriceOverride_positive" CHECK ("priceSen" > 0);

ALTER TABLE "OrderItem"
  ADD CONSTRAINT "OrderItem_quantity_positive" CHECK ("quantity" > 0),
  ADD CONSTRAINT "OrderItem_price_not_negative" CHECK ("unitPriceSen" >= 0);

ALTER TABLE "OrderUnit"
  ADD CONSTRAINT "OrderUnit_cost_not_negative" CHECK ("costUsdCents" >= 0);

ALTER TABLE "RefundLine"
  ADD CONSTRAINT "RefundLine_buyer_amount_not_negative" CHECK ("buyerRefundSen" >= 0),
  ADD CONSTRAINT "RefundLine_credit_not_negative"
    CHECK ("providerCreditUsdCents" IS NULL OR "providerCreditUsdCents" >= 0);
