// 编译器：把多份 .time 目录源 + 合成时区表编译为 UTC 分钟轴上的场次与审计信息。
// 关键不变量：
//   1. 一切对外身份都以 UTC 区间 [startUtc, endUtc) 为准，跨午夜只是一个区间，绝不拆分。
//   2. 同一墙钟在回拨中对应多个候选时，每个候选是独立场次，靠 occurrence 与 startUtc 区分。
//   3. 暂停/补班/替代的覆盖用“层级 + 同源顺序”裁决，每个片段都保留来源声明链。
//   4. 不同站点的绝对时间重合不做合并；身份永远带 service 与 station。

import { DAY, WEEK, formatWall, intersect, overlaps } from './time.mjs';
import { localAt, localCoverage, normalizeSegments, pickCandidate, resolveEndWall, resolveWall, ZoneError } from './zones.mjs';

const LAYER = {
  weekly: 10,
  once: 20,
  suspend: 40,
};

export class CompileError extends Error {}

function refId(ref) {
  return `${ref.source}#L${ref.line}`;
}

function buildCatalog(parsedSources, rootName) {
  // 从根目录出发按 extends 链把声明拼成有序目录；链外的源不参与本次编译。
  const names = Object.keys(parsedSources);
  const byName = new Map(names.map((name) => [name, parsedSources[name]]));
  const ordered = [];
  const visiting = new Set();

  const visit = (name) => {
    if (ordered.some((entry) => entry.name === name)) return;
    if (visiting.has(name)) throw new CompileError(`extend 链在 "${name}" 处出现循环`);
    visiting.add(name);
    const parsed = byName.get(name);
    if (!parsed) throw new CompileError(`extend 引用了不存在的源 "${name}"`);
    if (parsed.extends) visit(parsed.extends);
    visiting.delete(name);
    ordered.push({ name, parsed });
  };
  visit(rootName ?? names[0]);

  const declarations = [];
  for (const { name, parsed } of ordered) {
    for (const declaration of parsed.declarations) {
      declarations.push({ ...declaration, catalogName: name });
    }
  }
  return { ordered: ordered.map((entry) => entry.name), declarations };
}

function validateDeclarations(declarations, zoneTable) {
  const stations = new Map(); // station -> zoneId
  const serviceStations = new Map(); // service -> Set(station)
  const serviceNames = new Set();
  const knownAttendants = new Set();

  for (const d of declarations) {
    if (d.kind === 'zone') {
      if (!Object.hasOwn(zoneTable, d.zoneId)) {
        throw new CompileError(`${refId(d)}：时区表中不存在 synthetic/${d.zoneId}`);
      }
      const existing = stations.get(d.station);
      if (existing && existing !== d.zoneId) throw new CompileError(`${refId(d)}：站点 ${d.station} 被绑定到多个时区`);
      stations.set(d.station, d.zoneId);
    }
    if (d.kind.startsWith('window-')) {
      serviceNames.add(d.service);
      if (!serviceStations.has(d.service)) serviceStations.set(d.service, new Set());
      serviceStations.get(d.service).add(d.station);
    }
    if (d.kind === 'staff') {
      knownAttendants.add(d.attendant);
      for (const service of d.services) serviceNames.add(service);
    }
  }

  for (const d of declarations) {
    if (d.kind.startsWith('window-') && !stations.has(d.station)) {
      throw new CompileError(`${refId(d)}：站点 ${d.station} 没有 zone 声明`);
    }
    if (d.kind === 'suspend' && !serviceNames.has(d.service)) {
      throw new CompileError(`${refId(d)}：暂停目标服务 ${d.service} 未在任何站点声明`);
    }
    if (d.kind === 'replace') {
      if (!serviceNames.has(d.service)) throw new CompileError(`${refId(d)}：被替代服务 ${d.service} 不存在`);
      if (!serviceNames.has(d.replacement)) throw new CompileError(`${refId(d)}：替代服务 ${d.replacement} 不存在`);
    }
    if (d.kind === 'visible' && !serviceNames.has(d.service)) {
      throw new CompileError(`${refId(d)}：可见时间引用的服务 ${d.service} 不存在`);
    }
    if (d.kind === 'staff') {
      for (const service of d.services) {
        if (![...declarations].some((other) => other.kind.startsWith('window-') && other.service === service)) {
          throw new CompileError(`${refId(d)}：值守 ${d.attendant} 绑定的服务 ${service} 没有任何开窗声明`);
        }
      }
    }
  }

  const attendantByService = new Map();
  for (const d of declarations) {
    if (d.kind !== 'staff') continue;
    for (const service of d.services) {
      if (!attendantByService.has(service)) attendantByService.set(service, []);
      attendantByService.get(service).push({ attendant: d.attendant, ref: d });
    }
  }

  const replaceByService = new Map();
  for (const d of declarations) {
    if (d.kind === 'replace') replaceByService.set(d.service, d);
  }
  const visibilityByService = new Map();
  for (const d of declarations) {
    if (d.kind === 'visible') visibilityByService.set(d.service, d);
  }

  return { stations, serviceStations, attendantByService, replaceByService, visibilityByService, knownAttendants };
}

/** 按一份开窗声明，在请求范围内生成候选 UTC 场次。 */
function expandWindow(declaration, segments, rangeStart, rangeEnd, audits) {
  const startLocalBase = declaration.day * DAY + declaration.start;
  const endClock = declaration.end;
  const slots = [];
  const pushAudit = (entry) => audits.push({ ...entry, ref: refId(declaration), declaration: declaration.catalogName });
  const coverage = localCoverage(segments);

  const consider = (startLocal, weekOffset) => {
    const [coverageStart, coverageEnd] = coverage;
    if (startLocal < coverageStart || startLocal >= coverageEnd) return;
    const startResolution = resolveWall(segments, startLocal);
    if (startResolution.kind === 'gap') {
      pushAudit({
        kind: 'missing-local',
        station: declaration.station,
        service: declaration.service,
        local: startLocal,
        wall: formatWall(startLocal),
        reason: '该本地时间落在时钟跳变形成的缺失段，没有任何 UTC 时刻与之对应',
        gap: startResolution.gap,
      });
      return;
    }
    const candidates = startResolution.candidates;
    const policy = declaration.repeated;
    let chosen;
    let foldMode;
    if (candidates.length > 1) {
      if (policy === 'choose') {
        chosen = candidates;
        foldMode = 'choose';
      } else if (policy === 'later') {
        chosen = [candidates[candidates.length - 1]];
        foldMode = 'pick-later';
      } else {
        // 默认（含 repeated earlier 与无规则）取较早一次，但保留歧义审计。
        chosen = [candidates[0]];
        foldMode = policy === 'earlier' ? 'pick-earlier' : 'default-earlier';
      }
      pushAudit({
        kind: 'fold-local',
        station: declaration.station,
        service: declaration.service,
        local: startLocal,
        wall: formatWall(startLocal),
        candidates: candidates.map((candidate) => candidate.utc),
        policy: foldMode,
        note: foldMode === 'choose'
          ? '墙钟重复，保留两次真实发生，预约须指定 occurrence'
          : '墙钟重复，按声明规则自动选定一次',
      });
    } else {
      chosen = candidates;
      foldMode = 'unique';
    }

    for (let index = 0; index < chosen.length; index += 1) {
      const candidate = chosen[index];
      const endResolution = resolveEndWall(segments, startLocal, endClock, declaration.nextDay);
      const endCandidate = endResolution.candidates.find((item) => item.offset === candidate.offset)
        ?? endResolution.candidates[endResolution.candidates.length - 1];
      const occurrence = chosen.length > 1
        ? (candidate.utc === candidates[0].utc ? 'earlier' : 'later')
        : 'unique';
      const startUtc = candidate.utc;
      const endUtc = endCandidate.utc;
      if (endUtc <= startUtc) {
        pushAudit({
          kind: 'missing-local',
          station: declaration.station,
          service: declaration.service,
          local: startLocal,
          wall: formatWall(startLocal),
          reason: '换算后区间非正，跳过该场',
        });
        return;
      }
      if (endUtc <= rangeStart || startUtc >= rangeEnd) continue;
      if (endResolution.shifted) {
        pushAudit({
          kind: 'gap-end-shift',
          station: declaration.station,
          service: declaration.service,
          local: startLocal,
          shiftNote: endResolution.shiftNote,
        });
      }
      slots.push({
        identity: `slot:${declaration.service}@${declaration.station}:${startUtc}:${refId(declaration)}`,
        occurrenceKey: `${declaration.service}@${declaration.station}:${startUtc}`,
        service: declaration.service,
        station: declaration.station,
        startUtc,
        endUtc,
        startLocal,
        endLocal: localAt(segments, endUtc).local,
        startOffset: candidate.offset,
        occurrence,
        foldCandidates: candidates.map((item) => item.utc),
        foldMode,
        weekOffset,
        label: declaration.label ?? null,
        windowRef: refId(declaration),
        windowKind: declaration.kind,
        repeatedRule: declaration.repeated,
        layer: declaration.kind === 'window-weekly' ? LAYER.weekly : LAYER.once,
        visible: declaration.visible ?? null,
      });
    }
  };

  if (declaration.kind === 'window-once') {
    consider(startLocalBase, 0);
  } else {
    // 当地周历与 UTC 偏移无关：只枚举与请求范围可能相交的周次。
    const minOffset = Math.min(...segments.map((segment) => segment.offset));
    const maxOffset = Math.max(...segments.map((segment) => segment.offset));
    const localRangeStart = rangeStart + minOffset - DAY;
    const localRangeEnd = rangeEnd + maxOffset + DAY;
    const firstWeek = Math.floor((localRangeStart - startLocalBase) / WEEK);
    const lastWeek = Math.floor((localRangeEnd - startLocalBase) / WEEK);
    for (let week = firstWeek; week <= lastWeek; week += 1) {
      consider(startLocalBase + week * WEEK, week);
    }
  }
  return slots;
}

/** 把暂停声明解析成 UTC 区间；可指定 occurrence 只针对回拨中的某一次。 */
function expandSuspend(declaration, segments, rangeStart, rangeEnd, audits) {
  const startLocal = declaration.day * DAY + declaration.start;
  const endLocal = declaration.day * DAY + declaration.end;
  const [coverageStart, coverageEnd] = localCoverage(segments);
  if (startLocal < coverageStart || endLocal > coverageEnd) return [];
  const startResolution = resolveWall(segments, startLocal);
  const endResolution = resolveWall(segments, endLocal);
  if (startResolution.kind === 'gap' || endResolution.kind === 'gap') {
    audits.push({
      kind: 'missing-local',
      service: declaration.service,
      local: startLocal,
      wall: formatWall(startLocal),
      reason: '暂停边界落在缺失段，该暂停声明无法生效',
      ref: refId(declaration),
      declaration: declaration.catalogName,
    });
    return [];
  }
  const startCandidates = startResolution.candidates;
  const endCandidates = endResolution.candidates;
  const pick = (resolution) => pickCandidate(resolution, declaration.occurrence)
    ?? resolution.candidates[resolution.candidates.length - 1];
  const starts = declaration.occurrence
    ? [pick(startResolution)].filter(Boolean)
    : startCandidates;
  const intervals = [];
  for (const startCandidate of starts) {
    const occurrence = startCandidates.length > 1
      ? (startCandidate.utc === startCandidates[0].utc ? 'earlier' : 'later')
      : 'unique';
    let endCandidate = endCandidates.find((item) => item.offset === startCandidate.offset);
    if (!endCandidate) {
      endCandidate = declaration.occurrence ? pick(endResolution) : endCandidates[endCandidates.length - 1];
    }
    const startUtc = startCandidate.utc;
    const endUtc = endCandidate.utc;
    if (endUtc <= startUtc || endUtc <= rangeStart || startUtc >= rangeEnd) continue;
    intervals.push({
      startUtc,
      endUtc,
      occurrence,
      startLocal,
      endLocal,
      ref: refId(declaration),
      layer: LAYER.suspend,
      declaration,
    });
  }
  return intervals;
}

/**
 * 对单个服务在单个站点上的开窗与暂停做扫描线切分。
 * 每个场次都会产出属于自己的片段序列：
 *   open      正常开放；
 *   covered   被更高层级（补班/单次）开窗在同一 UTC 区间覆盖，附覆盖来源；
 *   suspended 被暂停声明命中（可指定 occurrence 只暂停回拨中的一次）。
 */
function sweepService(baseSlots, suspendIntervals) {
  const events = new Map();
  const ensure = (utc) => {
    if (!events.has(utc)) events.set(utc, { start: [], end: [] });
    return events.get(utc);
  };
  for (const slot of baseSlots) {
    ensure(slot.startUtc).start.push({ kind: 'window', layer: slot.layer, order: slot.order, item: slot });
    ensure(slot.endUtc).end.push({ kind: 'window', layer: slot.layer, order: slot.order, item: slot });
  }
  for (const interval of suspendIntervals) {
    ensure(interval.startUtc).start.push({ kind: 'suspend', layer: interval.layer, order: interval.order, item: interval });
    ensure(interval.endUtc).end.push({ kind: 'suspend', layer: interval.layer, order: interval.order, item: interval });
  }
  const points = [...events.keys()].filter((utc) => utc >= Math.min(...baseSlots.map((slot) => slot.startUtc)))
    .sort((a, b) => a - b);
  const activeWindows = new Map();
  const activeSuspends = new Map();
  const fragments = [];

  for (let i = 0; i + 1 < points.length; i += 1) {
    const point = points[i];
    const event = events.get(point);
    for (const ended of event.end) {
      activeWindows.delete(ended.item.identity ?? ended.item.ref);
      activeSuspends.delete(ended.item.ref);
    }
    for (const started of event.start) {
      const key = started.item.identity ?? started.item.ref;
      if (started.kind === 'window') activeWindows.set(key, started.item);
      else activeSuspends.set(key, started.item);
    }
    const next = points[i + 1];
    if (next <= point) continue;
    const windows = [...activeWindows.values()].sort((a, b) => b.layer - a.layer || b.order - a.order);
    const topSuspend = [...activeSuspends.values()].sort((a, b) => b.layer - a.layer || b.order - a.order)[0];
    if (windows.length === 0) continue;
    const topWindow = windows[0];

    for (const window of windows) {
      const fragmentStart = Math.max(point, window.startUtc);
      const fragmentEnd = Math.min(next, window.endUtc);
      if (fragmentStart >= fragmentEnd) continue;
      const isCovered = window.identity !== topWindow.identity
        && (topWindow.layer > window.layer || (topWindow.layer === window.layer && topWindow.order > window.order));
      const suspendHit = topSuspend && topSuspend.layer > window.layer
        && !(topSuspend.occurrence !== 'unique' && window.occurrence !== 'unique' && topSuspend.occurrence !== window.occurrence);
      const status = suspendHit ? 'suspended' : isCovered ? 'covered' : 'open';
      fragments.push({
        status,
        startUtc: fragmentStart,
        endUtc: fragmentEnd,
        window,
        suspend: status === 'suspended' ? topSuspend : null,
        suspendedBy: status === 'suspended' ? topSuspend.ref : null,
        coveredBy: status === 'covered' ? topWindow.windowRef : null,
      });
    }
  }
  return fragments;
}

/** 编译入口：parsedSources 为 { 名称: parseSource 结果 }，zoneTable 为 zones.json 的 zones。 */
export function compileDirectory(parsedSources, zoneTable, rangeUTC, options = {}) {
  const { includeInvisible = false, rootName = null } = options;
  const [rangeStart, rangeEnd] = rangeUTC;
  if (!Number.isInteger(rangeStart) || !Number.isInteger(rangeEnd) || rangeEnd <= rangeStart) {
    throw new CompileError('rangeUTC 必须是 [起, 止) 两个整数分钟');
  }
  const { ordered, declarations } = buildCatalog(parsedSources, rootName);
  const context = validateDeclarations(declarations, zoneTable);

  const segmentsByZone = new Map();
  const getSegments = (zoneId) => {
    if (!segmentsByZone.has(zoneId)) {
      try {
        segmentsByZone.set(zoneId, normalizeSegments(zoneTable[zoneId], zoneId));
      } catch (error) {
        throw new CompileError(error.message, { cause: error instanceof ZoneError ? error : undefined });
      }
    }
    return segmentsByZone.get(zoneId);
  };

  // 给声明补上全局顺序，供同层覆盖裁决。
  declarations.forEach((declaration, index) => {
    declaration.order = index;
  });

  const audits = [];
  const windowsByKey = new Map(); // service@station -> slots
  const suspendsByService = new Map();
  const allSlots = [];

  for (const declaration of declarations) {
    if (!declaration.kind.startsWith('window-')) continue;
    const zoneId = context.stations.get(declaration.station);
    const segments = getSegments(zoneId);
    const slots = expandWindow(declaration, segments, rangeStart, rangeEnd, audits);
    const key = `${declaration.service}@${declaration.station}`;
    if (!windowsByKey.has(key)) windowsByKey.set(key, []);
    for (const slot of slots) {
      slot.order = declaration.order;
      slot.attendants = (context.attendantByService.get(declaration.service) ?? []).map((entry) => entry.attendant);
      windowsByKey.get(key).push(slot);
      allSlots.push(slot);
    }
  }

  for (const declaration of declarations) {
    if (declaration.kind !== 'suspend') continue;
    if (!suspendsByService.has(declaration.service)) suspendsByService.set(declaration.service, []);
    const stations = context.serviceStations.get(declaration.service);
    if (!stations) continue;
    for (const station of stations) {
      const zoneId = context.stations.get(station);
      const segments = getSegments(zoneId);
      const intervals = expandSuspend(declaration, segments, rangeStart, rangeEnd, audits);
      for (const interval of intervals) {
        interval.order = declaration.order;
        interval.station = station;
        suspendsByService.get(declaration.service).push(interval);
      }
    }
  }

  const fragmentsByKey = new Map();
  const allFragments = [];
  for (const [key, slots] of windowsByKey) {
    const [service, station] = key.split('@');
    const intervals = (suspendsByService.get(service) ?? []).filter((interval) => interval.station === station);
    const fragments = sweepService(slots, intervals);
    fragmentsByKey.set(key, fragments);
    allFragments.push(...fragments);
  }

  // 替代服务地点：把暂停片段与替代服务的开放片段按 UTC 交集关联。
  const replacementLinks = [];
  for (const fragment of allFragments) {
    if (fragment.status !== 'suspended') continue;
    const replaceDeclaration = context.replaceByService.get(fragment.window.service);
    if (!replaceDeclaration) continue;
    const replacementStations = context.serviceStations.get(replaceDeclaration.replacement) ?? [];
    const options = [];
    for (const station of replacementStations) {
      const candidates = fragmentsByKey.get(`${replaceDeclaration.replacement}@${station}`) ?? [];
      for (const candidate of candidates) {
        if (candidate.status !== 'open') continue;
        const hit = intersect(fragment.startUtc, fragment.endUtc, candidate.startUtc, candidate.endUtc);
        if (!hit) continue;
        options.push({
          service: candidate.window.service,
          station,
          startUtc: hit[0],
          endUtc: hit[1],
          slotIdentity: candidate.window.identity,
          sourceRef: refId(replaceDeclaration),
        });
      }
    }
    fragment.replacement = {
      requested: replaceDeclaration.service,
      replacement: replaceDeclaration.replacement,
      ref: refId(replaceDeclaration),
      options,
      available: options.length > 0,
    };
    replacementLinks.push({
      kind: 'replacement',
      service: fragment.window.service,
      station: fragment.window.station,
      suspendedUtc: [fragment.startUtc, fragment.endUtc],
      ref: refId(replaceDeclaration),
      options,
    });
  }

  // 公开预约可见时间：服务级 visible 与开窗内联 visible 取交集；默认全可见。
  const isVisible = (slot, startUtc, endUtc) => {
    const serviceVisible = context.visibilityByService.get(slot.service);
    const serviceWindow = serviceVisible ? [serviceVisible.start, serviceVisible.end] : null;
    const inlineWindow = slot.visible ? [slot.visible.start, slot.visible.end] : null;
    let window = [rangeStart, rangeEnd];
    for (const limit of [serviceWindow, inlineWindow]) {
      if (!limit) continue;
      const hit = intersect(window[0], window[1], limit[0], limit[1]);
      if (!hit) return { visible: false, clipped: null };
      window = hit;
    }
    const hit = intersect(startUtc, endUtc, window[0], window[1]);
    return hit ? { visible: true, clipped: hit } : { visible: false, clipped: null };
  };

  // 组装对外场次（合并同一场窗的相邻片段，保留片段级来源）。
  const presentSlots = [];
  for (const slot of allSlots) {
    const key = `${slot.service}@${slot.station}`;
    const pieces = (fragmentsByKey.get(key) ?? []).filter((fragment) => fragment.window.identity === slot.identity);
    const visibility = isVisible(slot, slot.startUtc, slot.endUtc);
    const base = {
      identity: slot.identity,
      service: slot.service,
      station: slot.station,
      startUtc: slot.startUtc,
      endUtc: slot.endUtc,
      startLocal: slot.startLocal,
      endLocal: slot.endLocal,
      startWall: formatWall(slot.startLocal),
      endWall: formatWall(slot.endLocal),
      occurrence: slot.occurrence,
      foldCandidates: slot.foldCandidates,
      foldMode: slot.foldMode,
      // 是否满足作者明确给出的重复时间规则：无 fold 时恒满足；
      // choose 要求保留全部候选，earlier/later 要求场次正是被指定的那一次。
      recurrenceConformance: (() => {
        if (slot.foldCandidates.length <= 1) return { satisfied: true, rule: slot.repeatedRule, detail: '该本地时间唯一，无重复时刻需要选择' };
        if (slot.repeatedRule === 'choose') {
          return { satisfied: true, rule: 'choose', detail: '作者要求保留两次真实发生，两场均已生成' };
        }
        const expected = slot.repeatedRule ?? 'earlier';
        // 自动选定模式下 foldMode 已记录所选的那一次（pick-earlier/pick-later/default-earlier）。
        const picked = slot.foldMode === 'pick-later' || slot.foldMode === 'default-later' ? 'later' : 'earlier';
        return {
          satisfied: picked === expected,
          rule: slot.repeatedRule ?? null,
          detail: slot.repeatedRule
            ? `作者指定 ${slot.repeatedRule}，编译器选定 ${picked}`
            : `作者未指定规则，按默认取 earlier；编译器选定 ${picked}`,
        };
      })(),
      label: slot.label,
      attendants: slot.attendants,
      windowRef: slot.windowRef,
      visible: visibility.visible,
      fragments: pieces.map((piece) => ({
        status: piece.status,
        startUtc: piece.startUtc,
        endUtc: piece.endUtc,
        suspendedBy: piece.suspendedBy,
        coveredBy: piece.coveredBy,
        replacement: piece.replacement ?? null,
      })),
      status: (() => {
        if (pieces.every((piece) => piece.status === 'suspended')) return 'suspended';
        if (pieces.every((piece) => piece.status === 'covered')) return 'covered';
        if (pieces.some((piece) => piece.status !== 'open')) return 'partly-suspended';
        return 'open';
      })(),
    };
    presentSlots.push(base);
  }

  // 值守冲突：同一值守的有效（开放且可见）实际 UTC 区间重合。
  const openIntervalsByAttendant = new Map();
  for (const slot of presentSlots) {
    if (!slot.visible) continue;
    for (const piece of slot.fragments) {
      // 被更高层开窗覆盖或被暂停的片段不占用值守，避免把同站补班误算成两个人手。
      if (piece.status !== 'open') continue;
      for (const attendant of slot.attendants ?? []) {
        if (!openIntervalsByAttendant.has(attendant)) openIntervalsByAttendant.set(attendant, []);
        openIntervalsByAttendant.get(attendant).push({
          attendant,
          startUtc: piece.startUtc,
          endUtc: piece.endUtc,
          identity: slot.identity,
          service: slot.service,
          station: slot.station,
        });
      }
    }
  }
  const conflicts = [];
  const seenConflict = new Set();
  for (const [attendant, intervals] of openIntervalsByAttendant) {
    for (let i = 0; i < intervals.length; i += 1) {
      for (let j = i + 1; j < intervals.length; j += 1) {
        const a = intervals[i];
        const b = intervals[j];
        if (a.identity === b.identity || !overlaps(a.startUtc, a.endUtc, b.startUtc, b.endUtc)) continue;
        const hit = intersect(a.startUtc, a.endUtc, b.startUtc, b.endUtc);
        const dedupeKey = `${attendant}:${a.identity}:${b.identity}:${hit[0]}:${hit[1]}`;
        if (seenConflict.has(dedupeKey)) continue;
        seenConflict.add(dedupeKey);
        conflicts.push({
          kind: 'attendant-overlap',
          attendant,
          overlapUtc: hit,
          a: { identity: a.identity, service: a.service, station: a.station },
          b: { identity: b.identity, service: b.service, station: b.station },
        });
      }
    }
  }
  for (const slot of presentSlots) {
    slot.resourceConflicts = conflicts
      .filter((conflict) => conflict.a.identity === slot.identity || conflict.b.identity === slot.identity)
      .map((conflict) => ({
        attendant: conflict.attendant,
        overlapUtc: conflict.overlapUtc,
        other: conflict.a.identity === slot.identity ? conflict.b : conflict.a,
      }));
    slot.bookable = slot.visible && slot.status !== 'suspended' && slot.resourceConflicts.length === 0;
  }

  const explainAt = (station, local) => {
    const zoneId = context.stations.get(station);
    if (!zoneId) throw new CompileError(`未知站点 ${station}`);
    const resolution = resolveWall(getSegments(zoneId), local);
    const matches = presentSlots.filter((slot) => slot.station === station && slot.startLocal === local);
    return {
      station,
      local,
      wall: formatWall(local),
      resolution: resolution.kind,
      candidates: resolution.candidates.map((candidate) => candidate.utc),
      gap: resolution.gap ?? null,
      matchingSlots: matches.map((slot) => ({
        identity: slot.identity,
        service: slot.service,
        startUtc: slot.startUtc,
        occurrence: slot.occurrence,
        status: slot.status,
        sourceRef: slot.windowRef,
      })),
    };
  };

  const adminIndex = {
    missingLocals: audits.filter((audit) => audit.kind === 'missing-local').map((audit) => ({
      service: audit.service,
      station: audit.station ?? null,
      local: audit.local,
      wall: audit.wall,
      reason: audit.reason,
      sourceRef: audit.ref,
    })),
    foldLocals: audits.filter((audit) => audit.kind === 'fold-local').map((audit) => ({
      service: audit.service,
      station: audit.station,
      local: audit.local,
      wall: audit.wall,
      utcCandidates: audit.candidates,
      policy: audit.policy,
      sourceRef: audit.ref,
    })),
    conflicts: conflicts.map((conflict) => ({
      attendant: conflict.attendant,
      overlapUtc: conflict.overlapUtc,
      between: [conflict.a, conflict.b],
    })),
    replacements: replacementLinks,
    suspensions: [...new Set(allFragments.filter((fragment) => fragment.suspendedBy).map((fragment) => fragment.suspendedBy))]
      .map((sourceRef) => ({
        sourceRef,
        affects: allFragments
          .filter((fragment) => fragment.suspendedBy === sourceRef)
          .map((fragment) => ({
            service: fragment.window.service,
            station: fragment.window.station,
            utc: [fragment.startUtc, fragment.endUtc],
            replacementRef: fragment.replacement?.ref ?? null,
          })),
      })),
    overlays: allFragments
      .filter((fragment) => fragment.status === 'covered')
      .map((fragment) => ({
        sourceRef: fragment.coveredBy,
        covers: { service: fragment.window.service, station: fragment.window.station, utc: [fragment.startUtc, fragment.endUtc] },
        overlaidWindowRef: fragment.window.windowRef,
      })),
  };

  return {
    catalogOrder: ordered,
    rangeUTC: [rangeStart, rangeEnd],
    stations: [...context.stations.entries()].map(([station, zoneId]) => ({ station, zoneId })),
    slots: presentSlots.filter((slot) => includeInvisible || slot.visible),
    allSlots: presentSlots,
    audits,
    conflicts,
    replacementLinks,
    adminIndex,
    explain: {
      at: explainAt,
      missing: audits.filter((audit) => audit.kind === 'missing-local'),
      folds: audits.filter((audit) => audit.kind === 'fold-local'),
      sourceOf(identity) {
        const slot = presentSlots.find((item) => item.identity === identity);
        if (!slot) return null;
        return {
          windowRef: slot.windowRef,
          fragments: slot.fragments.map((piece) => ({
            status: piece.status,
            suspendedBy: piece.suspendedBy,
            replacement: piece.replacement,
          })),
          resourceConflicts: slot.resourceConflicts,
        };
      },
    },
    internals: { getSegments, context },
  };
}
