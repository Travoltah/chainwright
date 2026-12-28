import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { BUILT_IN_TEMPLATES, findTemplates, loadTemplate } from './templates.js';

describe('finding templates (13.1, 13.3)', () => {
  it("finds Chainwright's own, and a folder given first hides one of the same name", async () => {
    const own = await mkdtemp(join(tmpdir(), 'cw-templates-'));
    try {
      await writeFile(join(own, 'cash-out.template.yaml'), 'template: {}\n');
      await writeFile(join(own, 'notes.yaml'), 'not a template\n');
      const found = await findTemplates([own, join(own, 'missing'), BUILT_IN_TEMPLATES]);
      assert.equal(found.get('cash-out'), join(own, 'cash-out.template.yaml'));
      assert.ok(found.get('p2p-transfer')?.startsWith(BUILT_IN_TEMPLATES.replace(/[\\/]$/, '')));
      assert.ok(!found.has('notes'));
      const broken = await loadTemplate('cash-out', join(own, 'cash-out.template.yaml'));
      assert.equal(broken.template, undefined);
      assert.ok(broken.issues.length > 0);
      const real = await loadTemplate('p2p-transfer', found.get('p2p-transfer') ?? '');
      assert.equal(real.template?.title, 'P2P transfer');
    } finally {
      await rm(own, { recursive: true, force: true });
    }
  });
});
