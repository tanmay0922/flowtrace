"use client";
export function Broken() {
  const go = async () => {
    await fetch("/orders");
    await fetch("/api/user/1");
    await fetch("/api/orders", { method: "DELETE" });
    await fetch("/api/docs");
    await fetch("/api/internal/debug");
    await fetch("/api/broken");
    await fetch("/api/legacy/report");
  };
  return <button onClick={go}>x</button>;
}
