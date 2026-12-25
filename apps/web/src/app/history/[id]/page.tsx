import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { HistoryEntry } from "@/components/MeetingHistory";

export const metadata: Metadata = { title: "Meeting history · Together" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export default async function HistoryEntryPage({ params }: PageProps<"/history/[id]">) {
  const { id } = await params;
  if (!UUID.test(id)) notFound();
  return <HistoryEntry id={id} />;
}
