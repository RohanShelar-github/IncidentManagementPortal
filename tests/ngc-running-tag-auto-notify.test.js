'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const frontend = fs.readFileSync(path.join(root, 'js', 'app.js'), 'utf8');
const cssSrc = fs.readFileSync(path.join(root, 'css', 'styles.css'), 'utf8');
const mailboxController = fs.readFileSync(path.join(root, 'backend', 'controllers', 'mailboxController.js'), 'utf8');
const migration = fs.readFileSync(path.join(root, 'backend', 'sql', '052_ngc_running_tag_auto_notify.sql'), 'utf8');
const notifyService = require(path.join(root, 'backend', 'services', 'ngcRunningTagNotifyService.js'));

// ─── Backend: pure logic (isTargetAlert / extractPlantId / runningTagDescription / buildNotificationEmail) ───

test('isTargetAlert matches only the Boardline/Main Belt/Line Running "fired" NGC Plants Monitoring alert, never a resolved variant or another category', () => {
  const fired = { category: 'ngcplantsmonitoring', subject: "Alert 'Boardline, Main Belt or Line Running data has not been received for over 60 minutes, while other plant data is still coming in' was fired" };
  assert.equal(notifyService.isTargetAlert(fired), true);

  const resolved = { ...fired, subject: fired.subject.replace('was fired', 'was resolved') };
  assert.equal(notifyService.isTargetAlert(resolved), false, 'a resolved/deactivated variant must never trigger a customer notification');

  const otherNgcAlert = { category: 'ngcplantsmonitoring', subject: "NGC Monitoring - KF LIMAB Caliper Average Not Found" };
  assert.equal(notifyService.isTargetAlert(otherNgcAlert), false, 'only this one alert type is in scope — other NGC Plants Monitoring alerts must stay untouched');

  const wrongCategory = { category: 'azure', subject: fired.subject };
  assert.equal(notifyService.isTargetAlert(wrongCategory), false);

  assert.equal(notifyService.isTargetAlert(null), false);
});

test('extractPlantId reads the plant id out of the full body (Azure Dimensions table), rejecting KQL-query false positives', () => {
  const bodyHit = { body: '<div>Dimensions</div><div>plantId</div><div>BAL2</div>' };
  assert.equal(notifyService.extractPlantId(bodyHit), 'BAL2');

  const falsePositive = { body: 'plant id: tostring(somefield)' };
  assert.equal(notifyService.extractPlantId(falsePositive), null);

  const noMatch = { body: 'No dimensions here at all.' };
  assert.equal(notifyService.extractPlantId(noMatch), null);
});

test('runningTagDescription maps each known plant to its correct running-tag category and falls back to a generic label otherwise', () => {
  assert.equal(notifyService.runningTagDescription('BAL2'), 'Boardline Running');
  assert.equal(notifyService.runningTagDescription('jsp2'), 'Line Running');
  assert.equal(notifyService.runningTagDescription('CIN'), 'Main Belt Running');
  assert.equal(notifyService.runningTagDescription('UNKNOWNPLANT'), 'Running Tag');
});

test('buildNotificationEmail keeps the original manual-template recipients unchanged and adds exactly the two requested CC addresses, with no other CC/TO addresses altered', () => {
  const email = notifyService.buildNotificationEmail({ body: 'plant id: BAL2' });
  assert.equal(notifyService.TO_RECIPIENTS, 'matthewp@nationalgypsum.com,billb@nationalgypsum.com,dimpalp@nationalgypsum.com,servicedesk@nationalgypsum.com');
  const ccAddresses = notifyService.CC_RECIPIENTS.split(',');
  assert.deepEqual(ccAddresses, [
    'Rohan_Vikhe@magicsoftware.com', 'jaiprakash_prajapati@magicsoftware.com', 'Mayur_Jaipurkar@magicsoftware.com',
    'its24x7@magicsoftware.com', 'cloudopssupport@magicsoftware.com'
  ], 'original three CC recipients must stay, with the two new addresses appended, not replacing anything');
  assert.equal(email.to, notifyService.TO_RECIPIENTS);
  assert.equal(email.cc, notifyService.CC_RECIPIENTS);
  assert.equal(email.subject, '[Alert] Boardline Running Data Not Received - BAL2');
  assert.match(email.html, /Boardline Running Data Not Received - BAL2/);
  assert.match(email.html, /<strong>Plant Name:<\/strong> BAL2/);
});

test('buildNotificationEmail HTML-escapes the plant id so a hostile subject/body cannot inject markup into the outgoing customer email', () => {
  const email = notifyService.buildNotificationEmail({ body: 'plant id: <img onerror=alert(1)>' });
  assert.doesNotMatch(email.html, /<img onerror=alert\(1\)>/);
});

// ─── Backend wiring: idempotent send hooked into the existing mailbox poll, read-models exposed via the existing incident-link pattern ───

test('the mailbox poll calls maybeAutoNotifyCustomer for every newly-seen message, independent of its read state, and never lets a notify failure break the rest of the poll', () => {
  assert.match(mailboxController, /const \{ attachNgcRunningTagNotifications, maybeAutoNotifyCustomer \} = require\('\.\.\/services\/ngcRunningTagNotifyService'\);/);
  assert.match(mailboxController, /try \{ await maybeAutoNotifyCustomer\(message\); \} catch \(error\) \{ console\.error\('NGC running-tag auto-notify error:', error\.message\); \}/);
});

test('both the mailbox list and the single-message fetch attach NGC running-tag notification state, the same way they already attach incident links', () => {
  assert.match(mailboxController, /const linked = await attachNgcRunningTagNotifications\(await attachMailboxIncidentLinks\(messages\)\);/);
  assert.match(mailboxController, /const \[linkedMessage\] = await attachNgcRunningTagNotifications\(await attachMailboxIncidentLinks\(\[message\]\)\);/);
});

test('the migration creates an idempotency table keyed uniquely on graph_message_id, so the same alert email can never trigger the customer email twice', () => {
  assert.match(migration, /CREATE TABLE IF NOT EXISTS operations_ngc_running_tag_notifications \(/);
  assert.match(migration, /UNIQUE KEY uq_ngc_running_tag_notify_message \(graph_message_id\)/);
});

// ─── Frontend: manual-template CC, "Notified Customer" label parity with "Incident Created" ───

test('the manual "Notify Customer" prefill for this one alert also CCs the two new addresses, in addition to (not instead of) the original CC list; the other NGC Plants Monitoring template is untouched', () => {
  assert.match(frontend, /cc: recipients\.cc \+ ',its24x7@magicsoftware\.com,cloudopssupport@magicsoftware\.com',/);
  // The generic "KF LIMAB Caliper" template's own return block must still use the bare recipients.cc, unmodified.
  const kfLimabReturn = frontend.match(/return \{\s*to: recipients\.to,\s*cc: recipients\.cc,\s*subject: 'NGC Monitoring - KF LIMAB Caliper Average Not Found',/);
  assert.ok(kfLimabReturn, 'the unrelated KF LIMAB Caliper alert template must keep its original, unmodified CC list');
});

test('a "Notified Customer" indicator is shown exactly like "Incident Created" once the automatic send has actually gone out: a detail notice, a swapped action-bar indicator in place of the button, and a list-row chip', () => {
  assert.match(frontend, /function mailboxNotifiedCustomerNotice\(message\) \{\s*\n\s*if \(!message \|\| !message\.notifiedCustomer\) return null;/);
  assert.match(frontend, /if \(detailNotifiedNotice\) head\.appendChild\(detailNotifiedNotice\);/);
  assert.match(frontend, /if \(message\.notifiedCustomer\) \{/);
  assert.match(frontend, /notifiedIndicator\.textContent = '✓ Notified Customer';/);
  assert.match(frontend, /if \(latest\.notifiedCustomer\) \{ var notifiedChip = document\.createElement\('span'\); notifiedChip\.className = 'mailbox-category notified-customer';/);
});

test('the notified-customer chip reuses the same green "already happened" styling as incident-created, not a new ad-hoc color', () => {
  assert.match(cssSrc, /\.mailbox-category\.notified-customer \{ color:var\(--success\); background:rgba\(45,212,160,\.14\); border:1px solid rgba\(45,212,160,\.28\); \}/);
});
