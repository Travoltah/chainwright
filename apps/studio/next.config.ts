import { resolve } from 'node:path';
import type { NextConfig } from 'next';

const config: NextConfig = {
  // A self-contained server for the container image. Dependencies are installed at the repository root.
  output: 'standalone',
  outputFileTracingRoot: resolve(process.cwd(), '../..'),
  poweredByHeader: false,
};

export default config;
