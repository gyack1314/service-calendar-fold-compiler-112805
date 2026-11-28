import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parseSource } from '../src/parser.mjs';
import { compileDirectory } from '../src/compiler.mjs';

const inputs = fileURLToPath(new URL('../inputs/', import.meta.url));

async function loadParsed() {
  const zonesDoc = JSON.parse(await readFile(`${inputs}/zones.json`, 'utf8'));
  const opening = parseSource(await readFile(`${inputs}/rules/opening.time`, 'utf8'), 'rules/opening.time');
  const change = parseSource(await readFile(`${inputs}/rules/change.time`, 'utf8'), 'rules/change.time');
  return { zones: zonesDoc.zones, sources: { opening, change } };
}

test('管理员索引把缺时、重复时刻、冲突、替代、暂停各自归因到源声明', async () => {
  const { zones, sources } = await loadParsed();
  const compiled = compileDirectory(sources, zones, [0, 1700], { rootName: 'opening' });
  assert.equal(compiled.adminIndex.foldLocals[0].sourceRef, 'rules/opening.time#L3');
  assert.deepEqual(compiled.adminIndex.foldLocals[0].utcCandidates, [75, 135]);
  assert.equal(compiled.adminIndex.conflicts[0].attendant, 'k');
  assert.equal(compiled.adminIndex.suspensions[0].sourceRef, 'rules/opening.time#L6');
  assert.equal(compiled.adminIndex.replacements[0].ref, 'rules/opening.time#L7');
});

test('重复时间规则符合性：choose 两场都满足，默认 earlier 下 later 场标记为规则外选择', async () => {
  const { zones, sources } = await loadParsed();
  const compiled = compileDirectory(sources, zones, [0, 1700], { rootName: 'opening' });
  const [earlier, later] = compiled.slots.filter((slot) => slot.service === 'desk');
  assert.equal(earlier.recurrenceConformance.satisfied, true);
  assert.equal(later.recurrenceConformance.satisfied, true);
  assert.equal(later.recurrenceConformance.rule, 'choose');

  const onlyEarlier = compileDirectory(
    { base: parseSource('zone S on synthetic/H\nservice x@S once Day0 01:15..01:45 repeated earlier\n', 'b.time') },
    zones, [0, 1700], { rootName: 'base' },
  );
  assert.equal(onlyEarlier.slots[0].recurrenceConformance.satisfied, true);
  assert.equal(onlyEarlier.slots[0].foldMode, 'pick-earlier');
  assert.equal(onlyEarlier.slots[0].startUtc, 75);
});

test('回拨墙钟展开为两个独立场次，预约标记靠 occurrence 区分同一场身份', async () => {
  const { zones, sources } = await loadParsed();
  const compiled = compileDirectory(sources, zones, [0, 1700], { rootName: 'opening' });
  const desk = compiled.slots.filter((slot) => slot.service === 'desk');
  assert.equal(desk.length, 2);
  assert.deepEqual(desk.map((slot) => slot.startUtc), [75, 135]);
  assert.deepEqual(desk.map((slot) => slot.occurrence), ['earlier', 'later']);
  // 两个场次是不同身份，但来自同一条周期声明。
  assert.notEqual(desk[0].identity, desk[1].identity);
  assert.equal(desk[0].windowRef, desk[1].windowRef);
});

test('暂停只作用于被指定的 later 场次，earlier 场次保持开放', async () => {
  const { zones, sources } = await loadParsed();
  const compiled = compileDirectory(sources, zones, [0, 1700], { rootName: 'opening' });
  const [earlier, later] = compiled.slots.filter((slot) => slot.service === 'desk');
  assert.equal(earlier.status, 'open');
  assert.equal(later.status, 'partly-suspended');
  const suspended = later.fragments.find((piece) => piece.status === 'suspended');
  assert.deepEqual([suspended.startUtc, suspended.endUtc], [140, 155]);
  assert.equal(suspended.suspendedBy, 'rules/opening.time#L6');
  // 暂停来源与替代来源都可解释。
  assert.equal(suspended.replacement.ref, 'rules/opening.time#L7');
  assert.equal(suspended.replacement.available, false);
});

test('跨午夜开窗是单个连续 UTC 区间，不因换日期拆成两场', async () => {
  const { zones, sources } = await loadParsed();
  const compiled = compileDirectory(sources, zones, [0, 1700], { rootName: 'opening' });
  const late = compiled.slots.find((slot) => slot.service === 'late');
  assert.deepEqual([late.startUtc, late.endUtc], [1410, 1470]);
  assert.equal(late.fragments.length, 1);
  assert.equal(late.startWall, 'Day0 23:30');
  assert.equal(late.endWall, 'Day1 00:30');
});

test('不同站的开窗即使 UTC 重合也是两个服务，不做合并', async () => {
  const { zones, sources } = await loadParsed();
  const compiled = compileDirectory(sources, zones, [0, 1700], { rootName: 'opening' });
  const desk = compiled.slots.find((slot) => slot.service === 'desk' && slot.startUtc === 75);
  const park = compiled.slots.find((slot) => slot.service === 'park');
  assert.equal(desk.station, 'Harbor');
  assert.equal(park.station, 'Park');
  assert.notEqual(desk.identity, park.identity);
});

test('共享值守的两个 UTC 时段重合产生冲突并影响 bookable，冲突双方来源清楚', async () => {
  const { zones, sources } = await loadParsed();
  const compiled = compileDirectory(sources, zones, [0, 1700], { rootName: 'opening' });
  assert.equal(compiled.conflicts.length, 1);
  const conflict = compiled.conflicts[0];
  assert.equal(conflict.attendant, 'k');
  assert.deepEqual(conflict.overlapUtc, [90, 105]);
  const desk = compiled.slots.find((slot) => slot.service === 'desk' && slot.startUtc === 75);
  const park = compiled.slots.find((slot) => slot.service === 'park');
  assert.equal(desk.bookable, false);
  assert.equal(park.bookable, false);
});

test('补班开窗与原周期开窗在 UTC 重合时是两条声明、两个身份，且覆盖来源可解释', async () => {
  const { zones, sources } = await loadParsed();
  const compiled = compileDirectory(sources, zones, [0, 1700], { rootName: 'change' });
  const at75 = compiled.slots.filter((slot) => slot.service === 'desk' && slot.startUtc === 75);
  assert.equal(at75.length, 2);
  const refs = at75.map((slot) => slot.windowRef);
  assert.ok(refs.includes('rules/opening.time#L3'));
  assert.ok(refs.includes('rules/change.time#L2'));
  const morning = at75.find((slot) => slot.label === 'morning');
  assert.equal(morning.occurrence, 'unique');
  assert.equal(morning.foldMode, 'default-earlier');

  // 被覆盖的周期场在 allSlots 中保留，状态为 covered 并指向覆盖它的补班声明。
  const overlaid = compiled.allSlots.find(
    (slot) => slot.windowRef === 'rules/opening.time#L3' && slot.startUtc === 75,
  );
  assert.equal(overlaid.status, 'covered');
  assert.equal(overlaid.fragments[0].coveredBy, 'rules/change.time#L2');
  assert.equal(compiled.adminIndex.overlays[0].sourceRef, 'rules/change.time#L2');
});

test('修订目录中的暂停覆盖补 park 场次的后半段', async () => {
  const { zones, sources } = await loadParsed();
  const compiled = compileDirectory(sources, zones, [0, 1700], { rootName: 'change' });
  const park = compiled.slots.find((slot) => slot.service === 'park');
  assert.deepEqual([park.fragments[0].startUtc, park.fragments.at(-1).endUtc], [90, 135]);
  const suspended = park.fragments.find((piece) => piece.status === 'suspended');
  assert.deepEqual([suspended.startUtc, suspended.endUtc], [105, 135]);
  assert.equal(suspended.suspendedBy, 'rules/change.time#L3');
});

test('管理员可查询缺时与重复时刻及其来源声明', async () => {
  const { zones, sources } = await loadParsed();
  const compiled = compileDirectory(sources, zones, [0, 1700], { rootName: 'opening' });
  const gap = compiled.explain.at('Harbor', 390);
  assert.equal(gap.resolution, 'gap');
  assert.deepEqual(gap.candidates, []);
  const fold = compiled.explain.at('Harbor', 75);
  assert.equal(fold.resolution, 'fold');
  assert.deepEqual(fold.candidates, [75, 135]);
  assert.equal(fold.matchingSlots.length, 2);
  assert.ok(compiled.explain.folds.every((entry) => entry.ref.startsWith('rules/')));
});

test('可见时间之外的场次不出现在公开菜单，但 allSlots 仍可核对', async () => {
  const zones = {
    H: [[-1000, 10000, 0]],
  };
  const sources = {
    base: parseSource('zone S on synthetic/H\nservice x@S once Day0 01:00..02:00\nvisible x utc 0..30\n', 'base.time'),
  };
  const compiled = compileDirectory(sources, zones, [0, 200], { rootName: 'base' });
  assert.equal(compiled.slots.length, 0);
  assert.equal(compiled.allSlots.length, 1);
  assert.equal(compiled.allSlots[0].visible, false);
});

test('暂停与补班分层冲突时高层级覆盖，同层级按声明顺序裁决', async () => {
  const zones = { H: [[-1000, 10000, 0]] };
  const sources = {
    base: parseSource(
      'zone S on synthetic/H\nservice x@S once Day0 01:00..03:00\nsuspend x local Day0 01:30..02:00\nadd x@S local Day0 01:40..02:20\n',
      'base.time',
    ),
  };
  const compiled = compileDirectory(sources, zones, [0, 300], { rootName: 'base' });
  const add = compiled.allSlots.find((slot) => slot.windowRef.endsWith('L4'));
  // 暂停（层级40）高于补班（层级20），补班前 20 分钟被暂停。
  const suspended = add.fragments.find((piece) => piece.status === 'suspended');
  assert.deepEqual([suspended.startUtc, suspended.endUtc], [100, 120]);
  const open = add.fragments.filter((piece) => piece.status === 'open');
  assert.deepEqual([open[0].startUtc, open.at(-1).endUtc], [120, 140]);
});
