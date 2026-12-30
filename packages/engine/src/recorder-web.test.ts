/**
 * The web recorder in a real browser (build plan 17.1): a person's actions on a TodoMVC page become a flow that passes
 * when run, with people-style targets; typed secrets become references. Playwright plays the person. Needs Chromium:
 *   npx playwright-core install chromium chromium-headless-shell
 * and is skipped when it is not installed.
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { chromium } from 'playwright-core';
import { parseFlow } from '@chainwright/flow-schema';
import { createDefaultAdapters } from './adapters/registry.js';
import { parseWebConfig } from './adapters/web.js';
import { actionsYaml, looksSecret, recordInBrowser, secretName, toRecording } from './recorder.js';
import { runFlow } from './runner.js';

const browserInstalled = (() => {
  try {
    return existsSync(chromium.executablePath());
  } catch {
    return false;
  }
})();

/** TodoMVC, as the vanilla JavaScript version of the demo builds it: same markup, classes and behaviour. */
const TODOMVC = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>TodoMVC</title>
<style>
  .hidden { display: none } .toggle-all { width: 1px; height: 1px; opacity: 0; position: absolute }
  .todo-list li .destroy { display: none } .todo-list li:hover .destroy { display: inline }
  .completed label { text-decoration: line-through }
</style></head><body>
<section class="todoapp">
  <header class="header"><h1>todos</h1><input class="new-todo" placeholder="What needs to be done?" autofocus></header>
  <section class="main hidden">
    <input id="toggle-all" class="toggle-all" type="checkbox"><label for="toggle-all">Mark all as complete</label>
    <ul class="todo-list"></ul>
  </section>
  <footer class="footer hidden">
    <span class="todo-count"></span>
    <ul class="filters"><li><a href="#/">All</a></li><li><a href="#/active">Active</a></li><li><a href="#/completed">Completed</a></li></ul>
    <button class="clear-completed hidden">Clear completed</button>
  </footer>
</section>
<script>
  let todos = [];
  const $ = (s) => document.querySelector(s);
  const filter = () => (location.hash.replace('#/', '') || 'all');
  function render() {
    const shown = todos.filter((t) => filter() === 'all' || (filter() === 'active') === !t.completed);
    $('.todo-list').innerHTML = '';
    for (const t of shown) {
      const li = document.createElement('li');
      li.setAttribute('data-testid', 'todo-item');
      if (t.completed) li.className = 'completed';
      li.innerHTML = '<div class="view"><input class="toggle" type="checkbox"><label data-testid="todo-title"></label><button class="destroy"></button></div>';
      li.querySelector('label').textContent = t.title;
      const box = li.querySelector('.toggle');
      box.checked = t.completed;
      box.addEventListener('change', () => { t.completed = box.checked; render(); });
      li.querySelector('.destroy').addEventListener('click', () => { todos = todos.filter((x) => x !== t); render(); });
      $('.todo-list').appendChild(li);
    }
    const left = todos.filter((t) => !t.completed).length;
    $('.todo-count').textContent = left + (left === 1 ? ' item left' : ' items left');
    $('.main').classList.toggle('hidden', todos.length === 0);
    $('.footer').classList.toggle('hidden', todos.length === 0);
    $('.clear-completed').classList.toggle('hidden', !todos.some((t) => t.completed));
    $('#toggle-all').checked = todos.length > 0 && left === 0;
  }
  $('.new-todo').addEventListener('keydown', (e) => {
    const title = e.target.value.trim();
    if (e.key !== 'Enter' || !title) return;
    todos.push({ title, completed: false });
    e.target.value = '';
    render();
  });
  $('#toggle-all').addEventListener('change', (e) => { todos.forEach((t) => (t.completed = e.target.checked)); render(); });
  $('.clear-completed').addEventListener('click', () => { todos = todos.filter((t) => !t.completed); render(); });
  window.addEventListener('hashchange', render);
  render();
</script></body></html>`;

const SIGN_IN = `<!doctype html><title>Sign in</title><h1>Agent sign-in</h1>
<form onsubmit="event.preventDefault(); document.querySelector('#done').textContent = 'Signed in as ' + this.agent.value">
  <label>Agent ID <input name="agent"></label>
  <label for="pw">Password</label><input id="pw" type="password" name="password">
  <label>API token <input name="apiToken"></label>
  <select name="branch" aria-label="Branch"><option>Nairobi</option><option>Mombasa</option></select>
  <button type="submit">Sign in</button>
</form><p id="done"></p>`;

describe('Web recorder (browser)', { skip: browserInstalled ? false : 'Chromium is not installed' }, () => {
  let server: Server;
  let base = '';

  before(async () => {
    server = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(req.url?.startsWith('/sign-in') ? SIGN_IN : TODOMVC);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(() => {
    server?.closeAllConnections();
    server?.close();
  });

  const flowText = (actions: string): string => `flow: Recorded\nid: test.recorded\nsteps:\n  - id: recorded\n    channel: web\n    actions:\n${actions}\n`;

  it('records TodoMVC as people-style steps, and the flow passes when run (the 17.1 done-when)', async () => {
    const web = parseWebConfig({ baseUrl: base, actionTimeout: '3s', screenshots: 'off' });
    const recording = await recordInBrowser({
      url: '/',
      web,
      headless: true,
      drive: async (page) => {
        const todo = page.getByPlaceholder('What needs to be done?');
        await todo.click();
        await todo.pressSequentially('Buy milk');
        await todo.press('Enter');
        await todo.fill('Walk the dog');
        await todo.press('Enter');
        await page.locator('.todo-list li').first().locator('.toggle').check();
        await page.getByRole('link', { name: 'Completed' }).click();
        await page.getByRole('button', { name: 'Clear completed' }).click();
        await page.getByRole('link', { name: 'All' }).click();
      },
    });
    const yaml = actionsYaml(recording.actions, '      ');
    assert.equal(
      yaml,
      [
        '      - goto: /',
        '      - fill: { target: { placeholder: "What needs to be done?" }, value: Buy milk }',
        '      - press: { key: Enter, target: { placeholder: "What needs to be done?" } }',
        '      - fill: { target: { placeholder: "What needs to be done?" }, value: Walk the dog }',
        '      - press: { key: Enter, target: { placeholder: "What needs to be done?" } }',
        '      - check: { role: checkbox, nth: 1 }',
        '      - click: { role: link, name: Completed }',
        '      - click: { role: button, name: Clear completed }',
        '      - click: { role: link, name: All }',
      ].join('\n'),
      'typing is one fill per field; the click that focused the field is left out; no CSS',
    );
    assert.deepEqual(recording.secrets, []);

    // Run it, with a check of the result added, as a person would after recording.
    const { flow, issues } = parseFlow(flowText(`${yaml}\n      - expect: { target: { text: 1 item left }, visible: true }\n      - expect: { target: { text: Walk the dog }, visible: true }`));
    assert.ok(flow, JSON.stringify(issues));
    const adapters = createDefaultAdapters({ web });
    try {
      const result = await runFlow(flow, { adapters });
      assert.equal(result.status, 'passed', result.steps[0]?.message);
    } finally {
      await adapters.close();
    }
  });

  it('turns typed secrets into references, and records choices and buttons', async () => {
    const web = parseWebConfig({ baseUrl: base, screenshots: 'off' });
    const recording = await recordInBrowser({
      url: `${base}/sign-in`,
      web,
      headless: true,
      drive: async (page) => {
        await page.getByLabel('Agent ID').fill('40211');
        await page.getByLabel('Password').fill('hunter2');
        await page.getByLabel('API token').fill('not-really-a-token');
        await page.getByLabel('Branch').selectOption('Mombasa');
        await page.getByRole('button', { name: 'Sign in' }).click();
        await page.getByText('Signed in as 40211').waitFor();
      },
    });
    assert.deepEqual(recording.secrets, ['password', 'api_token']);
    assert.equal(
      actionsYaml(recording.actions),
      [
        '- goto: /sign-in',
        '- fill: { target: { label: Agent ID }, value: "40211" }',
        '- fill: { target: { label: Password }, value: "${secrets.password}" }',
        '- fill: { target: { label: API token }, value: "${secrets.api_token}" }',
        '- select: { target: { label: Branch }, option: Mombasa }',
        '- click: { role: button, name: Sign in }',
      ].join('\n'),
    );
    assert.doesNotMatch(JSON.stringify(recording), /hunter2|not-really-a-token/, 'secret values are not kept');
    const { flow, issues } = parseFlow(flowText(actionsYaml(recording.actions, '      ')));
    assert.ok(flow, JSON.stringify(issues));
  });
});

describe('recorded actions', () => {
  it('spots secrets by field and by value, and names them from the label', () => {
    assert.equal(looksSecret('x', { type: 'password', hint: '', autocomplete: '' }), true);
    assert.equal(looksSecret('1234', { type: 'text', hint: 'PIN', autocomplete: '' }), true);
    assert.equal(looksSecret('123456', { type: 'text', hint: 'Code', autocomplete: 'one-time-code' }), true);
    assert.equal(looksSecret('sk_live_abcdef1234567890', { type: 'text', hint: 'Reference', autocomplete: '' }), true);
    assert.equal(looksSecret('Buy milk', { type: 'text', hint: 'What needs to be done?', autocomplete: '' }), false);
    assert.equal(looksSecret('', { type: 'password', hint: '', autocomplete: '' }), false, 'an empty field is nothing to hide');
    assert.equal(secretName('API token', 'text', new Set()), 'api_token');
    assert.equal(looksSecret('abc', { type: 'text', hint: 'Code', names: 'user_password', autocomplete: '' }), true, 'the field name counts too');
    assert.equal(secretName('', 'password', new Set(['password'])), 'password_2');
    assert.equal(secretName('2FA code', 'text', new Set()), 'secret_2fa_code');
  });

  it('merges typing, keeps the start relative to the base address, and quotes what YAML needs', () => {
    const target = { label: 'Amount' };
    const r = toRecording(
      [
        { kind: 'fill', target, value: '5' },
        { kind: 'fill', target, value: '50' },
        { kind: 'press', key: 'Enter', target },
        { kind: 'fill', target, value: '500' },
        { kind: 'click', target: { role: 'button', name: 'Pay: now' } },
        { kind: 'press', key: 'Escape', target: null as unknown as { label: string } },
      ],
      { url: 'https://shop.test/pay?x=1', baseUrl: 'https://shop.test/' },
    );
    assert.equal(
      actionsYaml(r.actions),
      [
        '- goto: /pay?x=1',
        '- fill: { target: { label: Amount }, value: "50" }',
        '- press: { key: Enter, target: { label: Amount } }',
        '- fill: { target: { label: Amount }, value: "500" }',
        '- click: { role: button, name: "Pay: now" }',
        '- press: { key: Escape }',
      ].join('\n'),
    );
  });
});
