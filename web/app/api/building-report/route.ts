import { getPool } from '@/lib/pgClient';
import { getViolationsForBuilding } from '@/lib/queries';
import { validateBuildingId } from '@/lib/validation';
import { requirePremiumTier } from '@/lib/requirePremiumTier';
import { ModelUnavailableError, getReportModelId } from '@/lib/groqClient';
import {
  computeViolationFingerprint,
  generateBuildingReport,
  type ReportStatement,
} from '@/lib/buildingReport';
import {
  evaluateReportGenerationBudget,
  getCachedBuildingReport,
  getReportGenerationBudget,
  upsertBuildingReport,
} from '@/lib/buildingReportStore';

// One violations query, one cache lookup, and on a miss one budget query
// plus one model call bounded by groqClient's 30 s timeout.
export const maxDuration = 60;

export interface BuildingReportResponse {
  report: {
    buildingId: string;
    statements: ReportStatement[];
    isFallback: boolean;
    fallbackMessage: string | null;
    violationsConsidered: number;
    violationsTotal: number;
    modelId: string | null;
    generatedAt: string;
    isCached: boolean;
  };
}

// Premium plain-language building report (spec 025). Gate first: nothing
// costly (DB budget query, model call) runs until requirePremiumTier()
// verifies the session cookie and the tier. Never trust middleware's
// cookie-presence check alone.
export async function POST(request: Request) {
  let tierResult: Awaited<ReturnType<typeof requirePremiumTier>>;
  try {
    tierResult = await requirePremiumTier();
  } catch {
    // e.g. the users-table tier lookup failed: still a JSON error, never a model call.
    return Response.json({ error: 'Internal server error' }, { status: 500 });
  }
  if (!tierResult.authorized) {
    const status = tierResult.reason === 'unauthenticated' ? 401 : 403;
    const body =
      tierResult.reason === 'unauthenticated' ? { authenticated: false } : { error: 'premium_required' };
    return Response.json(body, { status });
  }

  let buildingId: unknown;
  try {
    buildingId = ((await request.json()) as { buildingId?: unknown } | null)?.buildingId;
  } catch {
    return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
  }
  const validation = validateBuildingId(typeof buildingId === 'string' ? buildingId : null);
  if (!validation.valid || typeof buildingId !== 'string') {
    return Response.json({ error: validation.error ?? 'Building ID is required' }, { status: 400 });
  }

  try {
    const pool = getPool();
    const violations = await getViolationsForBuilding(pool, buildingId);

    if (violations.length === 0) {
      const empty = await generateBuildingReport([]);
      return Response.json(toResponse(buildingId, empty, new Date().toISOString(), false));
    }

    const fingerprint = computeViolationFingerprint(violations);
    const cached = await getCachedBuildingReport(pool, buildingId, fingerprint, getReportModelId());
    if (cached) {
      return Response.json(
        toResponse(buildingId, { ...cached.report, modelId: cached.modelId }, cached.createdAt, true)
      );
    }

    const budget = await getReportGenerationBudget(pool, buildingId, tierResult.uid);
    const decision = evaluateReportGenerationBudget(budget);
    if (decision === 'user_daily_limit' || decision === 'global_daily_limit') {
      return Response.json({ error: 'report_limit_reached' }, { status: 429 });
    }
    if (decision === 'storage_full') {
      return Response.json({ error: 'report_capacity_reached' }, { status: 503 });
    }

    const report = await generateBuildingReport(violations);
    // Fallback results are cached too, so a building that never yields
    // grounded text doesn't pay for a new model call on every request.
    const generatedAt = await upsertBuildingReport(pool, {
      buildingId,
      fingerprint,
      report,
      generatedByUid: tierResult.uid,
    });
    return Response.json(toResponse(buildingId, report, generatedAt, false));
  } catch (error) {
    if (error instanceof ModelUnavailableError) {
      return Response.json({ error: 'report_unavailable' }, { status: 503 });
    }
    return Response.json({ error: 'Internal server error' }, { status: 500 });
  }
}

function toResponse(
  buildingId: string,
  report: {
    statements: ReportStatement[];
    isFallback: boolean;
    fallbackMessage: string | null;
    violationsConsidered: number;
    violationsTotal: number;
    modelId: string | null;
  },
  generatedAt: string,
  isCached: boolean
): BuildingReportResponse {
  return {
    report: {
      buildingId,
      statements: report.statements,
      isFallback: report.isFallback,
      fallbackMessage: report.fallbackMessage,
      violationsConsidered: report.violationsConsidered,
      violationsTotal: report.violationsTotal,
      modelId: report.modelId,
      generatedAt,
      isCached,
    },
  };
}
