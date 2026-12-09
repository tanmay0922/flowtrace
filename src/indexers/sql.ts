/**
 * Pull table names out of SQL found in Java string literals / text blocks / @Query.
 * Deliberately simple: good enough for JdbcTemplate, JdbcClient, jOOQ-free native SQL.
 */
export interface SqlUse { table: string; op: "read" | "write"; /** as written, e.g. "owner.pets" or "public.jobs" */ raw?: string }

const SQL_START = /^\s*(select|insert|update|delete|with|merge)\b/i;
const KEYWORDS = new Set(["select", "where", "set", "values", "lateral", "unnest", "only", "the", "a"]);

export function looksLikeSql(s: string): boolean {
  return SQL_START.test(s) && /\b(from|into|update|join)\b/i.test(s);
}

export function sqlTables(sql: string): SqlUse[] {
  if (!looksLikeSql(sql)) return [];
  const out = new Map<string, { op: SqlUse["op"]; raw: string }>();
  const add = (t: string, op: SqlUse["op"]) => {
    const name = t.replace(/["`\[\]]/g, "").split(".").pop()!.toLowerCase();
    if (!name || KEYWORDS.has(name) || /^[:?$]/.test(t)) return;
    if (out.get(name)?.op !== "write") out.set(name, { op, raw: t });
  };
  const cleaned = sql.replace(/--.*$/gm, " ").replace(/\s+/g, " ");
  for (const m of cleaned.matchAll(/\b(insert\s+into|update|delete\s+from|merge\s+into)\s+([A-Za-z_][\w."`]*)/gi)) {
    // "FOR UPDATE [SKIP LOCKED|NOWAIT|OF t]" and "ON CONFLICT … DO UPDATE SET" are locking/upsert clauses, not tables
    const before = cleaned.slice(Math.max(0, m.index! - 4), m.index!).toLowerCase();
    if (/(for|do)\s*$/.test(before)) continue;
    add(m[2], "write");
  }
  for (const m of cleaned.matchAll(/\b(from|join)\s+(?:fetch\s+)?([A-Za-z_][\w."`]*)/gi)) {
    // skip "delete from x" (already a write) and CTE names are kept — acceptable noise
    const before = cleaned.slice(Math.max(0, m.index! - 7), m.index!).toLowerCase();
    if (/delete\s*$/.test(before)) continue;
    add(m[2], "read");
  }
  return [...out].map(([table, v]) => ({ table, op: v.op, raw: v.raw }));
}
