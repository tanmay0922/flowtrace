import { NextResponse } from "next/server";
import { withAuth } from "@/lib/auth";
import { getUser, removeUser } from "@/services";

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  return NextResponse.json(await getUser((await params).id));
}

export const DELETE = withAuth(async (_req, { params }) => {
  await removeUser((await params).id);
  return new Response(null, { status: 204 });
});
