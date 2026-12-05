"""The one rule for Camunda ids made from Pega names (groups, roles, work queues, portals, route paths).

    'Maker@hsbc' -> 'maker-hsbc'        'HSBCPaym:Users' -> 'hsbcpaym-users'

Two packages write identity: ``integration_migration`` (access groups, access roles and their authorizations) and ``ui_migration``
(work-basket candidate groups, portal roles, the IdP claims the React app expects). Both build every id with ``slug`` so an access
group has the same id in both outputs and the two can be applied to one Camunda without duplicates.

Owners
    * groups, roles and authorizations of access groups/roles  -> integration_migration (``conversions/integrations``)
    * work-basket groups (task queues) and portal/IdP claims   -> ui_migration (``conversions/ui``)
    * an id that both write (an access group) must be identical; tests/test_p2c_identity.py proves it on the real exports.
"""
from __future__ import annotations

import re


def slug(name: str | None, sep: str = "-") -> str:
    s = re.sub(r"[^A-Za-z0-9]+", sep, (name or "").strip()).strip(sep).lower()
    return s or "unnamed"
