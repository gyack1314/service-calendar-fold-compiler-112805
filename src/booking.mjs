// 预约校验入口与目录修订后的再核对。
// 预约身份 = 服务 + 站点 + 场次真实开始 UTC；墙钟 local 只是人类选择，
// 回拨时必须再带 occurrence 才能唯一指向“那一次”。

import { formatWall, intersect } from './time.mjs';

export class BookingStore {
  constructor() {
    this.records = new Map();
  }

  add(record) {
    this.records.set(record.id, record);
    return record;
  }

  get(id) {
    return this.records.get(id) ?? null;
  }

  list() {
    return [...this.records.values()];
  }

  snapshot() {
    return this.list().map((record) => ({ ...record }));
  }
}

function findCandidates(compiled, request) {
  const sameService = compiled.allSlots.filter((slot) => slot.service === request.service);
  const onStation = request.station
    ? sameService.filter((slot) => slot.station === request.station)
    : sameService;
  return {
    stations: [...new Set(sameService.map((slot) => slot.station))],
    matches: onStation.filter((slot) => slot.startLocal === request.local),
  };
}

function openAt(slot, utc) {
  const piece = slot.fragments.find((fragment) => fragment.startUtc <= utc && utc < fragment.endUtc);
  return piece ? piece.status === 'open' : false;
}

/** 开始时刻不可预约的原因（暂停或被更高层开窗覆盖）。 */
function blockerAt(slot, utc) {
  return slot.fragments.find((fragment) => fragment.startUtc <= utc && utc < fragment.endUtc) ?? null;
}

/**
 * 校验一条预约选择。
 * 返回 decision：accepted | blocked | ambiguity | unavailable，
 * 除 unavailable 外都带完整的机器可读原因与来源引用。
 */
export function validateBooking(compiled, request) {
  const base = { requestId: request.id, service: request.service, local: request.local, wall: formatWall(request.local) };
  const { stations, matches } = findCandidates(compiled, request);

  if (!request.station && stations.length > 1) {
    return {
      ...base,
      decision: 'ambiguity',
      reasonCode: 'AMBIGUOUS_STATION',
      message: `服务 ${request.service} 在多个站点开窗，需要先选择站点`,
      choices: stations,
    };
  }
  const station = request.station ?? stations[0];
  if (!station) {
    return { ...base, decision: 'unavailable', reasonCode: 'NO_SUCH_SERVICE', message: `目录中没有服务 ${request.service}` };
  }

  if (matches.length === 0) {
    const probe = compiled.explain.at(station, request.local);
    if (probe.resolution === 'gap') {
      return {
        ...base,
        station,
        decision: 'unavailable',
        reasonCode: 'LOCAL_TIME_MISSING',
        message: `${formatWall(request.local)} 在 ${station} 是时钟跳变缺失段，不存在对应的 UTC 时刻`,
        probe,
      };
    }
    return {
      ...base,
      station,
      decision: 'unavailable',
      reasonCode: 'NO_OPENING',
      message: `${formatWall(request.local)} 在 ${station} 没有 ${request.service} 的开窗`,
      probe,
    };
  }

  // 回拨：同一墙钟对应多场，要求显式选择 earlier/later。
  const foldSlots = matches.filter((slot) => slot.occurrence !== 'unique');
  if (foldSlots.length > 1 && !request.occurrence) {
    return {
      ...base,
      station,
      decision: 'ambiguity',
      reasonCode: 'FOLD_NEED_CHOICE',
      message: `${formatWall(request.local)} 在时钟回拨中出现两次，请向客户确认选择哪一场`,
      choices: foldSlots.map((slot) => ({
        occurrence: slot.occurrence,
        startUtc: slot.startUtc,
        identity: slot.identity,
        sourceRef: slot.windowRef,
      })),
    };
  }

  let slot = null;
  if (request.occurrence) {
    slot = matches.find((item) => item.occurrence === request.occurrence)
      ?? matches.find((item) => item.occurrence === 'unique') ?? null;
  } else {
    slot = matches[0];
  }
  if (!slot) {
    return {
      ...base,
      station,
      decision: 'unavailable',
      reasonCode: 'OCCURRENCE_NOT_FOUND',
      message: `所选 occurrence=${request.occurrence} 在该墙钟不存在`,
      choices: matches.map((item) => ({ occurrence: item.occurrence, startUtc: item.startUtc })),
    };
  }

  const visibleSlots = compiled.slots.some((item) => item.identity === slot.identity);
  if (!visibleSlots) {
    return {
      ...base,
      station,
      decision: 'unavailable',
      reasonCode: 'OUTSIDE_VISIBILITY',
      message: '该场次不在当前公开预约可见时间内',
      slot: briefSlot(slot),
    };
  }

  if (!openAt(slot, slot.startUtc)) {
    const blocker = blockerAt(slot, slot.startUtc);
    const reasonCode = blocker?.status === 'covered' ? 'COVERED_BY_OTHER_WINDOW' : 'SUSPENDED';
    return {
      ...base,
      station,
      decision: 'unavailable',
      reasonCode,
      message: blocker?.status === 'covered'
        ? `该场次在开始时刻被更高层开窗覆盖（来源 ${blocker.coveredBy}），请改选覆盖场次或人工确认`
        : `该场次开始时刻已被暂停（来源 ${blocker?.suspendedBy ?? '未知'}）`,
      slot: briefSlot(slot),
      replacement: blocker?.replacement ?? null,
      coveredBy: blocker?.coveredBy ?? null,
    };
  }

  if (slot.resourceConflicts.length > 0) {
    return {
      ...base,
      station,
      decision: 'blocked',
      reasonCode: 'ATTENDANT_OVERLAP',
      message: '共享值守在该 UTC 时段同时被另一个服务占用，新预约不可接受，需人工安排',
      slot: briefSlot(slot),
      conflicts: slot.resourceConflicts,
      alternatives: alternativesFor(compiled, slot),
    };
  }

  const record = {
    id: request.id,
    service: slot.service,
    station: slot.station,
    local: request.local,
    occurrence: slot.occurrence,
    slotIdentity: slot.identity,
    startUtc: slot.startUtc,
    endUtc: slot.endUtc,
    status: 'confirmed',
    bookedFromRef: slot.windowRef,
  };
  return {
    ...base,
    station,
    decision: 'accepted',
    reasonCode: 'OK',
    message: '预约成立',
    slot: briefSlot(slot),
    record,
  };
}

function briefSlot(slot) {
  return {
    identity: slot.identity,
    service: slot.service,
    station: slot.station,
    startUtc: slot.startUtc,
    endUtc: slot.endUtc,
    startWall: slot.startWall,
    occurrence: slot.occurrence,
    status: slot.status,
    windowRef: slot.windowRef,
  };
}

function alternativesFor(compiled, slot) {
  return compiled.slots
    .filter((candidate) => candidate.service === slot.service
      && candidate.bookable
      && candidate.identity !== slot.identity
      && candidate.startUtc >= slot.startUtc)
    .slice(0, 5)
    .map(briefSlot);
}

/**
 * 目录修订后对一条已确认预约重新核对。
 * - retained：原 UTC 场次仍可核对且仍开放；
 * - continuity：原场次消失，但同服务同站的新场次在衔接点覆盖原区间（可继续用，需客户知情）；
 * - manual-review：原场次仍在但被暂停或出现值守冲突，需要明示复议；
 * - missing：原场次与衔接点都无法核对，只能人工处理。
 */
export function recheckBooking(compiled, record) {
  const sameSlot = compiled.allSlots.find((slot) => slot.identity === record.slotIdentity);
  if (sameSlot) {
    const stillOpen = openAt(sameSlot, record.startUtc);
    if (stillOpen && sameSlot.resourceConflicts.length === 0) {
      return {
        bookingId: record.id,
        outcome: 'retained',
        message: '原预约场次在新目录中保持不变，预约继续有效',
        slot: briefSlot(sameSlot),
      };
    }
    if (!stillOpen) {
      const blocker = blockerAt(sameSlot, record.startUtc);
      return {
        bookingId: record.id,
        outcome: 'manual-review',
        message: blocker?.status === 'covered'
          ? '原场次已被更高层开窗覆盖，需要向客户明示复议或改选覆盖场次'
          : '原场次已被暂停或覆盖，需要明示复议',
        slot: briefSlot(sameSlot),
        conflicts: sameSlot.resourceConflicts,
        suspendedBy: blocker?.suspendedBy ?? null,
        coveredBy: blocker?.coveredBy ?? null,
        replacement: blocker?.replacement ?? null,
      };
    }
    return {
      bookingId: record.id,
      outcome: 'manual-review',
      message: '原场次仍在但共享值守时段发生重合，需要明示复议',
      slot: briefSlot(sameSlot),
      conflicts: sameSlot.resourceConflicts,
    };
  }

  // 衔接点：同服务同站，新区间与原区间相交即视为同一服务衔接点，不自动合并身份。
  const junction = compiled.allSlots
    .filter((slot) => slot.service === record.service && slot.station === record.station)
    .map((slot) => ({ slot, hit: intersect(slot.startUtc, slot.endUtc, record.startUtc, record.endUtc) }))
    .filter((entry) => entry.hit !== null)
    .sort((a, b) => (b.hit[1] - b.hit[0]) - (a.hit[1] - a.hit[0]))[0];

  if (!junction) {
    return {
      bookingId: record.id,
      outcome: 'missing',
      message: '新目录在原 UTC 时段及同服务衔接点都没有可核对场次，需人工确认',
      original: { startUtc: record.startUtc, endUtc: record.endUtc },
    };
  }
  const { slot, hit } = junction;
  return {
    bookingId: record.id,
    outcome: 'continuity',
    message: '原场次身份已消失，但同一服务衔接点存在新场次；是否沿用须向客户问清所选时段或人工确认',
    slot: briefSlot(slot),
    overlapUtc: hit,
    requiresCustomerChoice: true,
  };
}

/** 旧预约查询：在给定编译结果中核对，超出当前菜单范围时由调用方扩大 rangeUTC 重编译后再查。 */
export function lookupBooking(compiled, record) {
  const slot = compiled.allSlots.find((item) => item.identity === record.slotIdentity);
  if (!slot) {
    return {
      bookingId: record.id,
      found: false,
      message: '当前编译范围不包含该引用，应扩大 rangeUTC 重新编译以核对过去的预约',
      record,
    };
  }
  return {
    bookingId: record.id,
    found: true,
    record,
    slot: briefSlot(slot),
    sources: compiled.explain.sourceOf(slot.identity),
    currentStatus: openAt(slot, record.startUtc) ? slot.status : 'suspended-at-start',
  };
}
