import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import {
  evaluateReportGenerationBudget,
  getCachedBuildingReport,
  getReportGenerationBudget,
  upsertBuildingReport,
} from '@/lib/buildingReportStore';

const underLimits = { storedTotal: 10, hasExistingRow: false, userRecent: 0, globalRecent: 0 };

function mockPool(rows: unknown[]): { pool: Pool; query: ReturnType<typeof vi.fn> } {
  const query = vi.fn().mockResolvedValue({ rows });
  return { pool: { query } as unknown as Pool, query };
}

describe('evaluateReportGenerationBudget (i)', () => {
  it('blocks at the per-user daily limit', () => {
    expect(evaluateReportGenerationBudget({ ...underLimits, userRecent: 20 })).toBe('user_daily_limit');
  });

  it('allows one under the user limit but blocks at the global limit', () => {
    expect(evaluateReportGenerationBudget({ ...underLimits, userRecent: 19, globalRecent: 300 })).toBe(
      'global_daily_limit'
    );
    expect(evaluateReportGenerationBudget({ ...underLimits, userRecent: 19, globalRecent: 299 })).toBe('allowed');
  });

  it('blocks a new row at the storage cap but lets an existing row regenerate', () => {
    expect(evaluateReportGenerationBudget({ ...underLimits, storedTotal: 10_000 })).toBe('storage_full');
    expect(evaluateReportGenerationBudget({ ...underLimits, storedTotal: 10_000, hasExistingRow: true })).toBe(
      'allowed'
    );
    expect(evaluateReportGenerationBudget({ ...underLimits, storedTotal: 9_999 })).toBe('allowed');
  });

  it('allows everything under the limits', () => {
    expect(evaluateReportGenerationBudget(underLimits)).toBe('allowed');
  });
});

describe('store queries are parameterized (i)', () => {
  it('getReportGenerationBudget passes values as params and converts counts to numbers', async () => {
    const { pool, query } = mockPool([
      { stored_total: '7', has_existing_row: true, user_recent: '2', global_recent: '15' },
    ]);
    const budget = await getReportGenerationBudget(pool, 'BLDG-1', 'uid-abc');
    expect(budget).toEqual({ storedTotal: 7, hasExistingRow: true, userRecent: 2, globalRecent: 15 });
    const [sql, params] = query.mock.calls[0] as [string, unknown[]];
    expect(params).toEqual(['BLDG-1', 'uid-abc']);
    expect(sql).not.toContain('BLDG-1');
    expect(sql).not.toContain('uid-abc');
  });

  it('getCachedBuildingReport keys on building, fingerprint and model', async () => {
    const created = new Date('2026-12-03T12:00:00Z');
    const report = {
      statements: [],
      isFallback: true,
      fallbackMessage: 'x',
      violationsConsidered: 1,
      violationsTotal: 1,
    };
    const { pool, query } = mockPool([{ report, model_id: 'm1', created_at: created }]);
    expect(await getCachedBuildingReport(pool, 'BLDG-1', 'fp', 'm1')).toEqual({
      report,
      modelId: 'm1',
      createdAt: '2026-12-03T12:00:00.000Z',
    });
    const [sql, params] = query.mock.calls[0] as [string, unknown[]];
    expect(params).toEqual(['BLDG-1', 'fp', 'm1']);
    expect(sql).not.toContain('BLDG-1');
  });

  it('getCachedBuildingReport returns null on a miss', async () => {
    const { pool } = mockPool([]);
    expect(await getCachedBuildingReport(pool, 'BLDG-1', 'fp', 'm1')).toBeNull();
  });

  it('upsertBuildingReport stores the verified uid and fingerprint as params', async () => {
    const { pool, query } = mockPool([{ created_at: '2026-12-03T12:00:00Z' }]);
    const generatedAt = await upsertBuildingReport(pool, {
      buildingId: 'BLDG-1',
      fingerprint: 'fp',
      generatedByUid: 'uid-abc',
      report: {
        statements: [{ text: 'Heat issue.', citedViolationIds: ['V1'] }],
        isFallback: false,
        fallbackMessage: null,
        violationsConsidered: 1,
        violationsTotal: 1,
        citedViolationIds: ['V1'],
        modelId: 'm1',
      },
    });
    expect(generatedAt).toBe('2026-12-03T12:00:00.000Z');
    const [sql, params] = query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('ON CONFLICT (building_id) DO UPDATE');
    expect(params[0]).toBe('BLDG-1');
    expect(params[1]).toBe('fp');
    expect(JSON.parse(params[2] as string)).toEqual({
      statements: [{ text: 'Heat issue.', citedViolationIds: ['V1'] }],
      isFallback: false,
      fallbackMessage: null,
      violationsConsidered: 1,
      violationsTotal: 1,
    });
    expect(params.slice(3)).toEqual([['V1'], 'm1', 'uid-abc']);
  });
});
