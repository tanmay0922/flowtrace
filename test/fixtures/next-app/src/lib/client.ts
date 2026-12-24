export async function saveOrder(order: unknown, isEdit: boolean) {
  return fetch("/api/orders", { method: isEdit ? "PUT" : "POST", body: JSON.stringify(order) });
}
