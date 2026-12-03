import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// spec 025 Verification Oracle. Mocks sit at module boundaries only; the
// real lib/buildingReport.ts runs, so the grounding filter is exercised
// end to end through the route.

const premium = { authorized: true, uid: 'verified-uid', email: 'p@example.com' };
const underLimits = { storedTotal: 0, hasExistingRow: false, userRecent: 0, globalRecent: 0 };

const violationRow = {
  violation_id: 'V1',
  house_number: '1',
  street_name: 'MAIN ST',
  inspection_date: '2026-03-02',
  current_status: 'NOV SENT OUT',
  violation_status: 'Open',
  rent_impairing: 0,
  nov_description: 'Heat inadequate',
  nov_type: 'Original',
  days_open: 10,
};

interface Mocks {
  requirePremiumTier: ReturnType<typeof vi.fn>;
  getViolationsForBuilding: ReturnType<typeof vi.fn>;
  callGroqStructured: ReturnType<typeof vi.fn>;
  getCachedBuildingReport: ReturnType<typeof vi.fn>;
  getReportGenerationBudget: ReturnType<typeof vi.fn>;
  upsertBuildingReport: ReturnType<typeof vi.fn>;
}

async function loadRoute(overrides: Partial<Mocks> = {}) {
  const mocks: Mocks = {
    requirePremiumTier: vi.fn().mockResolvedValue(premium),
    getViolationsForBuilding: vi.fn().mockResolvedValue([violationRow]),
    callGroqStructured: vi.fn(),
    getCachedBuildingReport: vi.fn().mockResolvedValue(null),
    getReportGenerationBudget: vi.fn().mockResolvedValue(underLimits),
    upsertBuildingReport: vi.fn().mockResolvedValue('2026-12-03T12:00:00.000Z'),
    ...overrides,
  };
  vi.doMock('@/lib/requirePremiumTier', () => ({ requirePremiumTier: mocks.requirePremiumTier }));
  vi.doMock('@/lib/pgClient', () => ({ getPool: vi.fn().mockReturnValue({}) }));
  vi.doMock('@/lib/queries', () => ({ getViolationsForBuilding: mocks.getViolationsForBuilding }));
  vi.doMock('@/lib/groqClient', async () => {
    const actual = await vi.importActual<typeof import('@/lib/groqClient')>('@/lib/groqClient');
    return { ...actual, callGroqStructured: mocks.callGroqStructured, getReportModelId: () => 'test-model' };
  });
  vi.doMock('@/lib/buildingReportStore', async () => {
    const actual = await vi.importActual<typeof import('@/lib/buildingReportStore')>('@/lib/buildingReportStore');
    return {
      ...actual,
      getCachedBuildingReport: mocks.getCachedBuildingReport,
      getReportGenerationBudget: mocks.getReportGenerationBudget,
      upsertBuildingReport: mocks.upsertBuildingReport,
    };
  });
  const route = await import('./route');
  return { POST: route.POST, mocks };
}

function post(body: unknown): Request {
  return new Request('http://localhost/api/building-report', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

describe('POST /api/building-report', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const name of [
      '@/lib/requirePremiumTier',
      '@/lib/pgClient',
      '@/lib/queries',
      '@/lib/groqClient',
      '@/lib/buildingReportStore',
    ]) {
      vi.doUnmock(name);
    }
  });

  it('(a) unauthenticated -> 401 and no DB or model work', async () => {
    const { POST, mocks } = await loadRoute({
      requirePremiumTier: vi.fn().mockResolvedValue({ authorized: false, reason: 'unauthenticated' }),
    });
    const response = await POST(post({ buildingId: 'B1' }));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ authenticated: false });
    expect(mocks.getViolationsForBuilding).not.toHaveBeenCalled();
    expect(mocks.callGroqStructured).not.toHaveBeenCalled();
  });

  it('premium check failing (DB error) -> 500 JSON and no model call', async () => {
    const { POST, mocks } = await loadRoute({
      requirePremiumTier: vi.fn().mockRejectedValue(new Error('db down')),
    });
    const response = await POST(post({ buildingId: 'B1' }));
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Internal server error' });
    expect(mocks.callGroqStructured).not.toHaveBeenCalled();
  });

  it('(b) free tier -> 403 premium_required and no DB or model work', async () => {
    const { POST, mocks } = await loadRoute({
      requirePremiumTier: vi.fn().mockResolvedValue({ authorized: false, reason: 'not-premium' }),
    });
    const response = await POST(post({ buildingId: 'B1' }));
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'premium_required' });
    expect(mocks.getViolationsForBuilding).not.toHaveBeenCalled();
    expect(mocks.getReportGenerationBudget).not.toHaveBeenCalled();
    expect(mocks.callGroqStructured).not.toHaveBeenCalled();
  });

  it.each([[{}], [{ buildingId: '  ' }], ['{not json']])('(c) bad body %j -> 400', async (body) => {
    const { POST, mocks } = await loadRoute();
    const response = await POST(post(body));
    expect(response.status).toBe(400);
    expect(mocks.callGroqStructured).not.toHaveBeenCalled();
  });

  it('(d) zero violations -> no-violations report, no model call, nothing cached', async () => {
    const { NO_VIOLATIONS_MESSAGE } = await import('@/lib/buildingReport');
    vi.resetModules();
    const { POST, mocks } = await loadRoute({ getViolationsForBuilding: vi.fn().mockResolvedValue([]) });
    const response = await POST(post({ buildingId: 'B1' }));
    expect(response.status).toBe(200);
    const { report } = await response.json();
    expect(report.buildingId).toBe('B1');
    expect(report.isFallback).toBe(true);
    expect(report.fallbackMessage).toBe(NO_VIOLATIONS_MESSAGE);
    expect(report.isCached).toBe(false);
    expect(mocks.callGroqStructured).not.toHaveBeenCalled();
    expect(mocks.upsertBuildingReport).not.toHaveBeenCalled();
  });

  it('(e) cache hit -> stored statements, no model call', async () => {
    const stored = {
      statements: [{ text: 'Tenants reported inadequate heat.', citedViolationIds: ['V1'] }],
      isFallback: false,
      fallbackMessage: null,
      violationsConsidered: 1,
      violationsTotal: 1,
    };
    const { POST, mocks } = await loadRoute({
      getCachedBuildingReport: vi
        .fn()
        .mockResolvedValue({ report: stored, modelId: 'test-model', createdAt: '2026-12-01T00:00:00.000Z' }),
    });
    const response = await POST(post({ buildingId: 'B1' }));
    expect(response.status).toBe(200);
    const { report } = await response.json();
    expect(report.isCached).toBe(true);
    expect(report.statements).toEqual(stored.statements);
    expect(report.generatedAt).toBe('2026-12-01T00:00:00.000Z');
    expect(mocks.callGroqStructured).not.toHaveBeenCalled();
    expect(mocks.getCachedBuildingReport.mock.calls[0][3]).toBe('test-model');
  });

  it('(f) cache miss -> grounded statements only, stored with the verified uid and fingerprint', async () => {
    const { computeViolationFingerprint } = await import('@/lib/buildingReport');
    vi.resetModules();
    const { POST, mocks } = await loadRoute({
      callGroqStructured: vi.fn().mockResolvedValue({
        statements: [
          { text: 'Tenants reported inadequate heat.', citedViolationIds: ['V1'] },
          { text: 'A leak was cited.', citedViolationIds: ['V999'] },
        ],
      }),
    });
    const response = await POST(post({ buildingId: 'B1', uid: 'forged-uid' }));
    expect(response.status).toBe(200);
    const { report } = await response.json();
    expect(report.isCached).toBe(false);
    expect(report.statements).toEqual([{ text: 'Tenants reported inadequate heat.', citedViolationIds: ['V1'] }]);
    expect(mocks.upsertBuildingReport).toHaveBeenCalledTimes(1);
    const record = mocks.upsertBuildingReport.mock.calls[0][1];
    expect(record.generatedByUid).toBe('verified-uid');
    expect(record.fingerprint).toBe(computeViolationFingerprint([violationRow]));
  });

  it('(g) user at the daily limit -> 429 and no model call', async () => {
    const { POST, mocks } = await loadRoute({
      getReportGenerationBudget: vi.fn().mockResolvedValue({ ...underLimits, userRecent: 20 }),
    });
    const response = await POST(post({ buildingId: 'B1' }));
    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({ error: 'report_limit_reached' });
    expect(mocks.callGroqStructured).not.toHaveBeenCalled();
  });

  it('storage full for a new building -> 503 report_capacity_reached and no model call', async () => {
    const { POST, mocks } = await loadRoute({
      getReportGenerationBudget: vi.fn().mockResolvedValue({ ...underLimits, storedTotal: 10_000 }),
    });
    const response = await POST(post({ buildingId: 'B1' }));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'report_capacity_reached' });
    expect(mocks.callGroqStructured).not.toHaveBeenCalled();
  });

  it('(h) model unavailable or unreadable reply -> 503 and nothing cached', async () => {
    const { POST, mocks } = await loadRoute();
    // Same class instance the route sees (the mock spreads the real module).
    const { ModelUnavailableError } = await import('@/lib/groqClient');
    mocks.callGroqStructured.mockRejectedValue(new ModelUnavailableError('unparseable reply'));
    const response = await POST(post({ buildingId: 'B1' }));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'report_unavailable' });
    expect(mocks.upsertBuildingReport).not.toHaveBeenCalled();
  });
});
