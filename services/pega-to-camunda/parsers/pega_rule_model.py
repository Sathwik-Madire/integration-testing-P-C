"""Structured, section-aware token and object extraction for Pega PR7d records."""
from __future__ import annotations
from dataclasses import dataclass, asdict
import re

from parsers.flow_pages import decode_pages, flow_page_model

_UTF16_BE = re.compile(rb"(?:\x00[\x20-\x7e]){2,}")
_UTF16_LE = re.compile(rb"(?:[\x20-\x7e]\x00){2,}")
_ASCII = re.compile(rb"[\x20-\x7e]{3,}")
PROPERTY_RE = re.compile(r"^(?:p[xyz][A-Z][A-Za-z0-9]*|py[A-Z][A-Za-z0-9]*)$")
MARKER_PREFIXES = ("Embed-", "Data-MO-", "Rule-Obj-", "Rule-HTML-")

@dataclass(frozen=True)
class Token:
    text: str
    section: str
    start: int
    end: int
    index: int

def _decode_matches(data: bytes):
    """Decode printable strings while avoiding quadratic overlap checks.

    The previous implementation compared every candidate with every accepted
    span and every prior string. On large Pega rule archives this made record
    indexing effectively quadratic. Candidate spans are sorted by start, so
    only currently-overlapping spans can contain the candidate. Duplicate
    text positions are indexed separately and queried with binary search.
    """
    from bisect import bisect_left, bisect_right, insort

    candidates = []
    for rx, encoding in ((_UTF16_BE, "utf-16-be"), (_UTF16_LE, "utf-16-le"), (_ASCII, "ascii")):
        for match in rx.finditer(data):
            try:
                text = match.group().decode(encoding, errors="strict").strip()
            except UnicodeDecodeError:
                continue
            if text:
                candidates.append((match.start(), match.end(), text))

    candidates.sort(key=lambda item: (item[0], -(item[1] - item[0])))
    accepted = []
    # Active intervals are ordered by start; expired intervals are discarded
    # as candidate starts move forward. This keeps overlap checks local.
    active = []
    occupied = []
    starts_by_text: dict[str, list[int]] = {}

    for start, end, text in candidates:
        active = [span for span in active if span[1] >= start]
        if any(start >= left and end <= right for left, right in active):
            continue

        prior_starts = starts_by_text.get(text, [])
        distance = max(2, len(text) * 2)
        pos = bisect_left(prior_starts, start - distance)
        if pos < len(prior_starts) and prior_starts[pos] <= start + distance:
            continue

        accepted.append((start, end, text))
        active.append((start, end))
        insort(prior_starts, start)
        starts_by_text[text] = prior_starts

    return sorted(accepted)

def _canonical_marker(text: str) -> str | None:
    probe=text
    if probe.startswith("@Z:"):
        for prefix in MARKER_PREFIXES:
            pos=probe.find(prefix)
            if pos>=0: return probe[pos:].rstrip(":")
        return None
    for prefix in MARKER_PREFIXES:
        if probe.startswith(prefix): return probe.rstrip(":")
    return None

def _is_close_control(text: str) -> bool:
    # Pega's @Z:L* controls close a marker-owned object; @Z:G*N controls
    # introduce embedded objects. Treating both as starts caused block leakage.
    return text.startswith("@Z:L*")

def decode_tokens(sections: dict[str,bytes]) -> list[Token]:
    tokens=[]; index=0
    for section_name,data in sections.items():
        for start,end,text in _decode_matches(data):
            tokens.append(Token(text,section_name,start,end,index)); index+=1
    return tokens

def _is_property(text:str)->bool: return bool(PROPERTY_RE.fullmatch(text))

def marker_blocks(tokens:list[Token])->list[dict]:
    """Build object blocks without crossing PR7d section boundaries.

    A marker can be emitted as a plain token or embedded in an @Z:G*N control.
    Closing @Z:L* controls terminate the current object.  This keeps property
    ownership local even when multiple serialization variants coexist.
    """
    blocks=[]
    by_section={}
    for pos,t in enumerate(tokens): by_section.setdefault(t.section,[]).append(pos)
    for _,positions in by_section.items():
        starts=[]
        for pos in positions:
            t=tokens[pos]
            marker=_canonical_marker(t.text)
            if marker and not _is_close_control(t.text): starts.append((pos,marker))
        for n,(start,marker) in enumerate(starts):
            next_start=starts[n+1][0] if n+1<len(starts) else positions[-1]+1
            end=next_start
            for j in range(start+1,next_start):
                if _is_close_control(tokens[j].text) and marker in tokens[j].text:
                    end=j; break
            props={}; i=start+1
            while i<end:
                name=tokens[i].text
                if not _is_property(name): i+=1; continue
                values=[]; j=i+1
                while j<end:
                    raw=tokens[j].text
                    if _is_property(raw) or (_canonical_marker(raw) and not _is_close_control(raw)): break
                    if not raw.startswith("@Z:"): values.append(raw)
                    j+=1
                props.setdefault(name,[]).extend(values); i=j
            blocks.append({"marker":marker,"raw_marker":tokens[start].text,"section":tokens[start].section,
                           "start_token":tokens[start].index,"end_token":tokens[end-1].index if end>start else tokens[start].index,
                           "properties":props})
    return blocks

def build_rule_model(sections:dict[str,bytes])->dict:
    tokens=decode_tokens(sections); blocks=marker_blocks(tokens)
    model={"tokens":[asdict(t) for t in tokens],"blocks":blocks,"strings":[t.text for t in tokens],
           "sections":{name:sum(1 for t in tokens if t.section==name) for name in sections}}
    # Shapes and connectors read from the record's page structure (see flow_pages).
    # Present only when the structure table validated; callers fall back otherwise.
    try:
        page_model=flow_page_model(decode_pages(sections))
    except Exception:
        page_model=None
    if page_model and (page_model["shapes"] or page_model["connectors"]):
        model["page_model"]=page_model
    return model
