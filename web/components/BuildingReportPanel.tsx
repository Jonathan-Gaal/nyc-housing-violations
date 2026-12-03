"use client";

// Premium plain-language building report (spec 026). Generated only when a
// premium user clicks the button, never on card expand. Every statement is
// shown next to the violations it cites, looked up from the rows the card
// already loaded. All numbers and dates come from code, never model text.
// The server's 401/403 overrides the client-side tier, which is only a
// head start.
import { useEffect, useRef, useState } from "react";
import { useAuth } from "@/hooks/useAuth";
import type { ViolationRow } from "@/lib/queries";
import type { BuildingReportResponse } from "@/app/api/building-report/route";
import { buildPremiumUpgradeHref } from "@/lib/premiumUpgradeHref";

export const AI_REPORT_LABEL = "AI-generated summary of city records. Check the cited violations.";
const LIMIT_MESSAGE = "You've reached today's report limit. Try again tomorrow.";
const UNAVAILABLE_MESSAGE = "The report isn't available right now. The violation list below is unaffected.";

type Report = BuildingReportResponse["report"];
type PanelState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "success"; report: Report }
  | { kind: "limit" }
  | { kind: "unavailable" }
  | { kind: "upgrade"; isSignedIn: boolean };

function formatGeneratedAt(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? ""
    : date.toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" });
}

function UpgradePrompt({ isSignedIn }: { isSignedIn: boolean }) {
  const callbackUrl = typeof window === "undefined" ? "/" : window.location.pathname + window.location.search;
  return (
    <>
      <p className="mt-1 max-w-[65ch] text-sm text-slate-600 dark:text-slate-300">
        Get a short, plain-language explanation of this building&apos;s violation records, with every point
        linked to the city record it comes from.
      </p>
      <a
        href={buildPremiumUpgradeHref({ isSignedIn, callbackUrl })}
        className="mt-2 inline-flex min-h-11 items-center rounded bg-blue-600 px-4 text-sm font-semibold text-white hover:bg-blue-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600"
      >
        {isSignedIn ? "Upgrade to Premium" : "Sign up for Premium"}
      </a>
    </>
  );
}

function CitedViolation({ id, row }: { id: string; row: ViolationRow | undefined }) {
  if (!row) return <li>Violation {id}</li>;
  const date = (row.inspection_date ?? "").slice(0, 10);
  const detail = row.nov_description || row.nov_type;
  return (
    <li>
      Violation {id} · {date} · {detail}
    </li>
  );
}

export default function BuildingReportPanel({
  buildingId,
  violations,
}: {
  buildingId: string;
  violations: ViolationRow[];
}) {
  const { user, loading: authLoading } = useAuth();
  const [state, setState] = useState<PanelState>({ kind: "idle" });
  const abortRef = useRef<AbortController | null>(null);

  // Ignore a late response after the card collapses or unmounts.
  useEffect(() => () => abortRef.current?.abort(), []);

  async function generate() {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setState({ kind: "loading" });
    try {
      const res = await fetch("/api/building-report", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ buildingId }),
        signal: controller.signal,
      });
      if (res.status === 401) return setState({ kind: "upgrade", isSignedIn: false });
      if (res.status === 403) return setState({ kind: "upgrade", isSignedIn: true });
      if (res.status === 429) return setState({ kind: "limit" });
      if (!res.ok) return setState({ kind: "unavailable" });
      const data = (await res.json()) as BuildingReportResponse;
      setState({ kind: "success", report: data.report });
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return;
      setState({ kind: "unavailable" });
    }
  }

  if (authLoading) return null;

  const clientTierIsPremium = user?.tier === "premium";
  const effectiveState: PanelState =
    state.kind === "idle" && !clientTierIsPremium ? { kind: "upgrade", isSignedIn: user !== null } : state;
  const rowsById = new Map(violations.map((row) => [row.violation_id, row]));

  return (
    <section
      aria-labelledby={`report-heading-${buildingId}`}
      className="mb-3 rounded-lg bg-slate-50 px-2.5 py-1.5 dark:bg-slate-900/60"
    >
      <h3
        id={`report-heading-${buildingId}`}
        className="text-xs font-semibold uppercase tracking-wide text-slate-400 dark:text-slate-500"
      >
        Plain-language report (Premium)
      </h3>

      {effectiveState.kind === "upgrade" && <UpgradePrompt isSignedIn={effectiveState.isSignedIn} />}

      {(effectiveState.kind === "idle" || effectiveState.kind === "loading") && (
        <button
          type="button"
          onClick={generate}
          disabled={effectiveState.kind === "loading"}
          className="mt-2 inline-flex min-h-11 cursor-pointer items-center gap-2 rounded bg-blue-600 px-4 text-sm font-semibold text-white hover:bg-blue-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 disabled:cursor-wait disabled:opacity-70"
        >
          {effectiveState.kind === "loading" && (
            <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-white/40 border-t-white" />
          )}
          Generate plain-language report
        </button>
      )}
      <p aria-live="polite" className="text-sm text-slate-500 dark:text-slate-400">
        {effectiveState.kind === "loading" ? "Writing a summary from city records…" : ""}
      </p>

      {effectiveState.kind === "limit" && (
        <p className="mt-1 text-sm text-slate-600 dark:text-slate-300">{LIMIT_MESSAGE}</p>
      )}

      {effectiveState.kind === "unavailable" && (
        <div className="mt-1">
          <p className="text-sm text-slate-600 dark:text-slate-300">{UNAVAILABLE_MESSAGE}</p>
          <button
            type="button"
            onClick={generate}
            className="mt-1 inline-flex min-h-11 cursor-pointer items-center rounded border border-slate-300 px-4 text-sm font-semibold text-slate-700 hover:bg-slate-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 dark:border-slate-600 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            Try again
          </button>
        </div>
      )}

      {effectiveState.kind === "success" && effectiveState.report.isFallback && (
        <p className="mt-1 max-w-[65ch] text-sm text-slate-600 dark:text-slate-300">
          {effectiveState.report.fallbackMessage}
        </p>
      )}

      {effectiveState.kind === "success" && !effectiveState.report.isFallback && (
        <div className="mt-1 max-w-[65ch]">
          <p className="text-xs italic text-slate-500 dark:text-slate-400">{AI_REPORT_LABEL}</p>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            {effectiveState.report.violationsConsidered === effectiveState.report.violationsTotal
              ? `Based on ${effectiveState.report.violationsTotal} violation records.`
              : `Based on the ${effectiveState.report.violationsConsidered} most recent of ${effectiveState.report.violationsTotal} violation records.`}{" "}
            Generated {formatGeneratedAt(effectiveState.report.generatedAt)}
          </p>
          <ol className="mt-2 list-decimal space-y-2 pl-5 text-sm text-slate-800 dark:text-slate-200">
            {effectiveState.report.statements.map((statement, index) => (
              <li key={index}>
                <p>{statement.text}</p>
                <p className="mt-0.5 text-xs font-semibold text-slate-500 dark:text-slate-400">Cited:</p>
                <ul className="text-xs text-slate-500 dark:text-slate-400">
                  {statement.citedViolationIds.map((id) => (
                    <CitedViolation key={id} id={id} row={rowsById.get(id)} />
                  ))}
                </ul>
              </li>
            ))}
          </ol>
        </div>
      )}
    </section>
  );
}
