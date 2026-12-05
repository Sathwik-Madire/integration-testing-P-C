"""Evidence-first human-readable identifier normalization."""
from __future__ import annotations
import re
from dataclasses import dataclass
from typing import Any, Mapping, Optional

@dataclass
class NameResult:
    raw_name: str
    display_name: str
    source: str
    confidence: float

class NameNormalizer:
    _ACRONYMS = {"API","UI","URL","ID","XML","JSON","HTTP","HTTPS","MD","OD","ODMD","PY"}

    def normalize(self, raw_name: Any, evidence: Optional[Mapping[str, Any]] = None) -> NameResult:
        raw = str(raw_name or "").strip()
        evidence = evidence or {}
        explicit = self._explicit_label(evidence)
        if explicit:
            return NameResult(raw, self._title(explicit), "explicit_evidence", 1.0)

        candidate = self._tokenize(raw)
        if candidate != raw and candidate:
            return NameResult(raw, self._title(candidate), "deterministic", 0.90)

        # For opaque all-uppercase identifiers with no structural boundary,
        # do not invent a semantic split. A future pre-flight LLM gate may do so.
        return NameResult(raw, raw, "raw_identifier", 0.40)

    def _explicit_label(self, evidence: Mapping[str, Any]) -> str:
        keys = ("display_name","shape_display_name","pyLabel","label","pyCaption",
                "caption","business_logic","description")
        for key in keys:
            value = evidence.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip()
        metadata = evidence.get("metadata")
        if isinstance(metadata, Mapping):
            for key in keys:
                value = metadata.get(key)
                if isinstance(value, str) and value.strip():
                    return value.strip()
        return ""

    def _tokenize(self, value: str) -> str:
        if not value:
            return ""
        s = value.replace("_", " ").replace("-", " ").replace(".", " ")
        s = re.sub(r"([a-z0-9])([A-Z])", r"\1 \2", s)
        s = re.sub(r"([A-Z]+)([A-Z][a-z])", r"\1 \2", s)
        # A letter/digit boundary is a structural word break in every
        # naming convention this normalizer supports (e.g. "Assignment2",
        # "Utility23"), independent of any specific project's vocabulary.
        s = re.sub(r"([A-Za-z])(\d)", r"\1 \2", s)
        s = re.sub(r"(\d)([A-Za-z])", r"\1 \2", s)
        s = re.sub(r"\s+", " ", s).strip()
        # No speculative dictionary splitting of concatenated rule identifiers.
        if value.isupper() and " " not in s:
            return value
        return s

    def _title(self, value: str) -> str:
        out = []
        for word in value.split():
            out.append(word.upper() if word.upper() in self._ACRONYMS
                       else word[:1].upper() + word[1:].lower())
        return " ".join(out)
