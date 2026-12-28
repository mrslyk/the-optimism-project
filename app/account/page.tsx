"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { Footer, Header } from "../site-chrome";

type Me = {
  user: { id: string; email?: string; name?: string };
  reward?: { amount: string; symbol: string; label: string };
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
  const [groups, setGroups] = useState<Group[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [groupName, setGroupName] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setError(null);
    try {
      const [meRes, taskRes, rewardRes, groupRes] = await Promise.all([
        api<Me>("/api/auth/me"),
        api<{ tasks: Task[] }>("/api/slyk/tasks"),
        api<{ label: string; note: string }>("/api/slyk/rewards"),
        api<{ groups: Group[] }>("/api/slyk/groups"),
      ]);
      setMe(meRes);
      setTasks(taskRes.tasks || []);
      setRewardLabel(rewardRes.label);
      setRewardsNote(rewardRes.note);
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
    try {
      await api("/api/slyk/tasks", { method: "POST", body: JSON.stringify({ taskId }) });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Task failed");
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
            <p>Signed-in view of tasks, rewards, and groups on optimism.slyk.io.</p>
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
            <a href="#tasks">Tasks</a>
            <a href="#groups">Groups</a>
          </aside>
          <div className="protocol-content">
            {error && (
              <p role="alert">
                {error}
              </p>
            )}
            <section id="rewards">
              <p className="kicker">Rewards</p>
              <h2>{rewardLabel ?? "—"}</h2>
              <p>{rewardsNote}</p>
            </section>
            <section id="tasks">
              <p className="kicker">Tasks</p>
              <h2>Available tasks</h2>
              {tasks.length === 0 ? (
                <p>No tasks are configured yet.</p>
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