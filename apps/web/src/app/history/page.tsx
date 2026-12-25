import type { Metadata } from "next";

import { HistoryList } from "@/components/MeetingHistory";

export const metadata: Metadata = { title: "Meeting history · Together" };

export default function HistoryPage() {
  return <HistoryList />;
}
