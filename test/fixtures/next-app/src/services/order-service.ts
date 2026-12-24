import { db } from "../lib/db.js";
class OrderService {
  async list() { return db.order.findMany(); }
  async create(data: any) { this.check(data); return db.order.create({ data }); }
  private check(data: any) { if (!data) throw new Error("empty"); }
}
export const orderService = new OrderService();
