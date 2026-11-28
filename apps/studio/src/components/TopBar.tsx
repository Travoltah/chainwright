import Link from 'next/link';
import { roleName, type Me } from '../lib/access';

/** The bar on every signed-in page: who is signed in, their role, and sign out. */
export function TopBar({ me }: { me?: Me }) {
  return (
    <header className="top">
      <Link href="/" className="brand">
        Chainwright Studio
      </Link>
      {me ? (
        <div className="who">
          <span>{me.name ?? me.actor}</span>
          <span className="tag" title="Your role decides what you can change">
            {roleName(me.role)}
          </span>
          <form className="inline" method="post" action="/auth/logout">
            <button type="submit" className="quiet">
              Sign out
            </button>
          </form>
        </div>
      ) : null}
    </header>
  );
}
