# Elastic V3 staging release and rollback

Development flags default off. The server also requires the existing Smart Add, V2 stay and swaps checks, an editable revision, a direct actor and the authorized environment. The UI checks wire version 3. Staff usage uses the existing cost permissions.

```dotenv
ITINERARY_ELASTIC_SMART_ADD_ENABLED=false
ITINERARY_ELASTIC_AI_MODE=off
OPENAI_ELASTIC_MODEL=gpt-6-luna
ELASTIC_AI_CALLS_PER_QUOTE=10
ELASTIC_AI_BUDGET_USD=0.01
ELASTIC_AI_TIMEOUT_MS=3500
ELASTIC_AI_MAX_INPUT_TOKENS=6000
ELASTIC_AI_PLACEMENT_OUTPUT_TOKENS=1200
ELASTIC_AI_RANK_OUTPUT_TOKENS=700
```

Only supply hotel timing bounds after operations verifies them. Use `ELASTIC_HOTEL_EARLIEST_MINUTE`, `ELASTIC_HOTEL_LATEST_CUTOFF_MINUTE` and `ELASTIC_HOTEL_MIN_REST_MINUTES`. Without them, retain the saved hours. Define `ELASTIC_FX_INR_PER_USD`, `ELASTIC_FX_SOURCE` and `ELASTIC_FX_DATE` to show an explicitly sourced INR estimate. The forecast allows a separate hypothetical rate.

## Authorized staging rollout

1. Review the validation report, remaining scenarios and finance limitation before release. Apply migrations in timestamp order to staging only after authorization. Deploy compatible backend and frontend with Elastic and AI off.
2. Verify Classic and V2, role scope, migration drift, Undo of prior approved stays and baseline quote integrity.
3. Enable rules-only for designated staging testers. Use synthetic quotes, then retest carry-over with the same scenarios and real staging road timings. Any unsupported vendor mileage or time change must fail before saving.
4. Obtain separate approval before any paid pilot. Check model access, data controls, rate card, provider budget and FX. Start in shadow mode, compare identical sanitized cases, inspect unpriced attempts and reconcile with the provider invoice. Repeat with a small assist cohort only after approvals and business-rule gates pass.

## Rollback

Set `ITINERARY_ELASTIC_AI_MODE=off` first. Disable `ITINERARY_ELASTIC_SMART_ADD_ENABLED` to stop new V3 actions and keep the existing Smart Add approvals and Undo path enabled. Use the compatible backend with the Elastic rollback adapter while any Elastic applications can still be undone. Retain migration tables, planning runs and usage records. Do not restore database backups or remove ledger records as part of feature rollback.

## Cost reconciliation

The local ledger counts provider attempts by quote family, revision, day group, operation, mode, model and rate version. A cached provider read is billed at the published read price. A local reuse increments a separate zero-cost counter. Timeouts, unavailable usage and unsupported rates retain their reserved amount and appear as unresolved. Never round each token category or count reasoning tokens twice.

See [Structured Outputs](https://developers.openai.com/api/docs/guides/structured-outputs), [GPT-6 Luna pricing](https://developers.openai.com/api/docs/models/gpt-6-luna) and [GPT-5.6 Luna pricing](https://developers.openai.com/api/docs/models/gpt-5.6-luna).
