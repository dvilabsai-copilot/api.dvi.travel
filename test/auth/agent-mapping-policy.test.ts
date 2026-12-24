import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hasSuspiciousAgentMapping, isAgentMappingQuarantined } from '../../src/modules/auth/agent-mapping.policy';
const agent = { agent_email_id: 'owner@example.com', createdon: new Date('2026-10-15') };
test('flags older login with different email', () => {
  assert.equal(hasSuspiciousAgentMapping({ useremail: 'other@example.com', createdon: new Date('2026-07-24') }, agent), true);
});
test('preserves same-email historical login and newer different-email login', () => {
  assert.equal(hasSuspiciousAgentMapping({ useremail: ' OWNER@example.com ', createdon: new Date('2026-07-24') }, agent), false);
  assert.equal(hasSuspiciousAgentMapping({ useremail: 'staff@example.com', createdon: new Date('2026-10-16') }, agent), false);
});
test('does not infer conflict from missing dates', () => {
  assert.equal(hasSuspiciousAgentMapping({ useremail: 'other@example.com', createdon: null }, agent), false);
});

test('quarantine only explicitly reviewed IDs', () => {
  assert.equal(isAgentMappingQuarantined(1087n, '1087, 2000'), true);
  assert.equal(isAgentMappingQuarantined(1413n, '1087, 2000'), false);
  assert.equal(isAgentMappingQuarantined(1087n, ''), false);
  assert.equal(isAgentMappingQuarantined(108n, '1087'), false);
});
