import type { Metadata } from "next";
import { safeNextPath } from "@together/shared";

import AuthForm from "@/components/AuthForm";

export const metadata: Metadata = { title: "Sign in · Together" };

export default async function LoginPage({ searchParams }: PageProps<"/login">) {
  const { next } = await searchParams;
  return <AuthForm mode="login" next={safeNextPath(typeof next === "string" ? next : null)} />;
}
