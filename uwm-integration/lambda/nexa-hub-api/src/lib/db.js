/**
 * lib/db.js  —  DynamoDB wrapper
 * Uses DynamoDBDocumentClient for clean JS object marshalling.
 */

'use strict';

const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const {
  DynamoDBDocumentClient,
  PutCommand, GetCommand, UpdateCommand, DeleteCommand,
  QueryCommand,
} = require('@aws-sdk/lib-dynamodb');

const client = new DynamoDBClient({ region: process.env.AWS_REGION || 'us-east-1' });
const ddb = DynamoDBDocumentClient.from(client);

const TABLES = {
  USERS:     'nexa-users',
  INVITES:   'nexa-invites',
  DOCUMENTS: 'nexa-documents',
  OTP:       'nexa-otp',
};

// ─── Users ────────────────────────────────────────────────────────────────────

async function createUser(user) {
  await ddb.send(new PutCommand({ TableName: TABLES.USERS, Item: user }));
}

async function getUserById(userId) {
  const r = await ddb.send(new GetCommand({ TableName: TABLES.USERS, Key: { userId } }));
  return r.Item || null;
}

async function getUserByEmail(email) {
  const r = await ddb.send(new QueryCommand({
    TableName: TABLES.USERS,
    IndexName: 'email-index',
    KeyConditionExpression: 'email = :e',
    ExpressionAttributeValues: { ':e': email.toLowerCase() },
    Limit: 1,
  }));
  return r.Items?.[0] || null;
}

async function getUserByUsername(username) {
  const r = await ddb.send(new QueryCommand({
    TableName: TABLES.USERS,
    IndexName: 'username-index',
    KeyConditionExpression: 'username = :u',
    ExpressionAttributeValues: { ':u': username },
    Limit: 1,
  }));
  return r.Items?.[0] || null;
}

async function updateUser(userId, attrs) {
  const { expr, names, values } = buildUpdateExpr(attrs);
  await ddb.send(new UpdateCommand({
    TableName: TABLES.USERS,
    Key: { userId },
    UpdateExpression: expr,
    ExpressionAttributeNames: names,
    ExpressionAttributeValues: values,
  }));
}

// ─── Invites ──────────────────────────────────────────────────────────────────

async function createInvite(invite) {
  await ddb.send(new PutCommand({ TableName: TABLES.INVITES, Item: invite }));
}

async function getInviteByToken(token) {
  const r = await ddb.send(new GetCommand({ TableName: TABLES.INVITES, Key: { token } }));
  return r.Item || null;
}

async function getInviteByRecord(sfRecordId) {
  const r = await ddb.send(new QueryCommand({
    TableName: TABLES.INVITES,
    IndexName: 'sfRecordId-index',
    KeyConditionExpression: 'sfRecordId = :id',
    ExpressionAttributeValues: { ':id': sfRecordId },
    Limit: 1,
  }));
  return r.Items?.[0] || null;
}

async function markInviteUsed(token) {
  await ddb.send(new UpdateCommand({
    TableName: TABLES.INVITES,
    Key: { token },
    UpdateExpression: 'SET #u = :t',
    ExpressionAttributeNames: { '#u': 'used' },
    ExpressionAttributeValues: { ':t': true },
  }));
}

// ─── Documents ────────────────────────────────────────────────────────────────

async function createDocument(doc) {
  await ddb.send(new PutCommand({ TableName: TABLES.DOCUMENTS, Item: doc }));
}

async function getDocument(documentId) {
  const r = await ddb.send(new GetCommand({ TableName: TABLES.DOCUMENTS, Key: { documentId } }));
  return r.Item || null;
}

async function getDocumentsByRecord(sfRecordId) {
  const r = await ddb.send(new QueryCommand({
    TableName: TABLES.DOCUMENTS,
    IndexName: 'sfRecordId-index',
    KeyConditionExpression: 'sfRecordId = :id',
    ExpressionAttributeValues: { ':id': sfRecordId },
  }));
  return r.Items || [];
}

async function updateDocument(documentId, attrs) {
  const { expr, names, values } = buildUpdateExpr(attrs);
  await ddb.send(new UpdateCommand({
    TableName: TABLES.DOCUMENTS,
    Key: { documentId },
    UpdateExpression: expr,
    ExpressionAttributeNames: names,
    ExpressionAttributeValues: values,
  }));
}

// ─── OTP ──────────────────────────────────────────────────────────────────────

async function putOtp(record) {
  await ddb.send(new PutCommand({ TableName: TABLES.OTP, Item: record }));
}

async function getOtp(pk) {
  const r = await ddb.send(new GetCommand({ TableName: TABLES.OTP, Key: { pk } }));
  return r.Item || null;
}

async function deleteOtp(pk) {
  await ddb.send(new DeleteCommand({ TableName: TABLES.OTP, Key: { pk } }));
}

async function incrementOtpAttempts(pk) {
  await ddb.send(new UpdateCommand({
    TableName: TABLES.OTP,
    Key: { pk },
    UpdateExpression: 'ADD attempts :one',
    ExpressionAttributeValues: { ':one': 1 },
  }));
}

// ─── Internal helper ─────────────────────────────────────────────────────────

function buildUpdateExpr(attrs) {
  const names = {};
  const values = {};
  const parts = [];
  for (const [k, v] of Object.entries(attrs)) {
    const nameKey = `#${k}`;
    const valKey = `:${k}`;
    names[nameKey] = k;
    values[valKey] = v;
    parts.push(`${nameKey} = ${valKey}`);
  }
  return { expr: `SET ${parts.join(', ')}`, names, values };
}

module.exports = {
  createUser, getUserById, getUserByEmail, getUserByUsername, updateUser,
  createInvite, getInviteByToken, getInviteByRecord, markInviteUsed,
  createDocument, getDocument, getDocumentsByRecord, updateDocument,
  putOtp, getOtp, deleteOtp, incrementOtpAttempts,
};
