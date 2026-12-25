// A login predating its current agent master with a different email is
// suspicious, not proof of ownership. Require administrative reconciliation.
export function hasSuspiciousAgentMapping(
  user: { useremail?: string | null; createdon?: Date | null },
  agent: { agent_email_id?: string | null; createdon?: Date | null },
): boolean {
  const email = (value?: string | null) => String(value ?? '').trim().toLowerCase();
  return Boolean(user.createdon && agent.createdon &&
    user.createdon.getTime() < agent.createdon.getTime() &&
    email(user.useremail) && email(agent.agent_email_id) &&
    email(user.useremail) !== email(agent.agent_email_id));
}

// Only explicitly reviewed user IDs are blocked; dates/emails are diagnostic only.
export function isAgentMappingQuarantined(
  userId: bigint | number | string,
  configured = process.env.DVI_AGENT_MAPPING_QUARANTINE_USER_IDS ?? '',
): boolean {
  return configured.split(',').map(value => value.trim()).includes(String(userId));
}
