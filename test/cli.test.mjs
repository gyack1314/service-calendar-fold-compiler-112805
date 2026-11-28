import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const inputs = fileURLToPath(new URL('../inputs/', import.meta.url));

function run(args) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
}

test('run 子命令输出完整操作序列的可读 JSON', () => {
  const result = run(['run', inputs]);
  assert.equal(result.status, 0, result.stderr);
  const out = JSON.parse(result.stdout);
  const decisions = out.trace.filter((step) => step.op === 'book').map((step) => [step.requestId, step.result.decision]);
  assert.deepEqual(decisions, [['b1', 'blocked'], ['b4', 'unavailable'], ['b2', 'accepted']]);
  assert.ok(out.trace.some((step) => step.op === 'lookup' && step.bookingId === 'b1'));
});

test('compile 子命令只输出指定命名目录', () => {
  const result = run(['compile', 'change', inputs]);
  assert.equal(result.status, 0, result.stderr);
  const out = JSON.parse(result.stdout);
  assert.deepEqual(out.catalogOrder, ['opening', 'change']);
  assert.ok(out.slots.some((slot) => slot.label === 'morning'));
});

test('probe 子命令同时给出 gap 与 fold 探针结论', () => {
  const result = run(['probe', inputs]);
  assert.equal(result.status, 0, result.stderr);
  const out = JSON.parse(result.stdout);
  assert.equal(out.gapProbe.resolution, 'gap');
  assert.deepEqual(out.gapProbe.candidates, []);
  assert.equal(out.foldProbe.resolution, 'fold');
  assert.deepEqual(out.foldProbe.candidates, [75, 135]);
});

test('未知命令以非零状态退出并打印中文错误', () => {
  const result = run(['frobnicate']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /未知命令/);
});
