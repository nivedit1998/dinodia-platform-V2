/**
 * ROLLBACK BUILD: signed updates are frozen. This build does not know which Hub may still be acting on an
 * install approval, so it never creates, resumes or serves an offer, whatever
 * DINODIA_NATIVE_OTA_OFFERS_ENABLED says. Open offers can still be paused and stopped; finished ones are
 * read-only. Roll forward to resume updates.
 */
export const OTA_ROLLBACK_FREEZE: boolean = true;
