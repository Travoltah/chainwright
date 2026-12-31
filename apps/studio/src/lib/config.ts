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
  /**
   * CW_STUDIO_SIGN_IN_PROVIDERS: the organisation identity providers Keycloak brokers that the sign-in page offers
   * by name, each going straight to that provider (ADR 0070).
   */
  signInProviders: SignInProvider[];
}

export interface SignInProvider {
  /** The identity provider's alias in Keycloak. */
  alias: string;
  /** What the button says after "Sign in with". */
  name: string;
}

/** A Keycloak identity provider alias, as scripts/keycloak-identity-provider.mjs makes them. */
export const PROVIDER_ALIAS = /^[a-z0-9][a-z0-9_-]{0,62}$/;

/** Reads `acme=Acme Corp, partner=Partner SSO`; a name defaults to the alias. */
export function readSignInProviders(raw: string | undefined, problems: string[]): SignInProvider[] {
  const out: SignInProvider[] = [];
  for (const item of (raw ?? '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const at = item.indexOf('=');
    const alias = (at === -1 ? item : item.slice(0, at)).trim();
    const name = (at === -1 ? alias : item.slice(at + 1)).trim() || alias;
    if (!PROVIDER_ALIAS.test(alias)) {
      problems.push(`CW_STUDIO_SIGN_IN_PROVIDERS has "${item}"; each entry is alias=Name, for example acme=Acme Corp, with the alias in lowercase letters, digits, - and _ as in Keycloak.`);
    } else if (out.some((p) => p.alias === alias)) {
      problems.push(`CW_STUDIO_SIGN_IN_PROVIDERS names ${alias} twice; list each provider once.`);
    } else out.push({ alias, name: name.slice(0, 80) });
  }
  return out;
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
    signInProviders: readSignInProviders(env['CW_STUDIO_SIGN_IN_PROVIDERS'], problems),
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
