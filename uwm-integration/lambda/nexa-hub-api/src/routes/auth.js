'use strict';

const router = require('express').Router();
const { body, validationResult } = require('express-validator');
const bcrypt = require('bcryptjs');
const { v4: uuidv4 } = require('uuid');

const db = require('../lib/db');
const tokens = require('../lib/tokens');
const otp = require('../lib/otp');
const notify = require('../lib/notify');
const invite = require('../lib/invite');
const { asyncWrap } = require('../middleware/asyncWrap');
const { rateLimiter } = require('../middleware/rateLimiter');

const AUTH_COOKIE_OPTS = {
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production',
  sameSite: 'strict',
  path: '/',
};

// ─── POST /auth/register ──────────────────────────────────────────────────────
router.post('/register', [
  body('inviteToken').notEmpty(),
  body('email').isEmail().normalizeEmail(),
  body('phone').notEmpty(),
  body('firstName').trim().notEmpty().isLength({ max: 64 }),
  body('lastName').trim().notEmpty().isLength({ max: 64 }),
  body('username').trim().isLength({ min: 3, max: 32 }),
  body('password').isLength({ min: 8 }),
], asyncWrap(async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(422).json({ errors: errors.array() });

  const { inviteToken, email, phone, firstName, lastName, username, password } = req.body;

  const inviteData = await invite.verifyToken(inviteToken);
  if (!inviteData) return res.status(400).json({ error: 'Invalid or expired invite link.' });

  if (inviteData.email.toLowerCase() !== email.toLowerCase()) {
    return res.status(400).json({ error: 'Email does not match your invitation.' });
  }

  const existing = await db.getUserByEmail(email);
  if (existing) return res.status(409).json({ error: 'An account with this email already exists.' });

  const existingUsername = await db.getUserByUsername(username);
  if (existingUsername) return res.status(409).json({ error: 'Username is already taken.' });

  const passwordHash = await bcrypt.hash(password, 12);
  const userId = uuidv4();

  await db.createUser({
    userId,
    email: email.toLowerCase(),
    phone,
    firstName,
    lastName,
    username,
    passwordHash,
    verified: false,
    sfRecordId: inviteData.sfRecordId,
    sfRecordType: inviteData.sfRecordType,
    sfOrgId: inviteData.sfOrgId,
    inviteToken,
    createdAt: new Date().toISOString(),
  });

  const code = await otp.create(userId, 'register');

  await notify.sendEmail({
    to: email,
    subject: 'Your UR Mortgage portal verification code',
    html: buildOtpEmail(firstName, code, 'creating your account'),
  });

  return res.status(200).json({
    message: 'Verification code sent. Please check your email.',
    userId,
  });
}));

// ─── POST /auth/register/verify ───────────────────────────────────────────────
router.post('/register/verify', [
  body('userId').notEmpty(),
  body('code').isLength({ min: 6, max: 6 }).isNumeric(),
], asyncWrap(async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(422).json({ errors: errors.array() });

  const { userId, code } = req.body;

  const valid = await otp.verify(userId, code, 'register');
  if (!valid) return res.status(400).json({ error: 'Invalid or expired verification code.' });

  await db.updateUser(userId, { verified: true });

  const user = await db.getUserById(userId);
  if (!user) return res.status(404).json({ error: 'User not found.' });

  console.log('[auth] issuing tokens for user:', userId);
  const { accessToken, refreshToken } = await tokens.issue(user);
  console.log('[auth] tokens issued, accessToken length:', accessToken?.length);

  res.cookie('refreshToken', refreshToken, { ...AUTH_COOKIE_OPTS, maxAge: 7 * 24 * 60 * 60 * 1000 });
  return res.json({ accessToken, user: sanitizeUser(user) });
}));

// ─── POST /auth/login ─────────────────────────────────────────────────────────
router.post('/login',
  rateLimiter({ windowMs: 15 * 60 * 1000, max: 10, key: (req) => req.body.email }),
  [
    body('email').isEmail().normalizeEmail(),
    body('password').notEmpty(),
  ],
  asyncWrap(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(422).json({ errors: errors.array() });

    const { email, password } = req.body;

    const user = await db.getUserByEmail(email);
    const dummyHash = '$2a$12$invalidhashXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX';
    const match = await bcrypt.compare(password, user?.passwordHash ?? dummyHash);

    if (!user || !match) return res.status(401).json({ error: 'Invalid email or password.' });
    if (!user.verified) return res.status(403).json({ error: 'Account not yet verified.' });

    const code = await otp.create(user.userId, 'login');

    await notify.sendEmail({
      to: email,
      subject: 'Your Nexa sign-in code',
      html: buildOtpEmail(user.firstName, code, 'signing in'),
    });

    return res.json({
      message: '2FA code sent. Check your email.',
      userId: user.userId,
    });
  })
);

// ─── POST /auth/login/verify ──────────────────────────────────────────────────
router.post('/login/verify', [
  body('userId').notEmpty(),
  body('code').isLength({ min: 6, max: 6 }).isNumeric(),
], asyncWrap(async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(422).json({ errors: errors.array() });

  const { userId, code } = req.body;

  console.log('[login/verify] verifying code for userId:', userId);

  const valid = await otp.verify(userId, code, 'login');
  console.log('[login/verify] otp valid:', valid);

  if (!valid) return res.status(400).json({ error: 'Invalid or expired code.' });

  const user = await db.getUserById(userId);
  console.log('[login/verify] user found:', !!user);

  if (!user) return res.status(404).json({ error: 'User not found.' });

  console.log('[login/verify] issuing tokens...');
  const { accessToken, refreshToken } = await tokens.issue(user);
  console.log('[login/verify] accessToken length:', accessToken?.length);

  res.cookie('refreshToken', refreshToken, { ...AUTH_COOKIE_OPTS, maxAge: 7 * 24 * 60 * 60 * 1000 });

  const responseBody = { accessToken, user: sanitizeUser(user) };
  console.log('[login/verify] sending response with accessToken:', !!responseBody.accessToken);

  return res.json(responseBody);
}));

// ─── POST /auth/otp/resend ────────────────────────────────────────────────────
router.post('/otp/resend',
  rateLimiter({ windowMs: 5 * 60 * 1000, max: 3, key: (req) => req.body.userId }),
  [
    body('userId').notEmpty(),
    body('purpose').isIn(['register', 'login']),
    body('method').isIn(['email', 'sms']),
  ],
  asyncWrap(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(422).json({ errors: errors.array() });

    const { userId, purpose, method } = req.body;
    const user = await db.getUserById(userId);
    if (!user) return res.status(404).json({ error: 'User not found.' });

    const code = await otp.create(userId, purpose);

    if (method === 'sms') {
      await notify.sendSms({
        to: user.phone,
        body: `Your UR Mortgage verification code is: ${code}. Expires in 10 minutes.`,
      });
    } else {
      await notify.sendEmail({
        to: user.email,
        subject: 'Your UR Mortgage verification code',
        html: buildOtpEmail(user.firstName, code, purpose === 'login' ? 'signing in' : 'creating your account'),
      });
    }

    return res.json({ message: 'Code resent.' });
  })
);

// ─── POST /auth/refresh ───────────────────────────────────────────────────────
router.post('/refresh', asyncWrap(async (req, res) => {
  const { refreshToken } = req.cookies;
  if (!refreshToken) return res.status(401).json({ error: 'No refresh token.' });

  const payload = await tokens.verifyRefresh(refreshToken);
  if (!payload) return res.status(401).json({ error: 'Invalid or expired refresh token.' });

  const user = await db.getUserById(payload.userId);
  if (!user) return res.status(401).json({ error: 'User not found.' });

  const { accessToken, refreshToken: newRefresh } = await tokens.issue(user);
  res.cookie('refreshToken', newRefresh, { ...AUTH_COOKIE_OPTS, maxAge: 7 * 24 * 60 * 60 * 1000 });
  return res.json({ accessToken });
}));

// ─── POST /auth/logout ────────────────────────────────────────────────────────
router.post('/logout', (req, res) => {
  res.clearCookie('refreshToken', AUTH_COOKIE_OPTS);
  return res.json({ message: 'Signed out.' });
});

// ─── Helpers ──────────────────────────────────────────────────────────────────
function sanitizeUser(user) {
  const { passwordHash, inviteToken, ...safe } = user;
  return safe;
}

function buildOtpEmail(firstName, code, action) {
  return `
    <div style="font-family: sans-serif; max-width: 480px; margin: 0 auto; padding: 32px 24px;">
      <h2 style="color: #1B3A6B; margin-bottom: 8px;">UR Mortgage Portal</h2>
      <p>Hi ${firstName},</p>
      <p>Here is your verification code for ${action}:</p>
      <div style="font-size: 36px; font-weight: bold; letter-spacing: 10px; text-align: center;
                  padding: 20px; background: #f0f4fb; border-radius: 8px; margin: 24px 0;">
        ${code}
      </div>
      <p style="color: #666; font-size: 13px;">This code expires in 10 minutes. Do not share it with anyone.</p>
      <p style="color: #666; font-size: 13px;">If you did not request this, you can safely ignore this email.</p>
    </div>
  `;
}

module.exports = router;