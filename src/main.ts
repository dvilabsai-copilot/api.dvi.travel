// FILE: src/main.ts
import 'reflect-metadata';
import * as fs from 'fs';
import * as path from 'path';
import * as dotenv from 'dotenv';

// The API is sometimes started from the monorepo root and sometimes from
// api.dvi.travel. Resolve the backend-local env file explicitly so pricing
// configuration (including HOTEL_MARGIN) is not silently omitted.
const envCandidates = [
  path.resolve(__dirname, '..', '.env'),
  path.resolve(__dirname, '..', '..', '.env'),
  path.resolve(process.cwd(), '.env'),
];
const envPath = envCandidates.find((candidate) => fs.existsSync(candidate));
dotenv.config(envPath ? { path: envPath } : undefined);

import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { PrismaService } from './prisma.service';
import { BigIntSerializerInterceptor } from './common/interceptors/bigint-serializer.interceptor';
import { LogLevel, RequestMethod, ValidationPipe, type RawBodyRequest } from '@nestjs/common';
import { ensureUniqueOpenApiOperationIds } from './common/swagger/normalize-openapi';
import * as express from 'express';
import compression from 'compression';

function resolveBackendRoot(): string {
 // Works for both src/main.ts (dev) and dist/main.js (prod).
  const candidate = path.resolve(__dirname, '..');
  return fs.existsSync(path.join(candidate, 'package.json')) ? candidate : process.cwd();
}

function resolveLogLevels(): LogLevel[] | undefined {
  const raw = String(process.env.LOG_LEVELS || '').trim();
  if (!raw) return undefined;

  const validLevels = new Set<LogLevel>([
    'log',
    'error',
    'warn',
    'debug',
    'verbose',
    'fatal',
  ]);
  const levels = raw
    .split(',')
    .map((level) => level.trim().toLowerCase() as LogLevel)
    .filter((level, index, all) => validLevels.has(level) && all.indexOf(level) === index);

  return levels.length > 0 ? levels : undefined;
}

// ---- Safe JSON patches (do NOT change other app behavior) ----
(BigInt.prototype as any).toJSON = function () {
  return this.toString();
};
try {
 // Optional: stringify Prisma Decimal everywhere
 // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { Prisma } = require('@prisma/client');
  (Prisma.Decimal.prototype as any).toJSON = function () {
    return this.toString();
  };
} catch {
 /* ignore if Prisma isn't ready at build time */
}
// ---------------------------------------------------------------

async function bootstrap() {
  const logLevels = resolveLogLevels();
  const corsOrigins = [
    ...String(process.env.CORS_ORIGINS || '').split(',').map((value) => value.trim()).filter(Boolean),
    String(process.env.IMPERSONATION_FRONTEND_ORIGIN || '').trim(),
  ].filter(Boolean);
  const app = await NestFactory.create(AppModule, {
    cors: corsOrigins.length
      ? {
          origin: (origin: string | undefined, callback: (error: Error | null, allow?: boolean) => void) => {
            if (!origin || corsOrigins.includes(origin)) return callback(null, true);
            return callback(new Error('Origin is not allowed by CORS policy'), false);
          },
          credentials: true,
        }
      : true,
    ...(logLevels ? { logger: logLevels } : {}),
  });

  // Compress large availability responses without changing their JSON shape.
  // Browsers and Postman negotiate gzip automatically; small responses are
  // left alone by the threshold.
  app.use(compression({ threshold: 1024 }));

 // Allow large STAAH ARI inventory/rate/restriction payloads.
 // Default Express JSON limit is too small for multi-date ARI pushes.
  app.use(express.json({
    limit: '25mb',
    verify(request, _response, body) {
      const requestPath = request.url?.split('?', 1)[0].replace(/\/$/, '').toLowerCase();
      if (requestPath === '/api/v1/payments/razorpay/webhook') {
        (request as RawBodyRequest<typeof request>).rawBody = body;
      }
    },
  }));
  app.use(express.urlencoded({ limit: '25mb', extended: true }));

 // Trust reverse proxy when explicitly configured (required for accurate client IP behind Nginx/LB).
  const trustProxyRaw = String(process.env.TRUST_PROXY || '').trim().toLowerCase();
  if (trustProxyRaw) {
    const trustProxyValue =
      trustProxyRaw === 'true'
        ? true
        : trustProxyRaw === 'false'
          ? false
          : /^\d+$/.test(trustProxyRaw)
            ? Number(trustProxyRaw)
            : trustProxyRaw;
    const httpAdapter = app.getHttpAdapter();
    const expressApp = httpAdapter?.getInstance?.();
    if (expressApp && typeof expressApp.set === 'function') {
      expressApp.set('trust proxy', trustProxyValue);
    }
  }

 // Serve publicly accessible files from <appRoot>/public/uploads at /uploads/*
  const uploadsRoot = path.join(resolveBackendRoot(), 'public', 'uploads');
  try {
    fs.mkdirSync(uploadsRoot, { recursive: true });
  } catch {
 // no-op
  }
  app.use(
    '/uploads',
    express.static(uploadsRoot, {
      setHeaders: (response) => {
        response.setHeader('Access-Control-Allow-Origin', '*');
      },
    }),
  );

 // Keep existing REST prefix while allowing GraphQL v2 to live at /api/v2/graphql.
  app.setGlobalPrefix('api/v1', {
    exclude: [{ path: 'api/v2/graphql', method: RequestMethod.ALL }],
  });

 // Enable DTO validation + numeric transform for query/params/body
  app.useGlobalPipes(
    new ValidationPipe({
      transform: true,
      whitelist: true,
      forbidNonWhitelisted: false,
      transformOptions: { enableImplicitConversion: true },
    }),
  );

 // Serialize BigInt & Decimal in ALL responses
  app.useGlobalInterceptors(new BigIntSerializerInterceptor());

 // Swagger
  const config = new DocumentBuilder()
    .setTitle('DVI Backend APIs')
    .setDescription('Hotels & Itineraries APIs with RBAC (admin/agent/vendor)')
    .setVersion('1.0.0')
    .addBearerAuth({
      type: 'http',
      scheme: 'bearer',
      bearerFormat: 'JWT',
      description:
        'Paste the JWT access token from /api/v1/auth/login here (without "Bearer " prefix).',
 }) // <-- default name = 'bearer'
    .build();

  const doc = ensureUniqueOpenApiOperationIds(SwaggerModule.createDocument(app, config));

  SwaggerModule.setup('api/v1/docs', app, doc, {
    swaggerOptions: {
      persistAuthorization: true,
    },
    customSiteTitle: 'DVI Backend APIs',
  });


 // Prisma graceful shutdown
  const prisma = app.get(PrismaService);
  await prisma.enableShutdownHooks(app);

  const port = Number(process.env.PORT) || 4006;
  await app.listen(port, process.env.LISTEN_HOST || '0.0.0.0');
 console.log(`Server running on http://localhost:${port}`);
 console.log(`Swagger docs at http://localhost:${port}/api/v1/docs`);

}
bootstrap();
