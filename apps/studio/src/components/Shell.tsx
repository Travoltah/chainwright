import Link from 'next/link';
import type { ReactNode } from 'react';
import { roleName, type Me } from '../lib/access';

export interface ShellProject {
  slug: string;
  name: string;
}

function initials(me: Me): string {
  const name = me.name ?? me.actor.replace(/^\w+:/, '');
  const parts = name.split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] ?? '?') + (parts[1]?.[0] ?? '')).toUpperCase();
}

/**
 * The frame of every signed-in page: sidebar with navigation, who is signed in and their role, and sign out.
 * `current` marks the page in the sidebar.
 */
export function Shell({ me, project, current, children }: { me: Me; project?: ShellProject; current: 'projects' | 'dashboard' | 'trends' | 'tests' | 'runs' | 'fixes' | 'screenshots' | 'environments' | 'data' | 'settings'; children: ReactNode }) {
  const base = project ? `/projects/${encodeURIComponent(project.slug)}` : '';
  return (
    <div className="app">
      <aside className="side" aria-label="Main navigation">
        <Link className="logo" href="/">
          <svg width="26" height="26" viewBox="0 0 26 26" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
            <rect x="2" y="8" width="10" height="10" rx="5" />
            <rect x="14" y="8" width="10" height="10" rx="5" />
            <path d="M10 13h6" />
          </svg>
          <b>Chainwright</b>
        </Link>
        <nav className="nav">
          <span className="sect">Workspace</span>
          <Link href="/" aria-current={current === 'projects' ? 'page' : undefined}>
            Projects
          </Link>
          {project ? (
            <>
              <span className="sect">{project.name}</span>
              <Link href={base} aria-current={current === 'dashboard' ? 'page' : undefined}>
                Dashboard
              </Link>
              <Link href={`${base}/trends`} aria-current={current === 'trends' ? 'page' : undefined}>
                Trends
              </Link>
              <Link href={`${base}/tests`} aria-current={current === 'tests' ? 'page' : undefined}>
                Tests
              </Link>
              <Link href={`${base}/runs`} aria-current={current === 'runs' ? 'page' : undefined}>
                Runs
              </Link>
              <Link href={`${base}/fixes`} aria-current={current === 'fixes' ? 'page' : undefined}>
                Proposed fixes
              </Link>
              <Link href={`${base}/screenshots`} aria-current={current === 'screenshots' ? 'page' : undefined}>
                Screenshots
              </Link>
              <Link href={`${base}/environments`} aria-current={current === 'environments' ? 'page' : undefined}>
                Environments
              </Link>
              <Link href={`${base}/data`} aria-current={current === 'data' ? 'page' : undefined}>
                Test data
              </Link>
              <Link href={`${base}/settings`} aria-current={current === 'settings' ? 'page' : undefined}>
                Project settings
              </Link>
            </>
          ) : null}
        </nav>
        <div className="side-foot">
          <div className="who" title={me.actor}>
            <span className="avatar" aria-hidden="true">
              {initials(me)}
            </span>
            <span className="uname">{me.name ?? me.actor}</span>
            <span className="pill" title={me.project ? 'Your role in this project decides what you can change here' : 'Your role decides what you can change'}>
              {roleName(me.role)}
            </span>
          </div>
          <form method="post" action="/auth/logout">
            <button type="submit" className="btn sm link">
              Sign out
            </button>
          </form>
        </div>
      </aside>
      <main className="work" id="main">
        {children}
      </main>
    </div>
  );
}
