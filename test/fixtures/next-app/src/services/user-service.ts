import { db } from "@/lib/db";
export async function getUser(id: string) { return db.user.findUniqueOrThrow({ where: { id } }); }
export const removeUser = async (id: string) => db.$transaction(async (tx) => {
  await tx.order.deleteMany({ where: { userId: id } });
  await tx.user.delete({ where: { id } });
});
