import type { NextConfig } from "next";
const apiOrigin = process.env.AGENDIA_API_ORIGIN;
const config: NextConfig = {
  agentRules: false,
  poweredByHeader: false,
  async headers() {
    return [{
      source: "/:path*",
      // Deliberately no script-src: a full CSP needs per-request nonces with Next.
      headers: [
        { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
        { key: "X-Content-Type-Options", value: "nosniff" },
        { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
      ],
    }];
  },
  async rewrites() {
    return apiOrigin
      ? [{ source: "/api/:path*", destination: `${apiOrigin}/:path*` }]
      : [];
  },
};
export default config;
