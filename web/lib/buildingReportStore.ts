// Data access for cached premium building reports (spec 025). A cached
// report is reused only for the same violation fingerprint AND model, so
// changing GROQ_REPORT_MODEL regenerates on next request. All SQL is
// parameterized. Caps keep spend and storage bounded on the Supabase free
// plan (500 MB, 332 MB used as of 2026-12-03).
import type { Pool } from 'pg';
import type { GeneratedBuildingReport, ReportStatement } from '@/lib/buildingReport';

export const BUILDING_REPORT_USER_DAILY_LIMIT = 20;
export const BUILDING_REPORT_GLOBAL_DAILY_LIMIT = 300;
export const BUILDING_REPORT_MAX_STORED_ROWS = 10_000;

export interface StoredReportBody {
  statements: ReportStatement[];
  isFallback: boolean;
  fallbackMessage: string | null;
  violationsConsidered: number;
  violationsTotal: number;
}

export interface StoredBuildingReport {
  report: StoredReportBody;
  modelId: string | null;
  createdAt: string;
}

export interface ReportGenerationBudget {
  storedTotal: number;
  hasExistingRow: boolean;
  userRecent: number;
  globalRecent: number;
}

export type ReportBudgetDecision = 'allowed' | 'user_daily_limit' | 'global_daily_limit' | 'storage_full';

interface StoredRow {
  report: StoredReportBody;
  model_id: string | null;
  created_at: Date | string;
}

interface BudgetRow {
  stored_total: string;
  has_existing_row: boolean;
  user_recent: string;
  global_recent: string;
}

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export async function getCachedBuildingReport(
  pool: Pool,
  buildingId: string,
  fingerprint: string,
  modelId: string
): Promise<StoredBuildingReport | null> {
  const result = await pool.query<StoredRow>(
    `SELECT report, model_id, created_at FROM building_reports
     WHERE building_id = $1 AND violation_fingerprint = $2 AND model_id = $3`,
    [buildingId, fingerprint, modelId]
  );
  const row = result.rows[0];
  if (!row) return null;
  return { report: row.report, modelId: row.model_id, createdAt: toIsoString(row.created_at) };
}

// One round trip for every cap input.
export async function getReportGenerationBudget(
  pool: Pool,
  buildingId: string,
  firebaseUid: string
): Promise<ReportGenerationBudget> {
  const result = await pool.query<BudgetRow>(
    `SELECT
       (SELECT COUNT(*) FROM building_reports) AS stored_total,
       EXISTS(SELECT 1 FROM building_reports WHERE building_id = $1) AS has_existing_row,
       (SELECT COUNT(*) FROM building_reports
          WHERE generated_by_uid = $2 AND created_at > NOW() - INTERVAL '24 hours') AS user_recent,
       (SELECT COUNT(*) FROM building_reports
          WHERE created_at > NOW() - INTERVAL '24 hours') AS global_recent`,
    [buildingId, firebaseUid]
  );
  const row = result.rows[0];
  return {
    storedTotal: Number(row.stored_total),
    hasExistingRow: row.has_existing_row === true,
    userRecent: Number(row.user_recent),
    globalRecent: Number(row.global_recent),
  };
}

export function evaluateReportGenerationBudget(budget: ReportGenerationBudget): ReportBudgetDecision {
  if (budget.userRecent >= BUILDING_REPORT_USER_DAILY_LIMIT) return 'user_daily_limit';
  if (budget.globalRecent >= BUILDING_REPORT_GLOBAL_DAILY_LIMIT) return 'global_daily_limit';
  // Regenerating overwrites the building's own row, so it never grows the table.
  if (budget.storedTotal >= BUILDING_REPORT_MAX_STORED_ROWS && !budget.hasExistingRow) return 'storage_full';
  return 'allowed';
}

export interface BuildingReportRecord {
  buildingId: string;
  fingerprint: string;
  report: GeneratedBuildingReport;
  generatedByUid: string;
}

export async function upsertBuildingReport(pool: Pool, record: BuildingReportRecord): Promise<string> {
  const { report } = record;
  const body: StoredReportBody = {
    statements: report.statements,
    isFallback: report.isFallback,
    fallbackMessage: report.fallbackMessage,
    violationsConsidered: report.violationsConsidered,
    violationsTotal: report.violationsTotal,
  };
  const result = await pool.query<{ created_at: Date | string }>(
    `INSERT INTO building_reports
       (building_id, violation_fingerprint, report, cited_violation_ids, model_id, generated_by_uid)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (building_id) DO UPDATE SET
       violation_fingerprint = EXCLUDED.violation_fingerprint,
       report = EXCLUDED.report,
       cited_violation_ids = EXCLUDED.cited_violation_ids,
       model_id = EXCLUDED.model_id,
       generated_by_uid = EXCLUDED.generated_by_uid,
       created_at = NOW()
     RETURNING created_at`,
    [
      record.buildingId,
      record.fingerprint,
      JSON.stringify(body),
      report.citedViolationIds,
      report.modelId,
      record.generatedByUid,
    ]
  );
  return toIsoString(result.rows[0].created_at);
}
