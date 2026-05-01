'use strict';

const jwt = require('jsonwebtoken');
const { getSecret } = require('./secrets');

async function getJwtSecret() {
  return getSecret('nexa/portal/jwtSecret');
}

async function issue(user) {
  const secret = await getJwtSecret();

  const payload = {
    userId: user.userId,
    email: user.email,
    firstName: user.firstName,
    lastName: user.lastName,
    sfRecordId: user.sfRecordId,
    sfRecordType: user.sfRecordType,
    sfOrgId: user.sfOrgId,
  };

  const accessToken = jwt.sign(payload, secret, {
    expiresIn: '15m',
    issuer: 'nexa-doc-hub',
    audience: 'nexa-portal',
  });

  const refreshToken = jwt.sign({ userId: user.userId }, secret, {
    expiresIn: '7d',
    issuer: 'nexa-doc-hub',
    audience: 'nexa-portal-refresh',
  });

  return { accessToken, refreshToken };
}

function verifyAccess(token) {
  try {
    const secret = require('../lib/secrets').getSecret('nexa/portal/jwtSecret');
    return jwt.verify(token, secret, {
      issuer: 'nexa-doc-hub',
      audience: 'nexa-portal',
    });
  } catch {
    return null;
  }
}

async function verifyAccessAsync(token) {
  try {
    const secret = await getJwtSecret();
    return jwt.verify(token, secret, {
      issuer: 'nexa-doc-hub',
      audience: 'nexa-portal',
    });
  } catch {
    return null;
  }
}

async function verifyRefresh(token) {
  try {
    const secret = await getJwtSecret();
    return jwt.verify(token, secret, {
      issuer: 'nexa-doc-hub',
      audience: 'nexa-portal-refresh',
    });
  } catch {
    return null;
  }
}

module.exports = { issue, verifyAccess, verifyAccessAsync, verifyRefresh, getJwtSecret };