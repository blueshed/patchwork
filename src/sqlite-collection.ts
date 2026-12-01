import { Database } from "bun:sqlite";

export interface PageResult<T> {
  items: T[];
  page: number;
  limit: number;
  total: number;
  totalPages: number;
  q: string;
}

export class SqliteCollection<
  T extends { id: string } = { id: string } & Record<string, unknown>,
> {
  private readonly db: Database;

  constructor(filename: string = ":memory:") {
    this.db = new Database(filename);
    this.db.run("PRAGMA journal_mode = WAL;");
    this.db.run(`
      CREATE TABLE IF NOT EXISTS items (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT UNIQUE NOT NULL,
        search_text TEXT NOT NULL,
        data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_items_search ON items(search_text);
    `);
  }

  private toSearchText(item: T): string {
    return Object.values(item)
      .filter(
        (v) =>
          typeof v === "string" ||
          typeof v === "number" ||
          typeof v === "boolean",
      )
      .join(" ")
      .toLowerCase();
  }

  upsert(item: T): void {
    this.db
      .query(
        `INSERT INTO items (id, search_text, data)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(id) DO UPDATE SET
           search_text = excluded.search_text,
           data = excluded.data`,
      )
      .run(item.id, this.toSearchText(item), JSON.stringify(item));
  }

  upsertMany(items: T[]): void {
    const tx = this.db.transaction((batch: T[]) => {
      for (const item of batch) {
        this.upsert(item);
      }
    });
    tx(items);
  }

  get(id: string): T | null {
    const row = this.db
      .query<{ data: string }, [string]>("SELECT data FROM items WHERE id = ?1")
      .get(id);
    return row ? (JSON.parse(row.data) as T) : null;
  }

  delete(id: string): boolean {
    return (
      this.db.query("DELETE FROM items WHERE id = ?1").run(id).changes > 0
    );
  }

  count(q = ""): number {
    const trimmed = q.trim().toLowerCase();
    if (!trimmed) {
      return (
        this.db
          .query<{ c: number }, []>("SELECT COUNT(*) AS c FROM items")
          .get()?.c ?? 0
      );
    }
    return (
      this.db
        .query<{ c: number }, [string]>(
          "SELECT COUNT(*) AS c FROM items WHERE search_text LIKE ?1",
        )
        .get(`%${trimmed}%`)?.c ?? 0
    );
  }

  queryPage(
    params: URLSearchParams,
    defaultLimit = 25,
    maxLimit = 100,
  ): PageResult<T> {
    const rawLimit = Number(params.get("limit") ?? defaultLimit);
    const limit = Number.isInteger(rawLimit)
      ? Math.min(Math.max(rawLimit, 1), maxLimit)
      : defaultLimit;
    const rawPage = Number(params.get("page") ?? 1);
    const q = (params.get("q") ?? "").trim();
    const total = this.count(q);
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const page = Number.isInteger(rawPage)
      ? Math.min(Math.max(rawPage, 1), totalPages)
      : 1;
    const offset = (page - 1) * limit;

    const rows = q
      ? this.db
          .query<{ data: string }, [string, number, number]>(
            "SELECT data FROM items WHERE search_text LIKE ?1 ORDER BY seq ASC LIMIT ?2 OFFSET ?3",
          )
          .all(`%${q.toLowerCase()}%`, limit, offset)
      : this.db
          .query<{ data: string }, [number, number]>(
            "SELECT data FROM items ORDER BY seq ASC LIMIT ?1 OFFSET ?2",
          )
          .all(limit, offset);

    return {
      items: rows.map((r) => JSON.parse(r.data) as T),
      page,
      limit,
      total,
      totalPages,
      q,
    };
  }

  close(): void {
    this.db.close();
  }
}
