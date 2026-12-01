'use strict';

const pool = require('../config/database');
const { getInboxMessage, htmlEscape, sendNewMailboxMessage } = require('./emailService');

// Automatic customer notification for exactly ONE NGC Plants Monitoring
// alert: "Alert 'Boardline, Main Belt or Line Running data has not been
// received for over 60 minutes, while other plant data is still coming
// in' was fired". A human previously had to open this alert and click
// "Notify Customer" (see ngcPlantsMonitoringNotifyPreset in js/app.js,
// whose subject/body/recipient template this mirrors byte-for-byte) before
// the customer learned anything was wrong. This sends the exact same email
// automatically, scoped to only this one alert type, so no other
// Operations mailbox behavior changes.
const SUBJECT_PATTERN = /Boardline,?\s*Main Belt or Line Running/i;
const RESOLVED_PATTERN = /\b(?:resolved|deactivated)\b/i;

// Mirrors js/app.js's NGC_PLANTS_MONITORING_PLANT_ID_FALSE_POSITIVES exactly
// (Azure's KQL query text sometimes gets misread as the plant id value) —
// kept in sync by hand since one copy lives in the browser bundle.
const PLANT_ID_PATTERN = /\bplant[\s_-]*id\b\s*:?\s*([A-Za-z0-9][A-Za-z0-9._-]{0,60})/i;
const PLANT_ID_FALSE_POSITIVES = new Set([
  'tostring', 'toint', 'todouble', 'toreal', 'tobool', 'tolong', 'todatetime', 'totimespan',
  'trim', 'extend', 'where', 'summarize', 'project', 'strcat', 'iff', 'case',
  'customdimensions', 'string', 'int', 'long', 'real', 'bool', 'datetime'
]);

// Same plant -> running-tag-category mapping as the manual "Notify
// Customer" prefill (js/app.js NGC_RUNNING_TAG_PLANT_CATEGORIES).
const RUNNING_TAG_PLANT_CATEGORIES = {
  'Boardline Running': ['APL', 'BAL1', 'BAL2', 'BUR', 'ELO', 'FTD', 'MED1', 'MED2', 'MTH', 'NTL', 'PHX', 'POR', 'RIC', 'ROT', 'SAV', 'SHI', 'SHO', 'WAK', 'WLM', 'WWG'],
  'Line Running': ['ATL1', 'ATL2', 'ATL3', 'BCP1', 'BCP2', 'DLS', 'JSP1', 'JSP2', 'JSP3', 'JSP4', 'ORL1', 'ORL2'],
  'Main Belt Running': ['BRO', 'CIN', 'CLB', 'JAX']
};

// Original manual-template recipients, unchanged, plus the two internal
// addresses this automation was specifically asked to add to CC.
const TO_RECIPIENTS = 'matthewp@nationalgypsum.com,billb@nationalgypsum.com,dimpalp@nationalgypsum.com,servicedesk@nationalgypsum.com';
const CC_RECIPIENTS = 'Rohan_Vikhe@magicsoftware.com,jaiprakash_prajapati@magicsoftware.com,Mayur_Jaipurkar@magicsoftware.com,its24x7@magicsoftware.com,cloudopssupport@magicsoftware.com';

function plainText(value) {
  return String(value || '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<\/?(?:p|div|tr|li|br|h[1-6])\b[^>]*>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&quot;/gi, '"')
    .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ').trim();
}

// Only the "fired" variant needs a customer notification — a "resolved"/
// "deactivated" follow-up is informational only, same rule the manual
// prefill already applies (isResolvedOperationsEmail).
function isTargetAlert(message) {
  if (!message || message.category !== 'ngcplantsmonitoring') return false;
  const subject = String(message.subject || '');
  return SUBJECT_PATTERN.test(subject) && !RESOLVED_PATTERN.test(subject);
}

function extractPlantId(message) {
  const text = plainText(message && (message.body || message.preview));
  const match = text.match(PLANT_ID_PATTERN);
  if (!match) return null;
  const candidate = match[1].replace(/[.,;:]+$/, '');
  if (!candidate || /[()]/.test(candidate) || PLANT_ID_FALSE_POSITIVES.has(candidate.toLowerCase())) return null;
  return candidate;
}

function runningTagDescription(plantId) {
  const normalized = String(plantId || '').trim().toUpperCase();
  for (const description of Object.keys(RUNNING_TAG_PLANT_CATEGORIES)) {
    if (RUNNING_TAG_PLANT_CATEGORIES[description].includes(normalized)) return description;
  }
  return 'Running Tag';
}

function emailCardHtml(heading, bodyHtml) {
  return '<div style="max-width:640px;margin:0 auto;background:#fff;border:1px solid #e2e8f0;border-radius:12px;overflow:hidden;font-family:Arial,sans-serif;color:#0f172a">'
    + '<div style="background:#172554;padding:20px 24px;color:#fff">'
    + '<div style="font-size:12px;letter-spacing:1px;text-transform:uppercase;opacity:.8">AOC 24×7 Incident Management</div>'
    + '<h1 style="font-size:20px;margin:8px 0 0">NGC Plants Monitoring Alert</h1>'
    + '</div>'
    + '<div style="padding:22px 24px">'
    + '<div style="font-size:15px;font-weight:700;margin-bottom:14px">' + htmlEscape(heading) + '</div>'
    + '<div style="background:#f8fafc;border-left:4px solid #3b82f6;padding:14px 16px;font-size:13px;line-height:1.7">' + bodyHtml + '</div>'
    + '</div></div>';
}

function buildNotificationEmail(message) {
  const plantId = extractPlantId(message) || '<<plantId>>';
  const description = runningTagDescription(plantId);
  const subject = '[Alert] ' + description + ' Data Not Received - ' + plantId;
  const html = emailCardHtml(description + ' Data Not Received - ' + plantId,
    '<div>Hi Team,</div><div>&nbsp;</div>'
    + '<div>The ' + htmlEscape(description) + ' tag is currently not receiving any data for 60 minutes or more, while other sensor data continues to arrive.</div>'
    + '<div>&nbsp;</div>'
    + '<div><strong>Plant Name:</strong> ' + htmlEscape(plantId) + '</div>'
    + '<div>&nbsp;</div>'
    + '<div>Please check the running tag’s connection at the edge or PLC to ensure data is being transmitted correctly.</div>'
    + '<div>The affected tag may cause the line status and uptime in dashboards and reports to incorrectly show as Down, even if the line is running.</div>'
    + '<div>&nbsp;</div>'
    + '<div>The alert will clear automatically once data transmission resumes.</div>'
    + '<div>&nbsp;</div><div>Thanks</div>');
  return { to: TO_RECIPIENTS, cc: CC_RECIPIENTS, subject, html, plantId };
}

// Claims this message id in the DB FIRST (INSERT IGNORE on a UNIQUE key) —
// the unique constraint, not the mailbox poll's in-memory "new since last
// check" tracking (which resets on every server restart, see
// pollMailboxForNotifications), is the single source of truth for whether
// this exact alert email has already triggered the customer notification.
async function maybeAutoNotifyCustomer(message) {
  if (!isTargetAlert(message)) return null;
  const graphMessageId = String(message.id || '').trim();
  if (!graphMessageId) return null;

  let existing;
  try {
    [existing] = await pool.query('SELECT id FROM operations_ngc_running_tag_notifications WHERE graph_message_id = ? LIMIT 1', [graphMessageId]);
  } catch (error) {
    console.error('NGC running-tag notify lookup failed:', error.message);
    return null;
  }
  if (existing.length) return null; // already attempted (sent, failed, or in flight) — never twice

  // Classification and the subject match above only need the lightweight
  // DTO, but the plant id lives deep in the alert's full body (Azure's
  // Dimensions table), so the full message must be fetched before composing
  // the notification — same as the manual flow, where plant id extraction
  // only works once the alert has been opened.
  let full = message;
  try {
    full = await getInboxMessage(graphMessageId);
  } catch (error) {
    console.error('NGC running-tag notify: could not load full message body:', error.message);
  }
  const email = buildNotificationEmail(full);

  let claim;
  try {
    [claim] = await pool.query(
      'INSERT IGNORE INTO operations_ngc_running_tag_notifications (graph_message_id, plant_id, email_subject, sent_to, sent_cc, status) VALUES (?, ?, ?, ?, ?, ?)',
      [graphMessageId, email.plantId, email.subject, email.to, email.cc, 'pending']
    );
  } catch (error) {
    console.error('NGC running-tag notify claim failed:', error.message);
    return null;
  }
  if (!claim.affectedRows) return null; // a concurrent poll claimed it first

  try {
    await sendNewMailboxMessage({ to: email.to, cc: email.cc, subject: email.subject, html: email.html });
    await pool.query('UPDATE operations_ngc_running_tag_notifications SET status = ? WHERE graph_message_id = ?', ['sent', graphMessageId]);
    console.info('NGC running-tag auto-notify sent:', { graphMessageId, plantId: email.plantId });
    return { sent: true, plantId: email.plantId };
  } catch (error) {
    console.error('NGC running-tag auto-notify send failed:', error.message);
    await pool.query('UPDATE operations_ngc_running_tag_notifications SET status = ?, error_message = ? WHERE graph_message_id = ?', ['failed', String(error.message || '').slice(0, 500), graphMessageId]);
    return { sent: false, error: error.message };
  }
}

// Attaches notifiedCustomer/notifiedCustomerAt to any already-loaded mailbox
// message whose id has a 'sent' row here — mirrors
// mailboxController.attachMailboxIncidentLinks exactly so the frontend can
// show a "Notified Customer" label the same way it shows "Incident
// Created". A 'pending'/'failed' row deliberately does NOT count as
// notified, so the manual "Notify Customer" button stays available as a
// fallback until a send has genuinely succeeded.
async function attachNgcRunningTagNotifications(messages) {
  const ids = Array.from(new Set((messages || []).map((message) => String(message?.id || '').trim()).filter(Boolean)));
  if (!ids.length) return messages || [];
  const placeholders = ids.map(() => '?').join(', ');
  const [rows] = await pool.query(
    `SELECT graph_message_id, created_at FROM operations_ngc_running_tag_notifications WHERE status = 'sent' AND graph_message_id IN (${placeholders})`,
    ids
  );
  const sentAtById = new Map(rows.map((row) => [row.graph_message_id, row.created_at]));
  return (messages || []).map((message) => {
    const sentAt = sentAtById.get(String(message?.id || ''));
    if (!sentAt) return message;
    return { ...message, notifiedCustomer: true, notifiedCustomerAt: sentAt };
  });
}

module.exports = {
  attachNgcRunningTagNotifications,
  buildNotificationEmail,
  extractPlantId,
  isTargetAlert,
  maybeAutoNotifyCustomer,
  runningTagDescription,
  CC_RECIPIENTS,
  TO_RECIPIENTS
};
