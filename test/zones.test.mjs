import assert from 'node:assert/strict';
import { test } from 'node:test';
import { localAt, localCoverage, normalizeSegments, resolveEndWall, resolveWall } from '../src/zones.mjs';
import { DAY } from '../src/time.mjs';

const harbor = normalizeSegments([
  [-1000, 120, 0],
  [120, 420, -60],
  [420, 10000, 0],
], 'H');
const park = normalizeSegments([[-1000, 10000, 30]], 'P');

test('唯一墙钟时间只对应一个 UTC 时刻', () => {
  const result = resolveWall(harbor, 30);
  assert.equal(result.kind, 'unique');
  assert.deepEqual(result.candidates.map((c) => c.utc), [30]);
});

test('时钟回拨的同一墙钟对应两个 UTC 时刻，按先早后晚排序', () => {
  const result = resolveWall(harbor, 75);
  assert.equal(result.kind, 'fold');
  assert.deepEqual(result.candidates.map((c) => c.utc), [75, 135]);
  assert.deepEqual(result.candidates.map((c) => c.offset), [0, -60]);
});

test('时钟前跳的缺失墙钟没有任何 UTC 时刻并给出洞边界', () => {
  const result = resolveWall(harbor, 390);
  assert.equal(result.kind, 'gap');
  assert.deepEqual(result.candidates, []);
  assert.deepEqual(result.gap, { fromUtc: 420, toUtc: 420, localFrom: 360, localTo: 420 });
});

test('固定偏移时区恒为唯一解析', () => {
  const result = resolveWall(park, 125);
  assert.equal(result.kind, 'unique');
  assert.equal(result.candidates[0].utc, 95);
  assert.equal(localAt(park, 95).local, 125);
});

test('跨午夜场次的终点按次日墙钟解析，仍是单个连续区间', () => {
  const startLocal = 23 * 60 + 30;
  const end = resolveEndWall(harbor, startLocal, 30, true);
  assert.equal(end.shifted, false);
  const endUtc = end.candidates[0].utc;
  const startUtc = resolveWall(harbor, startLocal).candidates[0].utc;
  assert.equal(endUtc - startUtc, 60);
  assert.equal(end.local, startLocal + DAY - (startLocal % DAY) + 30);
});

test('终点落在缺失段时前移到跳变后首个有效时刻并标记 shifted', () => {
  // 取一个起点在跳变前、终点恰好落入 360..420 缺失段的场景。
  const end = resolveEndWall(harbor, 300, 390 - 0, false);
  assert.equal(end.kind, 'gap-shift');
  assert.equal(end.shifted, true);
  assert.equal(end.local, 420);
});

test('非法时区表（重叠/留空/反向）被拒绝', () => {
  assert.throws(() => normalizeSegments([[0, 10, 0], [12, 20, 0]], 'X'), /首尾相接/);
  assert.throws(() => normalizeSegments([[0, -10, 0]], 'X'), /左闭右开/);
  assert.throws(() => normalizeSegments([], 'X'), /缺少分段/);
});

test('覆盖范围查询用于跳过表外墙钟', () => {
  assert.deepEqual(localCoverage(harbor), [-1000, 10000]);
});
