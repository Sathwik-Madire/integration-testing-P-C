"""Normalize parser/analyzer evidence into a project-independent model."""
from __future__ import annotations
from collections.abc import Mapping
from typing import Any
from .models import NormalizedCondition, NormalizedEdge, NormalizedNode, NormalizedWorkflow
from .name_normalizer import NameNormalizer

class WorkflowNormalizer:
    def __init__(self, name_normalizer=None):
        self.names = name_normalizer or NameNormalizer()

    def normalize(self, workflow: Mapping[str, Any]) -> NormalizedWorkflow:
        raw = str(workflow.get("raw_name") or workflow.get("flow_name") or
                  workflow.get("name") or workflow.get("id") or "")
        nr = self.names.normalize(raw, workflow)
        nodes = self._nodes(workflow)
        edges = self._edges(workflow, nodes)
        status = workflow.get("topology_status", "unknown")
        if isinstance(status, Mapping):
            status = status.get("status", "unknown")
        source = workflow.get("topology_source") or workflow.get("topology") or "unknown"
        if isinstance(source, Mapping):
            source = source.get("source") or source.get("topology") or "unknown"
        system = bool(workflow.get("system_flow"))
        return NormalizedWorkflow(
            id=str(workflow.get("id") or raw), raw_name=raw, display_name=nr.display_name,
            nodes=nodes, edges=edges, topology_source=str(source),
            topology_status=str(status), system_flow=system, visualizable=bool(nodes),
            confidence=self._confidence(nodes, edges),
            evidence=[dict(x) for x in (workflow.get("evidence") or []) if isinstance(x, Mapping)],
            metadata=dict(workflow.get("metadata") or {}),
        )

    def _nodes(self, workflow):
        out = []
        for i, raw in enumerate(workflow.get("nodes") or []):
            if not isinstance(raw, Mapping): continue
            name = str(raw.get("raw_name") or raw.get("name") or raw.get("label") or raw.get("id") or f"node-{i+1}")
            nr = self.names.normalize(name, raw)
            out.append(NormalizedNode(
                id=str(raw.get("id") or name), raw_name=name, display_name=nr.display_name,
                node_type=str(raw.get("node_type") or raw.get("type") or raw.get("shape") or "step"),
                source_type=str(raw.get("source_type") or raw.get("object_type") or ""),
                source_id=str(raw.get("source_id") or raw.get("record_id") or ""),
                metadata=dict(raw.get("metadata") or {}),
                confidence=float(raw.get("confidence", nr.confidence)),
            ))
        return out

    def _edges(self, workflow, nodes):
        ids = {n.id for n in nodes}
        names = {n.raw_name: n.id for n in nodes}
        out = []
        for raw in workflow.get("edges") or []:
            if not isinstance(raw, Mapping): continue
            src = names.get(str(raw.get("source") or raw.get("from") or ""), str(raw.get("source") or raw.get("from") or ""))
            dst = names.get(str(raw.get("target") or raw.get("to") or ""), str(raw.get("target") or raw.get("to") or ""))
            if src not in ids or dst not in ids: continue
            c = raw.get("condition")
            cond = None
            if isinstance(c, Mapping):
                cond = NormalizedCondition(
                    expression=str(c.get("expression") or ""),
                    condition_type=str(c.get("condition_type") or ""),
                    label=str(c.get("label") or ""),
                    source=str(c.get("source") or "evidence"),
                    confidence=float(c.get("confidence", 1.0)),
                )
            elif isinstance(c, str) and c.strip():
                cond = NormalizedCondition(expression=c.strip())
            out.append(NormalizedEdge(
                source=src, target=dst,
                edge_type=str(raw.get("edge_type") or raw.get("type") or "transition"),
                label=str(raw.get("label") or ""),
                condition=cond,
                source_evidence=str(raw.get("source_evidence") or raw.get("evidence") or "explicit_evidence"),
                confidence=float(raw.get("confidence", 1.0)),
                metadata=dict(raw.get("metadata") or {}),
            ))
        return out

    @staticmethod
    def _confidence(nodes, edges):
        if not nodes: return 0.0
        values = [n.confidence for n in nodes] + [e.confidence for e in edges]
        return round(min(values), 3)
