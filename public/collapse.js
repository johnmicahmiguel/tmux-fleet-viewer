// Open or closed state of the grouped sections on the Live and Ports tabs.
// Sections start closed. The keys of the sections that are open are kept in
// localStorage, so a reload and the live updates (stream or polling) never
// close what you opened. Loaded before app.js; it defines FleetCollapse.
"use strict";

const FleetCollapse = (() => {
  const MAX_KEYS = 500;

  /** A store for one tab ("live" or "ports"). storage may be null (no localStorage). */
  function create(name, storage) {
    const key = `fleet.open.${name}`;
    let open = new Set();
    try {
      const raw = storage ? storage.getItem(key) : null;
      const list = raw ? JSON.parse(raw) : [];
      if (Array.isArray(list)) open = new Set(list.filter((x) => typeof x === "string").slice(0, MAX_KEYS));
    } catch {
      // bad JSON or storage refused: start with everything closed
    }
    function save() {
      try {
        if (storage) storage.setItem(key, JSON.stringify([...open].slice(-MAX_KEYS)));
      } catch {
        // storage full or refused: the state lives until the next reload
      }
    }
    return {
      isOpen: (k) => open.has(k),
      set(k, on) {
        if (on) open.add(k);
        else open.delete(k);
        save();
      },
      toggle(k) {
        this.set(k, !open.has(k));
        return open.has(k);
      },
      /** Opens every key given, or closes every section of this tab. */
      setAll(keys, on) {
        if (on) for (const k of keys) open.add(k);
        else open.clear();
        save();
      },
      allOpen: (keys) => keys.length > 0 && keys.every((k) => open.has(k)),
    };
  }

  /** Counts by status, for the header of a closed section. */
  function statusCounts(tiles) {
    const c = { waiting: 0, working: 0, idle: 0, unknown: 0 };
    for (const t of tiles) if (Object.prototype.hasOwnProperty.call(c, t.status)) c[t.status]++;
    return c;
  }

  return { create, statusCounts };
})();
