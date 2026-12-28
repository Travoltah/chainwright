import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';
import { parseFlow } from './parse.js';
import { parseTemplate, renderTemplate, templateValues, type Template } from './template.js';

const source = `# Tops up airtime.
template:
  name: top-up
  title: Airtime top-up
  description: A customer buys airtime.
  parameters:
    - name: msisdn
      description: The customer's number
      example: "254700000001"
    - name: amount
      description: How much airtime
      type: number
      default: 50
    - name: network
      description: The mobile network
      default: Safaricom
      choices: [Safaricom, Airtel]

flow: Top up {{amount}} on {{network}}
id: airtime.top-up
context:
  msisdn: "{{msisdn}}"
  amount: "{{amount}}"
steps:
  # Buy it
  - id: buy
    channel: api
    request: { url: "\${env.core}/topups", method: POST, body: { msisdn: "\${msisdn}", amount: "\${amount}" } }
    assert: { status: 201 }
`;

const read = (text = source): Template => {
  const r = parseTemplate(text, 'top-up');
  assert.deepEqual(r.issues, []);
  assert.ok(r.template);
  return r.template;
};

describe('process templates (13.1)', () => {
  it('reads the name, title, description and parameters', () => {
    const t = read();
    assert.equal(t.name, 'top-up');
    assert.equal(t.title, 'Airtime top-up');
    assert.deepEqual(
      t.parameters.map((p) => [p.name, p.type, p.default ?? null, p.example ?? null]),
      [
        ['msisdn', 'text', null, '254700000001'],
        ['amount', 'number', 50, null],
        ['network', 'text', 'Safaricom', null],
      ],
    );
  });

  it('makes a valid flow: values filled in, numbers as numbers, ${...} left for the run, comments kept', () => {
    const out = renderTemplate(source, read(), { msisdn: '254711111111', amount: '75' });
    assert.ok('content' in out, JSON.stringify(out));
    assert.match(out.content, /^# Made from the top-up template with cw new\. Review the values, then run it\.\n\n# Tops up airtime\.\n\nflow: Top up 75 on Safaricom\n/);
    assert.match(out.content, /\n {2}msisdn: "254711111111"\n {2}amount: 75\n/);
    assert.match(out.content, /# Buy it\n/);
    assert.match(out.content, /amount: "\$\{amount\}"/);
    const fromStudio = renderTemplate(source, read(), { msisdn: '254711111111' }, { madeWith: 'the studio' });
    assert.ok('content' in fromStudio);
    assert.match(fromStudio.content, /^# Made from the top-up template with the studio\. /);
    assert.doesNotMatch(out.content, /template:|\{\{/);
    const flow = parseFlow(out.content);
    assert.deepEqual(flow.issues.filter((i) => i.level === 'error'), []);
    assert.equal(flow.flow?.context?.['amount'], 75);
  });

  it('says what to give instead of a missing, unknown or wrong value', () => {
    const t = read();
    const give = "Give msisdn: The customer's number (for example 254700000001).";
    assert.deepEqual(templateValues(t, {}), { problems: [give], byParameter: { msisdn: give } });
    assert.deepEqual(templateValues(t, { msisdn: '2547', amount: 'lots', network: 'Telkom', colour: 'red' }), {
      problems: ['The top-up template has no parameter "colour". Its parameters: msisdn, amount, network.', 'amount must be a number, not "lots".', 'network must be one of Safaricom, Airtel, not "Telkom".'],
      byParameter: { amount: 'amount must be a number, not "lots".', network: 'network must be one of Safaricom, Airtel, not "Telkom".' },
    });
    assert.deepEqual(templateValues(t, { msisdn: 'a\nb' }), { problems: ['msisdn must be one line.'], byParameter: { msisdn: 'msisdn must be one line.' } });
  });

  it('finds mistakes in a template, in plain words', () => {
    const problems = (text: string, name = 'top-up') => parseTemplate(text, name).issues.map((i) => i.message);
    assert.deepEqual(problems('flow: X\nid: x\nsteps: []\n'), ['A template starts with a template: section (name, title, description, parameters)']);
    assert.deepEqual(problems(source, 'airtime'), ['The template is named "top-up" but its file is airtime.template.yaml; make them the same']);
    assert.deepEqual(problems(source.replace('{{network}}', '{{netwrk}}')), ['{{netwrk}} is used but not listed under template.parameters', 'Parameter "network" is listed but the flow never uses {{network}}']);
    assert.deepEqual(problems(source.replace('      example: "254700000001"\n', '')), ['Parameter "msisdn" needs a default or an example, so the template can be checked']);
    const unquoted = parseTemplate(source.replace('msisdn: "{{msisdn}}"', 'msisdn: {{msisdn}}'), 'top-up').issues;
    assert.deepEqual(unquoted.map((i) => [i.message, i.line]), [['A value that starts with {{ must be quoted, for example "{{amount}}"', 22]]);
    assert.match(problems(source.replace('id: airtime.top-up\n', ''))[0] ?? '', /^With the defaults and examples, the flow is not valid: /);
  });

  it('checks every template Chainwright ships, and each makes a valid flow', async () => {
    const folder = new URL('../../../templates/', import.meta.url);
    const names = (await readdir(folder)).filter((n) => n.endsWith('.template.yaml')).map((n) => n.slice(0, -'.template.yaml'.length));
    assert.deepEqual(names.sort(), ['airtime-top-up', 'cash-out', 'kyc-upgrade', 'loan-disbursement', 'p2p-transfer', 'sim-swap-check']);
    for (const name of names) {
      const text = await readFile(new URL(`${name}.template.yaml`, folder), 'utf8');
      const r = parseTemplate(text, name);
      assert.deepEqual(r.issues, [], name);
      assert.ok(r.template);
      const examples = Object.fromEntries(r.template.parameters.flatMap((p) => (p.default === undefined && p.example !== undefined ? [[p.name, String(p.example)]] : [])));
      const made = renderTemplate(text, r.template, examples);
      assert.ok('content' in made, name);
      assert.deepEqual(parseFlow(made.content).issues, [], name);
    }
  });
});
