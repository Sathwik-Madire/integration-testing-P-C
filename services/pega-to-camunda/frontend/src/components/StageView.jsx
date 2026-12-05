import { conditionText, routingText, slaTimes, words } from "../lib/design.js";
import { asText, formatDuration } from "../lib/format.js";
import ActivitySteps from "./ActivitySteps.jsx";
import { Disclosure, Facts, useMore } from "./common.jsx";
import ScreenView from "./ScreenView.jsx";

function outcome(result) {
  if (!result) return "";
  return [result.action, result.status, result.metadata].filter(Boolean).map(asText).join(", ");
}

function Jump({ jump, onStage }) {
  if (jump.kind === "previous") return "The previously visited stage";
  if (jump.kind === "next") return "The next stage";
  if (jump.status !== "resolved") return `${asText(jump.target)} (${words(jump.status)})`;
  return <button type="button" className="link" onClick={() => onStage(jump.stage_id)}>Stage {jump.stage}</button>;
}

function Approval({ approval, onStage }) {
  const rejected = approval.on_reject?.stage;
  return (
    <section className="block">
      <h5>Approval</h5>
      <Facts items={[
        ["Type", asText(approval.approval_type)],
        ["Approver", [approval.approver_type, approval.approver].filter(Boolean).join(" ")],
        ["On approve", outcome(approval.on_approve)],
        ["On reject", outcome(approval.on_reject)],
        ["Rejected cases go to", rejected && (
          <>
            <button type="button" className="link" onClick={() => onStage(rejected.stage_id)}>Stage {rejected.stage}</button>
            {rejected.how && <span className="hint">{rejected.how}</span>}
          </>
        )],
      ]} />
      {approval.screen
        ? <ScreenView screen={approval.screen} actions={[{ label: "Reject", secondary: true }, { label: "Approve" }]} />
        : <p className="placeholder">The step names no approval screen.</p>}
    </section>
  );
}

function StepBody({ step, onStage }) {
  const sla = step.sla;
  const runs = step.runs;
  return (
    <>
      <Facts items={[
        ["Assigned to", routingText(step.assigned_to)],
        ["Routing note", step.assigned_to?.note],
        ["Jumps to", step.jump && <Jump jump={step.jump} onStage={onStage} />],
        ["Runs", runs && `${runs.name} (${runs.platform_rule ? "Pega platform rule" : words(runs.status) || "rule"})`],
        ["Service level", sla && [sla.serviceLevelRule, sla.type, words(sla.status)].filter(Boolean).map(asText).join(", ")],
        ["Service level times", sla && slaTimes(sla)],
        ["Service level note", sla?.note],
        ["Not reachable", step.reachable_from_start === false && "No path from the start of the flow reaches this step."],
      ]} />
      {step.approval && <Approval approval={step.approval} onStage={onStage} />}
      {step.actions?.map((action, i) => (
        <section key={i} className="block">
          <h5>Action: {action.label || action.name}</h5>
          {action.status !== "resolved"
            ? <p className="placeholder">The action {action.name} is {words(action.status)}. {action.note}</p>
            : <ScreenView screen={action.screen}
                actions={[{ label: "Cancel", secondary: true }, { label: `Submit ${action.label || action.name}` }]} />}
        </section>
      ))}
      {runs?.logic && (
        <Disclosure className="block" summary={`Logic of ${runs.name}`}>{() => <ActivitySteps steps={runs.logic} />}</Disclosure>
      )}
      {step.next?.length > 0 && (
        <section className="block">
          <h5>Then</h5>
          <ul>
            {step.next.map((next, i) => (
              <li key={i}>
                {asText(next.to_label || next.to)}
                {next.condition && ` when ${[next.condition.type, next.condition.label || next.condition.when].filter(Boolean).join(" ")}`}
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}

const hasScreen = (step) => Boolean(step.approval?.screen || step.actions?.some((a) => a.status === "resolved" && a.screen));

export function Process({ process, optional, openStep, onStage }) {
  const steps = (process.steps ?? []).filter((s) => s.type !== "start" && s.type !== "end");
  const [shown, more] = useMore(steps, 50);
  const rule = process.flow_rule;
  return (
    <section className="process">
      <h4>{process.label || process.flow || "Unnamed process"}{optional && <span className="badge">Optional</span>}</h4>
      <Facts items={[
        ["Flow", process.flow],
        ["Starts", process.start],
        ["Condition", conditionText(process.condition)],
        ["Flow rule", rule?.status !== "resolved" && words(rule?.status)],
        ["Flow service level", process.flow_sla && asText(process.flow_sla)],
        ["Linked", process.linked_by],
        ["Note", process.note],
      ]} />
      {!steps.length && <p className="placeholder">No steps were read for this process.</p>}
      <ol className="steps">
        {shown.map((step, i) => (
          <li key={step.id ?? i}>
            <Disclosure className="step" initiallyOpen={step === openStep}
              summary={(
                <>
                  <span className="step-name">{step.label || step.id}</span>
                  <span className={`badge type-${step.type}`}>{step.approval ? "approval" : step.jump ? "stage jump" : step.type}</span>
                  {step.assigned_to && <span className="hint">{routingText(step.assigned_to)}</span>}
                  {hasScreen(step) && <span className="hint">has a screen</span>}
                </>
              )}>
              {() => <StepBody step={step} onStage={onStage} />}
            </Disclosure>
          </li>
        ))}
      </ol>
      {more}
    </section>
  );
}

export default function StageView({ stage, levels, onStage }) {
  const processes = [
    ...(stage.processes ?? []).map((p) => [p, false]),
    ...(stage.optional_processes ?? []).map((p) => [p, true]),
  ];
  const openStep = processes.flatMap(([p]) => p.steps ?? []).find(hasScreen);
  const level = levels?.stages?.find((s) => s.stage === stage.name);
  const inUse = (levels?.used ?? []).filter((u) => u.where === stage.name || String(u.where).startsWith(`${stage.name} / `));
  return (
    <section className="stage" aria-labelledby="stage-title">
      <h3 id="stage-title">{stage.name || "Unnamed stage"}<span className="badge">{stage.kind} stage</span></h3>
      <Facts items={[
        ["Entry status", stage.entry_status],
        ["Resolution status", stage.resolution_status],
        ["Moves on", stage.transition],
        ["Creates the case", stage.is_creation_stage && "Yes"],
        ["Resolves the case", stage.is_terminal && "Yes"],
        ["Skipped or allowed", conditionText(stage.skip)],
        ["Service level setting", stage.sla_setting],
        ["Named service levels", level?.named?.map((n) => `${n.name ?? n.property} ${slaTimes(n)}`).join("; ")],
        ["Local actions", stage.local_actions?.map((a) => a.label || a.name).join(", ")],
        ["Required attachments", stage.required_attachments?.map((a) => Object.values(a).join(" ")).join("; ")],
        ["Child cases", stage.child_cases
          && Object.entries(stage.child_cases).map(([name, value]) => `${words(name)}: ${asText(value)}`).join(", ")],
      ]} />
      {inUse.length > 0 && (
        <>
          <h4>Service levels in use in this stage</h4>
          <ul>
            {inUse.map((u, i) => (
              <li key={i}>
                {u.level}, {u.where}: {[u.name || u.setting, u.goal && `goal ${formatDuration(u.goal)}`,
                  u.deadline && `deadline ${formatDuration(u.deadline)}`].filter(Boolean).join(", ")}
              </li>
            ))}
          </ul>
        </>
      )}
      {!processes.length && <p className="empty">This stage has no process.</p>}
      {processes.map(([process, optional], i) => (
        <Process key={i} process={process} optional={optional} openStep={openStep} onStage={onStage} />
      ))}
    </section>
  );
}
