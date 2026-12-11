# Trip Type persistence — deployment checklist

Related: API PR #1048 and frontend PR #1220.

## 1. Migration gate (requires approval)

Review `prisma/migrations/20261211120000_add_transport_trip_type/migration.sql`. The migration has NOT been applied by this PR or patch script.

Deploy order: approved DB migration **first**, regenerated Prisma client and backend **second**, then frontend **third**. Do not deploy new backend code against an unmigrated DB.

Read-only preflight: `SHOW COLUMNS FROM dvi_itinerary_plan_details LIKE 'transport_trip_type';`. The expected column is `VARCHAR(20) NOT NULL DEFAULT 'outstation'`. Do not execute any DDL without explicit approval and a database backup.

## 2. Test gate

CI executes unit/DTO tests, skipped-by-default MySQL integration check and the backend build. An isolated MySQL test database (name containing test or ci) may run the integration test with environment variables `DVI_TRIPTYPE_TEST_DATABASE_URL` and `DVI_TRIPTYPE_ALLOW_TEST_WRITE=YES`. This test performs writes inside a rollback-only transaction. Never point it at a live/production DB.

## 3. Local verification

After the migration is approved and applied to the proper local/test database, start the backend and frontend; test Local, Out Station and One Way as separate saved itineraries, including reopen/edit for Travel Expert, Super Admin, Accounts and Agent. Confirm older saved records reopen as Out Station. Also test multiple route legs keep individual values.

## 4. Approvals

Merge API PR first after migration approval and green tests; merge frontend PR #1220 after save/reopen QA. No merge or production deployment is performed by the patch script.
