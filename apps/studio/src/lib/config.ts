/** Studio settings, read from environment variables (ADR 0026). */
export interface StudioConfig {
  /** The studio's own address as the browser sees it, e.g. http://localhost:3001. */
  publicUrl: string;
  /** The Keycloak realm as the browser sees it (sign-in pages, and the `iss` of tokens). */
  issuer: string;
  /** The same realm as the studio server reaches it, e.g. http://keycloak:8080/realms/chainwright in Compose. */
  internalIssuer: string;
  /** The Keycloak client the studio signs in with (public, PKCE). */
  clientId: string;
  /** The Chainwright API as the studio server reaches it. */
  apiUrl: string;
  /** Encrypts the session cookie: at least 32 random characters. */
  sessionSecret: string;
}

export class StudioConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`The studio cannot start because of its configuration:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'StudioConfigError';
  }
}

type Env = Record<string, string | undefined>;

const trimSlash = (url: string): string => url.replace(/\/+$/, '');

export function loadStudioConfig(env: Env): StudioConfig {
  const problems: string[] = [];
  const url = (name: string, fallback?: string): string => {
    const value = env[name]?.trim() || fallback;
    if (!value) {
      problems.push(`${name} is not set. Set it to a URL such as ${EXAMPLES[name] ?? 'http://localhost:3001'}.`);
      return '';
    }
    if (!/^https?:\/\/[^\s/]+/.test(value)) problems.push(`${name} is "${value}"; set it to a URL such as ${EXAMPLES[name] ?? 'http://localhost:3001'}.`);
    return trimSlash(value);
  };
  const issuer = url('CW_STUDIO_OIDC_ISSUER');
  const config: StudioConfig = {
    publicUrl: url('CW_STUDIO_URL', 'http://localhost:3001'),
    issuer,
    internalIssuer: url('CW_STUDIO_OIDC_INTERNAL_ISSUER', issuer || undefined),
    clientId: env['CW_STUDIO_OIDC_CLIENT_ID']?.trim() || 'chainwright-studio',
    apiUrl: url('CW_STUDIO_API_URL', 'http://localhost:3000'),
    sessionSecret: env['CW_STUDIO_SESSION_SECRET'] ?? '',
  };
  if (config.sessionSecret.trim().length < 32) {
    problems.push('CW_STUDIO_SESSION_SECRET must be at least 32 random characters. It encrypts the sign-in cookie; generate one with: openssl rand -base64 32');
  }
  if (problems.length > 0) throw new StudioConfigError(problems);
  return config;
}

const EXAMPLES: Record<string, string> = {
  CW_STUDIO_OIDC_ISSUER: 'http://localhost:8080/realms/chainwright',
  CW_STUDIO_OIDC_INTERNAL_ISSUER: 'http://keycloak:8080/realms/chainwright',
  CW_STUDIO_API_URL: 'http://api:3000',
};
