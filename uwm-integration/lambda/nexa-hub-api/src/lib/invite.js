'use strict';

const crypto = require('crypto');
const { getSecret } = require('./secrets');
const db = require('./db');

async function createToken({ email, sfRecordId, sfRecordType, sfOrgId }) {
  const secret = await getSecret('nexa/portal/inviteSecret');
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    email: email.toLowerCase(),
    sfRecordId,
    sfRecordType,
    sfOrgId,
    iat: now,
    exp: now + 7 * 24 * 60 * 60,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(payloadB64).digest('base64url');
  return `${payloadB64}.${sig}`;
}

async function verifyToken(tokenString) {
  if (!tokenString || typeof tokenString !== 'string') return null;
  const parts = tokenString.split('.');
  if (parts.length !== 2) return null;
  const [payloadB64, sig] = parts;
  const secret = await getSecret('nexa/portal/inviteSecret');
  const expectedSig = crypto.createHmac('sha256', secret).update(payloadB64).digest('base64url');
  try {
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expectedSig))) return null;
  } catch { return null; }
  let payload;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch { return null; }
  if (payload.exp < Math.floor(Date.now() / 1000)) return null;
  const invite = await db.getInviteByToken(tokenString);
  if (!invite || invite.used) return null;
  return payload;
}

module.exports = { createToken, verifyToken };