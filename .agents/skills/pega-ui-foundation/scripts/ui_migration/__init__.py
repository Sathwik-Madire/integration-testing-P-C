"""Pega UI migration: questionnaires -> SurveyJS, correspondence -> React e-mail, reports -> React charts, portals -> React.

Backend only. The input is the pipeline's decoded rule XML (``<output>/xml``); see ``ui_migration.run``.
"""
from .runner import EXIT_ERROR, EXIT_MEANING, EXIT_NOTHING, EXIT_OK, EXIT_REVIEW, FEATURES, run

__all__ = ["run", "FEATURES", "EXIT_OK", "EXIT_ERROR", "EXIT_REVIEW", "EXIT_NOTHING", "EXIT_MEANING"]
