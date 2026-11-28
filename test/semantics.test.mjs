import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseSource } from '../src/parser.mjs';
import { compileDirectory } from '../src/compiler.mjs';

// 与 inputs/zones.json 的 Harbor 同构：0..120 偏移 0，120..420 偏移 -60，之后偏移 0。
const zones = {
  H: [[-1000, 120, 0], [120, 420, -60], [420, 10000, 0]],
  P: [[-1000, 10000, 30]],
};

test('开窗起点落在 gap 时该声明在该本地时间缺失并进入缺时审计', () => {
  const sources = {
    base: parseSource('zone S on synthetic/H\nservice x@S once Day0 06:30..07:00\n', 'base.time'),
  };
  const compiled = compileDirectory(sources, zones, [0, 1000]);
  assert.equal(compiled.slots.length, 0);
  assert.equal(compiled.explain.missing.length, 1);
  assert.equal(compiled.explain.missing[0].reasonCode ?? compiled.explain.missing[0].kind, 'missing-local');
  assert.equal(compiled.explain.missing[0].local, 390);
});

test('替代服务在暂停的 UTC 区间内真有开放片段时给出可预约替代选项与来源', () => {
  const sources = {
    base: parseSource(
      'zone Harbor on synthetic/H\nzone Park on synthetic/P\n'
        + 'service desk@Harbor once Day0 01:00..02:00\n'
        + 'service park@Park once Day0 01:30..02:30\n'
        + 'suspend desk local Day0 01:20..01:40\n'
        + 'replace desk by park within suspension\n',
      'base.time',
    ),
  };
  const compiled = compileDirectory(sources, zones, [0, 1000]);
  const desk = compiled.allSlots.find((slot) => slot.service === 'desk');
  const suspendedPieces = desk.fragments.filter((piece) => piece.status === 'suspended');
  assert.equal(suspendedPieces.length, 2);
  // 第一段暂停落在 park 开放区间内，替代可用且来源清楚。
  assert.equal(suspendedPieces[0].replacement.available, true);
  assert.equal(suspendedPieces[0].replacement.options[0].service, 'park');
  assert.equal(suspendedPieces[0].replacement.options[0].station, 'Park');
  // park 结束后的第二段暂停没有替代覆盖，必须如实标记不可用。
  assert.equal(suspendedPieces[1].replacement.available, false);
  assert.deepEqual(suspendedPieces[1].replacement.options, []);
  assert.ok(compiled.replacementLinks.length >= 1);
});

test('行内 visible 与服务级 visible 取交集，窗口外片段不公开但可内部核对', () => {
  const sources = {
    base: parseSource(
      'zone S on synthetic/H\nservice x@S once Day0 01:00..03:00 visible utc 0..90\nvisible x utc 30..200\n',
      'base.time',
    ),
  };
  const compiled = compileDirectory(sources, { H: zones.H }, [0, 300]);
  // 交集 30..90 非空，场次仍公开；完全不相交的情形应为不可见。
  assert.equal(compiled.slots.length, 1);
  const disjoint = compileDirectory(
    { base: parseSource('zone S on synthetic/H\nservice y@S once Day0 01:00..02:00 visible utc 0..10\nvisible y utc 100..200\n', 'b.time') },
    { H: zones.H },
    [0, 300],
  );
  assert.equal(disjoint.slots.length, 0);
  assert.equal(disjoint.allSlots[0].visible, false);
});

test('repeated earlier 规则自动选较早一次，不再要求客户选择', () => {
  const sources = {
    base: parseSource('zone S on synthetic/H\nservice x@S once Day0 01:15..01:45 repeated earlier\n', 'base.time'),
  };
  const compiled = compileDirectory(sources, zones, [0, 1000]);
  assert.equal(compiled.slots.length, 1);
  assert.equal(compiled.slots[0].startUtc, 75);
  assert.equal(compiled.slots[0].foldMode, 'pick-earlier');
});

test('未知站点/未知时区/未知服务的声明给出可定位的编译错误', () => {
  assert.throws(
    () => compileDirectory(
      { base: parseSource('zone S on synthetic/NOPE\nservice x@S once Day0 01:00..02:00\n', 'b.time') },
      zones, [0, 100],
    ),
    /synthetic\/NOPE/,
  );
  assert.throws(
    () => compileDirectory(
      { base: parseSource('service x@Ghost once Day0 01:00..02:00\n', 'b.time') },
      zones, [0, 100],
    ),
    /没有 zone 声明/,
  );
  assert.throws(
    () => compileDirectory(
      { base: parseSource('zone S on synthetic/H\nsuspend ghost local Day0 01:00..01:30\n', 'b.time') },
      zones, [0, 100],
    ),
    /未在任何站点声明/,
  );
});
