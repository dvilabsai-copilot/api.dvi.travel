import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { PrismaService } from '../prisma.service';
import { SystemRole } from '../modules/auth/constants/system-role.constants';
import { IMPERSONATION_COOKIE_NAME, IMPERSONATION_TOKEN_TYPE } from '../modules/auth/impersonation.constants';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(private readonly prisma: PrismaService) {
    super({
      jwtFromRequest: ExtractJwt.fromExtractors([
        ExtractJwt.fromAuthHeaderAsBearerToken(),
        (request: any) => {
          const raw = String(request?.headers?.cookie || '');
          const pair = raw.split(';').map((part) => part.trim()).find((part) => part.startsWith(`${IMPERSONATION_COOKIE_NAME}=`));
          return pair ? decodeURIComponent(pair.slice(IMPERSONATION_COOKIE_NAME.length + 1)) : null;
        },
      ]),
      ignoreExpiration: false,
      secretOrKey: process.env.JWT_SECRET || 'supersecretjwtkey',
    });
  }

  private isAgentRole(role: number) {
    return role === SystemRole.AGENT || role === SystemRole.VEHICLE_AGENT;
  }

  private assertAgentSession(payload: any, user: {
    userapproved: number; login_session_version: number;
  }) {
    // Old tokens can work only until the first toggle increments the generation.
    const version = payload.agentLoginVersion ?? 0;
    if (user.userapproved !== 1 || !Number.isSafeInteger(version) ||
        version !== user.login_session_version) {
      throw new UnauthorizedException('Your Agent login session is no longer active.');
    }
  }

  async validate(payload: any) {
    if (payload?.tokenType === IMPERSONATION_TOKEN_TYPE) {
      const sessionId = String(payload.impersonationSessionId || '').trim();
      if (!sessionId) throw new UnauthorizedException('Invalid impersonation session.');
      const session = await this.prisma.admin_impersonation_sessions.findUnique({ where: { session_id: sessionId } });
      if (!session || session.status !== 'ACTIVE' || session.revoked_at || new Date(session.expires_at).getTime() <= Date.now() || String(session.target_user_id) !== String(payload.sub)) {
        throw new UnauthorizedException('Impersonation session is expired or revoked.');
      }
      const [admin, target] = await Promise.all([
        this.prisma.dvi_users.findFirst({ where: { userID: session.original_admin_user_id, roleID: 1, status: 1, userbanned: 0, deleted: 0 } }),
        this.prisma.dvi_users.findFirst({ where: { userID: session.target_user_id, roleID: session.target_role_id, status: 1, userbanned: 0, deleted: 0 } }),
      ]);
      if (!admin || !target) throw new UnauthorizedException('Impersonation identities are no longer eligible.');
      if (this.isAgentRole(target.roleID)) this.assertAgentSession(payload, target);
      return {
        userId: payload.sub,
        email: payload.email,
        role: payload.role,
        roleID: payload.roleID ?? payload.role,
        agentId: payload.agentId,
        agent_id: payload.agentId,
        vendorId: payload.vendorId,
        vendor_id: payload.vendorId,
        staffId: payload.staffId,
        staff_id: payload.staffId,
        guideId: payload.guideId,
        guide_id: payload.guideId,
        name: payload.name,
        fullName: payload.name,
        permissionRoleId: payload.permissionRoleId,
        allowedAccessKeys: payload.allowedAccessKeys,
        configuredAccessKeys: payload.configuredAccessKeys,
        isImpersonating: true,
        impersonationSessionId: sessionId,
        originalAdminUserId: String(session.original_admin_user_id),
      };
    }
    // Re-check ordinary Agent sessions against the primary-key indexed user row.
    const role = Number(payload.roleID ?? payload.role ?? 0);
    if (this.isAgentRole(role)) {
      const userId = String(payload.sub ?? '');
      const agentId = Number(payload.agentId ?? 0);
      if (!/^[1-9]\d*$/.test(userId) || !Number.isSafeInteger(agentId) || agentId <= 0) {
        throw new UnauthorizedException('Invalid Agent login session.');
      }
      const user = await this.prisma.dvi_users.findFirst({
        where: {
          userID: BigInt(userId), agent_id: agentId, roleID: role,
          deleted: 0, status: 1, userbanned: 0,
        },
        select: { userapproved: true, login_session_version: true },
      });
      if (!user) throw new UnauthorizedException('Your Agent login has been disabled.');
      this.assertAgentSession(payload, user);
    }
 // attach to req.user
    return {
      userId: payload.sub,
      email: payload.email,
      role: payload.role,
      roleID: payload.roleID ?? payload.role,
      agentId: payload.agentId,
      agent_id: payload.agentId,
     carRentalManagement: payload.carRentalManagement === true,
     vendorId: payload.vendorId,
     vendor_id: payload.vendorId,
     staffId: payload.staffId,
staff_id: payload.staffId,

permissionRoleId:
  payload.permissionRoleId,

guideId: payload.guideId,
guide_id: payload.guideId,
    };
  }
}
