-- Automatic customer notification for exactly one NGC Plants Monitoring
-- alert ("Alert 'Boardline, Main Belt or Line Running data has not been
-- received for over 60 minutes...' was fired"). A human used to have to
-- open the alert and click "Notify Customer" to send this email manually
-- (see ngcPlantsMonitoringNotifyPreset in js/app.js, whose template the new
-- backend service mirrors) — every minute that took was a minute the
-- customer went un-notified. This table is the single source of truth for
-- "has the automatic email already gone out for this exact alert email?" —
-- the UNIQUE key is what makes the send idempotent (never twice for the
-- same Graph message), independent of the mailbox poll's own in-memory
-- "new since last check" tracking, which resets on every server restart.
-- Purely additive — new table only, nothing existing altered.
START TRANSACTION;

CREATE TABLE IF NOT EXISTS operations_ngc_running_tag_notifications (
  id BIGINT NOT NULL AUTO_INCREMENT,
  graph_message_id VARCHAR(255) NOT NULL,
  plant_id VARCHAR(60) NULL,
  email_subject VARCHAR(255) NULL,
  sent_to TEXT NULL,
  sent_cc TEXT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'pending',
  error_message VARCHAR(500) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_ngc_running_tag_notify_message (graph_message_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO schema_migrations(version) VALUES ('052_ngc_running_tag_auto_notify')
ON DUPLICATE KEY UPDATE applied_at = applied_at;

COMMIT;
