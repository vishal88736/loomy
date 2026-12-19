import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  async headers() {
    return [{ source: "/sw.js", headers: [
      { key: "Cache-Control", value: "no-cache, no-store, must-revalidate" },
      { key: "Content-Security-Policy", value: "default-src 'self'; script-src 'self'" },
    ] }];
  },
  experimental: {
    proxyClientMaxBodySize: "51mb",
    ...(process.env.LOOMY_PUBLIC_ORIGIN
      ? { serverActions: { allowedOrigins: [new URL(process.env.LOOMY_PUBLIC_ORIGIN).host] } }
      : {}),
  },
  turbopack: {
    resolveAlias: {
      dcv: "./public/nice-dcv-web-client-sdk/dcvjs-esm/dcv.js",
      "dcv-ui": "./public/nice-dcv-web-client-sdk/dcv-ui/dcv-ui.js",
    },
    rules: { "*.css": { loaders: ["@tailwindcss/turbopack"], as: "*.css" } },
  },
  // Caddy routes this directly in deployment; local development also works
  // without a reverse proxy. No provider tokens are sent to an arbitrary URL.
  async rewrites() {
    const origin = process.env.LOOMY_API_ORIGIN || "http://127.0.0.1:3001";
    return [{ source: "/api/loomy/:path*", destination: `${origin}/api/loomy/:path*` }];
  },
};
export default nextConfig;
