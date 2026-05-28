'use strict';

const router = require('express').Router();
const { body, query, validationResult } = require('express-validator');
const { createToken, verifyToken } = require('../lib/invite');
const notify = require('../lib/notify');
const db = require('../lib/db');
const { requireInternalApiKey } = require('../middleware/requireInternalApiKey');
const { asyncWrap } = require('../middleware/asyncWrap');

router.post('/generate', requireInternalApiKey, [
  body('email').isEmail().normalizeEmail(),
  body('firstName').trim().notEmpty(),
  body('lastName').trim().notEmpty(),
  body('sfRecordId').trim().notEmpty(),
  body('sfRecordType').isIn(['Lead', 'Opportunity']),
  body('sfOrgId').trim().notEmpty(),
  body('loanOfficerName').trim().notEmpty(),
], asyncWrap(async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(422).json({ errors: errors.array() });

  const { email, firstName, lastName, sfRecordId, sfRecordType, sfOrgId, loanOfficerName } = req.body;

  const existing = await db.getInviteByRecord(sfRecordId);
  if (existing && !existing.used) {
    const portalUrl = buildPortalUrl(existing.token);
    await sendInviteEmail({ email, firstName, loanOfficerName, portalUrl });
    return res.json({ inviteToken: existing.token, portalUrl, resent: true });
  }

  const token = await createToken({
    email: email.toLowerCase(),
    sfRecordId,
    sfRecordType,
    sfOrgId,
  });

  await db.createInvite({
    token,
    email: email.toLowerCase(),
    firstName,
    lastName,
    sfRecordId,
    sfRecordType,
    sfOrgId,
    loanOfficerName,
    used: false,
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
  });

  const portalUrl = buildPortalUrl(token);
  await sendInviteEmail({ email, firstName, loanOfficerName, portalUrl });

  return res.json({ inviteToken: token, portalUrl });
}));

router.get('/validate', [
  query('token').notEmpty(),
], asyncWrap(async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(422).json({ errors: errors.array() });

  const data = await verifyToken(req.query.token);
  if (!data) return res.status(400).json({ error: 'This invitation link is invalid or has expired.' });

  const existingUser = await db.getUserByEmail(data.email);
  if (existingUser) {
    return res.status(409).json({ error: 'An account for this invitation already exists. Please sign in.' });
  }

  return res.json({
    valid: true,
    email: data.email,
    firstName: data.firstName || null,
    lastName: data.lastName || null,
  });
}));

function buildPortalUrl(token) {
  return `${process.env.PORTAL_ORIGIN}/register?token=${encodeURIComponent(token)}`;
}

async function sendInviteEmail({ email, firstName, loanOfficerName, portalUrl }) {
  await notify.sendEmail({
    to: email,
    subject: `${loanOfficerName} has invited you to upload your loan documents`,
    html: `
      <div style="font-family: sans-serif; max-width: 520px; margin: 0 auto; padding: 32px 24px;">
        <h2 style="color: #1B3A6B;">UR Mortgage Portal</h2>
        <p>Hi ${firstName},</p>
        <p>
          <strong>${loanOfficerName}</strong> has invited you to securely
          upload your loan documents through our client portal.
        </p>
        <div style="margin: 28px 0;">
          <a href="${portalUrl}"
             style="background: #1B3A6B; color: #fff; padding: 12px 28px; border-radius: 6px;
                    text-decoration: none; font-weight: 500; display: inline-block;">
            Open my document portal
          </a>
        </div>
        <p style="color: #666; font-size: 13px;">
          This link is personal to you and expires in 7 days. Do not share it with others.
        </p>
        <p style="color: #999; font-size: 12px;">
          If you were not expecting this email, you can safely ignore it.
        </p>
      </div>
    `,
  });
}

module.exports = router;