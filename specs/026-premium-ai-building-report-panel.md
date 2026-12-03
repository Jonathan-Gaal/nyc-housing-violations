[SPEC]
- **Objective**: Add a "Plain-language report (Premium)" panel inside `BuildingCard`'s expanded section, below the violation timeline and above the violation list. Premium users generate a report on demand by calling spec 025's `POST /api/building-report`. Each grounded statement is shown with its cited violations so a renter can check them. Free and signed-out users see an upgrade prompt that reuses the existing upgrade flow. **Depends on spec 025** (route and response type) and **spec 024** (fixed fallback messages, shown as returned).
- **Human-approved scope note (2026-12-03)**: same scope as spec 024. The free experience is unchanged apart from the presence of an upgrade prompt.
- **Inputs/Outputs**:
  - Output (new): `web/components/BuildingReportPanel.tsx` (`'use client'`, the same client-component exception `BuildingCard.tsx` already uses). Props: `{ buildingId: string; violations: ViolationRow[] }`, the rows `BuildingCard` already loaded, used **only to look up** cited IDs for display and never sent anywhere. States:
    1. **Signed out** (`useAuth().user === null`): heading "Plain-language report (Premium)", one sentence of value copy, and a link "Sign up for Premium" to `buildPremiumUpgradeHref({ isSignedIn: false, callbackUrl })`.
    2. **Signed in, free tier**: the same layout with the link "Upgrade to Premium" to `buildPremiumUpgradeHref({ isSignedIn: true, callbackUrl })`. Here `callbackUrl` is `window.location.pathname + window.location.search`. The client-side tier check is only a head start; the server's answer overrides it (see 9).
    3. **Premium, idle**: one primary button, "Generate plain-language report". **No automatic fetch on card expand**, so the report is generated only on request.
    4. **Loading**: the button is disabled, with a spinner (same markup as `BuildingCard`'s "Loading violations…") and the text "Writing a summary from city records…", plus `aria-live="polite"`.
    5. **Success**: the label **exactly** `AI-generated summary of city records. Check the cited violations.` Then a code-computed line, `Based on the {violationsConsidered} most recent of {violationsTotal} violation records.` (just `Based on {violationsTotal} violation records.` when the two are equal), and `Generated {formatted generatedAt}`. Then an ordered list of statements. Under each statement is a "Cited:" list where each cited ID renders as `Violation {id} · {inspection_date} · {nov_description or nov_type}`, looked up in `violations`. An ID not found in the loaded rows renders as just `Violation {id}`, never dropped silently.
    6. **Fallback** (`isFallback: true`): the returned `fallbackMessage`, in neutral slate text (not red, because no action is needed).
    7. **429**: "You've reached today's report limit. Try again tomorrow." In neutral text, with no retry button.
    8. **503/500 or network error**: "The report isn't available right now. The violation list below is unaffected." plus a secondary "Try again" button.
    9. **401/403 from the server**: switch to state 1 or 2 respectively, because the server's answer beats the client-side tier.
    The panel sits inside the expanded area, not inside the toggle `div[role=button]`, so there are no nested interactive elements. Styling: `rounded-lg bg-slate-50 px-2.5 py-1.5 dark:bg-slate-900/60` section plus slate text, matching `BuildingCard`'s "Registered Owner" block. The CTA uses the existing paywall button style (`rounded bg-blue-600 ... text-white`). No ad-like colored box.
  - Output (new): `web/lib/premiumUpgradeHref.ts`, `buildPremiumUpgradeHref({ isSignedIn, callbackUrl }): string`. It extracts the duplicated CTA logic currently inlined in `web/app/landlord/page.tsx` and `web/app/favorites/page.tsx` (`/account/upgrade?callbackUrl=` when signed in, `/signup?intent=premium&callbackUrl=` when signed out, both `encodeURIComponent`ed). Migrating those two pages onto the helper is **follow-up spec 027**, not done here (file cap).
  - Output (new): `web/lib/premiumUpgradeHref.test.ts`.
  - Output (edit): `web/components/BuildingCard.tsx`. Import and render `<BuildingReportPanel buildingId={building.building_id} violations={violations} />` when `!loading && !error && violations && violations.length > 0`, directly after the `ViolationTimeline` block. No other change.
  - Output (new): `web/e2e/features/building-report.spec.ts`.
- **Design Pattern**: an explicit UI state machine in one client component (the panel does its own fetching, like `SaveBuildingButton`). The server is authoritative for access, and the client tier check is only an optimistic head start (spec 020 Constraints). It shares the upgrade-link helper rather than adding a third inline copy.
- **Bounded-AI boundary**: the LLM contributes only the statement text, already filtered by spec 024. Everything else in the panel is deterministic: every number (the considered/total counts, dates, IDs), the label, the fallback, error and limit copy, the cited-violation details (looked up from the DB-loaded rows), and the access state.
- **Verification Oracle**: `npx playwright test e2e/features/building-report.spec.ts --project=chromium` (from `web/`) is GREEN. It uses `page.route` mocks for `/api/auth/me`, `/api/violations` (two known rows `{violation_id:'V1', inspection_date:'2026-03-02', nov_description:'Heat inadequate'}` and `'V2'`), and `/api/building-report`, using the same mocking approach as `web/e2e/features/premium-paywall.spec.ts`. Exact assertions:
  - (a) Signed out, card expanded: a link with text "Sign up for Premium" whose `href` matches `/^\/signup\?intent=premium&callbackUrl=/`, and **0** requests to `/api/building-report`.
  - (b) Free tier: a link "Upgrade to Premium" whose `href` matches `/^\/account\/upgrade\?callbackUrl=/`, and 0 report requests.
  - (c) Premium: after expanding there are 0 report requests until the button "Generate plain-language report" is clicked, then exactly 1 POST with body `{"buildingId":"<id>"}`.
  - (d) The mocked 200 response `{statements:[{text:'Tenants reported inadequate heat.', citedViolationIds:['V1']}], violationsConsidered:2, violationsTotal:2, isFallback:false, ...}` renders the exact label text `AI-generated summary of city records. Check the cited violations.`, the statement text, `Violation V1 · 2026-03-02 · Heat inadequate`, and `Based on 2 violation records.`
  - (e) A mocked `isFallback:true` response with `fallbackMessage: UNGROUNDED_FALLBACK_MESSAGE` renders that exact message and no label or statement list.
  - (f) A mocked 429 renders "You've reached today's report limit. Try again tomorrow."
  - (g) A mocked 503 renders "The report isn't available right now. The violation list below is unaffected." plus a "Try again" button, and the violation list is still visible.
  - (h) Client says premium but the mocked server returns 403: the panel switches to the "Upgrade to Premium" link.
  - Plus `npx vitest run lib/premiumUpgradeHref.test.ts`: `buildPremiumUpgradeHref({isSignedIn:false, callbackUrl:'/?zip=10001'})` equals `'/signup?intent=premium&callbackUrl=%2F%3Fzip%3D10001'`, and with `isSignedIn:true` it equals `'/account/upgrade?callbackUrl=%2F%3Fzip%3D10001'`.
  - `npm run build`, `npm run type-check`, `npm run lint` all PASS.
- **Intellectual Control**: The panel cannot invent numbers. Counts, dates and descriptions come from the response's code-computed fields or the already-loaded DB rows, never from statement text. Every claim sits next to its evidence. Generating on click, not on expand, means browsing cards costs nothing, which matters because cards expand constantly while a renter browses. A server 401/403 always wins, so a stale client tier cannot show premium content.
- **Constraints**: The panel must not import `web/lib/buildingReport.ts` or `web/lib/groqClient.ts` (server-only); it may import only types from them, using `import type`. Message strings are constants defined in the panel (fallback text comes from the server). Follow `/Users/jongaal/Documents/native_ai/.claude/skills/laws-of-ux/SKILL.md`: one primary CTA per state [Von Restorff]; touch targets at least 44x44 px [Fitts]; `<button>`/`<a>` semantics, keyboard reachable, visible focus; a progress indicator for the multi-second wait [Doherty]; error copy says what happened and what the user can do, with no alarming red when no action is possible [Peak-end]; statements as short chunks with max-width about 65ch [Chunking]; no ad-like inset box [Selective attention]; color is never the only signal. Light and dark (`dark:`) variants on every slate class, matching `BuildingCard.tsx`.
- **Edge Cases**: Switching cards or collapsing during loading: ignore the result if the component unmounts (use an `AbortController` in the effect cleanup or an "is mounted" guard), so React does not warn about setting state on an unmounted component. Double click on Generate: the button is disabled while loading, so only 1 request is sent. A cited ID not in the loaded rows: rendered as just the ID. A building with 0 violations: the panel is not rendered (`BuildingCard` condition). `useAuth()` still loading: render nothing for the CTA until the state is known, to avoid a flash of the wrong CTA.
- **Files**: `web/components/BuildingReportPanel.tsx` (new), `web/components/BuildingCard.tsx` (edit), `web/lib/premiumUpgradeHref.ts` (new), `web/lib/premiumUpgradeHref.test.ts` (new), `web/e2e/features/building-report.spec.ts` (new). 5 files, at cap. References: spec 025 (route and response type), spec 024 (fallback constants), `web/e2e/features/premium-paywall.spec.ts` (mocking pattern). 3 references, at cap.

[FORCES]
1. **Every claim next to its evidence > compact presentation**: each statement shows its cited violation details from DB-loaded rows, so a renter can check it.
2. Simplicity > Pattern purity   (always present unless explicitly overridden)
3. OVERRIDE (project decision, 2026-08-05): Pattern purity > Simplicity for this project. Applied by extracting `buildPremiumUpgradeHref` for the third occurrence of the CTA logic rather than inlining a third copy, and by mirroring `BuildingCard`'s existing section styling and spinner markup.
4. **Server answer beats client tier**: same as spec 020 Force #1.
5. **Generate on click > generate on expand**: cost is incurred only by a deliberate action.

## Constraints

### Skill Constraints
Per `native_ai/.claude/skills/nextjs-frontend/SKILL.md`:
- Pattern 1: the panel is a documented `'use client'` exception (interactive fetch and state, same as `BuildingCard.tsx`).
- Pattern 10: Tailwind only, with `dark:` variants.
- Pattern 5: no secret or server module imported client-side (`import type` only).
- Per `../../../../.claude/INDUSTRY-BEST-PRACTICES.md`: apply the `[FRONTEND]` lines for accessibility and error states.

### Build Constraints
- `npm run build` must PASS. Panel bundle growth is under 5 KB gzipped (no new libraries).

### Test Constraints
- Tier 1: `premiumUpgradeHref.ts`, a shared utility for gated navigation, with known-answer encoded URLs.
- Tier 2: `BuildingReportPanel.tsx` gets one check per state, exercised in the e2e oracle because this project has no component-test setup.
- Tier 3: the one-line mount edit in `BuildingCard.tsx`.
- `npm test -- --run` GREEN.

### E2E Test Constraints
- Crucial Juncture (premium access gate): `npx playwright test e2e/features/building-report.spec.ts --project=chromium` with assertions (a) through (h), exact text and hrefs. Must be GREEN before the build is approved.

### Edge Case Constraints
- Pass 1: empty input (no violations means no panel); boundary (fallback, zero statements); dependency unavailable (503 or network failure, assertion g); double call (disabled button, assertion c); missing authorization (signed out or free, server 403, assertions a/b/h).
- Pass 2 (Crucial Juncture: access gate): a stale client tier against the server's 403 (assertion h); no report request fires for non-premium users (assertions a/b).

### Performance & Stability Constraints
- Tier 2: `BuildingReportPanel.tsx`. One fetch per click, and a stale response is ignored after unmount (stability bug class: setting state on an unmounted component).
- Tier 3: `BuildingCard.tsx` edit, `premiumUpgradeHref.ts`.

### Lint Constraints
- `npm run lint` must PASS (0 violations).

### Naming Constraints
- `BuildingReportPanel` (PascalCase component, matching repo convention), `buildPremiumUpgradeHref`, booleans `isGenerating`, `isSignedIn`.

### Type Constraints
- `npm run type-check` must PASS. The response is typed with spec 025's exported `BuildingReportResponse` via `import type`. No `any`.

### Security Constraints
- No premium content is rendered without a server 200. Statement text is rendered as React text, never `dangerouslySetInnerHTML`, because model output is untrusted.
- `npm audit` must PASS. No new dependencies.

### Commit Constraints
- Recommended commit sequence:
  1. `[feat] premiumUpgradeHref: shared upgrade CTA href helper`
  2. `[feat] BuildingReportPanel: premium plain-language report with cited violations`
  3. `[feat] BuildingCard: mount report panel under the violation timeline`
  4. `[test] e2e: building report panel gate, states, cited-violation rendering`
- All tests GREEN before each commit.

### Pre-Push Constraints
- All GREEN: `npm run build`, `npm test -- --run`, `npm run lint`, `npm run type-check`, `npm run e2e:local`, `npm audit`.
- Git status clean. The human's uncommitted root files are left untouched.
- Verification Oracle passes: the e2e assertions (a) through (h) and the helper's vitest known answers.

## Review revisions (optimus-prime, 2026-12-03) — supersede the text above where they differ
- **Mocks match spec 025's contract:** every 200 mock in (d) and (e) is wrapped as `{ report: { ... } }` (`BuildingReportResponse`).
- **The oracle controls how a card is reached:** the test mocks `/api/auth/me`, `/api/buildings?zip=` (one fixed building, `building_id: 'E2E-BLDG-1'`, zip `10001`), `/api/heatmap`, `/api/violations` and `/api/building-report`, loads `/`, searches zip `10001` and expands the first card. Assertion (c) checks the POST body is `{"buildingId":"E2E-BLDG-1"}`. The test never calls `test.skip`.
- **Formatting:** `inspection_date` is shown as its first 10 characters (`YYYY-MM-DD`); `generatedAt` is shown with `toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' })`.
- Spec 027 (move landlord/favorites upgrade links onto `buildPremiumUpgradeHref`) stays a follow-up.
