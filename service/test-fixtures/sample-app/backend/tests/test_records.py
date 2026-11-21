"""The two routes of the records sample behave differently on purpose (see app/records.py)."""
import pytest
from fastapi import HTTPException

from app import records


def test_correct_writes_history_every_time():
    before = len(records.HISTORY[1])
    record, entry = records.correct_record(1, "121.00", "bank statement")
    assert record["value"] == "121.00"
    assert entry["old_value"] != entry["new_value"]
    assert len(records.HISTORY[1]) == before + 1


def test_correct_needs_a_reason():
    with pytest.raises(HTTPException):
        records.correct_record(1, "1.00", "  ")


def test_patch_writes_no_history_and_drops_a_same_value_save():
    before = len(records.HISTORY[2])
    value = records.RECORDS[2]["value"]
    same = records.patch_record(2, value, "a new reason")
    assert same["reason"] != "a new reason"            # silently ignored
    records.patch_record(2, "10.49", "price change")
    assert len(records.HISTORY[2]) == before          # the plain update never writes history
