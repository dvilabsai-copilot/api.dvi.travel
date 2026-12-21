// FILE: src/modules/auth/auth.controller.ts
import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Header,
  Headers,
  Post,
  Req,
} from '@nestjs/common';
import { ApiBody, ApiOperation, ApiProperty, ApiTags } from '@nestjs/swagger';
import { AuthService } from './auth.service';
import { Public } from '../../auth/public.decorator';
import { AllowOperation } from '../../auth/roles.decorator';
import { LoginDto } from './dto/login.dto';
import { SendEmailLoginOtpDto } from './dto/send-email-login-otp.dto';
import { VerifyEmailLoginOtpDto } from './dto/verify-email-login-otp.dto';
import { SendRegistrationEmailOtpDto } from './dto/send-registration-email-otp.dto';
import { VerifyRegistrationEmailOtpDto } from './dto/verify-registration-email-otp.dto';
import { RegisterPartnerDto } from './dto/register-partner.dto';
import { QuickOnboardAgentDto } from './dto/quick-onboard-agent.dto';
import { ActivatePartnerDto } from './dto/activate-partner.dto';
import { RedeemLegacySsoTicketDto } from './dto/legacy-sso.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(private auth: AuthService) {}

  // Protected by the existing global JwtAuthGuard. Never mark this @Public.
  @AllowOperation()
  @Get('session-status')
  @Header('Cache-Control', 'no-store')
  sessionStatus() {
    return { active: true };
  }

  @ApiOperation({ summary: 'Login and receive JWT' })
  @ApiBody({ type: LoginDto })
  @Public()
  @Post('login')
  login(@Body() body: LoginDto) {
    return this.auth.login(body.email, body.password);
  }

  @ApiOperation({
    summary: 'Create a short-lived ticket for legacy B2B sign-in',
  })
  @Post('legacy-sso/ticket')
  createLegacySsoTicket(@Req() req: any) {
    return this.auth.createLegacySsoTicket(req.user?.userId);
  }

  @ApiOperation({
    summary: 'Redeem a legacy B2B sign-in ticket',
  })
  @ApiBody({ type: RedeemLegacySsoTicketDto })
  @Public()
  @Post('legacy-sso/redeem')
  redeemLegacySsoTicket(
    @Body() body: RedeemLegacySsoTicketDto,
    @Headers('x-legacy-sso-secret') secret?: string,
  ) {
    return this.auth.redeemLegacySsoTicket(
      body.ticket,
      secret,
    );
  }
  @ApiOperation({ summary: 'Send email OTP for login' })
@ApiBody({ type: SendEmailLoginOtpDto })
@Public()
@Post('email-login/send-otp')
sendEmailLoginOtp(@Body() body: SendEmailLoginOtpDto) {
  return this.auth.sendEmailLoginOtp(body.email);
}

@ApiOperation({ summary: 'Verify email OTP and receive JWT' })
@ApiBody({ type: VerifyEmailLoginOtpDto })
@Public()
@Post('email-login/verify-otp')
  verifyEmailLoginOtp(@Body() body: VerifyEmailLoginOtpDto) {
    return this.auth.verifyEmailLoginOtp(body.email, body.otp);
  }

  @ApiOperation({ summary: 'Send email OTP for new partner registration' })
  @ApiBody({ type: SendRegistrationEmailOtpDto })
  @Public()
  @Post('registration/email/send-otp')
  sendRegistrationEmailOtp(@Body() body: SendRegistrationEmailOtpDto) {
    return this.auth.sendRegistrationEmailOtp(body.email);
  }

  @ApiOperation({ summary: 'Verify registration email OTP' })
  @ApiBody({ type: VerifyRegistrationEmailOtpDto })
  @Public()
  @Post('registration/email/verify-otp')
  verifyRegistrationEmailOtp(@Body() body: VerifyRegistrationEmailOtpDto) {
    return this.auth.verifyRegistrationEmailOtp(body.email, body.otp);
  }

  @ApiOperation({
    summary:
      'Submit a verified new travel partner registration',
  })
  @ApiBody({
    type: RegisterPartnerDto,
  })
  @Public()
  @Post('registration')
  registerPartner(
    @Body() body: RegisterPartnerDto,
  ) {
    return this.auth.registerPartner(
      body,
    );
  }
  @ApiOperation({
    summary:
      'Quick-onboard a pending Agent from Create Itinerary',
  })
  @ApiBody({
    type: QuickOnboardAgentDto,
  })
  @Post('partners/quick-onboard')
  quickOnboardPartner(
    @Req() req: any,
    @Body()
    body: QuickOnboardAgentDto,
  ) {
    /*
     * IMPORTANT:
     * No @Public() here.
     *
     * The global JwtAuthGuard therefore
     * requires an authenticated user.
     *
     * AuthService independently validates
     * that the authenticated role is only
     * ADMIN, current TRAVEL_EXPERT, or a legacy PHP Travel Expert.
     */
    return this.auth
      .quickOnboardPartner(
        body,
        req.user,
      );
  }

  @ApiOperation({
    summary:
      'Activate a registered partner and receive JWT',
  })
  @ApiBody({
    type: ActivatePartnerDto,
  })
  @Public()
  @Post('registration/activate')
  activatePartner(
    @Body() body: ActivatePartnerDto,
  ) {
    return this.auth.activatePartner(
      body.token,
    );
  }

  @ApiOperation({
    summary:
      'Resend partner account activation email',
  })
  @ApiBody({
    type: SendRegistrationEmailOtpDto,
  })
  @Public()
  @Post(
    'registration/resend-activation',
  )
   resendPartnerActivation(
    @Body()
    body: SendRegistrationEmailOtpDto,
  ) {
    return this.auth
      .resendPartnerActivation(
        body.email,
      );
  }

  @ApiOperation({
  summary:
    'Get password state for the authenticated Agent',
})
@Get('password-status')
getPasswordStatus(
  @Req() req: any,
) {
  return this.auth.getPasswordStatus(
    req.user?.userId,
  );
}

@ApiOperation({
  summary:
    'Send password reset OTP',
})
@ApiBody({
  type: SendEmailLoginOtpDto,
})
@Public()
@Post('password-reset/send-otp')
sendPasswordResetOtp(
  @Body()
  body: SendEmailLoginOtpDto,
) {
  return this.auth
    .sendPasswordResetOtp(
      body.email,
    );
}

@ApiOperation({
  summary:
    'Reset Agent password using email OTP',
})
@ApiBody({
  type: ResetPasswordDto,
})
@Public()
@Post('password-reset/confirm')
resetPasswordWithOtp(
  @Body()
  body: ResetPasswordDto,
) {
  return this.auth
    .resetPasswordWithOtp(
      body.email,
      body.otp,
      body.newPassword,
      body.confirmPassword,
    );
}

@ApiOperation({
  summary:
    'Change password for the authenticated Agent',
})
@Post('change-password')
changePassword(
    @Req() req: any,
    @Body()
   body: {
  currentPassword?: string;
  newPassword: string;
  confirmPassword: string;
},
  ) {
    const role = Number(
      req.user?.roleID ??
        req.user?.role ??
        0,
    );

    if (role !== 4) {
      throw new ForbiddenException(
        'Only agents can change their password here',
      );
    }

    return this.auth.changePassword(
      req.user.userId,
      body.currentPassword,
      body.newPassword,
      body.confirmPassword,
    );
  }
}
