import { elasticAiCapability, elasticAiConfig } from '../src/modules/itineraries/services/elastic-ai-provider';
import { elasticRateVersion } from '../src/modules/itineraries/services/elastic-cost';

// Configuration-only check. Never prints credentials, quote data or provider replies.
const capability = elasticAiCapability();
const config = elasticAiConfig();
console.log(JSON.stringify({
  ...capability,
  model: config.model,
  tariffVersion: elasticRateVersion,
  callsPerQuote: config.callLimit,
  budgetNanoUsd: config.budget.toString(),
  timeoutMs: config.timeout,
  inputGuard: config.input,
  placementOutputLimit: config.placement,
  rankOutputLimit: config.rank,
}, null, 2));
if (capability.mode !== 'off' && !capability.usable) process.exitCode = 1;
