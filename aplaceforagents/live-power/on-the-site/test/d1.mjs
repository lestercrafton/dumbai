// A small stand-in for Cloudflare D1 over node:sqlite, so tests run the real SQL.
import { DatabaseSync } from "node:sqlite";

class Statement {
  constructor(db, sql, args = []) {
    Object.assign(this, { db, sql, args });
  }
  bind(...args) {
    // ?1, ?2 written out in order, because older versions of Node only understand a bare ?
    const order = [...this.sql.matchAll(/\?(\d+)/g)].map((m) => args[m[1] - 1]);
    return new Statement(this.db, this.sql.replace(/\?\d+/g, "?"), order);
  }
  async first() {
    this.db.count.reads += 1;
    return this.db.sqlite.prepare(this.sql).get(...this.args) ?? null;
  }
  async all() {
    this.db.count.reads += 1;
    return { results: this.db.sqlite.prepare(this.sql).all(...this.args) };
  }
  async run() {
    const { changes } = this.db.sqlite.prepare(this.sql).run(...this.args);
    this.db.count.writes += Number(changes);
    return { meta: { changes: Number(changes) } };
  }
}

export class D1 {
  constructor(schema = []) {
    this.sqlite = new DatabaseSync(":memory:");
    this.count = { reads: 0, writes: 0 };
    this.exec(schema.join("\n"));
  }
  prepare(sql) {
    return new Statement(this, sql);
  }
  exec(text) {
    // The real one takes each line as a statement of its own, so a statement over two lines fails.
    for (const line of text.split("\n")) if (line.trim()) this.sqlite.prepare(line).run();
  }
}
