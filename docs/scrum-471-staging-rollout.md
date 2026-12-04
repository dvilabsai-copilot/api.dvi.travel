# SCRUM-471 staging draft rollout

This is a **draft-only staging rollout**. Confirmation/payment remains blocked for No Vehicle drafts pending allocation and rental integration. Do not advertise completed booking support. Apex is not enabled.

1. Senior reviews both PRs, tests hotel selection preservation, Delete Day, daily KM, all-day own transport, reactivation and actual rental against representative tariffs. Confirm CI is green.
2. Back up the actual staging-preview database (the Hostinger receiver identifies it as dvi_staging_preview). Inspect Prisma migration history and actual schema. Never deploy pending historical migrations blindly and never reset a database.
3. Authorized deployment owner applies the checked-in additive migration prisma/migrations/20261204130000_add_daily_vehicle_usage/migration.sql using the approved migration procedure. If migration history is clean, use prisma migrate deploy. If not, reconcile with the database owner; only mark an already-completed migration applied after all statements have been independently verified. Record its successful migration history.
4. Verify both new columns on draft and confirmed routes: vehicle_usage ENUM('ACTIVE','STANDBY') NOT NULL DEFAULT 'ACTIVE', own_transport_confirmed BOOLEAN NOT NULL DEFAULT FALSE. The receiver refuses to swap the backend release unless the exact columns and completed migration exist. It does not run migrations automatically. Install the updated receiver through the approved Hostinger provisioning process before relying on this check.
5. Set DVI_STAGING_NO_VEHICLE_DRAFTS=yes in the authorized staging API service environment only. Verify DATABASE_URL selects dvi_staging_preview. Deploy backend first. Do not enable the shared or apex backend.
6. Deploy frontend. It exposes the draft controls in dev and at staging.dvi.travel, not apex. Check staging API configuration before exposing the frontend.
7. Verify Save & Continue, edit, hotel retention, price and timeline behavior on staging. Verify No Vehicle confirmation is rejected before payment. Do not remove this rejection until end-to-end confirmation/allocation/price tests pass.

Rollback: turn off staging opt-in and restore the prior compatible frontend/API release if necessary; do not drop the additive database columns or alter customer data. Resolve or reactivate saved No Vehicle drafts under the supported configuration before disabling the flag if they need further edits.
