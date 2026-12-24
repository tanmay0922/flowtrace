import { orderService } from "@/services";
const list = async () => Response.json(await orderService.list());
async function create(req: Request) { return Response.json(await orderService.create(await req.json())); }
export { list as GET, create as POST };
