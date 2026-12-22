import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import { transaction } from "./tx.js";

const { DatabaseSync } = createRequire(import.meta.url)(
  "node:sqlite",
) as typeof import("node:sqlite");

function table() {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE t (n INTEGER)");
  return { db, add: () => db.exec("INSERT INTO t VALUES (1)"), count: () => rows(db) };
}
const rows = (db: InstanceType<typeof DatabaseSync>): number =>
  Number(db.prepare("SELECT COUNT(*) AS n FROM t").get()!.n);

describe("transaction", () => {
  it("keeps everything, or nothing", () => {
    const { db, add, count } = table();
    expect(
      transaction(db, () => {
        add();
        return "done";
      }),
    ).toBe("done");
    expect(() =>
      transaction(db, () => {
        add();
        throw new Error("no");
      }),
    ).toThrow("no");
    expect(count()).toBe(1);
  });

  it("joins the one it is called from, so an outer failure undoes the inner work", () => {
    const { db, add, count } = table();
    expect(() =>
      transaction(db, () => {
        transaction(db, add);
        throw new Error("outer");
      }),
    ).toThrow("outer");
    expect(count()).toBe(0);
    transaction(db, add);
    expect(count()).toBe(1);
  });

  it("reports what went wrong even when SQLite has already rolled back", () => {
    const { db, add, count } = table();
    expect(() =>
      transaction(db, () => {
        db.exec("ROLLBACK"); // what SQLite does by itself on a full disk
        throw new Error("disk full");
      }),
    ).toThrow("disk full");
    transaction(db, add);
    expect(count()).toBe(1);
  });
});
