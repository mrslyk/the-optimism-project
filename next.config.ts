import type { NextConfig } from "next";

const awsBuild = process.env.FSG_AWS_BUILD === "1";

const nextConfig: NextConfig = {
  typescript: { tsconfigPath: "tsconfig.netlify.json" },
  // AWS Lambda (nodejs22.x) serves the full SSR app via standalone + Web Adapter.
  ...(awsBuild ? { output: "standalone" as const } : {}),
  // Netlify provides the site's production origin during builds.
  // On AWS, deploy sets NEXT_PUBLIC_SITE_URL / FSG_CLOUDFRONT_DOMAIN to the CloudFront domain.
  env: {
    NEXT_PUBLIC_SITE_URL:
      process.env.NEXT_PUBLIC_SITE_URL ||
      (process.env.FSG_CLOUDFRONT_DOMAIN
        ? `https://${String(process.env.FSG_CLOUDFRONT_DOMAIN).replace(/^https?:\/\//, "")}`
        : undefined) ||
      process.env.URL ||
      "https://optimism-project.netlify.app",
    NEXT_PUBLIC_FSG_CHECKOUT:
      process.env.NEXT_PUBLIC_FSG_CHECKOUT || (awsBuild ? "1" : undefined),
  },
};

export default nextConfig;
