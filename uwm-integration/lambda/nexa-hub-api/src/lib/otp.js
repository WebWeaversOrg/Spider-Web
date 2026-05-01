/**
 * lib/otp.js
 * 
 * Generates and verifies one-time 6-digit codes stored in DynamoDB with TTL.
 * 
 * A new code for the same (userId, purpose) pair invalidates the previous one.
 * Max 5 failed attempts before the code is locked.
 */

'use strict';

const crypto = require('crypto');
const db = require('./db');

const OTP_TTL_SECONDS = 10 * 60; // 10 minutes
const MAX_ATTEMPTS = 5;

// ─── create ───────────────────────────────────────────────────────────────────
async function create(userId, purpose) {
  // Generate cryptographically random 6-digit code
  const code = String(crypto.randomInt(100000, 999999));

  const record = {
    pk: `OTP#${userId}#${purpose}`,
    code,
    attempts: 0,
    createdAt: new Date().toISOString(),
    // DynamoDB TTL attribute (epoch seconds)
    ttl: Math.floor(Date.now() / 1000) + OTP_TTL_SECONDS,
  };

  await db.putOtp(record);
  return code;
}

// ─── verify ───────────────────────────────────────────────────────────────────
async function verify(userId, submittedCode, purpose) {
  const pk = `OTP#${userId}#${purpose}`;
  const record = await db.getOtp(pk);

  if (!record) return false;

  // TTL check (belt-and-suspenders; DynamoDB TTL is eventually consistent)
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (record.ttl < nowSeconds) {
    await db.deleteOtp(pk);
    return false;
  }

  // Lockout check
  if (record.attempts >= MAX_ATTEMPTS) {
    return false;
  }

  // Constant-time string comparison to resist timing attacks
  const match = crypto.timingSafeEqual(
    Buffer.from(record.code.padStart(6, '0')),
    Buffer.from(submittedCode.padStart(6, '0'))
  );

  if (!match) {
    // Increment attempt counter
    await db.incrementOtpAttempts(pk);
    return false;
  }

  // Valid — delete the OTP record so it can't be reused
  await db.deleteOtp(pk);
  return true;
}

module.exports = { create, verify };
