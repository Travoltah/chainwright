import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { cronProblem, timezoneProblem } from './cron.js';

describe('cron expressions', () => {
  it('accepts the usual forms', () => {
    for (const ok of ['* * * * *', '0 6 * * 1-5', '*/15 8-18 * * MON-FRI', '0 0 1,15 * *', '30 2 * jan,jul sun', '0 0 * * 7', '5-55/10 * * * *']) {
      assert.equal(cronProblem(ok), undefined, ok);
    }
  });

  it('says how many fields are needed', () => {
    assert.match(cronProblem('0 6 * *') ?? '', /has 4 field\(s\); it needs 5: minute, hour/);
    assert.match(cronProblem('0 0 6 * * *') ?? '', /has 6 field\(s\)/);
    assert.match(cronProblem('  ') ?? '', /has 0 field\(s\)/);
  });

  it('names the field that is wrong', () => {
    assert.match(cronProblem('60 * * * *') ?? '', /The minute field .* 60 is outside 0-59/);
    assert.match(cronProblem('0 24 * * *') ?? '', /The hour field .* 24 is outside 0-23/);
    assert.match(cronProblem('0 0 0 * *') ?? '', /The day of month field .* 0 is outside 1-31/);
    assert.match(cronProblem('0 0 * FOO *') ?? '', /The month field .* "FOO" is not a number or a name such as JAN/);
    assert.match(cronProblem('0 0 * * 5-1') ?? '', /The day of week field .* the range 5-1 goes backwards/);
    assert.match(cronProblem('*/0 * * * *') ?? '', /step of 0/);
    assert.match(cronProblem('*/x * * * *') ?? '', /invalid step; write it like \*\/15/);
    assert.match(cronProblem('1- * * * *') ?? '', /not a number, a range like 1-5, or \*/);
  });
});

describe('time zones', () => {
  it('accepts IANA names and refuses others', () => {
    assert.equal(timezoneProblem('UTC'), undefined);
    assert.equal(timezoneProblem('Africa/Nairobi'), undefined);
    assert.match(timezoneProblem('Mars/Olympus') ?? '', /"Mars\/Olympus" is not a time zone this server knows/);
  });
});
