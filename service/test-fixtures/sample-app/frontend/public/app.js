// The signed-in user's notes (the session cookie goes with the request; the app's server adds the bearer token).
(async () => {
  const state = document.getElementById("state");
  const list = document.getElementById("notes");
  try {
    const r = await fetch("/api/notes", { headers: { Accept: "application/json" } });
    if (r.status === 401) { state.textContent = "Please sign in to see your notes."; return; }
    if (!r.ok) { state.textContent = `Something went wrong (HTTP ${r.status}).`; return; }
    const notes = await r.json();
    state.textContent = notes.length ? `${notes.length} note(s)` : "No notes yet.";
    for (const n of notes) {
      const el = document.createElement("article");
      el.className = "note";
      const h = document.createElement("h2");
      h.textContent = n.title;
      const p = document.createElement("p");
      p.textContent = n.body;
      el.append(h, p);
      list.append(el);
    }
  } catch (e) {
    state.textContent = `Something went wrong (${e.message}).`;
  }
})();
