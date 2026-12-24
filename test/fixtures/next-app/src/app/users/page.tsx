"use client";
import useSWR from "swr";
import { saveOrder } from "@/lib/client";

export default function UsersPage({ id, query }: { id: string; query: string }) {
  const { data } = useSWR(id ? `/api/users/${id}` : null, (u: string) => fetch(u).then((r) => r.json()));
  const load = async () => {
    await fetch(`/api/orders${query}`);
    await fetch(`/api/users/${id}`, { method: "DELETE" });
    await fetch("/api/docs/guide/install");
    await fetch("/api/shop");
    await fetch("/api/auth/session");
    await fetch("/api/search/books/new");
    await fetch("/api/legacy/report", { method: "POST" });
    await saveOrder({}, false);
    await fetch("https://api.github.com/repos/x/y");
  };
  return <button onClick={load}>{data?.email}</button>;
}
