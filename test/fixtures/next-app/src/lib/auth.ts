import { NextResponse } from "next/server";
export function withAuth(handler: (req: Request, ctx: any) => Promise<Response>) {
  return async (req: Request, ctx: any) => {
    if (!req.headers.get("authorization")) return NextResponse.json({ error: "no" }, { status: 401 });
    return handler(req, ctx);
  };
}
