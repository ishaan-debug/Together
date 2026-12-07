"use client";

import { useEffect, useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowLeft } from "@phosphor-icons/react";
import { emailProblem, signupProblems, type SignupRequest } from "@together/shared";

import { useAuth } from "@/contexts/AuthContext";
import classes from "@/styles/pages/authPage.module.scss";

type Mode = "login" | "signup";
type Field = keyof SignupRequest;
const FIELD_ORDER: Field[] = ["displayName", "email", "password"];

const TEXT = {
  login: {
    title: "Sign in",
    submit: "Sign in",
    busy: "Signing in…",
    switchText: "New here?",
    switchLink: "Create an account",
  },
  signup: {
    title: "Create your account",
    submit: "Create account",
    busy: "Creating your account…",
    switchText: "Already have an account?",
    switchLink: "Sign in",
  },
} as const;

/** Sign-in and sign-up form. `next` is where to go afterwards (already checked to be a path on this site). */
export default function AuthForm({ mode, next }: { mode: Mode; next: string }) {
  const router = useRouter();
  const { auth, logIn, signUp } = useAuth();
  const [values, setValues] = useState<SignupRequest>({ email: "", password: "", displayName: "" });
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<Field, string>>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const text = TEXT[mode];

  // Signed in (just now, or already when the page opened): carry on to where they were going.
  useEffect(() => {
    if (auth.status === "signedIn") router.replace(next);
  }, [auth.status, next, router]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setFormError(null);
    const problems: Partial<Record<Field, string>> =
      mode === "signup"
        ? signupProblems(values)
        : {
            ...(emailProblem(values.email) && { email: emailProblem(values.email)! }),
            ...(!values.password && { password: "Enter your password." }),
          };
    setFieldErrors(problems);
    if (Object.keys(problems).length > 0) {
      // Focus the first field with a problem, in the order they appear on the page.
      const first = FIELD_ORDER.find((name) => problems[name]);
      document.getElementById(`auth-${first}`)?.focus();
      return;
    }
    setBusy(true);
    const error =
      mode === "signup" ? await signUp(values) : await logIn({ email: values.email, password: values.password });
    setBusy(false);
    if (!error) return; // the effect above moves on
    setFieldErrors(error.fields ?? {});
    setFormError(error.fields ? null : error.message);
  };

  const field = (name: Field, label: string, type: string, autoComplete: string) => {
    const error = fieldErrors[name];
    return (
      <div className={classes.field}>
        <label htmlFor={`auth-${name}`}>{label}</label>
        <input
          id={`auth-${name}`}
          name={name}
          type={type}
          autoComplete={autoComplete}
          value={values[name]}
          onChange={(e) => {
            setValues((v) => ({ ...v, [name]: e.target.value }));
            setFieldErrors((f) => ({ ...f, [name]: undefined }));
          }}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? `auth-${name}-error` : undefined}
          spellCheck={false}
        />
        {error && (
          <p id={`auth-${name}-error`} className={classes.fieldError}>
            {error}
          </p>
        )}
      </div>
    );
  };

  const otherPage = `${mode === "login" ? "/signup" : "/login"}${next === "/" ? "" : `?next=${encodeURIComponent(next)}`}`;

  return (
    <main className={classes.page}>
      <form className={classes.card} onSubmit={submit} noValidate aria-labelledby="auth-title">
        <Link href="/" className={classes.back}>
          <ArrowLeft weight="bold" aria-hidden /> Start page
        </Link>
        <h1 id="auth-title">{text.title}</h1>
        {mode === "signup" && field("displayName", "Your name", "text", "name")}
        {field("email", "Email", "email", "email")}
        {field(
          "password",
          "Password",
          showPassword ? "text" : "password",
          mode === "signup" ? "new-password" : "current-password",
        )}
        <label className={classes.checkbox}>
          <input type="checkbox" checked={showPassword} onChange={(e) => setShowPassword(e.target.checked)} />
          Show password
        </label>
        <p className={classes.formError} role="alert">
          {formError}
        </p>
        <button type="submit" disabled={busy}>
          {busy ? text.busy : text.submit}
        </button>
        <p className={classes.switch}>
          {text.switchText} <Link href={otherPage}>{text.switchLink}</Link>
        </p>
      </form>
    </main>
  );
}
