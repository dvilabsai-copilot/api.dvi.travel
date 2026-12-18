# Multi-day Smart Add

## What changed

The existing Smart Add workflow builds its selectable pool from the opened day. The across-days search validates that pool before looking for one arrangement of the full group. Its release list belongs to the opened route. See `smart-add.service.ts`, `smart-arrangement-search.ts` and the frontend hook `useSmartAdd.ts`.

The V2 discovery endpoint derives a consecutive stay from the saved route. It shares the active catalogue and policy across dates. The daily context still limits the routing shortlist and keeps saved visits and vias in its point list. Only V2 asks for a separate metadata list, including missing pins, date closures and venues beyond that shortlist. A venue can appear even if every date needs attention.

## Enablement

`GET itineraries/:planId/smart-add` includes `staySmartAddV2: true` only when Smart Add is available to the caller and `ITINERARY_SMART_STAY_V2_ENABLED=true`. The new flag defaults off. Existing staging/local, role, direct-login, quote access, date and revision checks still apply. Switching the flag off disables the new endpoint. No schema migration or V1 client changes are needed.

## Requests

`POST itineraries/:planId/routes/:routeId/smart-add/stay/suggestions`

Open with `{}` for the stay or `{"mode":"day"}` for only the anchor. Up to 12 consecutive dates can appear, including protected dates. The server determines the route IDs. Saved city or date gaps end a stay.

For another page send the same anchor, mode and session ID. The optional case-insensitive name search is at most 80 characters. Offset starts at zero and requires a session for subsequent pages. Limit defaults to 25 and ranges from 1 to 50.

```json
{"mode":"stay","sessionId":1,"search":"Place","offset":10,"limit":10}
```

## Response

Synthetic example excerpt from the 40-venue test. The arrays below show one item each. Times are local minutes after midnight.

```json
{
  "version": 2,
  "sessionId": 1,
  "mode": "stay",
  "anchorRouteId": 12,
  "selectionLimit": 5,
  "total": 34,
  "matching": 34,
  "source": "rules",
  "actions": {"compare": true, "confirm": false},
  "beforeDays": [{
    "day": 1, "routeId": 11, "date": "2099-01-01", "start": 480,
    "protectedBy": [], "spareMinutes": null,
    "controls": [{"id":1,"rowId":800,"name":"Place 1","route":11,"source":"unknown","auto":false,"locked":true}],
    "timeline": [{"kind":"Visit","name":"Place 1","hotspotId":1,"start":540,"end":600}]
  }],
  "candidates": [{
    "id": 7, "name": "Place 7", "type": "temple", "priority": 7,
    "gallery": ["entrance.jpg"], "requestable": true,
    "availability": [{
      "day": 1, "date": "2099-01-01", "routeId": 11, "entranceId": 107,
      "duration": 60, "hours": "master", "windows": [{"start":420,"end":1140}],
      "membership": ["destination"], "pin": "available", "code": "unchecked",
      "reason": "Opening window available. Driving time and combined fit still need checking.",
      "requestable": true
    }]
  }]
}
```

- `beforeDays` uses the saved preview timeline and includes pickup, destination, deadline, target, margin, arrival, warnings and controls. A protected day remains visible. Entry and parking are omitted for restricted roles. Spare minutes measure saved arrival against the target and can be negative or unknown.
- Candidate IDs represent distinct physical venues. Use the date-specific entrance ID for routing. No availability record for a route means the venue was outside that route's inventory. Gallery can be empty.
- Dates marked `unchecked` or `earlier` allow a request. The other codes identify day protection, closure, missing pins, admission requirements, unknown duration or hours, or a time window conflict. Availability alone does not establish a feasible route.
- `total` counts all distinct remaining venues, `matching` counts search matches, and `requestable` counts venues with at least one unchecked date. `recommendedIds` lists up to five by master priority before search and pagination. Treat these as candidates for checking. No fit or savings are promised.
- The response also includes `offset`, `limit`, `baseline` and ISO `expiresAt`. A private, no-store response references a 15-minute `smart-stay-v2` planning run. Only a new session creates a run. Subsequent pages recompute and check the actor, quotation, plan, anchor, mode, baseline, route dates, policy, pricing and catalogue fingerprints. Reopen after a 409. Invalid requests return 400, forbidden access 403 and unavailable routes or gates 404.
- Discovery can request an intercity driving shape. It creates no itinerary, pricing or Learn changes. Comparison, review and approval use deterministic routing without AI calls.

## Compare, review and apply

Use the same day route prefix as discovery. POST `stay/options` with the session ID, request version, mode, one to five requested venue IDs, allowMoves, earlier and release (up to fourteen unlocked automatic row IDs). One comparison checks all nonempty subsets. It shares road data, caps assignments at 256 and checks at 420 and stops scheduling work at the search deadline (SMART_STAY_SEARCH_MS up to 20000 ms). An in-progress routing request can finish after that deadline. Two distinct actions per actor and plan can run concurrently per process. Identical concurrent requests share work.

Trial options appear first. Only a trial can enter POST `stay/options/:optionId/review` with sessionId and requestVersion. Earlier pickup is conditional, requires a separate edit and cannot be approved here. Existing detour caps remain in force. Review rechecks the exact allocation, maps and prices. Send its exact consent and approvedRemovals with confirmed=true to POST `reviews/:reviewId/confirm`. The existing application Undo endpoint restores the batch. A stale review requires a fresh comparison.

Use the staging capability flag to return to Classic Smart Add. It disables discovery, comparison, review and new V2 approvals. Leave the underlying Smart Add flag enabled for Undo. Approved Learn history remains available. No migration is required.

## Baseline

Baseline review used backend `ae6ba9a5` and frontend `8c4a5e59`. The earlier rollback-only audit of 120 quotes used backend `efb618d8`. The intervening backend change only affected the offline hotel voucher. In that audit 100 temporary copies completed both saves and 42 matched across both saves and both Optimize previews. Twenty could not complete validation. These figures are historical evidence about automatic generation, outside the V2 discovery test results.

The save flow already shares `applyGeneration`. Check the following before changing the temporary Optimize action.

| Location at baseline | What to reproduce on QA copies |
| --- | --- |
| `itinerary-plan-persistence.service.ts` lines 1242–1259 | A standby day can suppress generation across a trip. Check per-day scope and explicit protections. |
| Same file, lines 1451–1458 and 2235–2247 | A metadata-only edit should preserve the timeline. Check time-only edits, changed destinations, explicit via choices and displaced visits independently. |
| Same file, lines 2250–2269 | Airport pickup warnings can cause immediate generation before vehicle rows exist. Compare identical effective vehicle, hotel and cutoff inputs. |
| `itineraries.service.ts` around line 1740 and `itineraries.controller.ts` around line 516 | Deferred completion updates the generation strategy before the queue fallback. Verify one generation and one evidence record per decision. |

Create and Edit continue to use whole-trip generation. The temporary Optimize action remains available. Check saved reasons and approved movements in Learn after refreshing a QA quote.

Run `npx tsx --test test/smart-add-stay.test.ts` with synthetic fixtures. The controller and daily context use mocked catalogue, quote and planning-run data. Tests cover scope, the six saved visits, aliases, another day's inventory, access, pagination, invalidation, pricing visibility, transfers and day protections.
