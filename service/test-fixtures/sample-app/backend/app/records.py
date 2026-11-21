"""records – a generic two-route resource for the plugin's contract and live checks (1.3).

On purpose, the two sides of this sample do not join up, the way two separately reviewed changes can drift apart:

- PATCH /api/records/{id} is the plain old update: it saves the value, writes NO history, and silently ignores a save
  of the same value (even with a new reason).
- POST /api/records/{id}/correct is the action route where the new logic lives: it needs a reason, writes a history
  row every time and answers with the record and the new history entry.
- The web page (frontend/public/records.js) still calls PATCH, so its saves never reach the new logic, and it reads
  who made the last change – a field no route here produces.

Kept in memory (no migration) so the live check can read it back through GET /api/records/{id}/history.
"""
import threading
from datetime import datetime, timezone
from decimal import Decimal

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

router = APIRouter(prefix="/records")

_lock = threading.Lock()
RECORDS: dict[int, dict] = {
    1: {"id": 1, "name": "Opening balance", "value": "120.50", "reason": "", "updated_at": ""},
    2: {"id": 2, "name": "Monthly fee", "value": "9.99", "reason": "", "updated_at": ""},
}
HISTORY: dict[int, list[dict]] = {1: [], 2: []}


class Record(BaseModel):
    id: int
    name: str
    value: str
    reason: str
    updated_at: str


class HistoryEntry(BaseModel):
    at: str
    old_value: str
    new_value: str
    reason: str


class Patch(BaseModel):
    value: str
    reason: str = ""


class Correction(BaseModel):
    value: str
    reason: str


class Corrected(BaseModel):
    record: Record
    entry: HistoryEntry


def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def get_or_404(record_id: int) -> dict:
    record = RECORDS.get(record_id)
    if not record:
        raise HTTPException(status_code=404, detail="record not found")
    return record


def patch_record(record_id: int, value: str, reason: str = "") -> dict:
    """The old update: same value → nothing happens (no error, no history); otherwise the value is replaced."""
    with _lock:
        record = get_or_404(record_id)
        if record["value"] == value:
            return record
        record.update(value=value, reason=reason, updated_at=now())
        return record


def correct_record(record_id: int, value: str, reason: str) -> tuple[dict, dict]:
    """The new logic: a reason is required, the value must be a decimal amount, and every correction is in the history."""
    if not reason.strip():
        raise HTTPException(status_code=422, detail="a reason is required")
    try:
        amount = Decimal(value)
    except Exception:
        raise HTTPException(status_code=422, detail="value must be a decimal amount")
    with _lock:
        record = get_or_404(record_id)
        entry = {"at": now(), "old_value": record["value"], "new_value": str(amount), "reason": reason.strip()}
        HISTORY.setdefault(record_id, []).append(entry)
        record.update(value=str(amount), reason=reason.strip(), updated_at=entry["at"])
        return record, entry


@router.get("", response_model=list[Record])
def list_records() -> list[dict]:
    return list(RECORDS.values())


@router.get("/{record_id}", response_model=Record)
def read_record(record_id: int) -> dict:
    return get_or_404(record_id)


@router.patch("/{record_id}", response_model=Record)
def update_record(record_id: int, body: Patch) -> dict:
    return patch_record(record_id, body.value, body.reason)


@router.post("/{record_id}/correct", response_model=Corrected)
def correct(record_id: int, body: Correction) -> dict:
    record, entry = correct_record(record_id, body.value, body.reason)
    return {"record": record, "entry": entry}


@router.get("/{record_id}/history", response_model=list[HistoryEntry])
def history(record_id: int) -> list[dict]:
    get_or_404(record_id)
    return HISTORY.get(record_id, [])
