// Records: the list, and an Edit button per row. On purpose (see backend app/records.py) the save calls the plain
// PATCH route – the new logic (reason required, history written) is only on the backend's action route – and the
// row shows `updated_by`, which no backend route produces.
const state = document.getElementById("state");
const rows = document.getElementById("rows");

function cell(text) {
  const td = document.createElement("td");
  td.textContent = text ?? "";
  return td;
}

async function save(record, value, reason) {
  const r = await fetch(`/api/records/${record.id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ value, reason }),
  });
  if (!r.ok) { state.textContent = `Could not save (HTTP ${r.status}).`; return; }
  state.textContent = "Saved.";
  await load();
}

async function load() {
  const r = await fetch("/api/records", { headers: { Accept: "application/json" } });
  if (!r.ok) { state.textContent = `Something went wrong (HTTP ${r.status}).`; return; }
  const list = await r.json();
  rows.replaceChildren();
  for (const rec of list) {
    const tr = document.createElement("tr");
    const edit = document.createElement("button");
    edit.textContent = "Edit";
    edit.addEventListener("click", () => {
      const value = prompt("New value", rec.value);
      if (value === null) return;
      const reason = prompt("Reason") ?? "";
      save(rec, value, reason);
    });
    const action = document.createElement("td");
    action.append(edit);
    tr.append(cell(rec.name), cell(rec.value), cell(rec.reason), cell(rec.updated_at), cell(rec.updated_by), action);
    rows.append(tr);
  }
  if (state.textContent === "Loading…") state.textContent = `${list.length} record(s)`;
}

load().catch((e) => { state.textContent = `Something went wrong (${e.message}).`; });
