# Elastic Smart Add V3

## Integration boundaries

| Existing owner | Behavior retained |
| --- | --- |
| `smart-add.controller.ts` and itinerary access service | Direct actor, editability, role and route checks. The V3 contract has its own validation. |
| `smart-add.service.ts` | Classic calls the Responses provider for ranking. The V2 stay path uses rules and writes its preview and comparison evidence to planning runs. |
| `smart-stay.ts` and `smart-stay-options.ts` | Continuous dates, physical venue keys, route proof, 15-minute sessions and protected endpoints. V3 has its own draft lifetime. |
| `daily-optimization-scheduler.ts` | Measured directed road legs, admission conditions and fixed anchors. The initial and actual insertion detour checks are separate. The hard daily maximum still applies. |
| `smart-arrangement.ts` and `whole-trip-policy.ts` | Lock and explicit exclusion checks, exact stop membership, daily operational bounds. An unknown origin is protected. |
| `itinerary-approval.service.ts` and `approved-hotspot-rebuild.ts` | Exact review, repeat validation outside the write lock, approval fingerprints, scoped rebuild, charge recalculation, full transaction and Undo. |
| `hotspot-selection-evidence.ts` | Persist verified decisions and read them in Learn. Retained and moved labels need authoritative origin evidence. |

The V2 early-start guard excludes the first day, arrival and departure constraints, fixed commitments and unsuitable vehicles. V3 has to prove any new operator timing envelope independently. Manual venue detour exceptions apply to server-resolved requests. Moved auto visits continue through automatic policy checks.

Additive storage and a separate capability allow Classic and V2 to use their existing contracts. The API owns the [wire types](../src/modules/itineraries/services/elastic-contract.ts) and the [synthetic fixtures](elastic-v3/fixtures.json).

## Request lifecycle

The base path is `itineraries/:planId/routes/:routeId/smart-add/elastic`. Open binds a canonical stay and actor. Events append with a version and mutation key. Preview reads one ordered version and has an independent lifetime. Recommend can only advise on that immutable preview. Review refreshes evidence and binds exact consent. Confirm verifies that proof at the write boundary. Discard abandons a draft. Undo uses the existing Smart Add application route. Usage is a staff-only read.

A saved-plan change makes prior review evidence stale. A wait, network retry or old preview must never reorder requests. Timing, removal, omissions and pricing each require exact consent. Missing measurements and search limits cannot establish infeasibility.
