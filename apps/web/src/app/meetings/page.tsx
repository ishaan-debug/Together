import type { Metadata } from "next";

import MyMeetings from "@/components/MyMeetings";

export const metadata: Metadata = { title: "My meetings · Together" };

export default function MeetingsPage() {
  return <MyMeetings />;
}
