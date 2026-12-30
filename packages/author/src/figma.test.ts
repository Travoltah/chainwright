import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { describeDesign, FigmaError, parseFigmaLink, readFigmaDesign, type FigmaFile } from './figma.js';
import { buildStepPrompt } from './prompt.js';
import { parseFlow } from '@chainwright/flow-schema';

/** A Figma file as GET /v1/files/:key returned it, trimmed: four linked screens, an archive page and a hidden layer. */
const recorded = JSON.parse(readFileSync(new URL('../fixtures/agent-portal.figma.json', import.meta.url), 'utf8')) as FigmaFile;
const KEY = 'AbCdEf1234567890';

const fakeFetch = (status: number, body: unknown, seen?: { url?: string; token?: string | null }): typeof fetch =>
  (async (url: string | URL | Request, init?: RequestInit) => {
    if (seen) {
      seen.url = String(url);
      seen.token = new Headers(init?.headers).get('x-figma-token');
    }
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;

describe('Figma designs for the Author', () => {
  it('reads file keys and frames from Figma links', () => {
    assert.deepEqual(parseFigmaLink(`https://www.figma.com/design/${KEY}/Agent-portal?node-id=1-20&t=x`), { fileKey: KEY, nodeId: '1:20' });
    assert.deepEqual(parseFigmaLink(`https://www.figma.com/proto/${KEY}/Agent-portal?starting-point-node-id=1-2`), { fileKey: KEY, nodeId: '1:2' });
    assert.deepEqual(parseFigmaLink(`https://figma.com/file/${KEY}/Old`), { fileKey: KEY });
    assert.deepEqual(parseFigmaLink(KEY), { fileKey: KEY });
    assert.throws(() => parseFigmaLink('https://example.com/design/abc'), /not a link to a Figma file/);
    assert.throws(() => parseFigmaLink('agent portal'), /not a Figma link\. Copy the link from Figma/);
  });

  it('outlines the prototype from its starting screen, following its links', () => {
    const outline = describeDesign(recorded);
    assert.match(outline, /^Prototype "Agent portal", page "Agent portal", starting at screen "Sign in"\./);
    const screens = [...outline.matchAll(/^Screen "([^"]+)"/gm)].map((m) => m[1]);
    assert.deepEqual(screens, ['Sign in', 'Home', 'Cash out', 'Confirm cash out'], 'in the order the links reach them; the archive page is not used');
    assert.match(outline, /Screen "Sign in" \(start\)\n {2}- text "Agent sign-in"\n {2}- component "Text field" named "Agent ID"\n {4}- text "Agent ID"\n {4}- text "Enter your agent ID"/);
    assert.match(outline, /- "Log in" \(component "Button\/Primary"\): on click goes to screen "Home"/);
    assert.match(outline, /- "Forgot your ID\?" \(text "Forgot link"\): on click opens https:\/\/help\.example\.test\/agent-id/);
    assert.match(outline, /- "Back" \(vector "Back"\): on click goes back/);
    assert.match(outline, /on click opens the overlay screen "Confirm cash out"/);
    assert.match(outline, /- "Yes, cash out" \(component "Button\/Primary"\): on click goes to screen "Home"/, 'the older transitionNodeID link');
    assert.match(outline, /- text "Welcome back, agent"/, 'text inside groups, on one line');
    assert.doesNotMatch(outline, /Maintenance tonight/, 'hidden layers are left out');
    assert.doesNotMatch(outline, /Label|Placeholder/, 'layer names of plain texts are not shown');

    assert.match(describeDesign(recorded, '1:33'), /starting at screen "Cash out"\./, 'a link to a frame starts there');
    assert.equal(describeDesign({ name: 'Empty', document: { id: '0:0', name: 'Document', type: 'DOCUMENT', children: [] } }), 'The Figma file "Empty" has no pages.');
  });

  it('reads a file with the token, and explains what went wrong in plain words', async () => {
    const seen: { url?: string; token?: string | null } = {};
    const design = await readFigmaDesign({ link: `https://www.figma.com/design/${KEY}/x?node-id=1-2`, token: 'figd_test', apiUrl: 'http://figma.test/', fetch: fakeFetch(200, recorded, seen) });
    assert.equal(seen.url, `http://figma.test/v1/files/${KEY}`);
    assert.equal(seen.token, 'figd_test');
    assert.deepEqual([design.name, design.source], ['Agent portal', `figma:${KEY}?node-id=1:2`]);
    assert.match(design.outline, /Screen "Sign in" \(start\)/);

    const fails = async (status: number) => readFigmaDesign({ link: KEY, token: 't', fetch: fakeFetch(status, { status, err: 'x' }) });
    await assert.rejects(fails(403), (e: Error) => e instanceof FigmaError && /Figma refused the token \(HTTP 403\)\. Use a personal access token with "File content: read"/.test(e.message));
    await assert.rejects(fails(404), /Figma has no file AbCdEf1234567890, or the token's account cannot open it/);
    await assert.rejects(fails(429), /Wait a minute and try again/);
    await assert.rejects(fails(500), /Figma answered HTTP 500/);
    const down = (async () => {
      throw new Error('connect ECONNREFUSED');
    }) as unknown as typeof fetch;
    await assert.rejects(readFigmaDesign({ link: KEY, token: 't', fetch: down }), /Could not reach Figma at https:\/\/api\.figma\.com: connect ECONNREFUSED/);
  });

  it('shows the design to web steps as data, with or without the real page', () => {
    const { flow } = parseFlow(['flow: Design', 'id: t.design', 'steps:', '  - id: sign_in', '    channel: web', '    intent: Sign in as agent 40211'].join('\n'));
    assert.ok(flow);
    const design = { name: 'Agent portal', source: `figma:${KEY}`, outline: describeDesign(recorded) };
    const available = { envKeys: [], secretNames: [], dataColumns: [] };
    const only = buildStepPrompt({ flow, phase: 'steps', index: 0, available, grounding: { design } });
    assert.match(only, /the page may not be built yet\. This is its design, from Figma\./);
    assert.match(only, /<design source="figma:AbCdEf1234567890" name="Agent portal">\nPrototype "Agent portal"/);
    assert.match(only, /<\/design>$/);
    assert.doesNotMatch(only, /keep confidence below 0\.6/);
    const both = buildStepPrompt({ flow, phase: 'steps', index: 0, available, grounding: { design, page: { url: 'https://portal.test/sign-in', title: 'Sign in', snapshot: '- button "Log in"' } } });
    assert.match(both, /<\/page_snapshot>\n\nThe design of these screens, from Figma\. The page snapshot above wins where they differ:/);
  });
});
