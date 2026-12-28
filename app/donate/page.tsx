import type { Metadata } from "next";
import Link from "next/link";
import { Footer, Header } from "../site-chrome";
import { DonateButton } from "./donate-button";

export const metadata: Metadata = {
  title: "Support the Project",
  description: "Support accessible knowledge, practical tools, and community around optimism.",
};

const presets = [
  ["$25", 2500, process.env.NEXT_PUBLIC_DONATE_25_URL],
  ["$100", 10000, process.env.NEXT_PUBLIC_DONATE_100_URL],
  ["$1,000", 100000, process.env.NEXT_PUBLIC_DONATE_1000_URL],
  ["$5,000", 500000, process.env.NEXT_PUBLIC_DONATE_5000_URL],
] as const;

export default function DonatePage() {
  const custom = process.env.NEXT_PUBLIC_DONATE_URL;
  // AWS production builds set NEXT_PUBLIC_FSG_CHECKOUT=1 so donation buttons call /api/checkout.
  // Existing Payment Link hrefs stay available until that replacement is deployed.
  const marketplace =
    process.env.NEXT_PUBLIC_FSG_CHECKOUT === "1" ||
    Boolean(process.env.FSG_STRIPE_PROJECT_ACCOUNT) ||
    Boolean(process.env.STRIPE_SECRET_KEY) ||
    process.env.FSG_HOSTING === "aws-production";
  const live = Boolean(custom || marketplace || presets.some(([, , url]) => url));

  return (
    <>
      <Header />
      <main id="main-content" className="donate-page">
        <section className="donate-hero">
          <div className="wrap">
            <p className="eyebrow">Support the project</p>
            <h1>Help optimism reach more people.</h1>
            <p>
              Support a place to learn about optimism, explore the evidence, discover useful practices, and connect with
              the people advancing the subject.
            </p>
          </div>
        </section>
        <section className="wrap donate-layout">
          <div className="donate-copy">
            <p className="kicker">The work ahead</p>
            <h2>Make the subject easier to explore.</h2>
            <p>
              The work begins with useful public resources: clear guides, a source library, research updates, practical
              tools, and a directory of people whose work helps us understand optimism.
            </p>
            <p>
              Future funding would help expand these resources and develop community features, so more people can learn
              from the science and from one another.
            </p>
          </div>
          <div className="donate-card">
            <p className="kicker">{live ? "Give securely" : "Ways to contribute"}</p>
            <h2>{live ? "Choose an amount" : "Bring something to the work."}</h2>
            <p>
              {live
                ? "Choose an amount below to continue to secure checkout on the FSG SlykPay marketplace."
                : "Offer research expertise, suggest a source, help refine the protocol, or discuss funding a specific piece of work."}
            </p>
            {live ? (
              <div className="donate-options">
                {presets.map(([label, cents, href]) => (
                  <DonateButton href={href || undefined} amountCents={href ? undefined : marketplace ? cents : undefined} key={label}>
                    {label}
                  </DonateButton>
                ))}
                {custom ? (
                  <DonateButton href={custom} primary>
                    Choose an amount →
                  </DonateButton>
                ) : marketplace ? (
                  <DonateButton amountCents={2500} primary>
                    Give $25 →
                  </DonateButton>
                ) : null}
              </div>
            ) : (
              <div className="support-ways">
                <Link href="/contact">Contribute expertise or discuss funding →</Link>
                <Link href="/protocol">Help develop the protocol →</Link>
                <Link href="/projects-funding">Explore the work ahead →</Link>
              </div>
            )}
          </div>
        </section>
        <section className="wrap funds-section">
          <p className="kicker">What support could make possible</p>
          <div className="funds-grid">
            <article>
              <span>01</span>
              <h3>A useful evidence library</h3>
              <p>Clear explanations of the research, with direct sources and regular updates as the field develops.</p>
            </article>
            <article>
              <span>02</span>
              <h3>Practical guides and tools</h3>
              <p>Exercises, reading guides, and tools that connect research with everyday questions.</p>
            </article>
            <article>
              <span>03</span>
              <h3>People and community</h3>
              <p>An expanded directory, thoughtful discussions, and a place to share experiences of optimism.</p>
            </article>
          </div>
        </section>
        <section className="donation-terms">
          <div className="wrap">
            <h2>Know what you would be supporting.</h2>
            <p>
              Contributions are collected on the FSG SlykPay marketplace (Fintech Server Global Inc.) and tagged to The
              Optimism Project. Before live charges, the recipient terms, use-of-funds, and tax status will be published
              here. Reward coins from any linked Slyk curriculum are never redeemable for cash.
            </p>
            <Link href="/about">About the project →</Link>
          </div>
        </section>
      </main>
      <Footer />
    </>
  );
}
