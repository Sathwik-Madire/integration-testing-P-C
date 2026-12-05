import {
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleX,
  Info,
  TriangleAlert,
} from "lucide-react";
import { useState } from "react";
import type {
  VerificationCase,
  VerificationCheck,
  VerificationProcess,
  VerificationReport,
} from "../../../../shared/types";
import type { VerificationState } from "../../hooks/useVerification";
import { DocumentView } from "./DocumentView";
import { Empty, Skeleton } from "./Empty";

/** The agent's request that fills the gaps: Studio never runs a test, it shows what exists. */
export const WRITE_TESTS_MESSAGE =
  "Run python .claude/skills/c7-test-to-cpt/scripts/verification.py for this project, then add a test scenario for every path without one, write the proposed worker and decision tests, run them, and rerun the verification so the report shows the result.";

const CHECK_WORD = {
  pass: "Passed",
  warn: "To review",
  fail: "Failed",
  "not-run": "Not run yet",
} as const;
const CHECK_ICON = {
  pass: CircleCheck,
  warn: TriangleAlert,
  fail: CircleX,
  "not-run": CircleDashed,
} as const;
const CHECK_TONE = {
  pass: "text-buoy",
  warn: "text-plate-ink",
  fail: "text-reef",
  "not-run": "text-plate-haze",
} as const;

const CASE_WORD: Record<VerificationCase["status"], string> = {
  passed: "Passed",
  failed: "Failed",
  "covered-not-run": "Covered, not run yet",
  gap: "No scenario yet",
  proposed: "Proposed: to write",
};
const CASE_ICON = {
  passed: CircleCheck,
  failed: CircleX,
  "covered-not-run": CircleAlert,
  gap: TriangleAlert,
  proposed: Info,
} as const;
const CASE_TONE: Record<VerificationCase["status"], string> = {
  passed: "text-buoy",
  failed: "text-reef",
  "covered-not-run": "text-plate-ink",
  gap: "text-reef",
  proposed: "text-plate-haze",
};
const KIND_WORD: Record<VerificationCase["kind"], string> = {
  path: "Path",
  boundary: "Boundary event",
  message: "Message",
  timer: "Timer",
  signal: "Signal",
  "worker-contract": "Worker",
  idempotency: "Worker, twice",
  decision: "Decision",
  "decision-rule": "Decision rule",
};

const plural = (n: number, one: string, many = `${one}s`) =>
  `${n} ${n === 1 ? one : many}`;

function Chip({
  label,
  value,
  tone,
}: {
  label: string;
  value: number;
  tone: string;
}) {
  return (
    <div className="rounded-[6px] border border-plate-rule px-3 py-2">
      <p className={`m-0 text-[1.5rem] font-semibold leading-none ${tone}`}>
        {value}
      </p>
      <p className="m-0 mt-1 text-label text-plate-haze">{label}</p>
    </div>
  );
}

function StaticTable({ checks }: { checks: VerificationCheck[] }) {
  return (
    <ul className="m-0 list-none p-0">
      {checks.map((c) => {
        const Icon = CHECK_ICON[c.status];
        return (
          <li
            key={c.id}
            className="border-t border-plate-rule py-2 first:border-t-0"
          >
            <p className="m-0 flex flex-wrap items-baseline justify-between gap-x-3">
              <span className="font-semibold text-plate-ink">
                <span className="mr-2 text-plate-haze">{c.id}</span>
                {c.name}
              </span>
              <span
                className={`inline-flex items-center gap-1.5 text-label font-semibold ${CHECK_TONE[c.status]}`}
              >
                <Icon aria-hidden size={15} />
                {CHECK_WORD[c.status]}
              </span>
            </p>
            <p className="m-0 text-label text-plate-ink">{c.detail}</p>
            <details className="text-label text-plate-haze">
              <summary className="cursor-pointer">
                What it checks, and what a failure means
              </summary>
              <p className="m-0 mt-1">{c.how}</p>
              <p className="m-0">If it fails: {c.failMeans}</p>
            </details>
          </li>
        );
      })}
    </ul>
  );
}

function ProcessCases({ process }: { process: VerificationProcess }) {
  const { coverage: cov, summary: s } = process;
  return (
    <details open className="rounded-[6px] border border-plate-rule px-4 py-3">
      <summary className="cursor-pointer text-section font-semibold text-plate-ink">
        {process.name}{" "}
        <span className="text-label font-normal text-plate-haze">
          ({process.file})
        </span>
      </summary>
      <p className="m-0 mt-2 text-label text-plate-haze">
        {plural(process.cases.length, "case")} worked out from this process:{" "}
        {s.passed} passed, {s.failed} failed, {s.notRun} covered but not run
        yet, {s.gaps} without a scenario, {s.proposed} proposed. Sequence flows
        covered {cov.flowsCovered} of {cov.flowsTotal}; end events reached{" "}
        {cov.endsCovered} of {cov.endsTotal}.
      </p>
      <ul className="m-0 mt-2 list-none p-0">
        {process.cases.map((c) => {
          const Icon = CASE_ICON[c.status];
          return (
            <li
              key={c.id}
              className="flex items-start gap-2 border-t border-plate-rule py-1.5 first:border-t-0"
            >
              <Icon
                aria-hidden
                size={16}
                className={`mt-0.5 shrink-0 ${CASE_TONE[c.status]}`}
              />
              <span className="min-w-0 flex-1">
                {!c.title
                  .toLowerCase()
                  .startsWith(KIND_WORD[c.kind].toLowerCase()) && (
                  <span className="text-label text-plate-haze">
                    {KIND_WORD[c.kind]} ·{" "}
                  </span>
                )}
                <span className="text-plate-ink">{c.title}</span>
                {c.coveredBy.length > 0 && (
                  <span className="block text-label text-plate-haze">
                    Covered by {c.coveredBy.join(", ")}
                    {c.precision === "end-event"
                      ? " (matched by its end event only: confirm the branch)"
                      : ""}
                  </span>
                )}
              </span>
              <span
                className={`shrink-0 text-label font-semibold ${CASE_TONE[c.status]}`}
              >
                {CASE_WORD[c.status]}
              </span>
            </li>
          );
        })}
      </ul>
    </details>
  );
}

function Reports({
  slug,
  report,
}: {
  slug: string;
  report: VerificationReport;
}) {
  const [open, setOpen] = useState<string | null>(null);
  if (report.reports.length === 0) return null;
  return (
    <section aria-label="Written reports" className="mt-6">
      <h3 className="m-0 mb-2 text-section font-semibold text-plate-ink">
        Written reports
      </h3>
      <p className="m-0 mb-2 text-label text-plate-haze">
        Each run can leave a numbered report you can keep or send.
      </p>
      {report.reports.map((r) => (
        <div key={r.path} className="mb-2">
          <button
            type="button"
            aria-expanded={open === r.path}
            onClick={() => setOpen(open === r.path ? null : r.path)}
            className="text-label font-semibold text-plate-ink underline underline-offset-2"
          >
            {open === r.path ? "Hide" : "Show"} {r.label}
          </button>
          {open === r.path && (
            <div className="mt-2 rounded-[6px] border border-plate-rule p-3">
              <DocumentView slug={slug} path={r.path} />
            </div>
          )}
        </div>
      ))}
    </section>
  );
}

/** What testing a migration has: the static review, the dynamic cases of each converted BPMN, the tests that exist, and the written reports. */
export function VerificationView({
  slug,
  state,
}: {
  slug: string;
  state: VerificationState;
}) {
  const { report, error } = state;
  if (error && !report)
    return (
      <p role="alert" className="m-0 py-6 text-plate-ink">
        {error}
      </p>
    );
  if (!report) return <Skeleton />;
  if (!report.available || !report.static || !report.dynamic) {
    return (
      <div>
        <Empty title="The testing report appears here.">
          It lists the static review and the dynamic cases of each converted
          process once the verification has run. Ask the coding agent to run it,
          and every case, check and test is shown with its result.
        </Empty>
        <Reports slug={slug} report={report} />
      </div>
    );
  }
  const s = report.static.summary;
  const d = report.dynamic.summary;
  return (
    <div className="max-w-4xl">
      <p className="m-0 text-label text-plate-haze">
        Run {report.generatedAt ?? ""}. Counted from the files the migration
        wrote. A passing check shows which checks ran, not that the migration is
        correct.
      </p>

      <section aria-label="Static testing" className="mt-4">
        <h2 className="m-0 text-section font-semibold text-plate-ink">
          Static testing
        </h2>
        <p className="m-0 mt-1 text-label text-plate-haze">
          A review of the converted files without running anything: leftovers of
          Camunda 7, lint, expressions, workers, variable names, configuration
          and secret-like text.
        </p>
        <div className="mt-3 grid grid-cols-2 gap-3 @lg:grid-cols-4">
          <Chip label="Passed" value={s.pass} tone="text-buoy" />
          <Chip label="To review" value={s.warn} tone="text-plate-ink" />
          <Chip label="Failed" value={s.fail} tone="text-reef" />
          <Chip
            label="Not run yet"
            value={s["not-run"]}
            tone="text-plate-haze"
          />
        </div>
        <div className="mt-3">
          <StaticTable checks={report.static.checks} />
        </div>
      </section>

      <section aria-label="Dynamic testing" className="mt-8">
        <h2 className="m-0 text-section font-semibold text-plate-ink">
          Dynamic testing, for each converted process
        </h2>
        <p className="m-0 mt-1 text-label text-plate-haze">
          The cases come from each process itself: its paths through the
          gateways, its error, timer and message events, the rules of its
          decision tables and the contract of its workers. A different process
          has different cases.
        </p>
        <div className="mt-3 grid grid-cols-2 gap-3 @lg:grid-cols-5">
          <Chip label="Passed" value={d.passed} tone="text-buoy" />
          <Chip label="Failed" value={d.failed} tone="text-reef" />
          <Chip
            label="Covered, not run"
            value={d.notRun}
            tone="text-plate-ink"
          />
          <Chip
            label="Paths without a scenario"
            value={d.gaps}
            tone="text-reef"
          />
          <Chip label="Proposed" value={d.proposed} tone="text-plate-haze" />
        </div>
        <div className="mt-3 flex flex-col gap-3">
          {report.dynamic.processes.length === 0 ? (
            <p className="m-0 text-plate-haze">No converted process yet.</p>
          ) : (
            report.dynamic.processes.map((p) => (
              <ProcessCases key={p.processId} process={p} />
            ))
          )}
        </div>
      </section>

      <section aria-label="Tests that exist" className="mt-8">
        <h2 className="m-0 text-section font-semibold text-plate-ink">
          Tests that exist
        </h2>
        {report.testsCreated && report.testsCreated.length > 0 ? (
          <table className="mt-2 w-full text-label">
            <thead>
              <tr className="text-left text-plate-haze">
                <th className="py-1 font-normal">File</th>
                <th className="py-1 font-normal">Tests</th>
                <th className="py-1 font-normal">Kind</th>
              </tr>
            </thead>
            <tbody>
              {report.testsCreated.map((t) => (
                <tr key={t.file} className="border-t border-plate-rule">
                  <td className="py-1 text-plate-ink">{t.file}</td>
                  <td className="py-1 text-plate-ink">{t.tests}</td>
                  <td className="py-1 text-plate-haze">{t.kind}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className="m-0 mt-1 text-plate-haze">
            No test files in the migrated application yet.
          </p>
        )}
        {report.dynamic.scenarios.length > 0 && (
          <p className="m-0 mt-2 text-label text-plate-haze">
            {plural(report.dynamic.scenarios.length, "business scenario")}{" "}
            recorded:{" "}
            {report.dynamic.scenarios.map((x) => x.scenarioId).join(", ")}.
          </p>
        )}
      </section>

      <Reports slug={slug} report={report} />
      <p className="m-0 mt-6 text-label text-plate-haze">
        To write the missing tests, ask the coding agent:{" "}
        <q>{WRITE_TESTS_MESSAGE}</q> Generated tests prove consistency with the
        models and the recorded behavior, not business correctness.
      </p>
    </div>
  );
}
