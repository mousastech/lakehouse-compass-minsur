import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "packages"))

import pytest  # noqa: E402

from compass_core.workspace_env import label_env  # noqa: E402


@pytest.mark.parametrize("name,expected", [
    ("acme-bia-noprod-ws", "non-prod"),
    ("ACME-NoProd", "non-prod"),
    ("acme_non_prod", "non-prod"),
    ("acme-xyz-noprod-test", "non-prod"),
    ("acme-bia-prod-ws", "prod"),
    ("acme-prd", "prod"),
    ("acme production", "prod"),
    ("acme-preprod", "staging"),
    ("acme-hom", "staging"),
    ("acme-qa-ws", "staging"),
    ("acme-uat", "staging"),
    ("acme-staging", "staging"),
    ("acme-dev", "dev"),
    ("acme-desarrollo", "dev"),
    ("acme-test", "test"),
    ("acme-sandbox", "sandbox"),
    ("fevm-demo", "demo"),
    ("products-analytics", "unknown"),  # "prod" inside a word is not an env marker
    ("development-hub", "dev"),
    ("", "unknown"),
    (None, "unknown"),
])
def test_label_env(name, expected):
    assert label_env(name) == expected
