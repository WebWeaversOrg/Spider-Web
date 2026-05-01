/**
 * lib/notify.js
 * Sends email via cross-account SES on Milad's account (891377100728)
 * using the NexaHubSESSendRole. Sends SMS via SNS on your account.
 * Logs send/bounce/complaint/rejection events.
 */

'use strict';

const { SESClient, SendEmailCommand } = require('@aws-sdk/client-ses');
const { SNSClient, PublishCommand } = require('@aws-sdk/client-sns');
const { STSClient, AssumeRoleCommand } = require('@aws-sdk/client-sts');
const { getSecret } = require('./secrets');

const sns = new SNSClient({ region: 'us-east-2' });

// Cache the assumed role credentials so we don't call STS on every email
let _sesClient = null;
let _sesCredentialsExpiry = null;

async function getSESClient() {
  const now = new Date();

  // Refresh if no client or credentials expire within 5 minutes
  if (_sesClient && _sesCredentialsExpiry && _sesCredentialsExpiry > new Date(now.getTime() + 300000)) {
    return _sesClient;
  }

  const roleArn = await getSecret('nexa/ses/crossAccountRoleArn');

  const sts = new STSClient({ region: 'us-east-2' });
  const assumed = await sts.send(new AssumeRoleCommand({
    RoleArn: roleArn,
    RoleSessionName: 'NexaHubSESSend',
    DurationSeconds: 3600, // 1 hour
  }));

  const creds = assumed.Credentials;

  _sesClient = new SESClient({
    region: 'us-east-2',
    credentials: {
      accessKeyId: creds.AccessKeyId,
      secretAccessKey: creds.SecretAccessKey,
      sessionToken: creds.SessionToken,
    },
  });

  _sesCredentialsExpiry = creds.Expiration;

  console.log('[ses] assumed cross-account role successfully');
  return _sesClient;
}

async function sendEmail({ to, subject, html }) {
  const fromAddress = await getSecret('nexa/portal/sesFromAddress');
  const sesClient = await getSESClient();

  try {
    const result = await sesClient.send(new SendEmailCommand({
      Source: fromAddress,
      Destination: { ToAddresses: [to] },
      Message: {
        Subject: { Data: subject, Charset: 'UTF-8' },
        Body: {
          Html: { Data: html, Charset: 'UTF-8' },
          Text: {
            Data: stripHtml(html),
            Charset: 'UTF-8',
          },
        },
      },
      ConfigurationSetName: 'nexa-transactional',
    }));

    console.log('[ses] send success', {
      messageId: result.MessageId,
      to,
      subject,
    });

    return result;

  } catch (err) {
    console.error('[ses] send failed', {
      to,
      subject,
      error: err.message,
      code: err.name,
    });
    throw err;
  }
}

async function sendSms({ to, body }) {
  const phone = to.startsWith('+') ? to : `+1${to.replace(/\D/g, '')}`;

  try {
    const result = await sns.send(new PublishCommand({
      PhoneNumber: phone,
      Message: body,
      MessageAttributes: {
        'AWS.SNS.SMS.SMSType': {
          DataType: 'String',
          StringValue: 'Transactional',
        },
        'AWS.SNS.SMS.SenderID': {
          DataType: 'String',
          StringValue: 'URMortgage',
        },
      },
    }));

    console.log('[sns] sms send success', {
      messageId: result.MessageId,
      to: phone,
    });

    return result;

  } catch (err) {
    console.error('[sns] sms send failed', {
      to: phone,
      error: err.message,
    });
    throw err;
  }
}

function stripHtml(html) {
  return html
    .replace(/<[^>]*>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

module.exports = { sendEmail, sendSms };