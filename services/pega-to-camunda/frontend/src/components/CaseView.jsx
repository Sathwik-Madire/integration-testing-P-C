import { api } from "../api.js";
import { useLoad } from "../hooks.js";
import { allStages, slaTimes } from "../lib/design.js";
import { go } from "../router.js";
import { Disclosure, ErrorNote, Facts, Loading, Scroll, useMore } from "./common.jsx";
import StageView, { Process } from "./StageView.jsx";

/** The life cycle as Pega draws it: the primary stages as a chevron, alternate stages beside it. */
function Chevron({ stages, selected, onSelect }) {
  const rows = [["primary", "Stages"], ["alternate", "Alternate stages"]];
  return rows.map(([kind, label]) => {
    const own = stages.map((stage, position) => ({ stage, position })).filter(({ stage }) => stage.kind === kind);
    if (!own.length) return null;
    return (
      <nav key={kind} aria-label={label} className="chevron-row">
        <span className="chevron-title">{label}</span>
        <ol className={`chevron ${kind}`}>
          {own.map(({ stage, position }) => (
            <li key={position}>
              <button type="button" aria-current={position === selected ? "step" : undefined}
                className={kind === "primary" && position < selected && stages[selected].kind === "primary" ? "before" : undefined}
                onClick={() => onSelect(position)}>
                {stage.name || "Unnamed"}
              </button>
            </li>
          ))}
        </ol>
      </nav>
    );
  });
}

function ServiceLevels({ levels }) {
  const caseLevel = levels?.case;
  const [rules, more] = useMore(levels?.rules_in_export ?? []);
  const [used, moreUsed] = useMore(levels?.used ?? []);
  if (!caseLevel) return <p className="placeholder">No service level information was read.</p>;
  const applies = caseLevel.applies === true ? "Yes" : caseLevel.applies === false ? "No" : "Unknown";
  return (
    <>
      <Facts items={[
        ["Case service level applies", applies],
        ["Why", caseLevel.why],
        ["Rule", caseLevel.rule?.name],
        ["Times", slaTimes(caseLevel.rule)],
      ]} />
      {used.length > 0 && (
        <>
          <h4>In use</h4>
          <ul>
            {used.map((u, i) => <li key={i}>{u.level}, {u.where}: {[u.name || u.setting, slaTimes(u)].filter(Boolean).join(", ")}</li>)}
          </ul>
          {moreUsed}
        </>
      )}
      {rules.length > 0 && (
        <>
          <h4>Service level rules in the export</h4>
          <Scroll label="Service level rules">
            <table>
              <thead><tr><th scope="col">Rule</th><th scope="col">Class</th><th scope="col">Times</th><th scope="col">Used</th></tr></thead>
              <tbody>
                {rules.map((r, i) => (
                  <tr key={i}><th scope="row">{r.name}</th><td>{r.class}</td><td>{slaTimes(r)}</td><td>{r.used ? "Yes" : "No"}</td></tr>
                ))}
              </tbody>
            </table>
          </Scroll>
          {more}
        </>
      )}
      {levels.note && <p className="hint">{levels.note}</p>}
    </>
  );
}

function Statuses({ statuses }) {
  const [shown, more] = useMore(statuses ?? []);
  if (!shown.length) return <p className="placeholder">The export holds no status values for this case type.</p>;
  return (
    <>
      <ul className="tags">{shown.map((s, i) => <li key={i} title={s.class ?? undefined}>{s.label || s.value}</li>)}</ul>
      {more}
    </>
  );
}

export default function CaseView({ slug, index, position }) {
  const { data, error, reload } = useLoad((signal) => api.caseType(slug, index, signal), `${slug}:${index}`);
  if (error) return <ErrorNote error={error} retry={reload} />;
  if (!data) return <Loading what="Loading the case type" />;
  const caseType = data.case;
  const stages = allStages(caseType);
  const selected = Number.isInteger(position) && position >= 0 && position < stages.length ? position : 0;
  const select = (next) => go("projects", slug, "design", index, next);
  const selectById = (id) => {
    const found = stages.findIndex((s) => s.id === id);
    if (found >= 0) select(found);
  };
  const outside = caseType.processes_outside_stages ?? [];
  return (
    <article aria-labelledby="case-title">
      <h2 id="case-title">{caseType.case_type}</h2>
      <p className="hint">{caseType.class}</p>
      {caseType.description && <p>{caseType.description}</p>}

      {stages.length ? (
        <>
          <Chevron stages={stages} selected={selected} onSelect={select} />
          <StageView key={selected} stage={stages[selected]} levels={caseType.service_levels} onStage={selectById} />
        </>
      ) : <p className="empty">This case type has no stages in the export.</p>}

      <Disclosure className="panel" summary={`Statuses (${caseType.statuses?.length ?? 0})`}>
        {() => <Statuses statuses={caseType.statuses} />}
      </Disclosure>
      <Disclosure className="panel" summary="Service levels">{() => <ServiceLevels levels={caseType.service_levels} />}</Disclosure>
      {caseType.case_wide_actions?.length > 0 && (
        <Disclosure className="panel" summary={`Actions available in every stage (${caseType.case_wide_actions.length})`}>
          {() => (
            <ul>
              {caseType.case_wide_actions.map((a, i) => <li key={i}>{a.label || a.name}{a.when ? `, when ${a.when}` : ""}</li>)}
            </ul>
          )}
        </Disclosure>
      )}
      {outside.length > 0 && (
        <Disclosure className="panel" summary={`Processes outside the stages (${outside.length})`}>
          {() => outside.map((p, i) => <Process key={i} process={p} onStage={selectById} />)}
        </Disclosure>
      )}
    </article>
  );
}
