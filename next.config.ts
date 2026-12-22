import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // The medicine registry (data/medicines.registry.json.gz, read by
  // lib/medicines.ts from process.cwd()) is NOT auto-traced into the
  // serverless function — prod silently fell back to the live-API chain
  // (it still answered, but without the 48k-entry bundle). Trace it in.
  outputFileTracingIncludes: {
    "/api/parse-label": ["./data/**/*"],
  },
};

export default nextConfig;
