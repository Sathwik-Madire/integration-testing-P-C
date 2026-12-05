// Words for the parts of a case design. Plain functions (no React), so they can be tested with `node --test`.
import { formatDuration } from "./format.js";

export function routingText(routing) {
  if (!routing) return "";
  const text = {
    work_queue: `Work queue ${routing.work_queue}`,
    case_creator: "The person who created the case",
    current_user: "The current user",
    property: `The user named in .${routing.property}`,
    user: `User ${routing.user}`,
    custom_router: `Custom router ${routing.router}`,
  }[routing.type];
  return text ?? "Not stated";
}

export function conditionText(condition) {
  if (!condition) return "";
  const stated = condition.readable || condition.expression || condition.when_rule;
  const rule = condition.when_rule && stated !== condition.when_rule ? ` (rule ${condition.when_rule})` : "";
  return stated ? `${condition.type ? `${condition.type}: ` : ""}${stated}${rule}` : String(condition.type ?? "");
}

/** The times of a service level: "goal 1 hour, deadline 2 hours". */
export function slaTimes(sla) {
  return [["goal", sla?.goal], ["deadline", sla?.deadline], ["passed deadline", sla?.passedDeadline]]
    .filter(([, value]) => value)
    .map(([name, value]) => `${name} ${formatDuration(value)}`)
    .join(", ");
}

/** Every stage of a case type, primary ones first; a stage is addressed by its place in this list. */
export function allStages(caseType) {
  return [...(caseType.stages ?? []), ...(caseType.alternate_stages ?? [])];
}

export function words(value) {
  return String(value ?? "").replaceAll("_", " ");
}
