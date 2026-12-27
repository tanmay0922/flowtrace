"use client";
export default function Dashboard() {
  const load = () => { fetch("/api/a"); fetch("/api/b"); fetch("/api/c"); fetch("/api/nope"); };
  const all = () => Promise.all([fetch("/api/a"), fetch("/api/b")]);
  return <button onClick={() => { load(); all(); }}>Load</button>;
}
