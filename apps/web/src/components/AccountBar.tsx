"use client";

import Link from "next/link";
import { UserCircle } from "@phosphor-icons/react";

import { useAuth } from "@/contexts/AuthContext";
import classes from "@/styles/components/accountBar.module.scss";

/** Top-right of the start page: sign in / create account, or who is signed in and a way to sign out. */
export default function AccountBar() {
  const { auth, logOut } = useAuth();
  // Nothing while finding out, so the bar does not flash "Sign in" for someone who is signed in.
  if (auth.status === "loading") return <nav className={classes.bar} aria-label="Account" />;

  return (
    <nav className={classes.bar} aria-label="Account">
      {auth.status === "signedIn" ? (
        <>
          <span className={classes.user} data-testid="signed-in-as">
            <UserCircle weight="bold" aria-hidden />
            {auth.user.displayName}
          </span>
          <Link href="/meetings" className={classes.action}>
            My meetings
          </Link>
          <button type="button" className={classes.action} onClick={() => void logOut()}>
            Sign out
          </button>
        </>
      ) : (
        <>
          <Link href="/login" className={classes.action}>
            Sign in
          </Link>
          <Link href="/signup" className={classes.action}>
            Create account
          </Link>
        </>
      )}
    </nav>
  );
}
