"use client";

import { useState } from "react";

type Props = {
  href?: string;
  amountCents?: number;
  children: React.ReactNode;
  primary?: boolean;
};

export function DonateButton({ href, amountCents, children, primary = false }: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (href) {
    return (
      <a className={`donate-button ${primary ? "primary" : ""}`} href={href} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    );
  }

  if (!amountCents) {
    return (
      <span className={`donate-button ${primary ? "primary" : ""} disabled`} aria-disabled="true" title="Donations are not open yet">
        {children}
      </span>
    );
  }

  async function startCheckout() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/checkout", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ amountCents }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || !body.url) {
        setError(body.error || "Checkout is not available yet.");
        return;
      }
      window.location.href = body.url;
    } catch {
      setError("Checkout is temporarily unavailable.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <span className="donate-button-wrap">
      <button
        type="button"
        className={`donate-button ${primary ? "primary" : ""}`}
        disabled={busy}
        onClick={() => void startCheckout()}
      >
        {busy ? "Opening…" : children}
      </button>
      {error ? <span className="donate-error" role="alert">{error}</span> : null}
    </span>
  );
}
