import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseSource, SyntaxError } from '../src/parser.mjs';

const source = `# 注释行
zone Harbor on synthetic/H
service desk@Harbor weekly Day0 01:15..01:45 repeated choose
service late@Harbor weekly Day0 23:30..next 00:30
service park@Park once Day0 02:00..02:45
suspend desk local Day0 01:20..01:35 occurrence later
replace desk by park within suspension
staff k supports desk, park
`;

test('解析全部声明类型并保留来源行号', () => {
  const parsed = parseSource(source, 'rules/opening.time');
  assert.equal(parsed.extends, null);
  const kinds = parsed.declarations.map((d) => d.kind);
  assert.deepEqual(kinds, ['zone', 'window-weekly', 'window-weekly', 'window-once', 'suspend', 'replace', 'staff']);
  const weekly = parsed.declarations[1];
  assert.deepEqual([weekly.day, weekly.start, weekly.end, weekly.nextDay, weekly.repeated], [0, 75, 105, false, 'choose']);
  assert.equal(weekly.line, 3);
  const late = parsed.declarations[2];
  assert.equal(late.nextDay, true);
  assert.equal(late.end, 30);
});

test('暂停的 occurrence 被保留，替代关系可被编译器读取', () => {
  const parsed = parseSource(source, 'x');
  const suspend = parsed.declarations.find((d) => d.kind === 'suspend');
  assert.equal(suspend.occurrence, 'later');
  const replace = parsed.declarations.find((d) => d.kind === 'replace');
  assert.equal(replace.service, 'desk');
  assert.equal(replace.replacement, 'park');
});

test('修订源解析 extend 与 add 补班', () => {
  const parsed = parseSource(`extend opening
add desk@Harbor local Day0 01:15..01:45 occurrence earlier label morning
suspend park local Day0 02:15..02:45
`, 'rules/change.time');
  assert.equal(parsed.extends, 'opening');
  const add = parsed.declarations.find((d) => d.kind === 'window-once');
  assert.equal(add.label, 'morning');
  assert.equal(add.occurrence, 'earlier');
});

test('语法错误带文件名与行号', () => {
  assert.throws(() => parseSource('service desk@Harbor monthly Day0 01:00..02:00\n', 'bad.time'), (error) => {
    assert.ok(error instanceof SyntaxError);
    assert.match(error.message, /bad\.time:1/);
    return true;
  });
  assert.throws(() => parseSource('suspend desk local Day0 02:00..01:00\n', 'bad.time'), /终点必须晚于起点/);
  assert.throws(() => parseSource('add desk Harbor local Day0 01:00..02:00\n', 'bad.time'), /名称@站点/);
});

test('单次开窗也可以带 repeated 规则，用于声明回拨时选哪一次', () => {
  const parsed = parseSource('service x@S once Day1 01:00..02:00 repeated earlier\n', 'ok.time');
  assert.equal(parsed.declarations[0].repeated, 'earlier');
});

test('UTC 可见时间解析', () => {
  const parsed = parseSource('visible desk utc 60..900\n', 'v.time');
  const declaration = parsed.declarations[0];
  assert.equal(declaration.kind, 'visible');
  assert.equal(declaration.service, 'desk');
  assert.deepEqual([declaration.start, declaration.end], [60, 900]);
});
