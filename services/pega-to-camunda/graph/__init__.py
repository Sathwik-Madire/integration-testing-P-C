"""
Dynamic workflow graph package.

This package converts analyzer-produced workflow structures
into normalized graph representations.

No workflow names, node names, or edge relationships are
hardcoded here.
"""

from .pipeline import build_graphs


__all__ = [
    "build_graphs",
]