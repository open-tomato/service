import type { NextConfig } from 'next';

/**
 * The example's Next.js config. The repository root holds its own lockfile,
 * so Next.js would take the root as the workspace and trace files from
 * there; the tracing root is set to this directory, which installs on its
 * own from `.packs/`.
 */
const nextConfig: NextConfig = {
  outputFileTracingRoot: import.meta.dirname,
};

export default nextConfig;
