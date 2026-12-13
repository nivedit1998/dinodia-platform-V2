BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- OTA offer retirement. Additive: nullable columns, and the state check widened by two values.
-- No row is rewritten. Apply BEFORE deploying the code that reads these columns; the previous
-- Platform build ignores them.
ALTER TABLE public."HubUpdateOffer"
  ADD COLUMN "authorizedAt" TIMESTAMP(3),
  ADD COLUMN "outcome" VARCHAR(16),
  ADD COLUMN "outcomeAt" TIMESTAMP(3),
  ADD COLUMN "outcomeEvidence" JSONB,
  ADD COLUMN "restProof" VARCHAR(16),
  ADD COLUMN "restProvenAt" TIMESTAMP(3),
  ADD COLUMN "expansionOverrideAt" TIMESTAMP(3),
  ADD COLUMN "expansionOverrideByEmployeeId" UUID,
  ADD COLUMN "expansionOverrideReason" VARCHAR(500);

ALTER TABLE public."HubUpdateOffer" DROP CONSTRAINT "HubUpdateOffer_state_check";
ALTER TABLE public."HubUpdateOffer" ADD CONSTRAINT "HubUpdateOffer_state_check"
  CHECK ("state" IN ('OFFERED', 'PAUSED', 'REVOKED', 'COMPLETED', 'EXPIRED'));
ALTER TABLE public."HubUpdateOffer" ADD CONSTRAINT "HubUpdateOffer_outcome_check"
  CHECK ("outcome" IS NULL OR "outcome" IN ('CONFIRMED', 'ROLLED_BACK', 'FAILED', 'MANUAL_RECOVERY'));
ALTER TABLE public."HubUpdateOffer" ADD CONSTRAINT "HubUpdateOffer_rest_check"
  CHECK (("restProof" IS NULL AND "restProvenAt" IS NULL)
      OR ("restProof" IN ('TERMINAL', 'OBSERVED', 'SUPERSEDED') AND "restProvenAt" IS NOT NULL));
ALTER TABLE public."HubUpdateOffer" ADD CONSTRAINT "HubUpdateOffer_override_check"
  CHECK (("expansionOverrideAt" IS NULL) = ("expansionOverrideByEmployeeId" IS NULL)
     AND ("expansionOverrideAt" IS NULL) = ("expansionOverrideReason" IS NULL));
COMMIT;
