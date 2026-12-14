import { resolve } from 'node:path';
import type { NextConfig } from 'next';
import { SECURITY_HEADERS } from './src/lib/security-headers.ts';

const config: NextConfig = {
  // A self-contained server for the container image. Dependencies are installed at the repository root.
  output: 'standalone',
  outputFileTracingRoot: resolve(process.cwd(), '../..'),
  poweredByHeader: false,
  async headers() {
    return [{ source: '/:path*', headers: [...SECURITY_HEADERS] }];
  },
};

export default config;
