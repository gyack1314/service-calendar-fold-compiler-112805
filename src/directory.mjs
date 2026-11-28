// 目录装载与命名管理：从资料目录读取 zones.json、rules/*.time，
// 维护可重复编译的命名目录（基础目录 + 修订目录）与持久预约存储。

import { readdir, readFile } from 'node:fs/promises';
import { join, extname, basename } from 'node:path';
import { parseSource } from './parser.mjs';
import { compileDirectory } from './compiler.mjs';
import { BookingStore, lookupBooking, recheckBooking, validateBooking } from './booking.mjs';

const decoder = new TextDecoder('utf-8', { fatal: true });

/** 读取并解析资料目录：zones.json + rules 下全部 .time 源。 */
export async function loadWorkspace(root) {
  const zonesRaw = await readFile(join(root, 'zones.json'));
  const zonesDoc = JSON.parse(decoder.decode(zonesRaw));
  if (!zonesDoc.zones || typeof zonesDoc.zones !== 'object') {
    throw new Error('zones.json 缺少 zones 分段表');
  }
  const rulesDir = join(root, 'rules');
  const entries = await readdir(rulesDir, { withFileTypes: true });
  const parsedSources = {};
  for (const entry of entries) {
    if (!entry.isFile() || extname(entry.name) !== '.time') continue;
    const name = basename(entry.name, '.time');
    const text = decoder.decode(await readFile(join(rulesDir, entry.name)));
    parsedSources[name] = parseSource(text, `rules/${entry.name}`);
  }
  if (Object.keys(parsedSources).length === 0) throw new Error('rules 目录没有任何 .time 源');
  return { zones: zonesDoc.zones, zonesDoc, parsedSources };
}

export class DirectoryService {
  constructor({ zones, parsedSources, rangeUTC }) {
    this.zones = zones;
    this.parsedSources = parsedSources;
    this.defaultRange = rangeUTC;
    this.store = new BookingStore();
    this.compileCache = new Map();
  }

  /** 编译一个命名目录；修订目录通过 extends 自动带上基础目录的声明。 */
  compile(name, rangeUTC = this.defaultRange) {
    const parsed = this.parsedSources[name];
    if (!parsed) throw new Error(`未知目录 "${name}"，已知：${Object.keys(this.parsedSources).join(', ')}`);
    const cacheKey = `${name}:${rangeUTC[0]}:${rangeUTC[1]}`;
    if (!this.compileCache.has(cacheKey)) {
      this.compileCache.set(cacheKey, compileDirectory(this.parsedSources, this.zones, rangeUTC, { rootName: name }));
    }
    return this.compileCache.get(cacheKey);
  }

  /** 扩大编译范围重编译，用于核对超出当前菜单范围的旧引用。 */
  compileWithRange(name, rangeUTC) {
    return this.compile(name, rangeUTC);
  }

  submitBooking(compiled, request) {
    const result = validateBooking(compiled, request);
    if (result.decision === 'accepted') this.store.add(result.record);
    return result;
  }

  recheckAfterRevision(compiled) {
    return this.store.list().map((record) => recheckBooking(compiled, record));
  }

  lookup(compiled, bookingId) {
    const record = this.store.get(bookingId);
    if (!record) return { bookingId, found: false, message: '没有该预约记录' };
    const result = lookupBooking(compiled, record);
    if (!result.found) {
      // 引用超过新菜单范围：扩大到覆盖原预约 UTC 后重新编译再核对。
      const widened = [Math.min(this.defaultRange[0], record.startUtc - 60), Math.max(this.defaultRange[1], record.endUtc + 60)];
      const name = compiled.catalogOrder[compiled.catalogOrder.length - 1];
      const recompiled = this.compileWithRange(name, widened);
      return { ...lookupBooking(recompiled, record), widenedRangeUTC: widened };
    }
    return result;
  }

  /** 当前已确认预约在指定编译结果上的再核对摘要。 */
  recheckAll(compiled) {
    return this.store.list().map((record) => ({ recordId: record.id, ...recheckBooking(compiled, record) }));
  }
}

/**
 * 运行入口：按 requests.json 的 revisions 顺序执行。
 * 操作类型：calendar/options/book/lookup。返回每一步的结构化结果，
 * 前台可用同一份输出完成看日程、提交选择、检查修订、查询旧预约。
 */
export function runRequests(service, requests) {
  let currentCatalog = null;
  let currentCompiled = null;
  const trace = [];

  for (const [op, arg] of requests.revisions ?? []) {
    if (op === 'calendar') {
      currentCatalog = arg;
      currentCompiled = service.compile(arg);
      trace.push({
        op,
        catalog: arg,
        catalogOrder: currentCompiled.catalogOrder,
        rangeUTC: currentCompiled.rangeUTC,
        slots: currentCompiled.slots,
        audits: currentCompiled.audits,
        conflicts: currentCompiled.conflicts,
        replacementLinks: currentCompiled.replacementLinks,
        rechecks: service.recheckAfterRevision(currentCompiled),
      });
      continue;
    }
    if (op === 'options') {
      if (!currentCompiled) throw new Error('options 操作前必须先 calendar 选定目录');
      trace.push({
        op,
        service: arg,
        options: currentCompiled.slots
          .filter((slot) => slot.service === arg)
          .map((slot) => ({
            identity: slot.identity,
            station: slot.station,
            startUtc: slot.startUtc,
            endUtc: slot.endUtc,
            startWall: slot.startWall,
            occurrence: slot.occurrence,
            bookable: slot.bookable,
            label: slot.label,
            resourceConflicts: slot.resourceConflicts,
            fragments: slot.fragments,
          })),
      });
      continue;
    }
    if (op === 'book') {
      if (!currentCompiled) throw new Error('book 操作前必须先 calendar 选定目录');
      const request = (requests.bookings ?? []).find((item) => item.id === arg);
      if (!request) throw new Error(`book 引用了不存在的预约请求 ${arg}`);
      trace.push({ op, requestId: arg, result: service.submitBooking(currentCompiled, request) });
      continue;
    }
    if (op === 'lookup') {
      if (!currentCompiled) throw new Error('lookup 操作前必须先 calendar 选定目录');
      trace.push({ op, bookingId: arg, result: service.lookup(currentCompiled, arg) });
      continue;
    }
    throw new Error(`未知操作 "${op}"`);
  }

  return {
    bookings: requests.bookings ?? [],
    confirmed: service.store.snapshot(),
    trace,
  };
}
