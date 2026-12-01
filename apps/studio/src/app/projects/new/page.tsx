import Link from 'next/link';
import { Shell } from '../../../components/Shell';
import { NewProjectForm } from '../../../components/forms';
import { can, notAllowed } from '../../../lib/access';
import { whoAmI } from '../../../server/studio';

export const dynamic = 'force-dynamic';

export default async function NewProject() {
  const me = await whoAmI('/projects/new');
  return (
    <Shell me={me} current="projects">
      <p className="crumbs">
        <Link href="/">Projects</Link> / New project
      </p>
      <div className="pagehead">
        <div>
          <h1>New project</h1>
          <p>A project holds the tests for one product or team, and the environments they run against.</p>
        </div>
      </div>
      {can(me, 'projects.create') ? (
        <NewProjectForm />
      ) : (
        <p className="problem" role="alert">
          {notAllowed(me, 'create projects')}
        </p>
      )}
    </Shell>
  );
}
