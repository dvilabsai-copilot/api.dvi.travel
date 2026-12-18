# Local and One Way staging rollout

Follow-up to backend PR #1105 and frontend PR #1261.

## Database

Have the staging database owner verify the target database and take a restorable backup. Run `npx prisma migrate status` against the intended staging environment. Reconcile any migration history differences with the database owner before deployment. `prisma migrate deploy` applies **all** pending migrations, so review the full pending list first.

The transport migration is `20261216193000_explicit_transport_tariffs`. After the approved migration deployment, verify these read-only queries on staging:

```sql
SELECT DATABASE();
SHOW COLUMNS FROM dvi_itinerary_plan_details
  WHERE Field IN ('transport_trip_type', 'transport_local_package_hours', 'transport_local_package_km');
SHOW CREATE TABLE dvi_vehicle_one_way_tariff;
```

Verify the application account can read and write the new table using an authorized test vendor. Do not grant schema privileges to the application account solely to run migrations.

## Acceptance

1. Deploy the backend with the generated Prisma client and the frontend together after the schema is ready. The frontend enables Local and One Way by default. Set `VITE_ENABLE_EXPLICIT_TRANSPORT_MODES=false` at build time to disable selection during a staged rollout.
2. With an authorized test vendor, add a dated One Way tariff for a branch, vehicle, pickup city and drop city. Verify duplicate overlapping dates are rejected and the reverse direction requires its own tariff.
3. In Accounts, Travel Expert, Agent and Super Admin, check the selected button, Local package selection, same-city restrictions, direct One Way routing and the existing Tour flow.
4. Save and reopen each mode. Verify the saved mode and package, date-specific pricing, and the absence of a browser confirmation popup. Test multiple Local routes on the same day for a single base fare and cumulative overages.
5. Record actual results and any failures before approving the rollout. Use staging test records and remove test tariffs afterward.
