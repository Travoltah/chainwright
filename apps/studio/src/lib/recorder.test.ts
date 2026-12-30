import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { keyInput, mergeTyping, pagePoint, recordingFile } from './recorder.ts';

describe('recording in the studio', () => {
  it('maps a click on the picture to the page', () => {
    assert.deepEqual(pagePoint({ x: 320, y: 100 }, { width: 640, height: 400 }, { width: 1280, height: 800 }), { x: 640, y: 200 });
    assert.deepEqual(pagePoint({ x: 700, y: -5 }, { width: 640, height: 400 }, { width: 1280, height: 800 }), { x: 1279, y: 0 }, 'kept inside the page');
    assert.deepEqual(pagePoint({ x: 10, y: 10 }, { width: 0, height: 0 }, { width: 1280, height: 800 }), { x: 10, y: 10 });
  });

  it('sends characters, named keys and nothing for shortcuts', () => {
    assert.deepEqual(keyInput({ key: 'a' }), { type: 'type', text: 'a' });
    assert.deepEqual(keyInput({ key: ' ' }), { type: 'type', text: ' ' });
    assert.deepEqual(keyInput({ key: 'Enter' }), { type: 'press', key: 'Enter' });
    assert.equal(keyInput({ key: 'c', ctrlKey: true }), undefined);
    assert.equal(keyInput({ key: 'F5' }), undefined);
    assert.equal(keyInput({ key: 'Shift' }), undefined);
  });

  it('joins typing, keeping keys and clicks in place', () => {
    assert.deepEqual(
      mergeTyping([
        { type: 'type', text: '4' },
        { type: 'type', text: '0' },
        { type: 'press', key: 'Tab' },
        { type: 'type', text: 'x' },
        { type: 'click', x: 1, y: 2 },
      ]),
      [{ type: 'type', text: '40' }, { type: 'press', key: 'Tab' }, { type: 'type', text: 'x' }, { type: 'click', x: 1, y: 2 }],
    );
  });

  it('names the file to save to', () => {
    assert.deepEqual(recordingFile(' sign-in '), { file: 'sign-in.flow.yaml' });
    assert.deepEqual(recordingFile('agents/sign-in.yaml'), { file: 'agents/sign-in.flow.yaml' });
    assert.deepEqual(recordingFile('/a.flow.yaml'), { file: 'a.flow.yaml' });
    assert.match((recordingFile('../x') as { problem: string }).problem, /outside the project folder/);
    assert.match((recordingFile('') as { problem: string }).problem, /Name the test file/);
    assert.match((recordingFile('a*b') as { problem: string }).problem, /Use letters/);
  });
});
