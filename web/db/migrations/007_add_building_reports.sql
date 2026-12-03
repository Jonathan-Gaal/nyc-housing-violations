-- Premium plain-language building reports (spec 025). Additive only: one new
-- table, no ALTER/UPDATE on violations or buildings, no backfill.
--
-- One row per building (primary key); regeneration overwrites it, so the
-- table can never exceed one row per building. violation_fingerprint is
-- spec 024's computeViolationFingerprint() of the building's full violation
-- set; a cached report is served only while it still matches.
-- Storage budget: Supabase free plan is 500 MB with 332 MB used
-- (2026-12-03). lib/buildingReportStore.ts caps this table at 10,000 rows
-- (about 50 MB at roughly 5 KB per report).
CREATE TABLE IF NOT EXISTS building_reports (
  building_id TEXT PRIMARY KEY REFERENCES buildings(building_id) ON DELETE CASCADE,
  violation_fingerprint TEXT NOT NULL,
  report JSONB NOT NULL,
  cited_violation_ids TEXT[] NOT NULL DEFAULT '{}',
  model_id TEXT,
  generated_by_uid TEXT REFERENCES users(firebase_uid) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_building_reports_user_created ON building_reports(generated_by_uid, created_at);
CREATE INDEX IF NOT EXISTS idx_building_reports_created ON building_reports(created_at);

-- Supabase exposes the public schema through its Data API. With RLS on and
-- no policies, the anon/authenticated API roles can read nothing here; the
-- app's server connects as the table owner, which RLS does not restrict.
-- Reports are premium content and store generator Firebase UIDs.
ALTER TABLE building_reports ENABLE ROW LEVEL SECURITY;
