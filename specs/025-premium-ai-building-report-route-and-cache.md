[SPEC]
- **Objective**: Expose spec 024's grounded report through a premium-gated, on-request API route, with a fingerprint-keyed cache table and simple cost and storage caps. `POST /api/building-report` with body `{ buildingId }`. It serves a cached report when the building's violation set is unchanged, and generates through spec 024's `generateBuildingReport()` only on a cache miss and only within the caps. **Depends on spec 024** (`generateBuildingReport`, `computeViolationFingerprint`, `ModelUnavailableError` (from spec 024), `GeneratedBuildingReport`) **and spec 020** (`requirePremiumTier()`); both are referenced, not duplicated. **Spec 026** is the UI consumer.
- **Human-approved scope note (2026-12-03)**: same scope as spec 024. Generate on request only, never pre-generate for all buildings. **No bulk generation, no backfill, no batch job.**
- **Split note (2026-12-03)**: backend half 2 of 2. See spec 024's Split note.
- **Migration number correction**: the brief said "Migration 006", but `web/db/migrations/006_add_favorites.sql` already exists, and `web/scripts/migrate.ts` throws on a duplicate numeric prefix. This spec's migration is **`007_add_building_reports.sql`**.
- **Inputs/Outputs**:
  - Output (new): `web/db/migrations/007_add_building_reports.sql`. **Additive only:** one `CREATE TABLE IF NOT EXISTS` and its indexes. No `ALTER` or `UPDATE` on any existing table, and no data backfill.
    ```sql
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
    ```
    There is one row per building, and regeneration overwrites it (`ON CONFLICT (building_id) DO UPDATE`), so the table can never exceed one row per building. The `ON DELETE CASCADE` is safe because the nightly sync upserts buildings (`web/lib/loadIntoDb.ts`, `ON CONFLICT (building_id) DO UPDATE`) and never deletes them, so reports survive syncs. `report` holds `{ statements, isFallback, fallbackMessage, violationsConsidered, violationsTotal }` from spec 024's `GeneratedBuildingReport`, about 3-5 KB.
  - Output (new): `web/lib/buildingReportStore.ts`. All SQL is parameterized:
    - `getCachedBuildingReport(pool, buildingId, fingerprint): Promise<StoredBuildingReport | null>`: `SELECT ... WHERE building_id = $1 AND violation_fingerprint = $2`.
    - `getReportGenerationBudget(pool, buildingId, firebaseUid): Promise<ReportGenerationBudget>`: **one round trip**, `SELECT (SELECT COUNT(*) FROM building_reports) AS stored_total, EXISTS(SELECT 1 FROM building_reports WHERE building_id = $1) AS has_existing_row, (SELECT COUNT(*) FROM building_reports WHERE generated_by_uid = $2 AND created_at > NOW() - INTERVAL '24 hours') AS user_recent, (SELECT COUNT(*) FROM building_reports WHERE created_at > NOW() - INTERVAL '24 hours') AS global_recent`. Counts are parsed from pg's string bigint to `number`.
    - `evaluateReportGenerationBudget(budget): 'allowed' | 'user_daily_limit' | 'global_daily_limit' | 'storage_full'`: pure. The checks run in this order: user limit, then global limit, then storage, where storage is full only if `stored_total >= BUILDING_REPORT_MAX_STORED_ROWS && !has_existing_row` (a regeneration overwrites its own row and does not grow the table).
    - `upsertBuildingReport(pool, record)`: `INSERT ... ON CONFLICT (building_id) DO UPDATE SET violation_fingerprint, report, cited_violation_ids, model_id, generated_by_uid, created_at = NOW()`.
    - Constants: `BUILDING_REPORT_USER_DAILY_LIMIT = 20`, `BUILDING_REPORT_GLOBAL_DAILY_LIMIT = 300`, `BUILDING_REPORT_MAX_STORED_ROWS = 10_000` (about 50 MB at 5 KB, which keeps the database well under 500 MB given 332 MB used). These are open to human adjustment.
  - Output (new): `web/app/api/building-report/route.ts`. `export const maxDuration = 60`. `POST` runs these steps in strict order:
    1. `requirePremiumTier()`, **first, before any body parsing, DB or model call.** Unauthenticated returns `401 { authenticated: false }`. Not premium returns `403 { error: 'premium_required' }`. This is the exact shape of `web/app/api/landlord/route.ts`.
    2. Parse the JSON body and `validateBuildingId(body.buildingId)` from `web/lib/validation.ts`. Bad JSON or an invalid ID returns `400 { error }`.
    3. `getViolationsForBuilding(pool, buildingId)`.
    4. Zero rows returns `200` with spec 024's no-violations report (`generateBuildingReport([])`, no model call), not cached and not counted.
    5. `computeViolationFingerprint(rows)`, then `getCachedBuildingReport`. A hit returns `200 { report: { ...stored, buildingId, isCached: true, generatedAt, modelId } }` and **does not call the model**.
    6. On a miss, `getReportGenerationBudget` then `evaluateReportGenerationBudget`. `user_daily_limit` or `global_daily_limit` returns `429 { error: 'report_limit_reached' }`, and `storage_full` returns `503 { error: 'report_capacity_reached' }`, both without a model call.
    7. `generateBuildingReport(rows)`. A `ModelUnavailableError` (from spec 024) returns `503 { error: 'report_unavailable' }` with **no cache write**. Any other error returns `500 { error: 'Internal server error' }`.
    8. `upsertBuildingReport`, which **also caches fallback results** (`isFallback: true`), so repeated requests for a building whose records never produce grounded text don't pay for a new model call each time.
    9. Return `200 { report: { buildingId, statements, isFallback, fallbackMessage, violationsConsidered, violationsTotal, modelId, generatedAt (ISO), isCached: false } }`.
  - Output (new): `web/app/api/building-report/route.test.ts` and `web/lib/buildingReportStore.test.ts` (see Oracle).
- **Design Pattern**: Gate, then validate, then compute, matching `web/app/api/landlord/route.ts` exactly, with `requirePremiumTier()` reused unchanged. **Content-addressed cache**: the key is a fingerprint of the input data, so freshness is a pure equality check with no TTL guessing and no invalidation job. Data access lives in a `lib/*Store`-style module, following the `web/lib/favorites.ts` / `web/lib/landlordProfile.ts` precedent, not as SQL inline in the route.
- **Bounded-AI boundary**: deterministic: auth, validation, fingerprinting, the cache hit or miss, every cap decision, all HTTP status codes, and the response counts and dates. LLM: only spec 024's statement wording, already filtered by spec 024's grounding check before this route sees it. This route never edits, adds to, or re-orders statements.
- **Verification Oracle**: from `web/`, `npx vitest run app/api/building-report/route.test.ts lib/buildingReportStore.test.ts` is GREEN. Mocks sit at the module boundary only: `@/lib/requirePremiumTier`, `@/lib/pgClient`, `@/lib/queries`, `@/lib/buildingReportStore`, and `@/lib/groqClient` (via spec 024's real `buildingReport.ts`, so the grounding filter runs for real in the route test). Same `vi.doMock` style as `web/app/api/landlord/route.test.ts`. Exact assertions:
  - (a) Unauthenticated returns 401 `{authenticated:false}`, and `getViolationsForBuilding` and `callGroqStructured` have 0 calls.
  - (b) Free tier returns 403 `{error:'premium_required'}`, with 0 DB or model calls.
  - (c) Premium with body `{}` or `{buildingId:'  '}` returns 400, and invalid JSON returns 400, with 0 model calls.
  - (d) Premium, building with 0 violations, returns 200 with `report.isFallback === true` and `report.fallbackMessage === NO_VIOLATIONS_MESSAGE`. `callGroqStructured` and `upsertBuildingReport` have 0 calls.
  - (e) Premium with a cache hit (the stored fingerprint equals the computed one) returns 200 `isCached: true` with the stored statements byte-for-byte, and `callGroqStructured` has 0 calls.
  - (f) Premium with a cache miss and a mocked model returning one statement citing `'V1'` (present) and one citing `'V999'` (absent) returns 200 `isCached: false` with exactly one statement citing `['V1']`. `upsertBuildingReport` is called once with `generated_by_uid` set to the verified uid from `requirePremiumTier()` (not anything from the request body) and `violation_fingerprint` set to the computed fingerprint.
  - (g) Premium with the budget at the user limit returns 429 `{error:'report_limit_reached'}`, with 0 model calls.
  - (h) Premium with `callGroqStructured` throwing `ModelUnavailableError` (from spec 024) returns 503 `{error:'report_unavailable'}`, and `upsertBuildingReport` has 0 calls.
  - (i) `buildingReportStore.test.ts`: `evaluateReportGenerationBudget` known answers are `{user_recent:20, ...}` giving `'user_daily_limit'`; `{user_recent:19, global_recent:300}` giving `'global_daily_limit'`; `{stored_total:10000, has_existing_row:false}` giving `'storage_full'`; `{stored_total:10000, has_existing_row:true}` giving `'allowed'`; and all under the limits giving `'allowed'`. Each store query function passes its values only as the `$1/$2` params array (a mock pool asserts the exact params and that the SQL text contains no interpolated `buildingId` or uid). `getReportGenerationBudget` converts the string counts `'7'` to the number `7`.
  - `npm run build`, `npm run type-check`, `npm run lint` all PASS.
  - **Manual migration step (human-approved run only):** `npx tsx scripts/migrate.ts` against the dev Supabase applies `007_add_building_reports.sql`, and `SELECT filename FROM schema_migrations` lists it. This touches the shared database, so it needs the human's go-ahead (PRODUCTION rule).
- **Intellectual Control**: The two real risks are cost and storage, not correctness, because correctness is spec 024's filter. Cost: the model runs only on a cache miss, a miss only happens when a building's violations actually changed, and the per-user and global daily caps bound the worst case (a premium user scripting requests across all 41k buildings is stopped at 20 per day). Storage: one row per building is enforced by the primary key, and the 10k-row ceiling caps the table at about 50 MB. That matters because 41,186 buildings x 5 KB would be about 205 MB, which on top of the current 332 MB would exceed the 500 MB free plan. The budget check is a single query on a table of at most 10k rows with supporting indexes, so it is cheap. Gate-first ordering means an unauthorized request costs one cookie verify and one DB read, never a model call.
- **Constraints**: `requirePremiumTier()` runs before anything else. Never rely on the middleware's cookie presence check alone. No generation outside this route, no cron, no script, no backfill. **No `UPDATE`/`ALTER` on `violations` or `buildings`.** Hazard class stays out of scope (see spec 024 Edge Cases). Fingerprint and report types come from spec 024 and are not redefined. `scoring.ts` and ranking queries are untouched. The uid stored in `generated_by_uid` comes only from the verified `requirePremiumTier()` result.
- **Edge Cases**: Two concurrent misses for the same building both generate, and the last upsert wins. This is accepted: bounded by caps, both results are grounded, and there is no corruption. The building's data changes between fingerprint and generate: the next request sees a new fingerprint and regenerates, so the result is never stale beyond one request. A `buildingId` that doesn't exist: 0 violations, so the zero-violation report is returned and nothing is written (no FK error possible). A user whose account is deleted: `generated_by_uid` is set to NULL and the report stays for other users. A premium user who lapses mid-session: the next request is re-gated and gets 403. `GROQ_API_KEY` unset in an environment: 503 `report_unavailable`, with the free app unaffected. Repeated failures (503) do not count against the user cap, because caps count stored rows. This is noted as a known gap that is acceptable at this scale.
- **Files**: `web/db/migrations/007_add_building_reports.sql` (new), `web/lib/buildingReportStore.ts` (new), `web/lib/buildingReportStore.test.ts` (new), `web/app/api/building-report/route.ts` (new), `web/app/api/building-report/route.test.ts` (new). 5 files, at cap. References: spec 024 (report core), spec 020 (`requirePremiumTier()`), `web/app/api/landlord/route.ts` (the 401/403 shape to match). 3 references, at cap. (`web/lib/validation.ts` and `web/lib/queries.ts` are imported unchanged and are covered by spec 024's references.)

[FORCES]
1. **Handler-side premium check before any cost > convenience**: identical to spec 020 Force #1. Nothing expensive runs, not the DB budget query and not the model, until the verified tier is premium.
2. Simplicity > Pattern purity   (always present unless explicitly overridden)
3. OVERRIDE (project decision, 2026-08-05): Pattern purity > Simplicity for this project. Applied by reusing `requirePremiumTier()` and the landlord route's response shape verbatim, and by putting SQL in a `lib/` store module like `favorites.ts`.
4. **Bounded spend and storage > instant coverage**: on-request plus fingerprint cache plus three simple caps, rather than pre-generating, because the 500 MB free plan and per-call cost are hard limits.
5. **Additive schema > touching hot tables**: one new table, and no change to the 299 MB `violations` table.

## Constraints

### Skill Constraints
Per `native_ai/.claude/skills/nextjs-frontend/SKILL.md`:
- Pattern 4: parameterized queries only (oracle i).
- Pattern 6: typed JSON error responses with explicit status codes.
- Hard Rule: auth checks are server-side only, through `requirePremiumTier()`.
- No `any`: pg rows are typed with an explicit interface, and counts are converted to numbers.
- Per `../../../../.claude/INDUSTRY-BEST-PRACTICES.md`: apply the `[BACKEND]` lines for DB migrations (additive, idempotent `IF NOT EXISTS`), API contracts (stable error codes), and error handling.

### Build Constraints
- `npm run build` must PASS.

### Test Constraints
- Tier 1: `route.ts`, because it is an authorization gate and controls spend (oracles a–h). `buildingReportStore.ts` is also Tier 1 for `evaluateReportGenerationBudget` (cost and storage invariant, known-answer boundary cases in oracle i) and for its parameterized-SQL assertions. Each Tier 1 test must be shown red against broken code (for example, remove the gate or flip `>=` to `>`).
- Tier 3: the migration SQL (no unit test; verified by the manual migration step).
- No live Groq, Firebase, or Supabase in unit tests.
- `npm test -- --run` GREEN on the full suite.

### E2E Test Constraints
- This is a Crucial Juncture (an auth gate that controls premium content). The browser-level gate is covered by spec 026's Playwright test with mocked routes. Server-side enforcement is proven here by oracles (a)/(b), because a client cannot bypass a handler-side check.

### Edge Case Constraints
- Pass 1: empty input (no body, blank ID, 0 violations); boundary values (caps at exactly the limit and at limit minus one); dependency unavailable (Groq 503, DB error leading to 500); double call (a cache hit on the second request, and concurrent misses with last write winning); missing authorization (401/403 before any work).
- Pass 2 (Crucial Juncture: auth plus spend): a forged uid in the body is ignored and only the verified uid is stored (oracle f); a lapsed premium user is re-gated; a capacity bypass via regeneration is allowed only for an existing row (oracle i).

### Performance & Stability Constraints
- Tier 1: `route.ts`. It makes one violations query (indexed `idx_violations_building`), one cache lookup (primary key), and, on a miss, one budget query plus one bounded model call (30 s timeout from spec 024, within `maxDuration = 60`). No queries in a loop.
- Tier 1: `getReportGenerationBudget`. Its `COUNT(*)` subqueries run on a table capped at 10k rows with `created_at` and `(generated_by_uid, created_at)` indexes. A concrete risk only appears if the cap is raised far beyond 10k; revisit if so.
- Tier 3: the migration.

### Lint Constraints
- `npm run lint` must PASS (0 violations).

### Naming Constraints
- `building_reports` (snake_case table, plural like `favorites`), `getCachedBuildingReport`, `getReportGenerationBudget`, `evaluateReportGenerationBudget`, `upsertBuildingReport`, `BUILDING_REPORT_USER_DAILY_LIMIT`. Error codes: `premium_required`, `report_limit_reached`, `report_capacity_reached`, `report_unavailable`.

### Type Constraints
- `npm run type-check` must PASS (0 errors).
- No `any`. The route response type is exported for spec 026 (`BuildingReportResponse`).

### Security Constraints
- `requirePremiumTier()` is mandatory and tested (oracles a/b). The middleware presence check is never trusted on its own.
- The identity stored is only the verified uid. No user data is sent to Groq.
- `npm audit` must PASS. No new dependencies.

### Commit Constraints
- Recommended commit sequence:
  1. `[feat] db: add 007_add_building_reports migration (additive, one row per building)`
  2. `[feat] buildingReportStore: cache lookup, single-query generation budget, upsert`
  3. `[feat] api/building-report: premium-gated on-request report with fingerprint cache and caps`
  4. `[test] api/building-report: gate, cache hit/miss, caps, upstream failure coverage`
- All tests GREEN before each commit.

### Pre-Push Constraints
- All GREEN: `npm run build`, `npm test -- --run`, `npm run lint`, `npm run type-check`, `npm audit`.
- Git status clean. The human's uncommitted root files are left untouched.
- Verification Oracle passes: the vitest command above, oracles (a) through (i).

## Assumptions (would invalidate this spec if wrong)
- The nightly sync never deletes `buildings` rows. True as of `web/lib/loadIntoDb.ts` (upsert-only). If that changes, `ON DELETE CASCADE` will drop reports, which is harmless but means they get regenerated.
- The cap values are placeholders pending human confirmation.

## Review revisions (optimus-prime, 2026-12-03) — supersede the text above where they differ
- **Caps are human-approved (2026-12-03):** 20 per user per day, 300 per day global, 10,000 stored rows, refuse at cap. Not placeholders.
- **Only genuine fallbacks are cached.** Because spec 024 now throws `ModelUnavailableError` for empty, cut-off or unparseable replies, step 7's 503 path covers them and step 8 caches only "the model answered and nothing survived". Oracle (h) covers an unparseable reply: 503 `report_unavailable` and 0 `upsertBuildingReport` calls.
- **Cache key includes the model:** `getCachedBuildingReport(pool, buildingId, fingerprint, modelId)` matches `model_id = $3` as well, so changing `GROQ_REPORT_MODEL` regenerates on the next request instead of serving the old model's report. A prompt-wording change does not invalidate the cache; accepted.
- **One response shape:** the zero-violations response (step 4) uses the same `BuildingReportResponse` shape as step 9 (`buildingId`, `isCached: false`, `generatedAt`).
- **`StoredBuildingReport`** is defined in `web/lib/buildingReportStore.ts` as `{ report: StoredReportBody; modelId: string | null; createdAt: string }`.
- **Route test** mocks `@/lib/groqClient` by spreading `vi.importActual`, so the real `ModelUnavailableError` class is used for the `instanceof` check.
- **Extra assertion:** storage full for a new building returns 503 `report_capacity_reached` with no model call.
- **Codex second-opinion fixes (2026-12-03):** migration 007 enables row-level security on `building_reports` (no policies, so Supabase's Data API roles read nothing; the app's owner connection is unaffected). A failing `requirePremiumTier()` (e.g. DB error) returns `500 { error: 'Internal server error' }` JSON with no model call. Accepted and noted, not fixed: concurrent misses can overshoot a cap by the number of simultaneous requests, and regenerating an existing row is not counted against the daily caps (caps count stored rows).
