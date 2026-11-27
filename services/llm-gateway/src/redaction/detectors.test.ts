import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { findPii, luhn, validIban, validSaId, type PiiKind } from './detectors.js';

/** Text, then every value that must be found in it, with its kind. */
export const FOUND: [string, [PiiKind, string][]][] = [
  // Email
  ['Send the receipt to jane.doe@bank.co.ke please', [['email', 'jane.doe@bank.co.ke']]],
  ['{"email": "a.b+test@mail.example.org"}', [['email', 'a.b+test@mail.example.org']]],
  // Phone numbers (MSISDN)
  ['Call +254 712 345 678 after 5', [['phone', '+254 712 345 678']]],
  ['UK mobile +44 7700 900123.', [['phone', '+44 7700 900123']]],
  ['Pay from 254712345678 to the till', [['phone', '254712345678']]],
  ['dial 00254712345678', [['phone', '00254712345678']]],
  ['Her line is 0712345678', [['phone', '0712345678']]],
  ['or 0712 345 678 at home', [['phone', '0712 345 678']]],
  ['msisdn: 712345678', [['phone', '712345678']]],
  ['"phoneNumber": "+27821234567"', [['phone', '+27821234567']]],
  // National IDs
  ['National ID: 12345678', [['national_id', '12345678']]],
  ['id_number: "29876543"', [['national_id', '29876543']]],
  ['passport no A1234567 issued 2019', [['national_id', 'A1234567']]],
  ['NIN=12345678901', [['national_id', '12345678901']]],
  ['ID 8001015009087 on file', [['national_id', '8001015009087']]],
  ['SSN 123-45-6789', [['national_id', '123-45-6789']]],
  ['NI number AB 12 34 56 C', [['national_id', 'AB 12 34 56 C']]],
  // Accounts and cards
  ['IBAN GB82 WEST 1234 5698 7654 32 for transfers', [['account', 'GB82 WEST 1234 5698 7654 32']]],
  ['to DE89370400440532013000', [['account', 'DE89370400440532013000']]],
  ['card 4111 1111 1111 1111 exp 12/27', [['card', '4111 1111 1111 1111']]],
  ['5500-0000-0000-0004', [['card', '5500-0000-0000-0004']]],
  ['account no: 0123456789012', [['account', '0123456789012']]],
  ['acct #: 1234-5678-90', [['account', '1234-5678-90']]],
  ['"accountNumber": "00112233445566"', [['account', '00112233445566']]],
  // Names
  ['Greet Mr John Kamau by name', [['name', 'John Kamau']]],
  ['My name is Amina Odhiambo.', [['name', 'Amina Odhiambo']]],
  ['the customer Peter Otieno pays', [['name', 'Peter Otieno']]],
  ['{"firstName": "Grace", "lastName": "Wanjiru"}', [['name', 'Grace'], ['name', 'Wanjiru']]],
  ['full_name: Mary Anne Njeri\n', [['name', 'Mary Anne Njeri']]],
  // JSON inside a JSON string, as prompts often carry it
  ['{"notes":"{\\"lastName\\": \\"Wanjiru\\", \\"msisdn\\": \\"712345678\\"}"}', [['name', 'Wanjiru'], ['phone', '712345678']]],
  ['Dr. Achieng sent it', [['name', 'Achieng']]],
  ['Mrs Wanjirũ Ngũgĩ and Mr José Álvarez', [['name', 'Wanjirũ Ngũgĩ'], ['name', 'José Álvarez']]],
  ['"surname": "Ọlábísí"', [['name', 'Ọlábísí']]],
  // Several in one text
  [
    'Customer: Mrs Halima Yusuf, phone +255 754 123 456, email halima@example.com, account no 9876543210',
    [
      ['name', 'Halima Yusuf'],
      ['phone', '+255 754 123 456'],
      ['email', 'halima@example.com'],
      ['account', '9876543210'],
    ],
  ],
];

/** Text that must not be touched: test-automation language, dates, versions, expressions. */
export const NOT_PII: string[] = [
  'Check the response status is 200 within 30s',
  'Logged at 2024-01-15T10:30:00Z',
  'version 1.2.3 of the API, port 5432',
  'url: ${env.baseUrl}/users/1',
  'msisdn: ${data.msisdn}',
  'firstName: ${data.firstName}',
  'request id 550e8400-e29b-41d4-a716-446655440000',
  'name: Log in with the PIN',
  'flow: Customer Onboarding',
  'amount 1500.00 KES, fee 33.50',
  'timeout 120000 ms, retries 3',
  'Assert the body has 12 items and page 1 of 4',
  'The Account Holder screen shows a Save button',
  'step id: send-money, channel: api',
  'GET /v1/accounts/{accountId}/transactions?limit=50',
  'The Account page lists 3 items',
  'Passport photo upload, then ID check',
  'ninety 12345 apples',
  'phone number 12 on the list',
];

describe('PII detectors', () => {
  for (const [text, expected] of FOUND) {
    it(`finds ${expected.map(([k]) => k).join(', ')} in: ${text.replace(/\n/g, '\\n')}`, () => {
      assert.deepEqual(
        findPii(text).map((m) => [m.kind, m.value]),
        expected,
      );
    });
  }

  for (const text of NOT_PII) {
    it(`leaves alone: ${text}`, () => {
      assert.deepEqual(findPii(text), []);
    });
  }

  it('returns positions that cut out exactly the value', () => {
    const text = 'Mr John Kamau, 0712345678';
    for (const m of findPii(text)) assert.equal(text.slice(m.start, m.end), m.value);
  });

  it('runs only the kinds asked for', () => {
    assert.deepEqual(findPii('jane@x.org 0712345678', ['phone']).map((m) => m.kind), ['phone']);
  });

  it('checks numbers before calling them PII', () => {
    assert.equal(luhn('4111111111111112'), false);
    assert.equal(validIban('GB82 WEST 1234 5698 7654 33'), false);
    assert.equal(validSaId('8013015009087'), false, 'month 13');
    assert.deepEqual(findPii('card 4111 1111 1111 1112'), [], 'fails Luhn, so not a card');
  });
});
