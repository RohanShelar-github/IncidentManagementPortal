'use strict';

// Alert Compliance report: identifies unique Coralogix/Azure alerts and
// customer-raised (Jira) tickets that have no incident created against them,
// collapsing repeated notification emails into one row per real-world alert
// or ticket.
//
// New, additive controller — reuses existing, unmodified building blocks:
//   - emailService.listMailboxFolderMessages (raw Graph paging, read-only)
//   - operationsMailClassificationService.classifyOperationsMessage
//   - mailboxController.attachMailboxIncidentLinks (existing incident/draft
//     cross-reference against operations_email_incident_audit + incident_drafts)
//   - mailboxController.matchingCustomersByName (existing customer detection)
//   - operationsAlertGroupingService (new, pure grouping/state logic)
// No new tables, no writes anywhere in this file.

const pool = require('../config/database');
const { listMailboxFolderMessages, getInboxMessage, sendCriticalIncidentEmail, mentionNotificationEmailHtml } = require('../services/emailService');
const { attachMailboxIncidentLinks, matchingCustomersByName, plainMailText } = require('./mailboxController');
const { notifyUsers, findMentionedUsers } = require('../services/notificationService');
const { groupMessagesIntoAlerts, deriveAlertState, fingerprintKey, deriveAlertSeverity } = require('../services/operationsAlertGroupingService');
const { extractJiraIssueKey } = require('../services/operationsMailClassificationService');
const { getIssueSummary, jiraConfigured } = require('../services/jiraService');

// Alert bodies never change once sent, so a resolved severity can be cached
// for a long time — avoids re-fetching the same historical message's full
// body (a dedicated Graph call) every time the report reloads with an
// unchanged "days" window.
const alertSeverityCache = new Map(); // messageId -> { severity, expiresAt }
const ALERT_SEVERITY_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

// The full report is expensive to build (paginated Graph mailbox fetch, one
// live Jira call per distinct ticket, a body fetch per still-unresolved
// alert's severity) — often several seconds. Most page visits (navigating
// back to this tab, a second admin opening it moments later) ask for the
// exact same "days" window, so a short-lived cache per window lets those
// loads return instantly instead of redoing all of that work. Any action
// that changes what the report would show (comment, resolve, ticket status,
// incident sub-status, delete) clears it immediately so the next load is
// never stale after a user's own edit — the TTL only covers the gap between
// unrelated page visits, not after something actually changed.
const reportCache = new Map(); // days -> { payload, expiresAt }
const REPORT_CACHE_TTL_MS = 60 * 1000;

// Jira ('Customer Raised Tickets') included alongside the monitoring alert
// providers — see operationsAlertGroupingService.alertFingerprint for how
// tickets are grouped by their issue key rather than subject text.
const ALERT_CATEGORIES = new Set(['coralogix', 'azure', 'jira']);
const MAX_PAGES = 20; // hard safety ceiling on Graph calls per report request
// incidents.status values that count as "done" for auto-resolving the
// alert this incident was created from (see getAlertComplianceReport).
const CLOSED_INCIDENT_STATUSES = new Set(['resolved', 'closed']);

async function fetchRecentAlertMessages(sinceMs) {
  const collected = [];
  let cursor = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const { messages, nextLink } = await listMailboxFolderMessages('inbox', 100, 'all', cursor);
    if (!messages.length) break;
    let reachedCutoff = false;
    for (const message of messages) {
      const receivedMs = message.receivedAt ? new Date(message.receivedAt).getTime() : NaN;
      if (Number.isFinite(receivedMs) && receivedMs < sinceMs) { reachedCutoff = true; continue; }
      // listMailboxFolderMessages already classified this message (it reads
      // the full body to do so for Azure senders) — re-classifying here from
      // the lightweight DTO alone would lose that body and misclassify.
      if (!ALERT_CATEGORIES.has(message.category)) continue;
      collected.push(message);
    }
    // Messages are returned newest-first, so once a full page is older than
    // the requested window there is nothing more recent left to fetch.
    if (reachedCutoff || !nextLink) break;
    cursor = nextLink;
  }
  return collected;
}

const getAlertComplianceReport = async (req, res) => {
  try {
    const days = Math.min(Math.max(Number.parseInt(req.query.days, 10) || 14, 1), 90);
    const forceRefresh = req.query.force === '1';
    const cached = reportCache.get(days);
    if (!forceRefresh && cached && cached.expiresAt > Date.now()) {
      return res.json(cached.payload);
    }

    const sinceMs = Date.now() - days * 24 * 60 * 60 * 1000;

    const rawMessages = await fetchRecentAlertMessages(sinceMs);
    const annotated = await attachMailboxIncidentLinks(rawMessages);
    const incidentByMessageId = new Map(
      annotated.filter((m) => m.incidentCreated).map((m) => [m.id, { ref: m.incidentRef, status: m.incidentStatus || null }])
    );

    const [customerRows] = await pool.query('SELECT customer_name, jira_project_code FROM customers WHERE is_active = 1');

    // Alert groups are now scoped per IST calendar day (see
    // operationsAlertGroupingService.groupMessagesIntoAlerts), so the same
    // recurring alert firing on different days produces separate rows
    // instead of one row averaging first/last-seen across the whole window.
    const groups = groupMessagesIntoAlerts(annotated);
    const now = Date.now();
    let report = groups.map((group) => {
      const linkedIncident = group.messageIds.map((id) => incidentByMessageId.get(id)).find(Boolean) || null;
      const linkedIncidentRef = linkedIncident ? linkedIncident.ref : null;
      let state = deriveAlertState(group, now);
      // A linked incident being closed/resolved inside the app is a
      // stronger, authoritative signal than the alert's own activity
      // heuristic — once the real issue is fixed, a stray notification
      // email arriving afterward shouldn't keep showing the alert as still
      // needing manual resolution.
      if (linkedIncident && CLOSED_INCIDENT_STATUSES.has(linkedIncident.status)) {
        state = 'confirmed_resolved';
      }
      const customerMatches = matchingCustomersByName(customerRows, group.sampleSubject);
      // A Customer Raised Ticket's subject never names the customer (e.g.
      // "A new support issue TOR-337 was reported by the customer") —
      // subject matching alone would always leave these rows blank. Its
      // Jira issue key's project prefix IS the authoritative customer link
      // (customers.jira_project_code, the same field/precedence rule
      // mailboxController.prepareMailboxIncident already uses to pick a
      // customer for an incident created from one of these tickets) — used
      // only when it resolves to exactly one customer, so a project code
      // shared by more than one customer record falls back to subject
      // matching rather than guessing.
      const jiraIssueKey = group.category === 'jira' ? extractJiraIssueKey(group.sampleSubject) : '';
      const jiraProjectCode = jiraIssueKey.split('-')[0].toUpperCase();
      const jiraProjectCustomers = jiraProjectCode
        ? customerRows.filter((c) => String(c.jira_project_code || '').trim().toUpperCase() === jiraProjectCode)
        : [];
      // Azure alert subjects rarely name a customer explicitly (e.g. "Azure:
      // Activated Severity: 0 SHO No Historian Read"), so subject matching
      // alone leaves most Azure rows blank. NGC is the only customer hosted
      // on Azure, so every Azure alert is unambiguously theirs regardless of
      // subject text.
      const customer = group.category === 'azure'
        ? 'NGC'
        : (jiraProjectCustomers.length === 1 ? jiraProjectCustomers[0].customer_name : (customerMatches[0] ? customerMatches[0].customer_name : null));
      return {
        fingerprint: group.fingerprint,
        fingerprintKey: fingerprintKey(group.fingerprint),
        day: group.day,
        category: group.category,
        customer,
        subject: group.sampleSubject,
        // Lets the frontend show the real, live Jira ticket (status,
        // transitions, comments) instead of this report's own local
        // open/in_progress/resolved status + comment thread for Customer
        // Raised Tickets — see renderJiraTicketPanel in js/app.js.
        jiraIssueKey,
        firstSeen: group.firstSeen,
        lastSeen: group.lastSeen,
        occurrenceCount: group.occurrenceCount,
        state,
        incidentRef: linkedIncidentRef,
        // Full per-notification history so the report's detail view can show
        // exactly when each individual alert email arrived, not just the
        // aggregated first/last-seen summary — including the Incident ID
        // for whichever specific occurrence actually led to an incident.
        occurrences: group.occurrences
          .slice()
          .sort((a, b) => new Date(b.receivedAt) - new Date(a.receivedAt))
          .map((o) => ({ id: o.id, receivedAt: o.receivedAt, subject: o.subject, resolved: o.resolved, incidentRef: (incidentByMessageId.get(o.id) || {}).ref || null }))
      };
    }).sort((a, b) => new Date(b.lastSeen) - new Date(a.lastSeen));

    // Alert groups are computed fresh from the mailbox on every request —
    // there is no persisted row to literally delete — so a deletion is
    // recorded as a suppression list, and any group whose fingerprintKey is
    // in it is filtered out of the report entirely before anything else
    // reads it, as if it were never there.
    if (report.length) {
      const [deletedRows] = await pool.query(
        'SELECT fingerprint_key FROM operations_alert_deletions WHERE fingerprint_key IN (?)',
        [report.map((r) => r.fingerprintKey)]
      );
      const deletedKeys = new Set(deletedRows.map((row) => row.fingerprint_key));
      if (deletedKeys.size) report = report.filter((r) => !deletedKeys.has(r.fingerprintKey));
    }

    // Attach a comment count, and whether a group has been manually marked
    // resolved (see resolveAlertManually below), per alert group so the
    // report table can show both without a separate round trip per row.
    // Read-only, additive.
    if (report.length) {
      const keys = report.map((r) => r.fingerprintKey);
      const [countRows] = await pool.query(
        'SELECT fingerprint_key, COUNT(*) AS cnt FROM operations_alert_comments WHERE fingerprint_key IN (?) GROUP BY fingerprint_key',
        [keys]
      );
      const countByKey = new Map(countRows.map((row) => [row.fingerprint_key, row.cnt]));
      report.forEach((r) => { r.commentCount = countByKey.get(r.fingerprintKey) || 0; });

      const [resolvedRows] = await pool.query(
        'SELECT DISTINCT fingerprint_key FROM operations_alert_comments WHERE fingerprint_key IN (?) AND is_resolution = 1',
        [keys]
      );
      const resolvedKeys = new Set(resolvedRows.map((row) => row.fingerprint_key));
      // A manual resolution only changes the displayed state for alerts
      // that were otherwise stuck at "went_quiet" — it never overrides an
      // automatic resolved signal, since that outcome is more authoritative.
      report.forEach((r) => { if (r.state === 'went_quiet' && resolvedKeys.has(r.fingerprintKey)) r.state = 'manually_resolved'; });

      // Customer Raised Tickets (Jira) don't have a reliable "resolved"
      // email signal the way monitoring alerts do, so they use a simple,
      // manually-set status instead of the derived activity state above —
      // defaulting to "open" until someone changes it via updateTicketStatus.
      const [ticketStatusRows] = await pool.query(
        'SELECT fingerprint_key, status FROM operations_alert_ticket_status WHERE fingerprint_key IN (?)',
        [keys]
      );
      const statusByKey = new Map(ticketStatusRows.map((row) => [row.fingerprint_key, row.status]));
      report.forEach((r) => { if (r.category === 'jira') r.state = statusByKey.get(r.fingerprintKey) || 'open'; });

      // The table's STATE column shows this row's REAL, current Jira status
      // (not the local open/in_progress/resolved value above, which stops
      // being updated once a ticket's detail view starts showing the live
      // Jira panel instead of its editor) — fetched fresh on every report
      // load, one call per distinct ticket, same as the detail panel itself.
      // Never breaks the report if Jira is unreachable/unconfigured: a row
      // simply keeps falling back to its local state in that case.
      if (jiraConfigured()) {
        const jiraRows = report.filter((r) => r.category === 'jira' && r.jiraIssueKey);
        const uniqueKeys = [...new Set(jiraRows.map((r) => r.jiraIssueKey))];
        const summaryByKey = new Map();
        await Promise.all(uniqueKeys.map(async (issueKey) => {
          try { summaryByKey.set(issueKey, await getIssueSummary(issueKey)); }
          catch (error) { console.warn('Alert Compliance: live Jira status fetch skipped for', issueKey, error.message); }
        }));
        jiraRows.forEach((r) => {
          const summary = summaryByKey.get(r.jiraIssueKey);
          // Overrides the commentCount set further above (from the local
          // operations_alert_comments table) — this report no longer writes
          // local comments for a ticket with a live Jira panel, so that
          // count would otherwise stay stuck at 0 regardless of how many
          // real comments the Jira ticket has.
          if (summary) { r.jiraStatus = summary.status; r.jiraStatusCategory = summary.statusCategory; r.commentCount = summary.commentCount; }
        });
      }

      // Manual, optional tracking of whether a real incident is still
      // pending for a resolved-but-not-linked alert (see
      // updateIncidentSubstatus below) — unset until someone picks a value,
      // and only meaningful for confirmed_resolved/manually_resolved rows
      // with no incidentRef, which the frontend enforces when it renders it.
      const [substatusRows] = await pool.query(
        'SELECT fingerprint_key, substatus, incident_ref FROM operations_alert_incident_substatus WHERE fingerprint_key IN (?)',
        [keys]
      );
      const substatusByKey = new Map(substatusRows.map((row) => [row.fingerprint_key, row]));
      report.forEach((r) => {
        const row = substatusByKey.get(r.fingerprintKey);
        r.incidentSubstatus = row ? row.substatus : null;
        r.incidentSubstatusRef = row ? row.incident_ref : null;
      });

      // Severity (P1/P2/P3), Coralogix/Azure only (never Jira tickets) — a
      // cheap subject-only check first, since Azure's "Historian Read" style
      // already carries "Severity: N" in the subject itself (normalizeAlertSubject
      // never touches that text). Only groups still unresolved after that —
      // Coralogix alerts and Azure's other ('Alert X was fired/resolved')
      // style — need their latest occurrence's full body fetched, since
      // neither puts severity in the subject line.
      // category is intentionally withheld on this cheap, subject-only pass —
      // the Azure rule-name fallback inside deriveAlertSeverity must only be
      // consulted after the body has actually been checked for a severity
      // word too (see the body-fetch pass below), not before.
      report.forEach((r) => { r.severity = deriveAlertSeverity(r.subject, ''); });
      const needsSeverityBodyFetch = report.filter((r) => r.severity === null && (r.category === 'coralogix' || r.category === 'azure') && r.occurrences[0]);
      const severityCacheNow = Date.now();
      // Kept small and serialized-ish on purpose: this mailbox already sits
      // close to Microsoft Graph's own per-app concurrency ceiling from the
      // Operations mail center's unrelated background polling, so stacking
      // another 5-wide burst of requests on top of it reliably tripped
      // "Application is over its MailboxConcurrency limit." A single retry
      // after a short pause is enough to ride out that transient throttling
      // without the group's severity staying permanently unset.
      const SEVERITY_BODY_FETCH_BATCH_SIZE = 2;
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      for (let i = 0; i < needsSeverityBodyFetch.length; i += SEVERITY_BODY_FETCH_BATCH_SIZE) {
        const batch = needsSeverityBodyFetch.slice(i, i + SEVERITY_BODY_FETCH_BATCH_SIZE);
        await Promise.all(batch.map(async (r) => {
          const messageId = r.occurrences[0].id;
          const cached = alertSeverityCache.get(messageId);
          if (cached && cached.expiresAt > severityCacheNow) { r.severity = cached.severity; return; }
          for (let attempt = 0; attempt < 2; attempt += 1) {
            try {
              const message = await getInboxMessage(messageId);
              const severity = deriveAlertSeverity(r.subject, plainMailText(message.body || message.preview || ''), r.category);
              alertSeverityCache.set(messageId, { severity, expiresAt: severityCacheNow + ALERT_SEVERITY_CACHE_TTL_MS });
              r.severity = severity;
              return;
            } catch (error) {
              if (attempt === 0) { await sleep(600); continue; }
              // A source email can be deleted/unavailable, or Graph is still
              // throttling after the retry — leave severity unset for this
              // one group rather than failing the whole report.
              console.warn('Alert severity body fetch skipped:', messageId, error.message);
            }
          }
        }));
        if (i + SEVERITY_BODY_FETCH_BATCH_SIZE < needsSeverityBodyFetch.length) await sleep(200);
      }
    }

    const summary = {
      wentQuiet: report.filter((r) => r.state === 'went_quiet').length,
      activelyRepeating: report.filter((r) => r.state === 'actively_repeating').length,
      confirmedResolved: report.filter((r) => r.state === 'confirmed_resolved').length,
      // "Incident Created" is not one of the activity states above — an
      // alert that led to an incident still shows its real activity state
      // (e.g. went_quiet, actively_repeating) in the table; this count is
      // purely "how many alert groups have an incidentRef at all", shown
      // only in the summary tile / detail view, never in the STATE column —
      // counts a manually-tracked incident_ref (see updateIncidentSubstatus)
      // the same as an auto-linked one.
      incidentCreated: report.filter((r) => Boolean(r.incidentRef) || Boolean(r.incidentSubstatusRef)).length,
      manuallyResolved: report.filter((r) => r.state === 'manually_resolved').length
    };

    const payload = { success: true, data: report, summary, windowDays: days };
    reportCache.set(days, { payload, expiresAt: Date.now() + REPORT_CACHE_TTL_MS });
    res.json(payload);
  } catch (error) {
    console.error('Alert compliance report error:', error.message);
    res.status(502).json({ success: false, message: 'Unable to build the Alert Compliance report.' });
  }
};

// Comment thread for a specific alert group, keyed by its fingerprintKey
// (see operationsAlertGroupingService.fingerprintKey). Lets Admin/PMO record
// why an alert did or did not become an incident, visible to anyone who can
// view this report.
const FINGERPRINT_KEY_PATTERN = /^[a-f0-9]{64}$/;

const listAlertComments = async (req, res) => {
  try {
    const key = String(req.query.fingerprintKey || '').trim().toLowerCase();
    if (!FINGERPRINT_KEY_PATTERN.test(key)) {
      return res.status(400).json({ success: false, message: 'A valid fingerprintKey is required' });
    }
    const [rows] = await pool.query(
      `SELECT c.id, c.comment_text, c.is_resolution, c.created_at, u.full_name AS author_name
         FROM operations_alert_comments c
         LEFT JOIN users u ON u.id = c.created_by
        WHERE c.fingerprint_key = ?
        ORDER BY c.created_at ASC`,
      [key]
    );
    res.json({
      success: true,
      data: rows.map((row) => ({
        id: row.id,
        comment: row.comment_text,
        isResolution: Boolean(row.is_resolution),
        author: row.author_name || 'Unknown',
        createdAt: row.created_at
      }))
    });
  } catch (error) {
    console.error('List alert comments error:', error.message);
    res.status(500).json({ success: false, message: 'Unable to load comments' });
  }
};

const addAlertComment = async (req, res) => {
  try {
    const key = String(req.body.fingerprintKey || '').trim().toLowerCase();
    const fingerprint = String(req.body.fingerprint || '').trim();
    const alertSubject = String(req.body.alertSubject || '').trim().slice(0, 255);
    const commentText = String(req.body.comment || '').trim();
    if (!FINGERPRINT_KEY_PATTERN.test(key)) {
      return res.status(400).json({ success: false, message: 'A valid fingerprintKey is required' });
    }
    if (!commentText) return res.status(400).json({ success: false, message: 'Comment text is required' });
    if (commentText.length > 2000) return res.status(400).json({ success: false, message: 'Comment is too long (max 2000 characters)' });

    await pool.query(
      'INSERT INTO operations_alert_comments (fingerprint_key, alert_fingerprint, comment_text, created_by) VALUES (?, ?, ?, ?)',
      [key, fingerprint.slice(0, 1000) || null, commentText, req.user.id]
    );
    reportCache.clear();

    const actorName = req.user.name || req.user.email || 'A user';
    await notifyUsers({
      actorId: req.user.id,
      message: `${actorName} commented on an alert${alertSubject ? ` (${alertSubject})` : ''}: ${commentText}`,
      type: 'alert_comment',
      mentionText: commentText
    });
    const mentioned = await findMentionedUsers(commentText);
    const actorEmail = String(req.user.email || '').trim();
    const portalBaseUrl = String(process.env.PORTAL_BASE_URL || '').replace(/\/$/, '');
    await Promise.all(mentioned.filter((user) => user.email).map((user) =>
      sendCriticalIncidentEmail({
        from: process.env.MAIL_FROM,
        to: user.email,
        // CC the commenter too, so they get a copy of who was notified —
        // skipped when they mentioned themselves, since to/cc would be identical.
        cc: actorEmail && actorEmail.toLowerCase() !== String(user.email).toLowerCase() ? actorEmail : '',
        subject: `You were mentioned in an Alert Compliance comment`,
        html: mentionNotificationEmailHtml({
          actorName, commentText,
          itemLabel: alertSubject || 'Alert Compliance',
          actionUrl: portalBaseUrl ? `${portalBaseUrl}/#alertCompliance` : '',
          actionLabel: 'Open Alert Compliance'
        })
      }).catch((error) => console.error('Mention email delivery error:', error.message))
    ));

    res.status(201).json({
      success: true,
      message: 'Comment added',
      data: { comment: commentText, isResolution: false, author: req.user.name || req.user.email || 'User', createdAt: new Date().toISOString() }
    });
  } catch (error) {
    console.error('Add alert comment error:', error.message);
    res.status(500).json({ success: false, message: 'Unable to add comment' });
  }
};

// Manually marks a "Went Quiet — Unconfirmed" alert group as resolved.
// Stored as a regular comment with is_resolution=1, so the mandatory
// root-cause note becomes part of the same audit trail already shown in
// the alert's comment history — no separate table, no separate read path.
// The state override itself lives in getAlertComplianceReport above.
const resolveAlertManually = async (req, res) => {
  try {
    const key = String(req.body.fingerprintKey || '').trim().toLowerCase();
    const fingerprint = String(req.body.fingerprint || '').trim();
    const note = String(req.body.note || '').trim();
    if (!FINGERPRINT_KEY_PATTERN.test(key)) {
      return res.status(400).json({ success: false, message: 'A valid fingerprintKey is required' });
    }
    if (note.length > 2000) return res.status(400).json({ success: false, message: 'Resolution note is too long (max 2000 characters)' });
    // The comment is optional here — the audit trail still records who
    // resolved it and when even without a note, via this fallback text.
    const commentText = note || 'Marked as resolved (no comment provided)';

    await pool.query(
      'INSERT INTO operations_alert_comments (fingerprint_key, alert_fingerprint, comment_text, is_resolution, created_by) VALUES (?, ?, ?, 1, ?)',
      [key, fingerprint.slice(0, 1000) || null, commentText, req.user.id]
    );
    reportCache.clear();
    res.status(201).json({
      success: true,
      message: 'Alert marked as resolved',
      data: { comment: commentText, isResolution: true, author: req.user.name || req.user.email || 'User', createdAt: new Date().toISOString() }
    });
  } catch (error) {
    console.error('Resolve alert error:', error.message);
    res.status(500).json({ success: false, message: 'Unable to mark this alert as resolved' });
  }
};

// Sets the manually-tracked status for a Customer Raised Ticket (category
// 'jira') group. Tickets don't use the auto-derived alert activity state
// (see getAlertComplianceReport) — this is their only status signal, always
// starting at "open" until changed here.
const TICKET_STATUSES = new Set(['open', 'in_progress', 'resolved']);

const updateTicketStatus = async (req, res) => {
  try {
    const key = String(req.body.fingerprintKey || '').trim().toLowerCase();
    const fingerprint = String(req.body.fingerprint || '').trim();
    const status = String(req.body.status || '').trim().toLowerCase();
    if (!FINGERPRINT_KEY_PATTERN.test(key)) {
      return res.status(400).json({ success: false, message: 'A valid fingerprintKey is required' });
    }
    if (!TICKET_STATUSES.has(status)) {
      return res.status(400).json({ success: false, message: 'Status must be one of open, in_progress, resolved' });
    }

    await pool.query(
      `INSERT INTO operations_alert_ticket_status (fingerprint_key, alert_fingerprint, status, updated_by)
       VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE status = VALUES(status), updated_by = VALUES(updated_by), updated_at = CURRENT_TIMESTAMP`,
      [key, fingerprint.slice(0, 1000) || null, status, req.user.id]
    );
    reportCache.clear();
    res.json({ success: true, message: 'Ticket status updated', data: { status } });
  } catch (error) {
    console.error('Update ticket status error:', error.message);
    res.status(500).json({ success: false, message: 'Unable to update the ticket status' });
  }
};

// Sets the manual "is a real incident still pending for this resolved
// alert?" sub-status (see the comment on operations_alert_incident_substatus
// in its migration). Independent of the automatic incidentRef link — this
// is a human's own tracking note, not something the system derives.
const INCIDENT_SUBSTATUSES = new Set(['pending', 'created', 'not_required']);
const INCIDENT_REF_PATTERN = /^INC-\d+$/i;

const updateIncidentSubstatus = async (req, res) => {
  try {
    const key = String(req.body.fingerprintKey || '').trim().toLowerCase();
    const fingerprint = String(req.body.fingerprint || '').trim();
    const substatus = String(req.body.substatus || '').trim().toLowerCase();
    // Optional: the real Incident ID, when the incident behind this alert
    // was created the normal way (Incidents tab's own "Create Incident"
    // button) rather than via the mailbox's per-alert button, which is the
    // only flow that auto-links one. Only meaningful with substatus
    // 'created' — cleared for 'pending'/'not_required' so a stale ID can't
    // linger once the note no longer claims an incident exists.
    let incidentRef = String(req.body.incidentRef || '').trim().toUpperCase();
    if (!FINGERPRINT_KEY_PATTERN.test(key)) {
      return res.status(400).json({ success: false, message: 'A valid fingerprintKey is required' });
    }
    if (!INCIDENT_SUBSTATUSES.has(substatus)) {
      return res.status(400).json({ success: false, message: 'Sub-status must be one of pending, created, not_required' });
    }
    if (substatus !== 'created') {
      incidentRef = '';
    } else if (incidentRef) {
      if (!INCIDENT_REF_PATTERN.test(incidentRef)) {
        return res.status(400).json({ success: false, message: 'Incident ID must look like INC-123' });
      }
      const [existsRows] = await pool.query('SELECT id FROM incidents WHERE incident_ref = ? LIMIT 1', [incidentRef]);
      if (!existsRows.length) {
        return res.status(404).json({ success: false, message: 'No incident found with ID ' + incidentRef });
      }
    }

    await pool.query(
      `INSERT INTO operations_alert_incident_substatus (fingerprint_key, alert_fingerprint, substatus, incident_ref, updated_by)
       VALUES (?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE substatus = VALUES(substatus), incident_ref = VALUES(incident_ref), updated_by = VALUES(updated_by), updated_at = CURRENT_TIMESTAMP`,
      [key, fingerprint.slice(0, 1000) || null, substatus, incidentRef || null, req.user.id]
    );
    reportCache.clear();
    res.json({ success: true, message: 'Incident sub-status updated', data: { substatus, incidentRef: incidentRef || null } });
  } catch (error) {
    console.error('Update incident sub-status error:', error.message);
    res.status(500).json({ success: false, message: 'Unable to update the incident sub-status' });
  }
};

// Admin-only: removes a false/irrelevant alert group from the report. See
// the comment above the deletion filter in getAlertComplianceReport for why
// this is a suppression list rather than a literal row delete.
// Accepts either a single { fingerprintKey, fingerprint } (the detail
// view's delete button) or a bulk { items: [{ fingerprintKey, fingerprint }, ...] }
// (the table's multi-select delete), inserting all of them in one query.
const MAX_BULK_DELETE = 200;

const deleteAlert = async (req, res) => {
  try {
    const rawItems = Array.isArray(req.body.items) && req.body.items.length
      ? req.body.items
      : [{ fingerprintKey: req.body.fingerprintKey, fingerprint: req.body.fingerprint }];

    const items = rawItems.map((item) => ({
      key: String(item && item.fingerprintKey || '').trim().toLowerCase(),
      fingerprint: String(item && item.fingerprint || '').trim()
    }));

    if (!items.length || items.some((item) => !FINGERPRINT_KEY_PATTERN.test(item.key))) {
      return res.status(400).json({ success: false, message: 'One or more fingerprintKeys are invalid' });
    }
    if (items.length > MAX_BULK_DELETE) {
      return res.status(400).json({ success: false, message: 'Too many alerts selected at once (max ' + MAX_BULK_DELETE + ')' });
    }

    const values = [];
    const placeholders = items.map((item) => {
      values.push(item.key, item.fingerprint.slice(0, 1000) || null, req.user.id);
      return '(?, ?, ?)';
    }).join(', ');

    await pool.query(
      `INSERT INTO operations_alert_deletions (fingerprint_key, alert_fingerprint, deleted_by)
       VALUES ${placeholders}
       ON DUPLICATE KEY UPDATE deleted_by = VALUES(deleted_by), deleted_at = CURRENT_TIMESTAMP`,
      values
    );
    reportCache.clear();
    res.json({
      success: true,
      message: items.length === 1 ? 'Alert removed from the report' : items.length + ' alerts removed from the report',
      data: { count: items.length }
    });
  } catch (error) {
    console.error('Delete alert error:', error.message);
    res.status(500).json({ success: false, message: 'Unable to delete the selected alert(s)' });
  }
};

// Full content (HTML body + attachments) of one individual alert notification
// email, for the report's detail view. Reuses emailService.getInboxMessage —
// the same Graph fetch the Mailbox page uses — but is exposed on this
// separate, view_alert_compliance_report-gated route so Admin/PMO can read an
// alert's full email without also being granted general Mailbox access
// (view_mailbox), which carries send/delete capabilities they don't need
// here. Restricted to Coralogix/Azure alert messages only, so this route
// cannot be used to browse arbitrary mailbox content.
const getAlertMessage = async (req, res) => {
  try {
    const message = await getInboxMessage(req.params.id);
    if (!ALERT_CATEGORIES.has(message.category)) {
      return res.status(403).json({ success: false, message: 'Only Coralogix/Azure alert emails are available here.' });
    }
    res.json({ success: true, data: message });
  } catch (error) {
    console.error('Alert message detail error:', error.message);
    res.status(502).json({ success: false, message: 'Unable to load the alert email.' });
  }
};

module.exports = { getAlertComplianceReport, listAlertComments, addAlertComment, resolveAlertManually, updateTicketStatus, updateIncidentSubstatus, deleteAlert, getAlertMessage };
