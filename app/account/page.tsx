"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { Footer, Header } from "../site-chrome";

type EarnRow = { kind: string; title: string; description: string; amountLabel: string };

type Me = {
  user: { id: string; email?: string; name?: string; referralCode?: string };
  reward?: { amount: string; symbol: string; label: string; notRedeemableForCash?: boolean };
  howToEarn?: EarnRow[];
  upside?: {
    units: number;
    shareOfCapPct: number;
    note?: string;
    display?: { unitsLabel: string; ofCap: string; poolNote: string };
    payouts?: string;
  };
  economy?: { note?: string; sharePoolPct?: number; hardCap?: number };
  invite?: { referralCode: string; url: string };
  referral?: { earnEnabled: boolean; earnPercentage: number | null };
};

type Task = { id: string; title?: string; name?: string; description?: string };

type Group = { id: string; name: string; memberIds: string[]; members?: { id: string; name?: string }[] };

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, { credentials: "include", ...init, headers: { "Content-Type": "application/json", ...init?.headers } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
  return body as T;
}

export default function AccountPage() {
  const [me, setMe] = useState<Me | null>(null);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [rewardsNote, setRewardsNote] = useState<string | null>(null);
  const [rewardLabel, setRewardLabel] = useState<string | null>(null);
  const [howToEarn, setHowToEarn] = useState<EarnRow[]>([]);
  const [upside, setUpside] = useState<Me["upside"] | null>(null);
  const [groups, setGroups] = useState<Group[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [groupName, setGroupName] = useState("");
  const [contributeMsg, setContributeMsg] = useState("");
  const [childSlug, setChildSlug] = useState("");
  const [busy, setBusy] = useState(false);
  const [flash, setFlash] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const [meRes, taskRes, rewardRes, groupRes] = await Promise.all([
        api<Me>("/api/auth/me"),
        api<{ tasks: Task[] }>("/api/slyk/tasks"),
        api<{ label: string; note: string; howToEarn?: EarnRow[]; upside?: Me["upside"] }>("/api/slyk/rewards"),
        api<{ groups: Group[] }>("/api/slyk/groups"),
      ]);
      setMe(meRes);
      setTasks(taskRes.tasks || []);
      setRewardLabel(rewardRes.label || meRes.reward?.label || null);
      setRewardsNote(rewardRes.note);
      setHowToEarn(rewardRes.howToEarn || meRes.howToEarn || []);
      setUpside(rewardRes.upside || meRes.upside || null);
      setGroups(groupRes.groups || []);
    } catch (err) {
      setMe(null);
      setError(err instanceof Error ? err.message : "Could not load account");
    }
  }, []);

  useEffect(() => {
    // Client dashboard: fetch account slices after mount.
    // eslint-disable-next-line react-hooks/set-state-in-effect -- initial data load for signed-in account view
    void load();
  }, [load]);

  async function completeTask(taskId: string) {
    setBusy(true);
    setFlash(null);
    try {
      const res = await api<{ reward?: { amount: number; alreadyClaimed?: boolean } }>("/api/slyk/tasks", {
        method: "POST",
        body: JSON.stringify({ taskId }),
      });
      setFlash(
        res.reward?.alreadyClaimed
          ? "Task already counted toward your rewards."
          : `Earned ${res.reward?.amount ?? ""} reward coins and upside.`,
      );
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Task failed");
    } finally {
      setBusy(false);
    }
  }

  async function submitContribution(e: React.FormEvent) {
    e.preventDefault();
    if (!contributeMsg.trim()) return;
    setBusy(true);
    setFlash(null);
    try {
      const res = await api<{ reward?: { amount: number }; status?: string; note?: string }>("/api/slyk/contribute", {
        method: "POST",
        body: JSON.stringify({ topic: "account-contribution", message: contributeMsg }),
      });
      setContributeMsg("");
      setFlash(
        res.note ||
          (res.status === "pending_approval"
            ? "Contribution submitted for review. Coins are granted only after approval."
            : `Contribution recorded — ${res.reward?.amount ?? ""} reward coins and upside.`),
      );
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Contribution failed");
    } finally {
      setBusy(false);
    }
  }

  async function launchChild(e: React.FormEvent) {
    e.preventDefault();
    if (!childSlug.trim()) return;
    setBusy(true);
    setFlash(null);
    try {
      const res = await api<{
        ok: boolean;
        dryRun?: boolean;
        reward?: { amount: number; alreadyClaimed?: boolean };
        incentivesNote?: string;
      }>("/api/fsg/launch-child", {
        method: "POST",
        body: JSON.stringify({ project: childSlug.trim().toLowerCase() }),
      });
      setChildSlug("");
      setFlash(
        res.reward?.alreadyClaimed
          ? "Sub-project launch already rewarded."
          : `Sub-project ${res.dryRun ? "planned (dry-run)" : "provisioned"}. ${res.incentivesNote || ""} Reward: ${res.reward?.amount ?? ""}.`,
      );
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Launch failed");
    } finally {
      setBusy(false);
    }
  }

  async function createGroup(e: React.FormEvent) {
    e.preventDefault();
    if (!groupName.trim()) return;
    setBusy(true);
    try {
      await api("/api/slyk/groups", { method: "POST", body: JSON.stringify({ name: groupName }) });
      setGroupName("");
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create group");
    } finally {
      setBusy(false);
    }
  }

  async function logout() {
    await api("/api/auth/logout", { method: "POST", body: "{}" });
    window.location.href = "/sign-in";
  }

  if (error && !me) {
    return (
      <>
        <Header />
        <main id="main-content" className="wrap section">
          <p role="alert">{error}</p>
          <Link className="button button-dark" href="/sign-in">
            Sign in
          </Link>
        </main>
        <Footer />
      </>
    );
  }

  return (
    <>
      <Header />
      <main id="main-content" className="inner-page">
        <section className="page-hero">
          <div className="wrap">
            <p className="eyebrow">Your optimism account</p>
            <h1>{me?.user?.name || me?.user?.email || "Account"}</h1>
            <p>Rewards, upside, tasks, and groups on this launcher — and incentives for every sub-project you launch.</p>
            <div className="reading-tools">
              <button type="button" onClick={() => void load()} disabled={busy}>
                Refresh
              </button>
              <button type="button" onClick={() => void logout()}>
                Sign out
              </button>
            </div>
          </div>
        </section>
        <section className="wrap section content-layout">
          <aside>
            <span>SECTIONS</span>
            <a href="#rewards">Rewards</a>
            <a href="#upside">Upside</a>
            <a href="#earn">How to earn</a>
            <a href="#tasks">Tasks</a>
            <a href="#contribute">Contribute</a>
            <a href="#launch">Launch</a>
            <a href="#groups">Groups</a>
          </aside>
          <div className="protocol-content">
            {error && (
              <p role="alert">
                {error}
              </p>
            )}
            {flash && <p>{flash}</p>}
            <section id="rewards">
              <p className="kicker">Rewards</p>
              <h2>{rewardLabel ?? me?.reward?.label ?? "—"}</h2>
              <p>{rewardsNote}</p>
              {me?.invite && (
                <p>
                  Invite link: <a href={me.invite.url}>{me.invite.url}</a>
                  {me.referral?.earnEnabled && me.referral?.earnPercentage != null && (
                    <> · Growth Tools referral {me.referral.earnPercentage}%</>
                  )}
                </p>
              )}
            </section>
            <section id="upside">
              <p className="kicker">Upside</p>
              <h2>{upside?.display?.unitsLabel || `${upside?.units ?? 0} upside units`}</h2>
              <p>{upside?.display?.ofCap || "Participation proportional to contribution."}</p>
              <p>{upside?.note || me?.economy?.note}</p>
              <p className="fineprint">
                {upside?.display?.poolNote ||
                  'Tracked participation only. Payouts and conversion require approval — not a guaranteed return.'}
              </p>
            </section>
            <section id="earn">
              <p className="kicker">How to earn</p>
              <h2>Ways to earn more</h2>
              {howToEarn.length === 0 ? (
                <p>Earn by completing tasks, contributing, referring friends, and launching sub-projects.</p>
              ) : (
                <ul>
                  {howToEarn.map((row) => (
                    <li key={row.kind} style={{ marginBottom: "1rem" }}>
                      <strong>{row.title}</strong> — {row.amountLabel}
                      <p>{row.description}</p>
                    </li>
                  ))}
                </ul>
              )}
            </section>
            <section id="tasks">
              <p className="kicker">Tasks</p>
              <h2>Available tasks</h2>
              {tasks.length === 0 ? (
                <p>No Slyk tasks are listed yet. Default incentive tasks are provisioned with the project; complete a contribution or launch below meanwhile.</p>
              ) : (
                <ul>
                  {tasks.map((t) => (
                    <li key={t.id} style={{ marginBottom: "1rem" }}>
                      <strong>{t.title || t.name || t.id}</strong>
                      {t.description && <p>{t.description}</p>}
                      <button type="button" className="button button-dark" disabled={busy} onClick={() => void completeTask(t.id)}>
                        Mark complete
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </section>
            <section id="contribute">
              <p className="kicker">Contribute</p>
              <h2>Share a contribution</h2>
              <form onSubmit={submitContribution} className="contribution-form" style={{ marginTop: "1rem", maxWidth: "420px" }}>
                <label>
                  Your contribution
                  <textarea
                    value={contributeMsg}
                    onChange={(e) => setContributeMsg(e.target.value)}
                    rows={4}
                    minLength={20}
                    maxLength={5000}
                    required
                  />
                </label>
                <button type="submit" className="button button-dark" disabled={busy}>
                  Submit contribution
                </button>
              </form>
            </section>
            <section id="launch">
              <p className="kicker">Launch</p>
              <h2>Launch a sub-project</h2>
              <p>Each child automatically gets its own reward asset, tasks, referral rewards, and upside tracking.</p>
              <form onSubmit={launchChild} className="contribution-form" style={{ marginTop: "1rem", maxWidth: "420px" }}>
                <label>
                  Child project slug
                  <input
                    value={childSlug}
                    onChange={(e) => setChildSlug(e.target.value)}
                    maxLength={80}
                    pattern="[a-z0-9]+(?:-[a-z0-9]+)*"
                    placeholder="my-sub-project"
                    required
                  />
                </label>
                <button type="submit" className="button button-dark" disabled={busy}>
                  Launch sub-project
                </button>
              </form>
            </section>
            <section id="groups">
              <p className="kicker">Groups</p>
              <h2>Application groups</h2>
              <p>Stored on this site (not in Slyk). Members are verified Slyk user IDs.</p>
              <form onSubmit={createGroup} className="contribution-form" style={{ marginTop: "1rem", maxWidth: "420px" }}>
                <label>
                  New group name
                  <input value={groupName} onChange={(e) => setGroupName(e.target.value)} maxLength={120} required />
                </label>
                <button type="submit" className="button button-dark" disabled={busy}>
                  Create group
                </button>
              </form>
              {groups.length > 0 && (
                <ul>
                  {groups.map((g) => (
                    <li key={g.id} style={{ marginTop: "1rem" }}>
                      <strong>{g.name}</strong>
                      <p>
                        Members:{" "}
                        {(g.members || []).map((m) => m.name || m.id).join(", ") || g.memberIds.join(", ")}
                      </p>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>
        </section>
      </main>
      <Footer />
    </>
  );
}
