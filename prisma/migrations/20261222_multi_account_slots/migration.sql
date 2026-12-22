-- Multi-Account Parallel Execution (4 Independent Zebu Accounts per Strategy)
-- Backward-compatible, non-destructive additive migration:
-- All existing rows default to accountSlot = 1 (Account 1) with zero data loss.

ALTER TABLE "Position"
  ADD COLUMN IF NOT EXISTS "accountSlot" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "brokerClientId" TEXT;

ALTER TABLE "OrderSlice"
  ADD COLUMN IF NOT EXISTS "accountSlot" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "brokerClientId" TEXT;

ALTER TABLE "TradeRecord"
  ADD COLUMN IF NOT EXISTS "accountSlot" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "brokerClientId" TEXT;

CREATE INDEX IF NOT EXISTS "Position_strategyId_accountSlot_tradingDate_status_idx"
  ON "Position" ("strategyId", "accountSlot", "tradingDate", "status");

CREATE INDEX IF NOT EXISTS "OrderSlice_strategyId_accountSlot_status_purpose_idx"
  ON "OrderSlice" ("strategyId", "accountSlot", "status", "purpose");

CREATE INDEX IF NOT EXISTS "TradeRecord_strategyId_accountSlot_tradingDate_idx"
  ON "TradeRecord" ("strategyId", "accountSlot", "tradingDate");
