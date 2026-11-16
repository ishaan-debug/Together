import { notFound } from "next/navigation";
import { isRoomId } from "@together/shared";

import Room from "@/components/Room";

// Rendered per request: any well-formed code is a room, and anything else is a 404.
export default async function RoomPage({ params }: PageProps<"/room/[id]">) {
  const { id } = await params;
  if (!isRoomId(id)) notFound();
  return <Room roomId={id} />;
}
