"""Stable canonical models shared by analyzers, graphing and future LLM planning."""
from __future__ import annotations
from dataclasses import dataclass, field, asdict
from typing import Any, Dict, List, Optional

@dataclass
class NormalizedCondition:
    expression: str = ""
    condition_type: str = ""
    label: str = ""
    source: str = "evidence"
    confidence: float = 1.0
    def to_dict(self): return asdict(self)

@dataclass
class NormalizedNode:
    id: str
    raw_name: str
    display_name: str
    node_type: str = "step"
    source_type: str = ""
    source_id: str = ""
    metadata: Dict[str, Any] = field(default_factory=dict)
    confidence: float = 1.0
    def to_dict(self): return asdict(self)

@dataclass
class NormalizedEdge:
    source: str
    target: str
    edge_type: str = "transition"
    label: str = ""
    condition: Optional[NormalizedCondition] = None
    source_evidence: str = "explicit_evidence"
    confidence: float = 1.0
    metadata: Dict[str, Any] = field(default_factory=dict)
    def to_dict(self):
        d = asdict(self)
        d["condition"] = self.condition.to_dict() if self.condition else None
        return d

@dataclass
class NormalizedWorkflow:
    id: str
    raw_name: str
    display_name: str
    nodes: List[NormalizedNode] = field(default_factory=list)
    edges: List[NormalizedEdge] = field(default_factory=list)
    topology_source: str = "unknown"
    topology_status: str = "unknown"
    system_flow: bool = False
    visualizable: bool = False
    confidence: float = 1.0
    evidence: List[Dict[str, Any]] = field(default_factory=list)
    metadata: Dict[str, Any] = field(default_factory=dict)
    def to_dict(self):
        return {
            "id": self.id, "raw_name": self.raw_name, "display_name": self.display_name,
            "nodes": [n.to_dict() for n in self.nodes],
            "edges": [e.to_dict() for e in self.edges],
            "topology_source": self.topology_source,
            "topology_status": self.topology_status,
            "system_flow": self.system_flow,
            "visualizable": self.visualizable,
            "confidence": self.confidence,
            "evidence": self.evidence,
            "metadata": self.metadata,
        }
