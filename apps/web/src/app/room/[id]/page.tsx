import { notFound } from "next/navigation";
import { isRoomId } from "@together/shared";

import Room from "@/components/Room";

// Rendered per request: anything that is not a well-formed code is a 404. Whether the meeting exists is
// the signaling server's answer, given when joining (the page then says so).
export default async function RoomPage({ params }: PageProps<"/room/[id]">) {
  const { id } = await params;
  if (!isRoomId(id)) notFound();
  return <Room roomId={id} />;
}
