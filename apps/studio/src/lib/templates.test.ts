import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { labelOf, templateErrors, templateFields, templateFile, templateValuesFrom, type TemplateEntry } from './templates.js';

const template: TemplateEntry = {
  name: 'top-up',
  title: 'Airtime top-up',
  description: 'A customer buys airtime.',
  origin: 'chainwright',
  parameters: [
    { name: 'msisdn', description: "The customer's number", type: 'text', example: '254700000001' },
    { name: 'amount', description: 'How much', type: 'number', default: 50 },
    { name: 'network', description: 'The network', type: 'text', default: 'Safaricom', choices: ['Safaricom', 'Airtel'] },
  ],
};

describe('new test from a template (13.3)', () => {
  it('makes a field for each parameter: required without a default, a number box, a choice', () => {
    const [msisdn, amount, network] = templateFields(template);
    assert.deepEqual(msisdn, { id: 'tp-msisdn', name: 'v.msisdn', label: 'Msisdn', hint: "The customer's number", kind: 'text', choices: [], start: '', placeholder: 'For example 254700000001', required: true });
    assert.equal(amount?.kind, 'number');
    assert.equal(amount?.start, '50');
    assert.equal(amount?.required, false);
    assert.equal(amount?.hint, 'How much Leave as 50 unless your system differs.');
    assert.equal(network?.kind, 'choice');
    assert.deepEqual(network?.choices, ['Safaricom', 'Airtel']);
    assert.equal(labelOf('otherNumberChoice'), 'Other number choice');
  });

  it('sends only the parameters that were filled in', () => {
    const values = templateValuesFrom([
      ['project', 'payments'],
      ['v.msisdn', ' 254700000001 '],
      ['v.amount', ''],
      ['v.network', 'Airtel'],
    ]);
    assert.deepEqual(values, { msisdn: '254700000001', network: 'Airtel' });
  });

  it('checks the file the test is saved as', () => {
    assert.deepEqual(templateFile(' payments/top-up.flow.yaml '), { file: 'payments/top-up.flow.yaml' });
    assert.deepEqual(templateFile('/top-up.flow.yaml'), { file: 'top-up.flow.yaml' });
    assert.match((templateFile('top-up.yaml') as { problem: string }).problem, /must end in \.flow\.yaml/);
    assert.match((templateFile('../x.flow.yaml') as { problem: string }).problem, /inside the project folder/);
    assert.match((templateFile('') as { problem: string }).problem, /Give the file/);
  });

  it("puts the API's problems next to the fields they are about", () => {
    const errors = templateErrors(400, {
      error: {
        code: 'template_values',
        message: 'Some values are missing or wrong',
        details: { issues: [{ field: 'values.msisdn', message: 'Give msisdn.' }, { field: 'values', message: 'No parameter "colour".' }] },
      },
    });
    assert.deepEqual(errors, { fields: { 'v.msisdn': 'Give msisdn.' }, general: ['No parameter "colour".'] });
    assert.deepEqual(templateErrors(409, { error: { message: 'The template has mistakes.' } }), { fields: {}, general: ['The template has mistakes.'] });
  });
});
