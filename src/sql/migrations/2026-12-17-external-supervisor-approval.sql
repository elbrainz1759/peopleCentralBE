-- Some employees' real-world supervisor was never entered as an employee
-- record in this (Nigeria-scoped) system at all — e.g. regional/field
-- staff reporting to someone based in another country office — and others
-- have an employee record here but no People Central login account. Either
-- way, today's "Line Manager Review" stage has nobody who can act on it
-- through the normal authenticated UI.
--
-- These two columns let HR record that person's name/email directly on the
-- employee row so leave requests can be routed to them by email instead,
-- with a secure one-time link standing in for a login.
ALTER TABLE `employee`
  ADD COLUMN `external_supervisor_name`  VARCHAR(255) NULL AFTER `supervisor`,
  ADD COLUMN `external_supervisor_email` VARCHAR(255) NULL AFTER `external_supervisor_name`;

-- One row per leave sent out for email-only external approval. The token
-- is the only credential — long, random, single-use (action/used_at get
-- set together) and time-limited — so a forwarded or leaked email can't be
-- replayed after it's been acted on or has expired.
CREATE TABLE `leave_external_approval_tokens` (
  `id` INT NOT NULL AUTO_INCREMENT,
  `unique_id` VARCHAR(255) NOT NULL,
  `leave_id` INT NOT NULL,
  `token` VARCHAR(255) NOT NULL,
  `supervisor_email` VARCHAR(255) NOT NULL,
  `action` VARCHAR(10) NULL,
  `comments` TEXT NULL,
  `used_at` TIMESTAMP NULL,
  `expires_at` TIMESTAMP NOT NULL,
  `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `unique_id_unique` (`unique_id`),
  UNIQUE KEY `token_unique` (`token`),
  KEY `leave_id_index` (`leave_id`),
  CONSTRAINT `fk_leave_external_token_leave`
    FOREIGN KEY (`leave_id`) REFERENCES `leaves` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- Run manually against the target database (no migration runner in this repo):
--   mysql -h <DB_HOST> -u <DB_USER> -p <DB_NAME> < 2026-12-17-external-supervisor-approval.sql
