const pool = require('../config/database');
const {
  buildCanonicalValues,
  minutesToHM,
  resolveDurationMinutes
} = require('../services/incidentNormalization');
const { notifyUsers, findMentionedUsers } = require('../services/notificationService');
const { sendIncidentClosedEmail, sendIncidentCreatedEmail, sendCriticalIncidentEmail, htmlEscape, safeIncidentEmailHtml, mentionNotificationEmailHtml } = require('../services/emailService');
const { finalizeIncidentDraft, getReadyDraftForFinalization } = require('./incidentDraftController');
const INCIDENT_NOTIFICATION_CC = 'its24x7@magicsoftware.com,cloudopssupport@magicsoftware.com';

const CANONICAL_INCIDENT_FIELDS = process.env.CANONICAL_INCIDENT_FIELDS !== 'false';

const IANA_TO_LEGACY_TIMEZONE = {
  'Asia/Kolkata': 'IST',
  'America/New_York': 'EST',
  'America/Chicago': 'CST',
  'America/Denver': 'MST',
  'America/Los_Angeles': 'PST',
  'Etc/UTC': 'UTC'
};
const toLegacyTimezone = value => {
  const timezone = String(value || 'IST').trim() || 'IST';
  return IANA_TO_LEGACY_TIMEZONE[timezone] || (timezone.length <= 10 ? timezone : 'UTC');
};

const STATUS_TO_DB = {
  'New': 'open',
  'Open': 'open',
  'In Progress': 'in_progress',
  'Tier 1 Level Support': 'tier_1_level_support',
  'Further Investigation': 'further_investigation',
  'Escalated to R&D': 'escalated_to_rd',
  'Escalated to CSO Devops': 'escalated_to_cso_devops',
  'Escalated to 3rd Party': 'escalated_to_3rd_party',
  'Resolved': 'resolved',
  'Closed': 'closed'
};

const STATUS_FROM_DB = {
  open: 'New',
  in_progress: 'In Progress',
  tier_1_level_support: 'Tier 1 Level Support',
  further_investigation: 'Further Investigation',
  escalated_to_rd: 'Escalated to R&D',
  escalated_to_cso_devops: 'Escalated to CSO Devops',
  escalated_to_3rd_party: 'Escalated to 3rd Party',
  resolved: 'Resolved',
  closed: 'Closed'
};

const SEVERITY_TO_DB = { Critical: 'critical', High: 'high', Medium: 'medium', Normal: 'normal' };
const SEVERITY_FROM_DB = { critical: 'Critical', high: 'High', medium: 'Medium', normal: 'Normal', low: 'Normal' };

const STATUS_TO_DB_LOWER = Object.keys(STATUS_TO_DB).reduce((result, key) => {
  result[key.toLowerCase()] = STATUS_TO_DB[key];
  return result;
}, {});
const normalizeStatus = (value) => {
  const status = String(value || 'New').trim();
  return STATUS_TO_DB[status] || STATUS_TO_DB_LOWER[status.toLowerCase()] || status.toLowerCase();
};
const normalizeSeverity = (value) => SEVERITY_TO_DB[value] || SEVERITY_TO_DB[String(value || '').trim()] || String(value || 'Medium').toLowerCase();
const displayStatus = (value) => STATUS_FROM_DB[value] || value || 'New';
const displaySeverity = (value) => SEVERITY_FROM_DB[String(value || '').toLowerCase()] || value || 'Medium';

// Shared closing-completeness rule, enforced both when an incident is created
// directly in a closed state and when an existing incident transitions into
// closed. Without this, an incident can end up permanently marked Closed with
// no recorded closing timestamp or resolution details.
function validateIncidentClosureFields({ rca, resolution, resolvedBy, closingTimestamp }) {
  if (!String(rca || '').trim() || !String(resolution || '').trim() || !String(resolvedBy || '').trim()) {
    return 'Root Cause Analysis, Resolution Steps, and Resolved By are required before closing an incident';
  }
  if (!closingTimestamp) {
    return 'A closing timestamp (incident end date & time) is required before closing an incident';
  }
  return null;
}
const toDateTimeValue = (value) => {
  if (!value) return '';
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    const pad = (n) => String(n).padStart(2, '0');
    return value.getFullYear() + '-' + pad(value.getMonth() + 1) + '-' + pad(value.getDate())
      + ' ' + pad(value.getHours()) + ':' + pad(value.getMinutes()) + ':' + pad(value.getSeconds());
  }
  return String(value).replace('T', ' ').substring(0, 19);
};
const toDateOnly = (value) => toDateTimeValue(value).substring(0, 10);
const resolveMttdMinutes = (body) => {
  if (body.mttd_minutes !== undefined && body.mttd_minutes !== null && body.mttd_minutes !== '') return Number(body.mttd_minutes);
  const h = Number(body.mttdH ?? body.mttd_h ?? 0) || 0;
  const m = Number(body.mttdM ?? body.mttd_m ?? 0) || 0;
  const total = h * 60 + m;
  return total > 0 ? total : null;
};

// A description can legitimately contain several embedded screenshots (each
// a base64 data: URI), which easily adds up to several hundred KB apiece.
// Capping this too low truncates mid-image, corrupting or silently dropping
// every screenshot after the first. The `description` column is MEDIUMTEXT
// (up to ~16MB), so 10,000,000 chars leaves ample room without risking that.
const MAX_INCIDENT_DESCRIPTION_LENGTH = 10_000_000;

function sanitizeIncidentDescription(value) {
  return String(value || '').slice(0, MAX_INCIDENT_DESCRIPTION_LENGTH)
    .replace(/<\/?(?:script|style|iframe|object)[^>]*>/gi, '')
    .replace(/\son\w+\s*=\s*(['"]).*?\1/gi, '')
    .replace(/<(?!\/?(?:b|strong|i|em|u|font|div|p|br|ul|ol|li|img)\b)[^>]*>/gi, '')
    .replace(/<(font)\b[^>]*size\s*=\s*['"]?([1-7])['"]?[^>]*>/gi, '<$1 size="$2">')
    .replace(/<(font)\b[^>]*>/gi, '<$1>')
    .replace(/<img\b([^>]*)>/gi, (_, attributes) => {
      const source = String(attributes).match(/\bsrc\s*=\s*(['"])(data:image\/(?:png|jpeg|webp|gif);base64,[^'"]+)\1/i);
      const alt = String(attributes).match(/\balt\s*=\s*(['"])([^'"]{0,160})\1/i);
      return source ? `<img src="${source[2]}"${alt ? ` alt="${alt[2].replace(/[<>&"]/g, '')}"` : ''}>` : '';
    });
}

const generateIncidentRef = async () => {
  const [result] = await pool.query("SELECT MAX(CAST(SUBSTRING_INDEX(incident_ref, '-', -1) AS UNSIGNED)) AS max_num FROM incidents WHERE incident_ref LIKE 'INC-%'");
  const maxNum = result[0]?.max_num ? Number(result[0].max_num) : 0;
  return 'INC-' + String(maxNum + 1).padStart(3, '0');
};

const resolveUserId = async (nameOrId) => {
  if (!nameOrId) return null;
  if (/^\d+$/.test(String(nameOrId))) return Number(nameOrId);
  const [rows] = await pool.query('SELECT id FROM users WHERE full_name = ? OR email = ? LIMIT 1', [nameOrId, nameOrId]);
  return rows.length ? rows[0].id : null;
};

const resolveCustomer = async (nameOrId) => {
  if (!nameOrId) return { id: null, name: null };
  if (/^\d+$/.test(String(nameOrId))) {
    const [rows] = await pool.query('SELECT id, customer_name, timezone FROM customers WHERE id = ? LIMIT 1', [Number(nameOrId)]);
    return rows.length ? { id: rows[0].id, name: rows[0].customer_name, timezone: rows[0].timezone || null } : { id: null, name: String(nameOrId), timezone: null };
  }
  const [rows] = await pool.query('SELECT id, customer_name, timezone FROM customers WHERE customer_name = ? OR customer_code = ? LIMIT 1', [nameOrId, nameOrId]);
  return rows.length ? { id: rows[0].id, name: rows[0].customer_name, timezone: rows[0].timezone || null } : { id: null, name: String(nameOrId), timezone: null };
};

const resolveArea = async (nameOrId) => {
  if (!nameOrId) return { id: null, name: null };
  if (/^\d+$/.test(String(nameOrId))) {
    const [rows] = await pool.query('SELECT id, area_name FROM area WHERE id = ? LIMIT 1', [Number(nameOrId)]);
    return rows.length ? { id: rows[0].id, name: rows[0].area_name } : { id: null, name: String(nameOrId) };
  }
  const [rows] = await pool.query('SELECT id, area_name FROM area WHERE area_name = ? OR area_code = ? LIMIT 1', [nameOrId, nameOrId]);
  return rows.length ? { id: rows[0].id, name: rows[0].area_name } : { id: null, name: String(nameOrId) };
};

// The single-select classification Tag (Customer vs Internal, see migration
// 042) is auto-applied purely from the customer at creation time — these
// three customers are the only ones treated as Internal; every other
// customer (including no customer at all) gets the Customer tag.
const INTERNAL_TAG_CUSTOMERS = new Set(['MIS Cloud', 'Matrix', 'Demo']);
const resolveAutoTagId = async (customerName) => {
  const tagName = INTERNAL_TAG_CUSTOMERS.has(String(customerName || '').trim()) ? 'Internal' : 'Customer';
  const [rows] = await pool.query('SELECT id FROM incident_tags WHERE name = ? LIMIT 1', [tagName]);
  return rows.length ? rows[0].id : null;
};

const incidentSelect = `
  SELECT i.*, assignee.full_name AS engineer_name, creator.full_name AS created_by_name,
         ${CANONICAL_INCIDENT_FIELDS
    ? "DATE_FORMAT(i.opened_at_utc, '%Y-%m-%d %H:%i:%s') AS opened_at_utc_text, DATE_FORMAT(i.closed_at_utc, '%Y-%m-%d %H:%i:%s') AS closed_at_utc_text,"
    : "NULL AS opened_at_utc_text, NULL AS closed_at_utc_text,"}
         customer_master.customer_name, area_master.area_name, classification_tag.name AS classification_tag_name
    FROM incidents i
    LEFT JOIN users assignee ON assignee.id = i.assigned_to
    LEFT JOIN users creator ON creator.id = i.created_by
    LEFT JOIN customers customer_master ON customer_master.id = i.customer_id
    LEFT JOIN area area_master ON area_master.id = i.area_id
    LEFT JOIN incident_tags classification_tag ON classification_tag.id = i.tag_id
`;

function parseTags(tags) {
  if (!tags) return [];
  if (Array.isArray(tags)) return tags;
  try { return JSON.parse(tags); } catch (_) { return []; }
}

function parseComments(comments) {
  if (!comments) return [];
  if (Array.isArray(comments)) return comments;
  try {
    const parsed = JSON.parse(comments);
    return Array.isArray(parsed) ? parsed : [];
  } catch (_) {
    return [];
  }
}

function mapIncident(row) {
  const ref = row.incident_ref || ('INC-' + String(row.id).padStart(3, '0'));
  const downtime = minutesToHM(
    row.downtime_mins === null || row.downtime_mins === undefined
      ? Number(row.downtime_hours || 0) * 60 + Number(row.downtime_minutes || 0)
      : row.downtime_mins
  );
  const mttdMinutes = row.mttd_minutes === null || row.mttd_minutes === undefined ? null : Number(row.mttd_minutes);
  const mttd = minutesToHM(mttdMinutes);
  const mttrMinutes = row.mttr_minutes === null || row.mttr_minutes === undefined
    ? resolveDurationMinutes({ mttrStr: row.mttr_str }, 'mttr', null)
    : Number(row.mttr_minutes);
  const mttr = minutesToHM(mttrMinutes);
  const openedAt = toDateTimeValue(row.date_time_opened || row.start_dt || row.created_at);
  const startDT = toDateTimeValue(row.start_dt || row.date_time_opened);
  const endDT = toDateTimeValue(row.end_dt || row.date_time_closed);
  const closedAt = toDateTimeValue(row.date_time_closed);
  const slaHours = row.sla_minutes === null || row.sla_minutes === undefined
    ? row.sla_hours
    : Number(row.sla_minutes) / 60;
  return {
    db_id: row.id,
    id: ref,
    incident_ref: ref,
    legacy_case_number: row.legacy_case_number || row.sf_case_no || '',
    title: row.title,
    customer_id: row.customer_id,
    customer: row.customer_name || row.customer,
    project: row.project,
    project_area: row.project_area || '',
    severity: displaySeverity(row.severity),
    status: displayStatus(row.status),
    engineer: row.engineer_name || row.case_owner || row.resolved_by || '',
    assigned_to: row.assigned_to,
    case_owner: row.case_owner || '',
    date_created: openedAt,
    date: toDateOnly(openedAt),
    startDT,
    endDT,
    date_time_opened: toDateTimeValue(row.date_time_opened),
    date_time_closed: closedAt,
    closed_date: row.closed_date || '',
    timezone: row.timezone || '',
    source_timezone: row.source_timezone || '',
    opened_at_utc: row.opened_at_utc_text ? row.opened_at_utc_text.replace(' ', 'T') + 'Z' : '',
    closed_at_utc: row.closed_at_utc_text ? row.closed_at_utc_text.replace(' ', 'T') + 'Z' : '',
    description: row.description || '',
    desc: row.description || '',
    sla_minutes: row.sla_minutes === null || row.sla_minutes === undefined ? null : Number(row.sla_minutes),
    sla_hours: slaHours,
    slaHours,
    area_id: row.area_id,
    area: row.area_name || row.area || '',
    product_line: row.product_line || '',
    rca: row.rca || '',
    resolution: row.resolution || '',
    resolved_by: row.resolved_by || '',
    resolvedBy: row.resolved_by || '',
    sf_case: row.sf_case_no || row.legacy_case_number || '',
    sfCase: row.sf_case_no || row.legacy_case_number || '',
    incident_report_status: row.incident_report_status || '',
    downtime_h: downtime.hours,
    downtime_m: downtime.minutes,
    downtimeH: downtime.hours,
    downtimeM: downtime.minutes,
    downtime_mins: downtime.total,
    downtime_minutes_total: downtime.total,
    downtimeStr: downtime.text,
    mttdStr: mttd.text,
    mttd_minutes: mttdMinutes,
    mttdH: mttd.hours,
    mttdM: mttd.minutes,
    mttr_minutes: mttrMinutes,
    mttrH: mttr.hours,
    mttrM: mttr.minutes,
    mttrStr: mttr.text,
    account_name: row.account_name || '',
    internal_status: row.internal_status || '',
    rd_tickets: row.rd_tickets || '',
    rdTickets: row.rd_tickets || '',
    tags: parseTags(row.tags),
    tagId: row.tag_id || null,
    tag: row.classification_tag_name || null,
    comments: parseComments(row.comments),
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

const createIncident = async (req, res) => {
  try {
    let b = req.body || {};
    let draftForFinalization = null;
    const draftId = Number(b.draft_id);
    if (Number.isInteger(draftId) && draftId > 0) {
      const draftResult = await getReadyDraftForFinalization(draftId, req.user);
      if (draftResult.error) return res.status(draftResult.status).json({ success: false, message: draftResult.error });
      try {
        const savedPayload = JSON.parse(draftResult.row.payload_json || '{}');
        // A reviewed notification may be edited immediately before the user
        // creates the real incident. All incident fields remain the saved
        // draft values so this endpoint cannot be used to bypass Draft Review.
        b = { ...savedPayload, notification_email: b.notification_email, draft_id: draftId };
        draftForFinalization = draftResult.row;
      } catch (_) {
        return res.status(409).json({ success: false, message: 'This draft cannot be finalized because its saved form data is invalid.' });
      }
    }
    if (!b.title || !b.severity || !String(b.project || '').trim()) return res.status(400).json({ success: false, message: 'Title, severity, and project are required' });
    if (normalizeStatus(b.status || 'New') === 'closed') {
      const closureError = validateIncidentClosureFields({
        rca: b.rca, resolution: b.resolution, resolvedBy: b.resolved_by || b.resolvedBy,
        closingTimestamp: b.date_time_closed || b.endDT || b.closed_at
      });
      if (closureError) return res.status(400).json({ success: false, message: closureError });
    }

    b.description = sanitizeIncidentDescription(b.description);
    let incidentRef = await generateIncidentRef();
    const assignedTo = await resolveUserId(b.engineer);
    const resolvedCustomer = await resolveCustomer(b.customer_id || b.customer);
    const resolvedArea = await resolveArea(b.area_id || b.area);
    // The Tag field on the create form is optional ("Auto (based on
    // customer)") — an explicit choice there is honored as-is; leaving it
    // blank falls back to the same auto-classification a brand-new incident
    // would get without any tag field at all.
    let tagId;
    if (b.tag_id !== undefined && b.tag_id !== null && b.tag_id !== '') {
      const [tagRows] = await pool.query('SELECT id FROM incident_tags WHERE id = ? LIMIT 1', [Number(b.tag_id)]);
      if (!tagRows.length) return res.status(400).json({ success: false, message: 'Invalid tag' });
      tagId = tagRows[0].id;
    } else {
      tagId = await resolveAutoTagId(resolvedCustomer.name || b.customer);
    }
    const start = b.startDT || b.date_created || b.date || new Date().toISOString().substring(0, 16);
    const canonical = buildCanonicalValues({ ...b, date_time_opened: b.date_time_opened || start }, null);
    if (!canonical.mttd_minutes || canonical.mttd_minutes <= 0) {
      return res.status(400).json({ success: false, message: 'Mean Time to Detect (MTTD) is required and must be greater than 0' });
    }
    const downtime = minutesToHM(canonical.downtime_mins);
    const mttd = minutesToHM(canonical.mttd_minutes);
    const mttr = minutesToHM(canonical.mttr_minutes);
    const columns = [
      'incident_ref', 'legacy_case_number', 'title', 'description', 'severity', 'status', 'assigned_to', 'case_owner', 'created_by',
      'customer_id', 'customer', 'project', 'project_area', 'area_id', 'area', 'product_line',
      'sla_hours', 'tags', 'tag_id', 'start_dt', 'date_time_opened', 'end_dt', 'date_time_closed', 'closed_date', 'timezone',
      'sf_case_no', 'incident_report_status', 'downtime_hours', 'downtime_minutes', 'downtime_mins', 'downtime_str',
      'mttd_str', 'mttd_minutes', 'mttr_str', 'account_name', 'internal_status', 'rd_tickets'
    ];
    const values = [
      incidentRef, b.legacy_case_number || b.sf_case || b.sfCase || null, b.title, b.description || null,
      normalizeSeverity(b.severity), normalizeStatus(b.status || 'New'), assignedTo, b.case_owner || b.engineer || null,
      req.user.id, resolvedCustomer.id, resolvedCustomer.name || b.customer || null, b.project || null,
      b.project_area || null, resolvedArea.id, resolvedArea.name || b.area || null, b.product_line || null,
      b.sla_hours || null,
      JSON.stringify(Array.isArray(b.tags) ? b.tags : []), tagId, start, b.date_time_opened || start || null,
      b.endDT || b.date_time_closed || null, b.date_time_closed || null, b.closed_date || null, toLegacyTimezone(b.timezone || canonical.source_timezone),
      b.sf_case || b.sfCase || b.legacy_case_number || null, b.incident_report_status || null,
      downtime.hours, downtime.minutes, downtime.total, downtime.text || null,
      mttd.text || null, canonical.mttd_minutes, mttr.text || null,
      b.account_name || null, b.internal_status || null, b.rd_tickets || b.rdTickets || null
    ];
    if (CANONICAL_INCIDENT_FIELDS) {
      columns.push('opened_at_utc', 'closed_at_utc', 'source_timezone', 'sla_minutes', 'mttr_minutes');
      values.push(canonical.opened_at_utc, canonical.closed_at_utc, canonical.source_timezone, canonical.sla_minutes, canonical.mttr_minutes);
    }
    // The reference has a database unique key. Retry a freshly generated
    // reference if another request commits between MAX(...) and this insert.
    let inserted = false;
    for (let attempt = 0; attempt < 3 && !inserted; attempt += 1) {
      try {
        values[0] = incidentRef;
        await pool.query(
          'INSERT INTO incidents (' + columns.join(', ') + ') VALUES (' + columns.map(() => '?').join(', ') + ')',
          values
        );
        inserted = true;
      } catch (error) {
        if (error?.code !== 'ER_DUP_ENTRY' || attempt === 2) throw error;
        incidentRef = await generateIncidentRef();
      }
    }
    await notifyUsers({
      actorId: req.user.id,
      message: `${req.user.name || req.user.email} created ${incidentRef}: ${b.title}`,
      type: 'create',
      incidentRef,
      mentionText: (Array.isArray(b.tags) ? b.tags : []).join(' ')
    });

    let operationsEmailLink = null;
    let operationsEmailLinkError = false;
    const [created] = await pool.query('SELECT id FROM incidents WHERE incident_ref = ?', [incidentRef]);
    if (created.length) {
      await pool.query('INSERT INTO activity_logs (incident_id, action_type, action_by, detail) VALUES (?, ?, ?, ?)', [created[0].id, 'create', req.user.id, 'Incident created']);
      if (draftForFinalization) {
        try {
          await finalizeIncidentDraft(draftForFinalization.id, created[0].id);
          await pool.query('INSERT INTO activity_logs (incident_id, action_type, action_by, detail) VALUES (?, ?, ?, ?)', [created[0].id, 'draft_finalized', req.user.id, `Created from draft ${draftForFinalization.draft_ref}`]);
        } catch (draftError) {
          // The incident has already been safely created. Preserve the
          // established incident workflow and flag the exceptional draft
          // housekeeping failure for operations instead of rolling it back.
          console.error('Incident draft finalization failed:', draftError.message);
        }
      }
      const operationsAuditId = Number(b.operations_email_audit_id);
      if (Number.isInteger(operationsAuditId) && operationsAuditId > 0) {
        try {
          const [auditUpdate] = await pool.query('UPDATE operations_email_incident_audit SET incident_id = ?, status = ?, created_at = CURRENT_TIMESTAMP WHERE id = ? AND requested_by = ? AND incident_id IS NULL', [created[0].id, 'created', operationsAuditId, req.user.id]);
          if (auditUpdate.affectedRows) {
            const [auditRows] = await pool.query('SELECT graph_message_id FROM operations_email_incident_audit WHERE id = ? AND incident_id = ? LIMIT 1', [operationsAuditId, created[0].id]);
            if (auditRows.length) {
              operationsEmailLink = { message_id: auditRows[0].graph_message_id, incident_ref: incidentRef };
              await pool.query('INSERT INTO activity_logs (incident_id, action_type, action_by, detail) VALUES (?, ?, ?, ?)', [created[0].id, 'operations_email_incident_created', req.user.id, `Incident created from Operations email audit ${operationsAuditId}`]);
            }
          }
        } catch (auditError) {
          // Do not affect the established incident workflow if an optional
          // Operations audit record cannot be persisted.
          console.error('Operations email incident audit update failed:', auditError.message);
          operationsEmailLinkError = true;
        }
      }
    }
    let email = { sent: false, skipped: true, message: 'Email was not attempted' };
    try {
      const isCritical = normalizeSeverity(b.severity) === 'critical';
      const notification = b.notification_email || {};
      if (isCritical) {
        const body = String(notification.body || criticalEmailBody({ id: incidentRef, title: b.title, description: b.description, customer: resolvedCustomer.name || b.customer, project: b.project, severity: b.severity, area: resolvedArea.name || b.area, start: b.date_time_opened || start, user: req.user.name || req.user.email }));
        const subject = String(notification.subject || b.title).replace(/[\r\n]+/g, ' ').trim().slice(0, 255);
        email = await sendCriticalIncidentEmail({ from: process.env.MAIL_FROM, to: notification.to || req.user.email, cc: notification.cc || '', bcc: '', subject, html: criticalEmailHtml({ id: incidentRef, title: b.title, body, customer: resolvedCustomer.name || b.customer, project: b.project, severity: b.severity, area: resolvedArea.name || b.area, start: b.date_time_opened || start, timezone: resolvedCustomer.timezone || b.timezone, engineer: b.engineer, user: req.user.name || req.user.email }), attachments: notification.attachments || [] });
        if (created.length) {
          const incidentId = created[0].id;
          const [thread] = await pool.query('INSERT INTO incident_email_threads (incident_id, customer_name, conversation_id, graph_thread_id, message_id, internet_message_id, subject, status, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', [incidentId, resolvedCustomer.name || b.customer || null, email.conversationId || null, email.conversationId || null, email.messageId || null, email.internetMessageId || null, subject, email.sent ? 'sent' : 'failed', req.user.id]);
          await pool.query('INSERT INTO incident_email_messages (thread_id, incident_id, direction, action_type, graph_message_id, internet_message_id, subject, sender, recipients, cc_recipients, body_preview, status, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [thread.insertId, incidentId, 'outbound', 'email_sent', email.messageId || null, email.internetMessageId || null, subject, process.env.MAIL_FROM || null, notification.to || req.user.email, notification.cc || null, body.slice(0, 6000), email.sent ? 'sent' : 'failed', req.user.id]);
          await pool.query('INSERT INTO activity_logs (incident_id, action_type, action_by, detail) VALUES (?, ?, ?, ?)', [incidentId, 'critical_email_sent', req.user.id, `Critical incident email sent: ${subject}`]);
        }
      } else email = await sendIncidentCreatedEmail({
        id: incidentRef, title: b.title, severity: b.severity, status: b.status || 'New',
        customer: resolvedCustomer.name || b.customer, project: b.project, area: resolvedArea.name || b.area,
        engineer: b.engineer, startDT: start, date_time_opened: b.date_time_opened || start,
        timezone: b.timezone || toLegacyTimezone(canonical.source_timezone), description: b.description,
        mttd: mttd.text || 'Not recorded',
        // Default to the authenticated creator and operations CC, while allowing
        // the reviewed email preview to supply edited recipients.
        emailTo: b.notification_email?.to || req.user.email,
        emailCc: b.notification_email?.cc === undefined ? INCIDENT_NOTIFICATION_CC : b.notification_email.cc,
        emailBcc: '',
        emailSubject: b.notification_email?.subject, emailBody: b.notification_email?.body
      });
    } catch (mailError) {
      console.error(`Incident ${incidentRef} email failed:`, mailError.message);
      email = { sent: false, skipped: false, message: mailError.message };
    }
    return res.status(201).json({ success: true, message: 'Incident created successfully', data: { id: incidentRef, email, operations_email_link: operationsEmailLink, operations_email_link_error: operationsEmailLinkError } });
  } catch (error) {
    console.error('Create incident error:', error);
    return res.status(500).json({ success: false, message: 'Internal server error', error: process.env.NODE_ENV === 'development' ? error.message : undefined });
  }
};

const getIncidents = async (req, res) => {
  try {
    const { customer, area, severity, status, search, limit, offset = 0 } = req.query;
    let query = incidentSelect + ' WHERE 1=1';
    const params = [];
    if (customer) { query += ' AND (i.customer = ? OR customer_master.customer_name = ? OR i.customer_id = ?)'; params.push(customer, customer, Number(customer) || 0); }
    if (area) { query += ' AND (i.area = ? OR area_master.area_name = ? OR i.area_id = ?)'; params.push(area, area, Number(area) || 0); }
    if (severity) { query += ' AND i.severity = ?'; params.push(normalizeSeverity(severity)); }
    if (status) { query += ' AND i.status = ?'; params.push(normalizeStatus(status)); }
    if (search) {
      query += ' AND (i.incident_ref LIKE ? OR i.legacy_case_number LIKE ? OR i.title LIKE ? OR i.description LIKE ? OR i.customer LIKE ? OR customer_master.customer_name LIKE ?)';
      params.push('%' + search + '%', '%' + search + '%', '%' + search + '%', '%' + search + '%', '%' + search + '%', '%' + search + '%');
    }
    query += ' ORDER BY i.created_at DESC';
    const parsedLimit = Number.parseInt(limit, 10);
    const parsedOffset = Number.parseInt(offset, 10);
    if (Number.isFinite(parsedLimit) && parsedLimit > 0) {
      query += ' LIMIT ? OFFSET ?';
      params.push(parsedLimit, Number.isFinite(parsedOffset) && parsedOffset > 0 ? parsedOffset : 0);
    }
    const [rows] = await pool.query(query, params);
    return res.status(200).json({ success: true, data: rows.map(mapIncident) });
  } catch (error) {
    console.error('Get incidents error:', error);
    return res.status(500).json({ success: false, message: 'Internal server error', error: process.env.NODE_ENV === 'development' ? error.message : undefined });
  }
};

function criticalEmailBody({ id, title, description, customer, project, severity, area, start, user }) {
  return `Dear Team,\n\nWe have received the following critical incident:\n${title}.\n\nOur team is currently reviewing it.\n\nWe will provide further updates as soon as more information becomes available.\n\nThanks & Regards,\n${user || 'AOC Operations Team'}`;
}

function criticalEmailBodyHtml(body) {
  const content = String(body || '').trim();
  const hasRichMarkup = /<\/?(?:b|strong|i|em|u|font|div|p|br|ul|ol|li|img)\b/i.test(content);
  if (hasRichMarkup) return safeIncidentEmailHtml(content);
  return content.split(/\r?\n\s*\r?\n/).filter(Boolean)
    .map((section) => `<p style="margin:0 0 16px;white-space:pre-wrap">${htmlEscape(section.trim())}</p>`).join('');
}

function criticalEmailHtml({ id, title, body, customer, project, severity, area, start, timezone, engineer, user }) {
  const messageBody = criticalEmailBodyHtml(body);
  const row = (label, value) => `<tr><td style="padding:10px 14px;width:38%;border-bottom:1px solid #e5e7eb;color:#64748b;font-size:13px;font-weight:600">${htmlEscape(label)}</td><td style="padding:10px 14px;border-bottom:1px solid #e5e7eb;color:#0f172a;font-size:13px;font-weight:600">${htmlEscape(value || 'Not provided')}</td></tr>`;
  const created = `${start || 'Not provided'}${timezone ? ` ${timezone}` : ''}`;
  const portalBaseUrl = String(process.env.PORTAL_BASE_URL || '').replace(/\/$/, '');
  const incidentUrl = portalBaseUrl && id ? `${portalBaseUrl}/?incident=${encodeURIComponent(id)}#incidents` : '';
  const openIncident = incidentUrl ? `<div style="margin-top:22px;text-align:center"><a href="${htmlEscape(incidentUrl)}" style="display:inline-block;background:#2563eb;color:#ffffff;text-decoration:none;padding:12px 22px;border-radius:8px;font-size:14px;font-weight:700">Open Incident ${htmlEscape(id)}</a><div style="margin-top:9px;color:#64748b;font-size:11px">Sign in when prompted; the incident will open automatically.</div></div>` : '';
  return `<!doctype html><html><body style="margin:0;padding:24px;background:#f3f6fb;font-family:Arial,Helvetica,sans-serif;color:#172033"><div style="max-width:720px;margin:0 auto;background:#ffffff;border:1px solid #dce3ee;border-radius:12px;overflow:hidden;box-shadow:0 4px 16px rgba(15,23,42,.08)"><div style="padding:24px 28px;background:#152b5d;color:#ffffff"><div style="font-size:11px;letter-spacing:1.2px;font-weight:700;opacity:.8">AOC 24x7 · INCIDENT MANAGEMENT</div><div style="margin-top:10px;font-size:24px;line-height:1.25;font-weight:700">Critical Incident Notification</div><div style="margin-top:8px;font-size:15px;line-height:1.4;opacity:.95">${htmlEscape(title || 'Untitled incident')}</div></div><div style="padding:22px 28px"><div style="display:inline-block;padding:7px 11px;background:#fff1f2;border:1px solid #fecdd3;border-radius:999px;color:#be123c;font-size:12px;font-weight:700;letter-spacing:.3px">CRITICAL</div><div style="margin-top:22px;font-size:14px;line-height:1.6;color:#25334a">${messageBody}</div><div style="margin-top:22px;border:1px solid #dce3ee;border-radius:8px;overflow:hidden"><div style="padding:11px 14px;background:#f8fafc;border-bottom:1px solid #dce3ee;color:#334155;font-size:12px;font-weight:700;letter-spacing:.6px">INCIDENT SUMMARY</div><table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse">${row('Incident Number', id)}${row('Customer', customer)}${row('Environment / Project', project)}${row('Area / Affected Service', area)}${row('Severity', severity || 'Critical')}${row('Assigned Engineer', engineer)}${row('Created', created)}</table></div>${openIncident}<div style="margin-top:24px;padding-top:18px;border-top:1px solid #e5e7eb;color:#475569;font-size:13px;line-height:1.5">This notification was generated by the AOC 24x7 Incident Management Portal.<br><strong style="color:#172033">${htmlEscape(user || 'AOC Operations Team')}</strong></div></div></div></body></html>`;
}

async function getCriticalEmailRecipients(req, res) {
  try {
    const customer = await resolveCustomer(req.query.customer || req.query.customer_id);
    const [[rows], [directory]] = await Promise.all([
      pool.query('SELECT c.customer_name, c.to_recipients, c.cc_recipients, c.is_enabled, c.effective_date, c.updated_at FROM customer_email_recipient_configs c WHERE c.customer_id = ? AND c.is_enabled = 1 AND c.effective_date <= CURDATE() LIMIT 1', [customer.id || 0]),
      pool.query('SELECT email, display_name FROM email_recipient_directory WHERE is_active = 1 ORDER BY display_name, email')
    ]);
    const config = rows[0] || null;
    res.json({ success: true, data: { configured: Boolean(config), customer: customer.name || req.query.customer || '', to: config?.to_recipients || '', cc: config?.cc_recipients || '', effectiveDate: config?.effective_date || null, directory } });
  } catch (error) { res.status(500).json({ success: false, message: 'Unable to load critical incident recipient configuration.' }); }
}

async function getRecipientDirectory(req, res) {
  try {
    const [directory] = await pool.query('SELECT email, display_name FROM email_recipient_directory WHERE is_active = 1 ORDER BY display_name, email');
    res.json({ success: true, data: directory });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Unable to load notification recipients.' });
  }
}

async function getIncidentCommunications(req, res) {
  try {
    const [incidents] = await pool.query('SELECT id FROM incidents WHERE incident_ref = ? OR id = ? LIMIT 1', [req.params.id, Number(req.params.id) || 0]);
    if (!incidents.length) return res.status(404).json({ success: false, message: 'Incident not found.' });
    const [rows] = await pool.query('SELECT m.*, t.conversation_id FROM incident_email_messages m LEFT JOIN incident_email_threads t ON t.id=m.thread_id WHERE m.incident_id=? ORDER BY m.occurred_at ASC', [incidents[0].id]);
    res.json({ success: true, data: rows });
  } catch (error) { res.status(500).json({ success: false, message: 'Unable to load incident communications.' }); }
}

async function sendDeferredIncidentEmail(req, res) {
  try {
    const [rows] = await pool.query(incidentSelect + ' WHERE i.incident_ref = ? LIMIT 1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ success: false, message: 'Incident not found.' });
    const incident = mapIncident(rows[0]);
    const draft = req.body || {};
    if (!draft.to || !draft.subject) return res.status(400).json({ success: false, message: 'Email To and subject are required.' });
    let email;
    if (normalizeSeverity(incident.severity) === 'critical') {
      const body = String(draft.body || criticalEmailBody({ id: incident.id, title: incident.title, description: incident.description, customer: incident.customer, project: incident.project, severity: incident.severity, area: incident.area, start: incident.date_time_opened, user: req.user.name || req.user.email }));
      email = await sendCriticalIncidentEmail({ from: process.env.MAIL_FROM, to: draft.to, cc: draft.cc || '', bcc: '', subject: draft.subject, html: criticalEmailHtml({ id: incident.id, title: incident.title, body, customer: incident.customer, project: incident.project, severity: incident.severity, area: incident.area, start: incident.date_time_opened, timezone: incident.timezone, engineer: incident.engineer, user: req.user.name || req.user.email }), attachments: draft.attachments || [] });
      if (email.sent) {
        const [thread] = await pool.query('INSERT INTO incident_email_threads (incident_id, customer_name, conversation_id, graph_thread_id, message_id, internet_message_id, subject, status, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', [incident.db_id, incident.customer || null, email.conversationId || null, email.conversationId || null, email.messageId || null, email.internetMessageId || null, draft.subject, 'sent', req.user.id]);
        await pool.query('INSERT INTO incident_email_messages (thread_id, incident_id, direction, action_type, graph_message_id, internet_message_id, subject, sender, recipients, cc_recipients, body_preview, status, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [thread.insertId, incident.db_id, 'outbound', 'email_sent', email.messageId || null, email.internetMessageId || null, draft.subject, process.env.MAIL_FROM || null, draft.to, draft.cc || null, body.slice(0, 6000), 'sent', req.user.id]);
      }
    } else email = await sendIncidentCreatedEmail({ ...incident, emailTo: draft.to, emailCc: draft.cc || '', emailSubject: draft.subject, emailBody: draft.body || '' });
    if (!email.sent) return res.status(502).json({ success: false, message: email.message || 'Email could not be sent.', data: email });
    res.json({ success: true, data: email });
  } catch (error) { console.error('Deferred incident email error:', error.message); res.status(502).json({ success: false, message: error.message || 'Email could not be sent.' }); }
}

const getActivityLog = async (req, res) => {
  try {
    const requestedLimit = Number.parseInt(req.query.limit, 10);
    const limit = Number.isFinite(requestedLimit) ? Math.min(Math.max(requestedLimit, 1), 500) : 200;
    const [rows] = await pool.query(
      `SELECT logs.id, logs.action_type, logs.detail, logs.created_at,
              incidents.incident_ref, incidents.title,
              users.full_name AS user_name, users.email AS user_email
         FROM activity_logs logs
         LEFT JOIN incidents ON incidents.id = logs.incident_id
         LEFT JOIN users ON users.id = logs.action_by
        ORDER BY logs.created_at DESC, logs.id DESC
        LIMIT ?`,
      [limit]
    );
    return res.status(200).json({
      success: true,
      data: rows.map((row) => ({
        id: row.id,
        action_type: row.action_type,
        detail: row.detail || '',
        created_at: row.created_at,
        incident_ref: row.incident_ref || '',
        incident_title: row.title || '',
        user: row.user_name || row.user_email || 'System'
      }))
    });
  } catch (error) {
    console.error('Get activity log error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

const findIncidentDbId = async (idOrRef) => {
  // Historical Salesforce references remain valid links after their visible
  // portal IDs are normalised to INC-xxx.
  const [rows] = await pool.query(
    'SELECT id FROM incidents WHERE incident_ref = ? OR sf_case_no = ? OR legacy_case_number = ? OR id = ? LIMIT 1',
    [idOrRef, idOrRef, idOrRef, Number(idOrRef) || 0]
  );
  return rows.length ? rows[0].id : null;
};

const getIncidentById = async (req, res) => {
  try {
    const dbId = await findIncidentDbId(req.params.id);
    if (!dbId) return res.status(404).json({ success: false, message: 'Incident not found' });
    const [rows] = await pool.query(incidentSelect + ' WHERE i.id = ?', [dbId]);
    const incident = mapIncident(rows[0]);
    return res.status(200).json({ success: true, data: incident });
  } catch (error) {
    console.error('Get incident error:', error);
    return res.status(500).json({ success: false, message: 'Internal server error', error: process.env.NODE_ENV === 'development' ? error.message : undefined });
  }
};

const updateIncident = async (req, res) => {
  try {
    const dbId = await findIncidentDbId(req.params.id);
    if (!dbId) return res.status(404).json({ success: false, message: 'Incident not found' });
    const [currentRows] = await pool.query('SELECT i.*, creator.email AS creator_email FROM incidents i LEFT JOIN users creator ON creator.id = i.created_by WHERE i.id = ? LIMIT 1', [dbId]);
    const current = currentRows[0] || {};
    const updates = [];
    const values = [];
    const add = (column, value) => { updates.push(column + ' = ?'); values.push(value); };
    const b = req.body;
    const canonicalBody = { ...b };
    const timezoneTouched = b.timezone !== undefined || b.source_timezone !== undefined;
    const endDateTouched = b.date_time_closed !== undefined || b.endDT !== undefined || b.closed_at !== undefined;
    if ((timezoneTouched || endDateTouched) && b.date_time_opened === undefined && b.startDT === undefined && b.date_created === undefined && b.date === undefined) {
      canonicalBody.date_time_opened = current.date_time_opened || current.start_dt;
    }
    if (timezoneTouched && b.date_time_closed === undefined && b.endDT === undefined && b.closed_at === undefined) {
      canonicalBody.date_time_closed = current.date_time_closed || current.end_dt;
    }
    const canonical = buildCanonicalValues(canonicalBody, current);

    if (b.title !== undefined) add('title', b.title);
    let effectiveCustomerName = current.customer;
    if (b.customer !== undefined || b.customer_id !== undefined) {
      const resolvedCustomer = await resolveCustomer(b.customer_id || b.customer);
      add('customer_id', resolvedCustomer.id);
      add('customer', resolvedCustomer.name || b.customer || null);
      effectiveCustomerName = resolvedCustomer.name || b.customer || null;
    }
    if (b.project !== undefined && String(b.project || '').trim() !== '') add('project', String(b.project).trim());
    if (b.project_area !== undefined) add('project_area', b.project_area || null);
    if (b.severity !== undefined) add('severity', normalizeSeverity(b.severity));
    const normalizedStatus = b.status !== undefined ? normalizeStatus(b.status) : undefined;
    const isClosingTransition = normalizedStatus === 'closed' && normalizeStatus(current.status) !== 'closed';
    if (isClosingTransition) {
      const rootCause = String(b.rca ?? current.rca ?? '').trim();
      const resolution = String(b.resolution ?? current.resolution ?? '').trim();
      const resolvedBy = String(b.resolved_by ?? b.resolvedBy ?? current.resolved_by ?? '').trim();
      const closingTimestamp = b.date_time_closed ?? b.endDT ?? b.closed_at ?? current.date_time_closed ?? current.end_dt;
      const closureError = validateIncidentClosureFields({ rca: rootCause, resolution, resolvedBy, closingTimestamp });
      if (closureError) return res.status(400).json({ success: false, message: closureError });
    }
    const hasEndDateUpdate = endDateTouched;
    const hasManualDowntime = ['downtime_mins', 'downtime_minutes_total', 'downtime_h', 'downtimeH', 'downtime_m', 'downtimeM', 'downtimeStr', 'downtime_str']
      .some((key) => b[key] !== undefined);
    const isCriticalMttrCalculation = normalizeSeverity(b.severity ?? current.severity) === 'critical'
      && hasEndDateUpdate && canonical.closed_at_utc;
    if (isCriticalMttrCalculation) {
      const openedAt = canonical.opened_at_utc ? new Date(canonical.opened_at_utc.replace(' ', 'T') + 'Z') : null;
      const closedAt = canonical.closed_at_utc ? new Date(canonical.closed_at_utc.replace(' ', 'T') + 'Z') : null;
      if (!openedAt || !closedAt || Number.isNaN(openedAt.getTime()) || Number.isNaN(closedAt.getTime()) || closedAt < openedAt) {
        return res.status(400).json({ success: false, message: 'Critical incident end time must be on or after its created time' });
      }
      // MTTR is the elapsed resolution duration for Critical incidents. It is
      // derived from authoritative start/end timestamps. Downtime remains the
      // separately recorded service-impact duration.
      canonical.mttr_minutes = Math.round((closedAt.getTime() - openedAt.getTime()) / 60000);
    }
    if (b.status !== undefined) add('status', normalizedStatus);
    if (b.engineer !== undefined) add('assigned_to', await resolveUserId(b.engineer));
    if (b.case_owner !== undefined) add('case_owner', b.case_owner || null);
    if (b.description !== undefined) add('description', sanitizeIncidentDescription(b.description) || null);
    if (b.sla_hours !== undefined) add('sla_hours', b.sla_hours || null);
    if (b.area !== undefined || b.area_id !== undefined) {
      const resolvedArea = await resolveArea(b.area_id || b.area);
      add('area_id', resolvedArea.id);
      add('area', resolvedArea.name || b.area || null);
    }
    if (b.product_line !== undefined) add('product_line', b.product_line || null);
    if (b.legacy_case_number !== undefined) add('legacy_case_number', b.legacy_case_number || null);
    const start = b.startDT || b.date_created || b.date;
    if (start !== undefined) add('start_dt', start || null);
    if (b.endDT !== undefined || b.closed_at !== undefined) add('end_dt', b.endDT || b.closed_at || null);
    if (b.date_time_opened !== undefined) add('date_time_opened', b.date_time_opened || null);
    if (b.date_time_closed !== undefined) add('date_time_closed', b.date_time_closed || null);
    if (b.closed_date !== undefined) add('closed_date', b.closed_date || null);
    if (b.timezone !== undefined) add('timezone', toLegacyTimezone(b.timezone));
    if (b.rca !== undefined) add('rca', b.rca || null);
    if (b.resolution !== undefined) add('resolution', b.resolution || null);
    if (b.resolved_by !== undefined) add('resolved_by', b.resolved_by || null);
    if ((b.sf_case !== undefined || b.sfCase !== undefined) && String(b.sf_case || b.sfCase || '').trim() !== '') add('sf_case_no', String(b.sf_case || b.sfCase).trim());
    if (b.incident_report_status !== undefined) {
      const reportStatus = String(b.incident_report_status || '').trim();
      add('incident_report_status', reportStatus || null);
    }

    const downtimeTouched = hasManualDowntime;
    if (downtimeTouched) {
      const duration = minutesToHM(canonical.downtime_mins);
      add('downtime_hours', duration.hours);
      add('downtime_minutes', duration.minutes);
      add('downtime_mins', duration.total);
      add('downtime_str', duration.text || null);
    }
    const mttdTouched = ['mttd_minutes', 'mttdH', 'mttd_h', 'mttdM', 'mttd_m', 'mttdStr', 'mttd_str']
      .some((key) => b[key] !== undefined);
    if (mttdTouched) {
      add('mttd_minutes', canonical.mttd_minutes);
      add('mttd_str', minutesToHM(canonical.mttd_minutes).text || null);
    }
    const mttrTouched = isCriticalMttrCalculation || ['mttr_minutes', 'mttrH', 'mttr_h', 'mttrM', 'mttr_m', 'mttrStr', 'mttr_str']
      .some((key) => b[key] !== undefined);
    if (mttrTouched) add('mttr_str', minutesToHM(canonical.mttr_minutes).text || null);
    if (b.account_name !== undefined) add('account_name', b.account_name || null);
    if (b.internal_status !== undefined) add('internal_status', b.internal_status || null);
    if ((b.rd_tickets !== undefined || b.rdTickets !== undefined) && String(b.rd_tickets || b.rdTickets || '').trim() !== '') add('rd_tickets', String(b.rd_tickets || b.rdTickets).trim());
    if (b.tags !== undefined) add('tags', JSON.stringify(Array.isArray(b.tags) ? b.tags : []));
    if (b.tag_id !== undefined) {
      if (b.tag_id === null || b.tag_id === '') {
        // Blank means "Auto" — recompute from whichever customer applies
        // after this update, same rule as a brand-new incident. There is no
        // legitimate "no tag" state once auto-assignment exists.
        add('tag_id', await resolveAutoTagId(effectiveCustomerName));
      } else {
        const [tagRows] = await pool.query('SELECT id FROM incident_tags WHERE id = ? LIMIT 1', [Number(b.tag_id)]);
        if (!tagRows.length) return res.status(400).json({ success: false, message: 'Invalid tag' });
        add('tag_id', tagRows[0].id);
      }
    }

    if (CANONICAL_INCIDENT_FIELDS) {
      if (canonical.opened_at_utc !== undefined) add('opened_at_utc', canonical.opened_at_utc);
      if (canonical.closed_at_utc !== undefined) add('closed_at_utc', canonical.closed_at_utc);
      if (timezoneTouched || canonical.opened_at_utc !== undefined || canonical.closed_at_utc !== undefined) add('source_timezone', canonical.source_timezone);
      if (b.sla_hours !== undefined || b.sla_minutes !== undefined) add('sla_minutes', canonical.sla_minutes);
      if (mttrTouched) add('mttr_minutes', canonical.mttr_minutes);
    }
    if (updates.length) {
      values.push(dbId);
      await pool.query('UPDATE incidents SET ' + updates.join(', ') + ' WHERE id = ?', values);
      await pool.query('INSERT INTO activity_logs (incident_id, action_type, action_by, detail) VALUES (?, ?, ?, ?)', [dbId, 'edit', req.user.id, 'Incident updated']);
      const incidentRef = current.incident_ref || req.params.id;
      const closed = normalizedStatus === 'closed';
      await notifyUsers({
        actorId: req.user.id,
        message: `${req.user.name || req.user.email} ${closed ? 'closed' : 'updated'} ${incidentRef}`,
        type: closed ? 'close' : 'edit',
        incidentRef,
        mentionText: Array.isArray(b.tags) ? b.tags.join(' ') : ''
      });
      const transitionedToClosed = closed && normalizeStatus(current.status) !== 'closed';
      if (transitionedToClosed) {
        try {
          const downtime = minutesToHM(canonical.downtime_mins);
          const mttr = minutesToHM(canonical.mttr_minutes);
          const mttd = minutesToHM(canonical.mttd_minutes);
          await sendIncidentClosedEmail({
            id: incidentRef,
            title: b.title ?? current.title,
            severity: b.severity ?? current.severity,
            status: 'Closed',
            customer: b.customer ?? current.customer,
            project: b.project ?? current.project,
            area: b.area ?? current.area,
            engineer: b.engineer ?? current.case_owner,
            startDT: b.startDT ?? b.date_time_opened ?? current.start_dt ?? current.date_time_opened,
            closedAt: b.endDT ?? b.date_time_closed ?? current.end_dt ?? current.date_time_closed,
            timezone: b.timezone ?? current.timezone,
            description: b.description ?? current.description,
            resolution: b.resolution ?? current.resolution,
            resolvedBy: b.resolved_by ?? current.resolved_by,
            downtime: downtime.text || '0m',
            mttr: mttr.text || 'Not recorded',
            mttd: mttd.text || 'Not recorded',
            emailTo: current.creator_email || req.user.email,
            emailCc: INCIDENT_NOTIFICATION_CC,
            emailBcc: ''
          });
        } catch (mailError) {
          console.error(`Incident ${incidentRef} closed email failed:`, mailError.message);
        }
      }
    }
    return res.status(200).json({ success: true, message: 'Incident updated successfully' });
  } catch (error) {
    console.error('Update incident error:', error);
    return res.status(500).json({ success: false, message: 'Internal server error', error: process.env.NODE_ENV === 'development' ? error.message : undefined });
  }
};

const deleteIncident = async (req, res) => {
  try {
    const dbId = await findIncidentDbId(req.params.id);
    if (!dbId) return res.status(404).json({ success: false, message: 'Incident not found' });
    const [incidentRows] = await pool.query('SELECT incident_ref, title, status FROM incidents WHERE id = ?', [dbId]);
    const deleted = incidentRows[0] || { incident_ref: req.params.id, title: '', status: '' };
    if (deleted.status === 'closed' && String(req.user.role || '').toLowerCase() !== 'admin') {
      return res.status(403).json({ success: false, message: 'Only administrators can delete closed incidents' });
    }
    await pool.query('DELETE FROM activity_logs WHERE incident_id = ?', [dbId]);
    await pool.query('DELETE FROM incidents WHERE id = ?', [dbId]);
    await notifyUsers({
      actorId: req.user.id,
      message: `${req.user.name || req.user.email} deleted ${deleted.incident_ref}: ${deleted.title}`,
      type: 'delete',
      incidentRef: deleted.incident_ref
    });
    return res.status(200).json({ success: true, message: 'Incident deleted successfully' });
  } catch (error) {
    console.error('Delete incident error:', error);
    return res.status(500).json({ success: false, message: 'Internal server error', error: process.env.NODE_ENV === 'development' ? error.message : undefined });
  }
};

const getDashboardStats = async (req, res) => {
  try {
    const [totalResult] = await pool.query('SELECT COUNT(*) as count FROM incidents');
    const [openResult] = await pool.query("SELECT COUNT(*) as count FROM incidents WHERE status != 'closed'");
    const [criticalResult] = await pool.query("SELECT COUNT(*) as count FROM incidents WHERE severity = 'critical' AND status != 'closed'");
    const [statusBreakdown] = await pool.query('SELECT status, COUNT(*) as count FROM incidents GROUP BY status');
    const [severityBreakdown] = await pool.query('SELECT severity, COUNT(*) as count FROM incidents GROUP BY severity');
    const [areaBreakdown] = await pool.query('SELECT COALESCE(area.area_name, incidents.area) AS area, COUNT(*) as count FROM incidents LEFT JOIN area ON area.id = incidents.area_id GROUP BY COALESCE(area.area_name, incidents.area)');
    return res.status(200).json({ success: true, data: { total: totalResult[0].count, open: openResult[0].count, critical: criticalResult[0].count, statusBreakdown, severityBreakdown: severityBreakdown.map((item) => ({ ...item, severity: displaySeverity(item.severity) })), areaBreakdown } });
  } catch (error) {
    console.error('Dashboard stats error:', error);
    return res.status(500).json({ success: false, message: 'Internal server error', error: process.env.NODE_ENV === 'development' ? error.message : undefined });
  }
};

const addComment = async (req, res) => {
  const connection = await pool.getConnection();
  try {
    const dbId = await findIncidentDbId(req.params.id);
    if (!dbId) return res.status(404).json({ success: false, message: 'Incident not found' });
    const text = String(req.body.detail || req.body.comment_text || '').trim();
    if (!text) return res.status(400).json({ success: false, message: 'Comment text is required' });

    await connection.beginTransaction();
    const [rows] = await connection.query('SELECT comments, title FROM incidents WHERE id = ? FOR UPDATE', [dbId]);
    const comments = parseComments(rows[0] && rows[0].comments);
    const comment = {
      author: req.user.name || req.user.email || 'User',
      author_id: req.user.id,
      action: 'commented',
      type: 'comment',
      detail: text,
      created_at: new Date().toISOString()
    };
    comments.push(comment);
    await connection.query('UPDATE incidents SET comments = ? WHERE id = ?', [JSON.stringify(comments), dbId]);
    await connection.query(
      'INSERT INTO activity_logs (incident_id, action_type, action_by, detail) VALUES (?, ?, ?, ?)',
      [dbId, 'comment', req.user.id, text]
    );
    await connection.commit();
    const actorName = req.user.name || req.user.email || 'A user';
    await notifyUsers({
      actorId: req.user.id,
      message: `${actorName} commented on ${req.params.id}: ${text}`,
      type: 'comment',
      incidentRef: req.params.id,
      mentionText: text
    });
    const mentioned = await findMentionedUsers(text);
    const actorEmail = String(req.user.email || '').trim();
    const portalBaseUrl = String(process.env.PORTAL_BASE_URL || '').replace(/\/$/, '');
    const incidentTitle = rows[0] && rows[0].title || '';
    await Promise.all(mentioned.filter((user) => user.email).map((user) =>
      sendCriticalIncidentEmail({
        from: process.env.MAIL_FROM,
        to: user.email,
        // CC the commenter too, so they get a copy of who was notified —
        // skipped when they mentioned themselves, since to/cc would be identical.
        cc: actorEmail && actorEmail.toLowerCase() !== String(user.email).toLowerCase() ? actorEmail : '',
        subject: `You were mentioned in a comment on ${req.params.id}`,
        html: mentionNotificationEmailHtml({
          actorName, commentText: text,
          itemLabel: `${req.params.id}${incidentTitle ? `: ${incidentTitle}` : ''}`,
          actionUrl: portalBaseUrl ? `${portalBaseUrl}/?incident=${encodeURIComponent(req.params.id)}#incidents` : '',
          actionLabel: `Open ${req.params.id}`
        })
      }).catch((error) => console.error('Mention email delivery error:', error.message))
    ));
    return res.status(201).json({ success: true, message: 'Comment added successfully', data: comment });
  } catch (error) {
    await connection.rollback();
    console.error('Add comment error:', error);
    return res.status(500).json({ success: false, message: 'Internal server error', error: process.env.NODE_ENV === 'development' ? error.message : undefined });
  } finally {
    connection.release();
  }
};

module.exports = {
  createIncident,
  getIncidents,
  getActivityLog,
  getIncidentById,
  updateIncident,
  deleteIncident,
  getDashboardStats,
  addComment,
  getCriticalEmailRecipients,
  getRecipientDirectory,
  getIncidentCommunications,
  sendDeferredIncidentEmail,
  _test: { mapIncident }
};
