import * as fs from 'node:fs';
import * as path from 'node:path';
import type { PrismaService } from '../../../prisma.service';

export type AgentVoucherBrand = {
  name: string;
  address: string;
  phone: string;
  email: string;
  logo: { bytes: Buffer; dataUri: string } | null;
};

const clean = (value: unknown) => String(value ?? '').trim();

/** Resolve only existing agent-gallery files, never a remote URL or DVI logo. */
export function readAgentVoucherLogo(
  root: string,
  candidates: readonly unknown[],
): AgentVoucherBrand['logo'] {
  for (const candidate of candidates) {
    const value = clean(candidate).replace(/\\/g, '/');
    const match = /^(?:(?:\/?(?:public\/)?uploads\/agent_gallery\/))?([\w][\w. -]*\.(?:png|jpe?g))$/i.exec(value);
    if (!match) continue;
    for (const directory of [
      path.join(root, 'public', 'uploads', 'agent_gallery'),
      path.join(root, 'uploads', 'agent_gallery'),
    ]) {
      try {
        const realDirectory = fs.realpathSync(directory);
        const file = fs.realpathSync(path.join(realDirectory, match[1]));
        if (path.dirname(file) !== realDirectory) continue;
        const stat = fs.statSync(file);
        if (!stat.isFile() || stat.size <= 0 || stat.size > 5 * 1024 * 1024) continue;
        const bytes = fs.readFileSync(file);
        const isPng = bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
        const isJpeg = bytes.length > 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
        if (!isPng && !isJpeg) continue;
        const mime = isPng ? 'image/png' : 'image/jpeg';
        return { bytes, dataUri: 'data:' + mime + ';base64,' + bytes.toString('base64') };
      } catch {
        // Missing or unreadable invoice logo: try the agent's site logo.
      }
    }
  }
  return null;
}

/** Use the confirmed booking's assigned agent, not the account requesting the PDF. */
export async function loadConfirmedAgentVoucherBrand(
  prisma: PrismaService,
  planId: number,
  root: string,
): Promise<AgentVoucherBrand | null> {
  const plan = await prisma.dvi_confirmed_itinerary_plan_details.findFirst({
    where: { itinerary_plan_ID: planId, deleted: 0 },
    orderBy: { confirmed_itinerary_plan_ID: 'desc' },
    select: { agent_id: true },
  });
  return loadAgentVoucherBrandById(prisma, Number(plan?.agent_id || 0), root);
}

/** Resolve the assigned agent for an already-authorized itinerary. */
export async function loadAgentVoucherBrandById(
  prisma: PrismaService, agentId: number, root: string,
): Promise<AgentVoucherBrand | null> {
  if (!Number.isSafeInteger(agentId) || agentId <= 0) return null;

  const [agent, config] = await Promise.all([
    prisma.dvi_agent.findFirst({
      where: { agent_ID: agentId, deleted: 0 },
      select: {
        agent_name: true,
        agent_lastname: true,
        agent_email_id: true,
        agent_primary_mobile_number: true,
      },
    }),
    prisma.dvi_agent_configuration.findFirst({
      where: { agent_id: agentId, deleted: 0 },
      orderBy: [{ status: 'desc' }, { agent_config_id: 'desc' }],
      select: {
        company_name: true,
        site_logo: true,
        invoice_logo: true,
        site_address: true,
        invoice_address: true,
      },
    }),
  ]);
  if (!agent) return null;
  return {
    name: clean(config?.company_name).replace(/&amp;/gi, "&") ||
      [clean(agent.agent_name), clean(agent.agent_lastname)].filter(Boolean).join(' ') || 'Agent',
    address: clean(config?.site_address) || clean(config?.invoice_address),
    phone: clean(agent.agent_primary_mobile_number),
    email: clean(agent.agent_email_id),
    logo: readAgentVoucherLogo(root, [config?.invoice_logo, config?.site_logo]),
  };
}
