"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Footer, Header } from "../site-chrome";

export default function SignInPage() {
  const router = useRouter();
  const [mode, setMode] = useState<"sign-in" | "sign-up">("sign-in");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    if (!form.reportValidity()) return;
    setBusy(true);
    setError(null);
    const data = new FormData(form);
    const payload = {
      email: String(data.get("email") || ""),
      password: String(data.get("password") || ""),
      name: String(data.get("name") || ""),
    };
    const path = mode === "sign-in" ? "/api/auth/login" : "/api/auth/signup";
    try {
      const res = await fetch(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify(payload),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || "Request failed");
      router.push("/account");
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Request failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Header />
      <main id="main-content" className="inner-page green-page">
        <section className="page-hero">
          <div className="wrap">
            <p className="eyebrow">Member area</p>
            <h1>{mode === "sign-in" ? "Sign in" : "Create an account"}</h1>
            <p>
              Access tasks, optimism rewards, and application groups. This is a simple account area tied to the
              optimism.slyk.io tenant—not a marketing signup funnel.
            </p>
          </div>
        </section>
        <section className="wrap section contact-grid">
          <div>
            <p className="kicker">Your account</p>
            <h2>One login for optimism activities.</h2>
            <p>
              Earn project coins for participating in tasks. Coins are never redeemable for cash. Groups are stored on
              this site and reference verified Slyk members—there is no Slyk &quot;groups&quot; API behind them.
            </p>
            <p>
              <button type="button" className="text-button" onClick={() => setMode(mode === "sign-in" ? "sign-up" : "sign-in")}>
                {mode === "sign-in" ? "Need an account? Sign up" : "Already have an account? Sign in"}
              </button>
            </p>
          </div>
          <form className="contribution-form donate-card" onSubmit={submit}>
            {mode === "sign-up" && (
              <label>
                Your name
                <input name="name" autoComplete="name" maxLength={120} />
              </label>
            )}
            <label>
              Email address
              <input name="email" type="email" autoComplete="email" maxLength={254} required />
            </label>
            <label>
              Password
              <input name="password" type="password" autoComplete={mode === "sign-in" ? "current-password" : "new-password"} required minLength={8} />
            </label>
            {error && (
              <p role="alert">
                {error}
              </p>
            )}
            <button type="submit" className="button button-dark" disabled={busy}>
              {busy ? "Please wait…" : mode === "sign-in" ? "Sign in" : "Sign up"}
            </button>
            <p className="fineprint">
              By continuing you agree to the project <Link href="/privacy">privacy & data</Link> policy.
            </p>
          </form>
        </section>
      </main>
      <Footer />
    </>
  );
}