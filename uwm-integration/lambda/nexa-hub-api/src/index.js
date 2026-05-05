/**
 * Nexa Document Hub — Backend API
 * Node.js 22 / Express — deployable as AWS Lambda via serverless-http OR standalone server
 *
 * Architecture:
 *  - Auth:      JWT access tokens (15min) + refresh tokens (7d), stored in httpOnly cookies
 *  - 2FA/OTP:   6-digit TOTP-style codes sent via SES (email) or SNS (SMS), TTL 10min
 *  - Documents: Uploaded to S3, metadata stored in DynamoDB
 *  - Salesforce: Webhook on upload triggers SF REST API to attach doc metadata to Lead/Opp
 *  - Linkage:   Signed invite token (HMAC-SHA256) ties portal account to SF record
 */

'use strict';

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const cookieParser = require('cookie-parser');

const authRoutes = require('./routes/auth');
const docRoutes = require('./routes/documents');
const inviteRoutes = require('./routes/invite');
const healthRoute = require('./routes/health');

const { errorHandler } = require('./middleware/errorHandler');
const { requestLogger } = require('./middleware/requestLogger');

const app = express();

// ─── Security middleware ──────────────────────────────────────────────────────
app.use(helmet({
  contentSecurityPolicy: false,
}));

app.use(cors({
  origin: process.env.PORTAL_ORIGIN || 'http://localhost:3000',
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
}));

app.use(express.json({ limit: '10mb' }));
app.use(cookieParser());
app.use(requestLogger);

// ─── Routes ──────────────────────────────────────────────────────────────────
app.use('/health', healthRoute);
app.use('/auth', authRoutes);
app.use('/documents', docRoutes);
app.use('/invite', inviteRoutes);

// ─── Global error handler ─────────────────────────────────────────────────────
app.use(errorHandler);

// ─── Lambda / standalone export ──────────────────────────────────────────────
if (process.env.AWS_LAMBDA_FUNCTION_NAME) {
  const serverless = require('serverless-http');
  module.exports.handler = serverless(app);
} else {
  const PORT = process.env.PORT || 3001;
  app.listen(PORT, () => console.log(`[nexa-hub] listening on :${PORT}`));
  module.exports = app;
}