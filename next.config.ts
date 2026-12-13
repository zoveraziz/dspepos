import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactStrictMode: false, // Prevents double-mount lifecycle in development
  images: { unoptimized: true },
  // the build this page was made from (Vercel sets the commit id); windows compare it with /api/version
  env: { NEXT_PUBLIC_BUILD_ID: process.env.VERCEL_GIT_COMMIT_SHA || "" },
};

export default nextConfig;
