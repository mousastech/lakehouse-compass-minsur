import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "packages"))

from compass_core.collectors.compute_governance import _spot_state, has_workers, photon_premium, policy_gaps  # noqa: E402
from compass_core.collectors.usage_rhythm import segment_users  # noqa: E402


def test_policy_gaps():
    full = '{"dbus_per_hour": {"type": "range", "maxValue": 10}, "autotermination_minutes": {"type": "fixed", "value": 30},' \
           ' "custom_tags.cost_center": {"type": "unlimited", "isOptional": false}}'
    assert policy_gaps(full) == []
    assert policy_gaps('{"spark_version": {}}') == ["dbus_per_hour", "autotermination_minutes", "custom_tags.*"]
    assert policy_gaps(None) == ["dbus_per_hour", "autotermination_minutes", "custom_tags.*"]
    assert policy_gaps("not json") == ["dbus_per_hour", "autotermination_minutes", "custom_tags.*"]


def test_spot_state_across_clouds():
    assert _spot_state({"aws_av": "SPOT_WITH_FALLBACK"}) == "spot"
    assert _spot_state({"aws_av": "ON_DEMAND"}) == "on_demand"
    assert _spot_state({"azure_av": "SPOT_WITH_FALLBACK_AZURE"}) == "spot"
    assert _spot_state({"azure_av": "ON_DEMAND_AZURE"}) == "on_demand"
    assert _spot_state({"gcp_preemptible": True}) == "spot"
    assert _spot_state({"gcp_preemptible": False}) == "on_demand"
    assert _spot_state({}) == "unknown"


def test_has_workers():
    assert has_workers({"worker_count": 2}) and has_workers({"max_workers": 8})
    assert not has_workers({"worker_count": 0, "max_workers": None})


def test_photon_premium_uses_cloud_multiplier():
    assert round(photon_premium(290.0, "AWS"), 2) == 190.0  # 290 - 290/2.9
    assert round(photon_premium(250.0, "AZURE"), 2) == 150.0
    assert round(photon_premium(250.0, ""), 2) == 150.0


def test_segment_users():
    sql = {"ana": {"n": 50, "p95": 900}, "bo": {"n": 5, "p95": 100}, "cy": {"n": 3, "p95": 50}}
    dbus = {"bo": 5.0, "cy": 200.0, "di": 300.0, "ed": 1.0}
    nb = {"bo": 10, "cy": 40, "di": 4, "ed": 2}
    seg = {s["user"]: s["segment"] for s in segment_users(sql, dbus, nb)}
    assert seg["ana"] == "SQL_ONLY"
    assert seg["bo"] == "LIGHT" and seg["ed"] == "LIGHT"
    assert seg["cy"] == "POWER"  # heavy + SQL + notebooks
    assert seg["di"] == "HEAVY"


def test_segment_threshold_floor():
    # All classic users tiny → nobody becomes HEAVY because of the absolute floor.
    seg = {s["user"]: s["segment"] for s in segment_users({}, {"a": 1.0, "b": 2.0}, {"a": 1, "b": 1})}
    assert set(seg.values()) == {"LIGHT"}
