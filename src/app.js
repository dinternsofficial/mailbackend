import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import rateLimit from 'express-rate-limit';
import swaggerUi from 'swagger-ui-express';
import { env } from './config/env.js';
import { sanitizeMongoInput } from './utils/security.js';
import { checkMaintenanceMode } from './middleware/auth.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js';
import { swaggerSpec } from './docs/swaggerSpec.js';

import authRoutes from './routes/authRoutes.js';
import projectRoutes from './routes/projectRoutes.js';
import apiKeyRoutes from './routes/apiKeyRoutes.js';
import domainRoutes from './routes/domainRoutes.js';
import providerRoutes from './routes/providerRoutes.js';
import emailRoutes from './routes/emailRoutes.js';
import templateRoutes from './routes/templateRoutes.js';
import webhookRoutes from './routes/webhookRoutes.js';
import analyticsRoutes from './routes/analyticsRoutes.js';
import adminRoutes from './routes/adminRoutes.js';
import publicRoutes from './routes/publicRoutes.js';

export function createApp() {
  const app = express();
  app.set('trust proxy', 1);

  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          styleSrc: ["'self'", "'unsafe-inline'"],
          scriptSrc: ["'self'", "'unsafe-inline'"],
          imgSrc: ["'self'", 'data:', 'https:'],
        },
      },
    })
  );

  app.use(
    cors({
      origin: (origin, callback) => {
        if (!origin || origin === env.frontendUrl || !env.isProd) {
          return callback(null, true);
        }
        return callback(new Error('CORS origin not allowed'));
      },
      credentials: true,
    })
  );

  app.use(cookieParser());
  app.use(express.json({ limit: '2mb' }));
  app.use(express.urlencoded({ extended: true, limit: '2mb' }));

  // MongoDB operator injection sanitization
  app.use((req, _res, next) => {
    if (req.body && typeof req.body === 'object') req.body = sanitizeMongoInput(req.body);
    if (req.query && typeof req.query === 'object') req.query = sanitizeMongoInput(req.query);
    if (req.params && typeof req.params === 'object') req.params = sanitizeMongoInput(req.params);
    next();
  });

  // CSRF origin check for cookie-authenticated state-changing requests
  app.use((req, res, next) => {
    const mutating = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method);
    const hasCookieAuth = Boolean(req.cookies?.accessToken || req.cookies?.refreshToken);
    const hasBearerAuth = Boolean(req.headers.authorization?.startsWith('Bearer '));

    if (mutating && hasCookieAuth && !hasBearerAuth && env.isProd) {
      const origin = req.headers.origin;
      const referer = req.headers.referer;
      const allowedPrefix = env.frontendUrl;
      const originOk = origin ? origin === allowedPrefix : true;
      const refererOk = referer ? referer.startsWith(allowedPrefix) : true;
      if (!originOk || !refererOk) {
        return res.status(403).json({ success: false, error: 'CSRF origin validation failed' });
      }
    }
    next();
  });

  if (!env.isTest) {
    const authLimiter = rateLimit({
      windowMs: 15 * 60 * 1000,
      max: 60,
      standardHeaders: true,
      legacyHeaders: false,
      message: { success: false, error: 'Too many authentication attempts, please try again later' },
    });
    app.use('/api/v1/auth/login', authLimiter);
    app.use('/api/v1/auth/register', authLimiter);
    app.use('/api/v1/auth/forgot-password', authLimiter);

    const apiLimiter = rateLimit({
      windowMs: 60 * 1000,
      max: 300,
      standardHeaders: true,
      legacyHeaders: false,
      message: { success: false, error: 'Global API rate limit exceeded' },
    });
    app.use('/api/v1', apiLimiter);
  }

  // Swagger / OpenAPI Documentation
  app.get('/', (_req, res) => {
    res.json({
      success: true,
      service: env.appName,
      health: '/api/v1/health',
      docs: '/api/docs',
    });
  });
  app.get('/api/openapi.json', (_req, res) => res.json(swaggerSpec));
  app.use('/api/docs', swaggerUi.serve, swaggerUi.setup(swaggerSpec));

  // Maintenance mode gate
  app.use(checkMaintenanceMode);

  // API v1 Routes
  app.use('/api/v1', publicRoutes);
  app.use('/api/v1/auth', authRoutes);
  app.use('/api/v1/projects', projectRoutes);
  app.use('/api/v1/api-keys', apiKeyRoutes);
  app.use('/api/v1/domains', domainRoutes);
  app.use('/api/v1/providers', providerRoutes);
  app.use('/api/v1/emails', emailRoutes);
  app.use('/api/v1/templates', templateRoutes);
  app.use('/api/v1/webhooks', webhookRoutes);
  app.use('/api/v1', analyticsRoutes);
  app.use('/api/v1/admin', adminRoutes);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
