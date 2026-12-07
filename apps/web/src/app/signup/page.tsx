import type { Metadata } from "next";
import { safeNextPath } from "@together/shared";

import AuthForm from "@/components/AuthForm";

export const metadata: Metadata = { title: "Create an account · Together" };

export default async function SignupPage({ searchParams }: PageProps<"/signup">) {
  const { next } = await searchParams;
  return <AuthForm mode="signup" next={safeNextPath(typeof next === "string" ? next : null)} />;
}
