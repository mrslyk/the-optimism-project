import type { NextConfig } from "next";

const awsBuild = process.env.FSG_AWS_BUILD === "1";
const cloudFront = process.env.FSG_CLOUDFRONT_DOMAIN
  ? `https://${String(process.env.FSG_CLOUDFRONT_DOMAIN).replace(/^https?:\/\//, "").replace(/\/$/, "")}`
  : "";

const nextConfig: NextConfig = {
  typescript: { tsconfigPath: "tsconfig.netlify.json" },
  // AWS Lambda (nodejs22.x) serves the full SSR app via standalone + Web Adapter.
  // instrumentation.ts loads Secrets Manager before requests (stable in Next 16).
  ...(awsBuild ? { output: "standalone" as const } : {}),
  // AWS builds must not bake the Netlify URL into NEXT_PUBLIC_SITE_URL — checkout
  // returns use FSG_CLOUDFRONT_DOMAIN at runtime (see lib/fsg-runtime siteOrigin).
  env: {
    ...(awsBuild
      ? {
          ...(cloudFront ? { NEXT_PUBLIC_SITE_URL: cloudFront } : {}),
          NEXT_PUBLIC_FSG_CHECKOUT: process.env.NEXT_PUBLIC_FSG_CHECKOUT || "1",
        }
      : {
          NEXT_PUBLIC_SITE_URL:
            process.env.NEXT_PUBLIC_SITE_URL ||
            process.env.URL ||
            "https://optimism-project.netlify.app",
          ...(process.env.NEXT_PUBLIC_FSG_CHECKOUT
            ? { NEXT_PUBLIC_FSG_CHECKOUT: process.env.NEXT_PUBLIC_FSG_CHECKOUT }
            : {}),
        }),
  },
};

export default nextConfig;
