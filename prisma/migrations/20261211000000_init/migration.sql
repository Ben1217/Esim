-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "Channel" AS ENUM ('WEBSITE', 'SHOPEE', 'LAZADA');

-- CreateEnum
CREATE TYPE "ProductType" AS ENUM ('DAILY_PACK', 'DATA_PACK');

-- CreateEnum
CREATE TYPE "ProductStatus" AS ENUM ('ACTIVE', 'DELISTED');

-- CreateEnum
CREATE TYPE "OrderStatus" AS ENUM ('RECEIVED', 'FULFILLED', 'NEEDS_ATTENTION', 'PARTIALLY_REFUNDED', 'REFUNDED');

-- CreateEnum
CREATE TYPE "UnitStatus" AS ENUM ('PENDING_PURCHASE', 'AWAITING_ESIM', 'READY', 'DELIVERED', 'FAILED', 'REFUNDED');

-- CreateEnum
CREATE TYPE "PurchaseStatus" AS ENUM ('PENDING', 'SENT', 'ISSUED', 'FAILED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "DeliveryStatus" AS ENUM ('PENDING', 'SENT', 'CANCELLED');

-- CreateEnum
CREATE TYPE "EventSource" AS ENUM ('PROVIDER', 'SHOPEE', 'LAZADA', 'WEBSITE');

-- CreateEnum
CREATE TYPE "RefundSource" AS ENUM ('WEBSITE_BUYER', 'SHOPEE_CALLBACK', 'LAZADA_CALLBACK', 'ADMIN');

-- CreateEnum
CREATE TYPE "RefundStatus" AS ENUM ('AWAITING_PROVIDER_CREDIT', 'SETTLED');

-- CreateEnum
CREATE TYPE "PriceSyncStatus" AS ENUM ('PENDING', 'SENT');

-- CreateEnum
CREATE TYPE "SettlementSource" AS ENUM ('WEBSITE_PAYMENT', 'SHOPEE_ESCROW', 'LAZADA_FINANCE');

-- CreateTable
CREATE TABLE "PricingConfig" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "markup" DECIMAL(8,4) NOT NULL,
    "usdMyrRate" DECIMAL(12,6) NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PricingConfig_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProviderProduct" (
    "id" SERIAL NOT NULL,
    "productCode" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "type" "ProductType" NOT NULL,
    "destinationKey" TEXT NOT NULL,
    "destinationName" TEXT NOT NULL,
    "countryCodes" TEXT[],
    "costUsdCents" INTEGER NOT NULL,
    "usagePeriod" INTEGER NOT NULL,
    "validityPeriod" INTEGER NOT NULL,
    "allowanceGb" INTEGER,
    "activeType" TEXT NOT NULL,
    "ruleDesc" TEXT NOT NULL,
    "mccList" TEXT[],
    "periodType" INTEGER,
    "limitSpeed" TEXT,
    "cardType" TEXT,
    "lastModifiedTime" TEXT,
    "contentHash" TEXT NOT NULL,
    "status" "ProductStatus" NOT NULL DEFAULT 'ACTIVE',
    "lastSyncedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProviderProduct_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Listing" (
    "id" SERIAL NOT NULL,
    "channel" "Channel" NOT NULL,
    "destinationKey" TEXT NOT NULL,
    "type" "ProductType" NOT NULL,
    "title" TEXT NOT NULL,
    "tier1Name" TEXT NOT NULL,
    "tier2Name" TEXT NOT NULL,
    "externalId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Listing_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Variation" (
    "id" SERIAL NOT NULL,
    "listingId" INTEGER NOT NULL,
    "productId" INTEGER NOT NULL,
    "channel" "Channel" NOT NULL,
    "tier1Value" TEXT NOT NULL,
    "tier2Value" TEXT NOT NULL,
    "sku" TEXT NOT NULL,
    "externalId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Variation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PriceOverride" (
    "id" SERIAL NOT NULL,
    "channel" "Channel" NOT NULL,
    "productId" INTEGER NOT NULL,
    "priceSen" INTEGER NOT NULL,
    "setBy" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PriceOverride_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PriceSync" (
    "id" SERIAL NOT NULL,
    "variationId" INTEGER NOT NULL,
    "channel" "Channel" NOT NULL,
    "priceSen" INTEGER NOT NULL,
    "reason" TEXT NOT NULL,
    "status" "PriceSyncStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sentAt" TIMESTAMP(3),

    CONSTRAINT "PriceSync_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Order" (
    "id" SERIAL NOT NULL,
    "orderNo" TEXT NOT NULL,
    "channel" "Channel" NOT NULL,
    "externalOrderId" TEXT NOT NULL,
    "requestHash" TEXT NOT NULL,
    "status" "OrderStatus" NOT NULL DEFAULT 'RECEIVED',
    "buyerEmail" TEXT,
    "buyerName" TEXT,
    "currency" TEXT NOT NULL DEFAULT 'MYR',
    "totalSen" INTEGER NOT NULL,
    "fxUsdMyrRate" DECIMAL(12,6) NOT NULL,
    "placedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Order_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrderItem" (
    "id" SERIAL NOT NULL,
    "orderId" INTEGER NOT NULL,
    "variationId" INTEGER NOT NULL,
    "productId" INTEGER NOT NULL,
    "quantity" INTEGER NOT NULL,
    "unitPriceSen" INTEGER NOT NULL,
    "externalItemId" TEXT,

    CONSTRAINT "OrderItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrderUnit" (
    "id" SERIAL NOT NULL,
    "orderId" INTEGER NOT NULL,
    "orderItemId" INTEGER NOT NULL,
    "unitNo" INTEGER NOT NULL,
    "channelOrderNo" TEXT NOT NULL,
    "status" "UnitStatus" NOT NULL DEFAULT 'PENDING_PURCHASE',
    "costUsdCents" INTEGER NOT NULL,
    "iccid" TEXT,
    "qrCode" TEXT,
    "providerStatus" TEXT,
    "profileState" TEXT,
    "providerStatusAt" TIMESTAMP(3),
    "refundedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OrderUnit_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProviderPurchase" (
    "id" SERIAL NOT NULL,
    "unitId" INTEGER NOT NULL,
    "attempt" INTEGER NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "status" "PurchaseStatus" NOT NULL DEFAULT 'PENDING',
    "providerOrderNo" TEXT,
    "sendAttempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lockedUntil" TIMESTAMP(3),
    "failureCode" TEXT,
    "failureMessage" TEXT,
    "issuedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProviderPurchase_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Delivery" (
    "id" SERIAL NOT NULL,
    "unitId" INTEGER NOT NULL,
    "method" TEXT NOT NULL,
    "recipient" TEXT,
    "status" "DeliveryStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "sentAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Delivery_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "InboundEvent" (
    "id" SERIAL NOT NULL,
    "source" "EventSource" NOT NULL,
    "eventKey" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "signatureValid" BOOLEAN NOT NULL,
    "outcome" TEXT NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processedAt" TIMESTAMP(3),

    CONSTRAINT "InboundEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Refund" (
    "id" SERIAL NOT NULL,
    "orderId" INTEGER NOT NULL,
    "channel" "Channel" NOT NULL,
    "source" "RefundSource" NOT NULL,
    "requestKey" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "status" "RefundStatus" NOT NULL DEFAULT 'AWAITING_PROVIDER_CREDIT',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Refund_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RefundLine" (
    "id" SERIAL NOT NULL,
    "refundId" INTEGER NOT NULL,
    "unitId" INTEGER NOT NULL,
    "buyerRefundSen" INTEGER NOT NULL,
    "providerStatusAtRefund" TEXT,
    "providerCreditUsdCents" INTEGER,
    "providerCreditRecordedAt" TIMESTAMP(3),
    "providerCreditRecordedBy" TEXT,

    CONSTRAINT "RefundLine_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrderSettlement" (
    "id" SERIAL NOT NULL,
    "orderId" INTEGER NOT NULL,
    "source" "SettlementSource" NOT NULL,
    "netRevenueSen" INTEGER NOT NULL,
    "feesSen" INTEGER NOT NULL,
    "refundsReflected" BOOLEAN NOT NULL DEFAULT false,
    "isFinal" BOOLEAN NOT NULL DEFAULT false,
    "fetchedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OrderSettlement_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ProviderProduct_productCode_key" ON "ProviderProduct"("productCode");

-- CreateIndex
CREATE INDEX "ProviderProduct_destinationKey_type_idx" ON "ProviderProduct"("destinationKey", "type");

-- CreateIndex
CREATE INDEX "Listing_channel_destinationKey_type_idx" ON "Listing"("channel", "destinationKey", "type");

-- CreateIndex
CREATE UNIQUE INDEX "Listing_channel_title_key" ON "Listing"("channel", "title");

-- CreateIndex
CREATE UNIQUE INDEX "Variation_sku_key" ON "Variation"("sku");

-- CreateIndex
CREATE UNIQUE INDEX "Variation_listingId_tier1Value_tier2Value_key" ON "Variation"("listingId", "tier1Value", "tier2Value");

-- CreateIndex
CREATE UNIQUE INDEX "Variation_channel_productId_key" ON "Variation"("channel", "productId");

-- CreateIndex
CREATE UNIQUE INDEX "PriceOverride_channel_productId_key" ON "PriceOverride"("channel", "productId");

-- CreateIndex
CREATE INDEX "PriceSync_status_createdAt_idx" ON "PriceSync"("status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "Order_orderNo_key" ON "Order"("orderNo");

-- CreateIndex
CREATE INDEX "Order_createdAt_idx" ON "Order"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "Order_channel_externalOrderId_key" ON "Order"("channel", "externalOrderId");

-- CreateIndex
CREATE UNIQUE INDEX "OrderUnit_channelOrderNo_key" ON "OrderUnit"("channelOrderNo");

-- CreateIndex
CREATE UNIQUE INDEX "OrderUnit_iccid_key" ON "OrderUnit"("iccid");

-- CreateIndex
CREATE UNIQUE INDEX "OrderUnit_orderId_unitNo_key" ON "OrderUnit"("orderId", "unitNo");

-- CreateIndex
CREATE UNIQUE INDEX "ProviderPurchase_idempotencyKey_key" ON "ProviderPurchase"("idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "ProviderPurchase_providerOrderNo_key" ON "ProviderPurchase"("providerOrderNo");

-- CreateIndex
CREATE INDEX "ProviderPurchase_status_nextAttemptAt_idx" ON "ProviderPurchase"("status", "nextAttemptAt");

-- CreateIndex
CREATE UNIQUE INDEX "ProviderPurchase_unitId_attempt_key" ON "ProviderPurchase"("unitId", "attempt");

-- CreateIndex
CREATE UNIQUE INDEX "Delivery_unitId_key" ON "Delivery"("unitId");

-- CreateIndex
CREATE UNIQUE INDEX "InboundEvent_source_eventKey_key" ON "InboundEvent"("source", "eventKey");

-- CreateIndex
CREATE UNIQUE INDEX "Refund_channel_requestKey_key" ON "Refund"("channel", "requestKey");

-- CreateIndex
CREATE UNIQUE INDEX "RefundLine_unitId_key" ON "RefundLine"("unitId");

-- CreateIndex
CREATE UNIQUE INDEX "OrderSettlement_orderId_key" ON "OrderSettlement"("orderId");

-- AddForeignKey
ALTER TABLE "Variation" ADD CONSTRAINT "Variation_listingId_fkey" FOREIGN KEY ("listingId") REFERENCES "Listing"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Variation" ADD CONSTRAINT "Variation_productId_fkey" FOREIGN KEY ("productId") REFERENCES "ProviderProduct"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PriceOverride" ADD CONSTRAINT "PriceOverride_productId_fkey" FOREIGN KEY ("productId") REFERENCES "ProviderProduct"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PriceSync" ADD CONSTRAINT "PriceSync_variationId_fkey" FOREIGN KEY ("variationId") REFERENCES "Variation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_variationId_fkey" FOREIGN KEY ("variationId") REFERENCES "Variation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_productId_fkey" FOREIGN KEY ("productId") REFERENCES "ProviderProduct"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderUnit" ADD CONSTRAINT "OrderUnit_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderUnit" ADD CONSTRAINT "OrderUnit_orderItemId_fkey" FOREIGN KEY ("orderItemId") REFERENCES "OrderItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProviderPurchase" ADD CONSTRAINT "ProviderPurchase_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES "OrderUnit"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Delivery" ADD CONSTRAINT "Delivery_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES "OrderUnit"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Refund" ADD CONSTRAINT "Refund_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RefundLine" ADD CONSTRAINT "RefundLine_refundId_fkey" FOREIGN KEY ("refundId") REFERENCES "Refund"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RefundLine" ADD CONSTRAINT "RefundLine_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES "OrderUnit"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderSettlement" ADD CONSTRAINT "OrderSettlement_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;

