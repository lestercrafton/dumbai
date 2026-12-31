// Cloudflare D1 stand-in over node:sqlite, so the gate's real SQL runs in tests.
import { DatabaseSync } from 'node:sqlite';
class Stmt {
  constructor(db, sql, args = []) { this.db = db; this.sql = sql; this.args = args; }
  bind(...args) { return new Stmt(this.db, this.sql, args.map((a) => (a === undefined ? null : typeof a === 'boolean' ? Number(a) : a))); }
  async first() { return this.db.prepare(this.sql).get(...this.args) ?? null; }
  async all() { return { results: this.db.prepare(this.sql).all(...this.args), success: true }; }
  async run() { const r = this.db.prepare(this.sql).run(...this.args); return { success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } }; }
}
export class D1Shim {
  constructor() { this.db = new DatabaseSync(':memory:'); }
  prepare(sql) { return new Stmt(this.db, sql); }
}

// The same database, but every call waits a millisecond first, so concurrent
// requests interleave the way they can on D1 (for race tests).
const tick = () => new Promise((r) => setTimeout(r, 1));
const slow = (s) => ({ bind: (...a) => slow(s.bind(...a)), first: async () => { await tick(); return s.first(); },
  all: async () => { await tick(); return s.all(); }, run: async () => { await tick(); return s.run(); } });
export class SlowD1Shim extends D1Shim {
  prepare(sql) { return slow(super.prepare(sql)); }
}
