import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parseSource } from '../src/parser.mjs';
import { DirectoryService, loadWorkspace, runRequests } from '../src/directory.mjs';
import { recheckBooking, validateBooking } from '../src/booking.mjs';

const inputs = fileURLToPath(new URL('../inputs/', import.meta.url));

async function serviceFor(rootName) {
  const workspace = await loadWorkspace(inputs);
  const rangeUTC = workspace.zonesDoc.rangeUTC;
  const service = new DirectoryService({ zones: workspace.zones, parsedSources: workspace.parsedSources, rangeUTC });
  return { service, compiled: service.compile(rootName), rangeUTC };
}

test('回拨墙钟且未指定 occurrence 时返回歧义并列出两场供追问客户', async () => {
  const { compiled } = await serviceFor('opening');
  const result = validateBooking(compiled, { id: 'b3', service: 'desk', local: 75 });
  assert.equal(result.decision, 'ambiguity');
  assert.equal(result.reasonCode, 'FOLD_NEED_CHOICE');
  assert.deepEqual(result.choices.map((choice) => choice.occurrence), ['earlier', 'later']);
});

test('指定 earlier 但值守冲突时 blocked 且给出替代场次', async () => {
  const { compiled } = await serviceFor('opening');
  const result = validateBooking(compiled, { id: 'b1', service: 'desk', local: 75, occurrence: 'earlier' });
  assert.equal(result.decision, 'blocked');
  assert.equal(result.reasonCode, 'ATTENDANT_OVERLAP');
  assert.ok(result.alternatives.some((slot) => slot.occurrence === 'later'));
});

test('指定 later 且开始时刻开放时 accepted，场次开始落在开放片段内即成立', async () => {
  const { compiled } = await serviceFor('opening');
  const result = validateBooking(compiled, { id: 'b2', service: 'desk', local: 75, occurrence: 'later' });
  assert.equal(result.decision, 'accepted');
  assert.equal(result.record.startUtc, 135);
});

test('没有开窗的墙钟返回 unavailable；gap 墙钟明确说明本地时间缺失', async () => {
  const { compiled } = await serviceFor('opening');
  const noOpening = validateBooking(compiled, { id: 'x', service: 'park', local: 125 });
  assert.equal(noOpening.decision, 'unavailable');
  assert.equal(noOpening.reasonCode, 'NO_OPENING');
  const gap = validateBooking(compiled, { id: 'g', service: 'desk', local: 390 });
  assert.equal(gap.reasonCode, 'LOCAL_TIME_MISSING');
});

test('原周期场被补班场覆盖时，对旧身份的预约进入复议并指出覆盖来源', async () => {
  // 在无值守冲突的构造下：先约周期场，再用同 UTC 补班场覆盖它。
  const zones = { H: [[-1000, 10000, 0]] };
  const parsed = {
    base: parseSource('zone S on synthetic/H\nservice x@S once Day0 01:00..02:00\n', 'base.time'),
    changed: parseSource('extend base\nadd x@S local Day0 01:00..02:00 label makeup\n', 'changed.time'),
  };
  const svc = new DirectoryService({ zones, parsedSources: parsed, rangeUTC: [0, 1000] });
  const before = svc.compile('base');
  const accepted = svc.submitBooking(before, { id: 'cov1', service: 'x', local: 60 });
  assert.equal(accepted.decision, 'accepted');
  const after = svc.compile('changed');
  const recheck = recheckBooking(after, svc.store.get('cov1'));
  assert.equal(recheck.outcome, 'manual-review');
  assert.match(recheck.message, /覆盖/);
  assert.equal(recheck.coveredBy, 'changed.time#L2');
});

test('完整操作序列：b1 受阻、b2 成立、b3 歧义、b4 无窗，修订后再核对保留 b2', async () => {
  const workspace = await loadWorkspace(inputs);
  const service = new DirectoryService({
    zones: workspace.zones,
    parsedSources: workspace.parsedSources,
    rangeUTC: workspace.zonesDoc.rangeUTC,
  });
  const requests = JSON.parse(await readFile(`${inputs}/requests.json`, 'utf8'));
  const out = runRequests(service, requests);
  const books = out.trace.filter((step) => step.op === 'book').map((step) => [step.requestId, step.result.decision]);
  assert.deepEqual(books, [['b1', 'blocked'], ['b4', 'unavailable'], ['b2', 'accepted']]);
  assert.deepEqual(out.confirmed.map((record) => record.id), ['b2']);
});

test('目录修订后原场次仍在且开放 -> retained；暂停 -> manual-review；身份消失但衔接 -> continuity', async () => {
  const zones = { H: [[-1000, 10000, 0]] };
  const base = parseSource('zone S on synthetic/H\nservice x@S weekly Day0 01:00..02:00\n', 'base.time');
  const sources = { base };

  const before = compile(sources, zones);
  const accepted = validateBooking(before, { id: 'r1', service: 'x', local: 60 });
  assert.equal(accepted.decision, 'accepted');
  const record = accepted.record;

  // 场景一：不变目录 -> retained
  assert.equal(recheckBooking(before, record).outcome, 'retained');

  // 场景二：新目录暂停该场 -> manual-review
  const suspendedSources = {
    base,
    changed: parseSource('extend base\nsuspend x local Day0 01:00..02:00\n', 'changed.time'),
  };
  const suspended = compile(suspendedSources, zones, 'changed');
  const review = recheckBooking(suspended, record);
  assert.equal(review.outcome, 'manual-review');
  assert.match(review.message, /暂停/);

  // 场景三：原声明被移走，改为相邻的补班场，UTC 区间相交 -> continuity，要求客户选择
  const movedSources = {
    base: parseSource('zone S on synthetic/H\n', 'base.time'),
    changed: parseSource('extend base\nservice x@S once Day0 01:30..02:30\n', 'changed.time'),
  };
  const moved = compile(movedSources, zones, 'changed');
  const continuity = recheckBooking(moved, record);
  assert.equal(continuity.outcome, 'continuity');
  assert.equal(continuity.requiresCustomerChoice, true);
  assert.deepEqual(continuity.overlapUtc, [90, 120]);

  // 场景四：衔接点也没有 -> missing
  const emptySources = {
    base: parseSource('zone S on synthetic/H\n', 'base.time'),
    changed: parseSource('extend base\nservice x@S once Day2 01:00..02:00\n', 'changed.time'),
  };
  const empty = compile(emptySources, zones, 'changed');
  assert.equal(recheckBooking(empty, record).outcome, 'missing');
});

test('查询超出当前菜单范围的旧引用时自动扩范围重编译并仍可核对来源', async () => {
  const zones = { H: [[-1000, 100000, 0]] };
  const sources = {
    base: parseSource('zone S on synthetic/H\nservice x@S once Day2 01:00..02:00\n', 'base.time'),
  };
  const service = new DirectoryService({ zones, parsedSources: sources, rangeUTC: [0, 100] });
  const compiled = service.compile('base', [0, 100]);
  // 直接构造一条指向 Day2 场次的已确认预约（模拟历史系统迁入）。
  const wide = service.compile('base', [0, 4000]);
  const slot = wide.allSlots.find((item) => item.service === 'x');
  assert.ok(slot, '扩范围后应能编译出 Day2 场次');
  const record = service.store.add({
    id: 'old1', service: 'x', station: 'S', local: slot.startLocal, occurrence: 'unique',
    slotIdentity: slot.identity, startUtc: slot.startUtc, endUtc: slot.endUtc, status: 'confirmed', bookedFromRef: slot.windowRef,
  });
  const result = service.lookup(compiled, 'old1');
  assert.equal(result.found, true);
  assert.equal(result.slot.identity, record.slotIdentity);
  assert.ok(result.widenedRangeUTC[1] >= slot.endUtc);
  assert.ok(result.sources.windowRef);
});

test('值守冲突下已确认的预约在修订后被明示复议而非静默丢弃', async () => {
  const { service } = await serviceFor('opening');
  const opening = service.compile('opening');
  const accepted = service.submitBooking(opening, { id: 'b2', service: 'desk', local: 75, occurrence: 'later' });
  assert.equal(accepted.decision, 'accepted');
  // 制造一个与 b2 同 UTC 重合的新共享服务（修订目录）。
  const workspace = await loadWorkspace(inputs);
  const extra = parseSource(
    'extend opening\nservice extra@Park once Day0 02:30..03:00\nstaff k supports extra\n',
    'rules/extra.time',
  );
  const parsed = { ...workspace.parsedSources, extra };
  const service2 = new DirectoryService({
    zones: workspace.zones,
    parsedSources: parsed,
    rangeUTC: workspace.zonesDoc.rangeUTC,
  });
  service2.store.add(accepted.record);
  const recompiled = service2.compile('extra');
  const [recheck] = service2.recheckAll(recompiled);
  assert.equal(recheck.outcome, 'manual-review');
  assert.ok(recheck.conflicts.length >= 1);
});

function compile(sources, zones, rootName = 'base') {
  // 延迟引入避免循环依赖测试样板膨胀。
  return new DirectoryService({ zones, parsedSources: sources, rangeUTC: [0, 2000] }).compile(rootName);
}
