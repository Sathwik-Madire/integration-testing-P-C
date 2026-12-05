/** The shape of `graph_results.json` written by the Pega to Camunda service (only the fields Studio shows). */
/** Deadline facts a step may carry, exactly as the graph states them; nothing is shown for a step without them. */
export interface PegaSla { goal?: unknown; deadline?: unknown; passedDeadline?: unknown; urgency?: unknown; source?: unknown; confidence?: unknown; evidence?: unknown }
export interface PegaNode { id: string; name?: string; display_name?: string; type: string; confidence?: number; status?: string; verified?: boolean; evidence_type?: string; sla?: PegaSla }
export interface PegaEdge { id?: string; from: string; to: string; condition?: unknown; relationship?: string; confidence?: number }
export interface PegaWorkflow { id: string; flow_name: string; display_name?: string; class_name?: string; ruleset?: string; is_system_flow?: boolean; nodes: PegaNode[]; edges: PegaEdge[] }
export interface PegaGraph { workflow_count?: number; rule_count?: number; total_nodes?: number; total_edges?: number; workflows: PegaWorkflow[] }

export interface PegaStatus { state: 'idle' | 'queued' | 'running' | 'done' | 'failed' | 'cancelled'; stage?: string; message?: string; hasGraph: boolean; log: { stage: string; message: string }[] }

export const workflowLabel = (w: PegaWorkflow): string => w.display_name || w.flow_name || w.id;
