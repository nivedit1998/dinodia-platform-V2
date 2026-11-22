BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- OTA release offers. Additive: one new table, no change to any existing table or column.
-- Offers are delivered only when DINODIA_NATIVE_OTA_OFFERS_ENABLED=true, so applying this
-- migration changes no runtime behaviour.
CREATE TABLE public."HubUpdateOffer" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "hubInstallationId" UUID NOT NULL,
  "releaseId" VARCHAR(96) NOT NULL,
  "releaseVersion" VARCHAR(96) NOT NULL,
  "attemptId" VARCHAR(96) NOT NULL,
  "sequence" INTEGER NOT NULL,
  "mode" VARCHAR(16) NOT NULL,
  "state" VARCHAR(16) NOT NULL DEFAULT 'OFFERED',
  "envelope" JSONB NOT NULL,
  "manifestDigest" VARCHAR(64) NOT NULL,
  "artifactSha256" VARCHAR(64) NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "createdByEmployeeId" UUID NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "stateChangedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "stateChangedByEmployeeId" UUID,
  "firstOfferedAt" TIMESTAMP(3),
  "lastOfferedAt" TIMESTAMP(3),
  "offerCount" INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT "HubUpdateOffer_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "HubUpdateOffer_mode_check" CHECK ("mode" IN ('STAGE', 'ACTIVATE')),
  CONSTRAINT "HubUpdateOffer_state_check" CHECK ("state" IN ('OFFERED', 'PAUSED', 'REVOKED')),
  CONSTRAINT "HubUpdateOffer_sequence_check" CHECK ("sequence" >= 1),
  CONSTRAINT "HubUpdateOffer_digest_check" CHECK ("manifestDigest" ~ '^[a-f0-9]{64}$' AND "artifactSha256" ~ '^[a-f0-9]{64}$')
);
CREATE UNIQUE INDEX "HubUpdateOffer_hubInstallationId_attemptId_key" ON public."HubUpdateOffer" ("hubInstallationId", "attemptId");
CREATE INDEX "HubUpdateOffer_hubInstallationId_state_expiresAt_idx" ON public."HubUpdateOffer" ("hubInstallationId", "state", "expiresAt");
CREATE INDEX "HubUpdateOffer_createdAt_idx" ON public."HubUpdateOffer" ("createdAt");
-- At most one live (OFFERED) offer per Hub: a second must wait for pause/revoke.
CREATE UNIQUE INDEX "HubUpdateOffer_one_offered_per_hub" ON public."HubUpdateOffer" ("hubInstallationId") WHERE "state" = 'OFFERED';
ALTER TABLE public."HubUpdateOffer" ADD CONSTRAINT "HubUpdateOffer_hubInstallationId_fkey"
  FOREIGN KEY ("hubInstallationId") REFERENCES public."HubInstallation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

COMMIT;
