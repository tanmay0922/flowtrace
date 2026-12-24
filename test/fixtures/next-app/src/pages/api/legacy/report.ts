import { db } from "@/lib/db";
export default async function handler(req: any, res: any) {
  if (req.method !== "POST") return res.status(405).end();
  res.json(await db.order.count());
}
