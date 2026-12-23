"""Workspace environment labelling (multi-workspace scans).

Infers an environment label (prod / staging / dev / ...) from a workspace name.
Non-prod markers are checked BEFORE prod, otherwise names like
"acme-bi-noprod-ws" or "ACME-NoProd" would be labelled "prod" (the old
substring check matched "prod" inside "noprod")."""

from __future__ import annotations

import re

# Ordered: the first matching rule wins. Patterns are matched against the
# lower-cased name with "_" / "." / " " normalised to "-".
_RULES: list[tuple[str, str]] = [
    ("non-prod", r"no-?prod|non-?prod"),
    ("staging", r"pre-?prod|pre-?prd|staging|(?<![a-z])(stg|hml|hom|homolog|homologacion|homologacao|qa|uat)(?![a-z])"),
    ("dev", r"(?<![a-z])(dev|develop|development|desa|desarrollo)(?![a-z])"),
    ("test", r"(?<![a-z])(test|tst)(?![a-z])"),
    ("sandbox", r"sandbox|(?<![a-z])sbx(?![a-z])"),
    ("demo", r"(?<![a-z])demo(?![a-z])"),
    ("prod", r"(?<![a-z])(prod|prd|production|produccion|producao)(?![a-z])"),
]


def label_env(name: str | None) -> str:
    n = re.sub(r"[_.\s]+", "-", (name or "").lower())
    for label, pattern in _RULES:
        if re.search(pattern, n):
            return label
    return "unknown"
