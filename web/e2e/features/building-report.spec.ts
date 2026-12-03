import { test, expect, type Page } from "@playwright/test";
import { searchZip, buildingCards } from "../helpers/navigation";

// spec 026 Verification Oracle: the premium plain-language report panel.
// Every API the flow touches is mocked with page.route (same approach as
// premium-paywall.spec.ts), so this runs without live Firebase, Supabase or
// Groq credentials and never skips.

const BUILDING_ID = "E2E-BLDG-1";
const ZIP = "10001";
const REPORT_URL = /\/api\/building-report$/;

const building = {
  building_id: BUILDING_ID,
  bin: null,
  bbl: null,
  street_name: "MAIN STREET",
  postcode: ZIP,
  house_number_low: "100",
  house_number_high: "100",
  house_number_display: "100",
  latitude: 40.75,
  longitude: -73.99,
  violation_count: 2,
  rent_impairing_count: 1,
  avg_days_open: 30,
  percent_dead_end: 0,
  percent_reissued: 0,
  recurring_issue_count: 0,
  rating: 50,
  last_violation_date: "2026-03-02",
  scoringBreakdown: { totalViolations: 2, rentImpairing: 1, avgYearsOpen: 0.1, percentDeadEnd: 0, percentReissued: 0 },
  recurringIssueCount: 0,
};

const violations = [
  {
    violation_id: "V1",
    house_number: "100",
    street_name: "MAIN STREET",
    inspection_date: "2026-03-02",
    current_status: "NOV SENT OUT",
    violation_status: "Open",
    rent_impairing: 1,
    nov_description: "Heat inadequate",
    nov_type: "Original",
    days_open: 30,
  },
  {
    violation_id: "V2",
    house_number: "100",
    street_name: "MAIN STREET",
    inspection_date: "2026-02-01",
    current_status: "NOV SENT OUT",
    violation_status: "Open",
    rent_impairing: 0,
    nov_description: "Paint peeling",
    nov_type: "Original",
    days_open: 60,
  },
];

const UNGROUNDED_FALLBACK_MESSAGE =
  "We couldn't produce a summary we could check against this building's records. The full violation list below is unaffected.";

function json(body: unknown, status = 200) {
  return { status, contentType: "application/json", body: JSON.stringify(body) };
}

function reportBody(overrides: Record<string, unknown> = {}) {
  return {
    report: {
      buildingId: BUILDING_ID,
      statements: [{ text: "Tenants reported inadequate heat.", citedViolationIds: ["V1"] }],
      isFallback: false,
      fallbackMessage: null,
      violationsConsidered: 2,
      violationsTotal: 2,
      modelId: "openai/gpt-oss-120b",
      generatedAt: "2026-12-03T12:00:00.000Z",
      isCached: false,
      ...overrides,
    },
  };
}

async function mockApp(page: Page, me: { status: number; body: unknown }) {
  await page.route("**/api/auth/me", (route) => route.fulfill(json(me.body, me.status)));
  await page.route(/\/api\/buildings\?zip=/, (route) =>
    route.fulfill(
      json({
        summary: { totalViolations: 2, totalBuildings: 1, avgRating: 50, worstBuilding: building },
        topBuildings: [building],
      })
    )
  );
  await page.route(/\/api\/heatmap/, (route) => route.fulfill(json({ points: [] })));
  await page.route(/\/api\/violations\?/, (route) =>
    route.fulfill(json({ violations, landlord: null, landlordProfile: null }))
  );
}

const signedOut = { status: 401, body: { authenticated: false } };
const freeTier = { status: 200, body: { uid: "free-uid", email: "free@example.com", tier: "free" } };
const premiumTier = { status: 200, body: { uid: "premium-uid", email: "p@example.com", tier: "premium" } };

async function openCard(page: Page) {
  await page.goto("/");
  await searchZip(page, ZIP);
  const card = buildingCards(page).first();
  await card.click();
  const container = card.locator("xpath=..");
  await expect(container.getByRole("heading", { name: "Plain-language report (Premium)" })).toBeVisible();
  return container;
}

function countReportRequests(page: Page) {
  const requests: string[] = [];
  page.on("request", (request) => {
    if (REPORT_URL.test(request.url())) requests.push(request.postData() ?? "");
  });
  return requests;
}

test.describe("Building report panel (spec 026)", () => {
  test("(a) signed out sees 'Sign up for Premium' and no report request fires", async ({ page }) => {
    await mockApp(page, signedOut);
    const requests = countReportRequests(page);
    const card = await openCard(page);
    const link = card.getByRole("link", { name: "Sign up for Premium" });
    await expect(link).toBeVisible();
    expect(await link.getAttribute("href")).toMatch(/^\/signup\?intent=premium&callbackUrl=/);
    expect(requests).toHaveLength(0);
  });

  test("(b) free tier sees 'Upgrade to Premium' and no report request fires", async ({ page }) => {
    await mockApp(page, freeTier);
    const requests = countReportRequests(page);
    const card = await openCard(page);
    const link = card.getByRole("link", { name: "Upgrade to Premium" });
    await expect(link).toBeVisible();
    expect(await link.getAttribute("href")).toMatch(/^\/account\/upgrade\?callbackUrl=/);
    expect(requests).toHaveLength(0);
  });

  test("(c)+(d) premium generates only on click and renders statements with cited violations", async ({ page }) => {
    await mockApp(page, premiumTier);
    await page.route(REPORT_URL, (route) => route.fulfill(json(reportBody())));
    const requests = countReportRequests(page);
    const card = await openCard(page);

    const button = card.getByRole("button", { name: "Generate plain-language report" });
    await expect(button).toBeVisible();
    expect(requests).toHaveLength(0);

    await button.click();
    await expect(card.getByText("AI-generated summary of city records. Check the cited violations.")).toBeVisible();
    expect(requests).toEqual([JSON.stringify({ buildingId: BUILDING_ID })]);
    await expect(card.getByText("Tenants reported inadequate heat.")).toBeVisible();
    await expect(card.getByText("Violation V1 · 2026-03-02 · Heat inadequate")).toBeVisible();
    await expect(card.getByText(/Based on 2 violation records\./)).toBeVisible();
  });

  test("(e) fallback shows the fixed message without the AI label", async ({ page }) => {
    await mockApp(page, premiumTier);
    await page.route(REPORT_URL, (route) =>
      route.fulfill(json(reportBody({ statements: [], isFallback: true, fallbackMessage: UNGROUNDED_FALLBACK_MESSAGE })))
    );
    const card = await openCard(page);
    await card.getByRole("button", { name: "Generate plain-language report" }).click();
    await expect(card.getByText(UNGROUNDED_FALLBACK_MESSAGE)).toBeVisible();
    await expect(card.getByText("AI-generated summary of city records. Check the cited violations.")).toHaveCount(0);
  });

  test("(f) 429 shows the daily limit message", async ({ page }) => {
    await mockApp(page, premiumTier);
    await page.route(REPORT_URL, (route) => route.fulfill(json({ error: "report_limit_reached" }, 429)));
    const card = await openCard(page);
    await card.getByRole("button", { name: "Generate plain-language report" }).click();
    await expect(card.getByText("You've reached today's report limit. Try again tomorrow.")).toBeVisible();
  });

  test("(g) 503 shows the unavailable message with Try again, and the violation list stays", async ({ page }) => {
    await mockApp(page, premiumTier);
    await page.route(REPORT_URL, (route) => route.fulfill(json({ error: "report_unavailable" }, 503)));
    const card = await openCard(page);
    await card.getByRole("button", { name: "Generate plain-language report" }).click();
    await expect(
      card.getByText("The report isn't available right now. The violation list below is unaffected.")
    ).toBeVisible();
    await expect(card.getByRole("button", { name: "Try again" })).toBeVisible();
    await expect(card.getByText(/^entrance /i).first()).toBeVisible();
  });

  test("(h) a server 403 overrides a stale premium client tier", async ({ page }) => {
    await mockApp(page, premiumTier);
    await page.route(REPORT_URL, (route) => route.fulfill(json({ error: "premium_required" }, 403)));
    const card = await openCard(page);
    await card.getByRole("button", { name: "Generate plain-language report" }).click();
    await expect(card.getByRole("link", { name: "Upgrade to Premium" })).toBeVisible();
  });
});
