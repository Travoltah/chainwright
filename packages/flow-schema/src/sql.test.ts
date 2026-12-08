import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { compileNamedParams, findNamedParams } from './sql.js';

describe('compileNamedParams', () => {
  it('turns :name into numbered placeholders and reuses numbers for repeated names', () => {
    assert.deepEqual(compileNamedParams('SELECT * FROM t WHERE a = :msisdn AND b > :min OR c = :msisdn'), {
      text: 'SELECT * FROM t WHERE a = $1 AND b > $2 OR c = $1',
      names: ['msisdn', 'min'],
    });
  });

  it('leaves casts, quoted text, identifiers and comments alone', () => {
    const sql = [
      "SELECT :a::int + 1, amount::numeric, ':not_param', 'it''s :x', \"col:y\"",
      '-- a comment with :ignored',
      '/* block :ignored too */ FROM t WHERE id = :id',
    ].join('\n');
    const { text, names } = compileNamedParams(sql);
    assert.deepEqual(names, ['a', 'id']);
    assert.match(text, /^SELECT \$1::int \+ 1, amount::numeric, ':not_param', 'it''s :x', "col:y"/);
    assert.match(text, /-- a comment with :ignored\n/);
    assert.match(text, /WHERE id = \$2$/);
  });

  it('skips dollar-quoted text', () => {
    assert.deepEqual(findNamedParams('SELECT $$ :no $$, $body$ :no $body$, :yes'), ['yes']);
  });

  it('ignores a lone colon and colons before digits', () => {
    assert.deepEqual(findNamedParams("SELECT '10:30', 1 : 2, :1"), []);
  });

  it('writes one ? per use for MySQL, and skips backtick-quoted names', () => {
    const { text, names } = compileNamedParams("SELECT :a + :b, :a * 2, `odd:name`, ':no' FROM t WHERE x = :b", 'question');
    assert.equal(text, "SELECT ? + ?, ? * 2, `odd:name`, ':no' FROM t WHERE x = ?");
    assert.deepEqual(names, ['a', 'b', 'a', 'b']);
    assert.deepEqual(findNamedParams('SELECT :a, :a, `x:y`'), ['a']);
  });

  it('writes @p1 for SQL Server, reusing a number, and skips bracketed names', () => {
    const { text, names } = compileNamedParams('SELECT :a + :b, :a * 2, [odd:name], @local FROM t WHERE x = :b', 'at');
    assert.equal(text, 'SELECT @p1 + @p2, @p1 * 2, [odd:name], @local FROM t WHERE x = @p2');
    assert.deepEqual(names, ['a', 'b']);
  });

  it('writes :p1 for Oracle, reusing a number', () => {
    const { text, names } = compileNamedParams("SELECT :a + :b, :a * 2, ':no' FROM dual WHERE x = :b", 'colon');
    assert.equal(text, "SELECT :p1 + :p2, :p1 * 2, ':no' FROM dual WHERE x = :p2");
    assert.deepEqual(names, ['a', 'b']);
  });
});
