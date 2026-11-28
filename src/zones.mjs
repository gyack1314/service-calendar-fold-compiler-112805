// 合成时区表：来自 zones.json 的分段表，每段 [utcStart, utcEnd, offset] 满足
// local = utc + offset。段与段左闭右开、按 UTC 升序且不重叠。
// 编译器对“某个本地时间是否缺失 / 唯一 / 多次”的判定全部集中在本模块。

import { DAY } from './time.mjs';

export class ZoneError extends Error {}

/** 校验并规整一个时区的分段表。 */
export function normalizeSegments(rows, zoneName) {
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new ZoneError(`时区 ${zoneName} 缺少分段数据`);
  }
  const segments = rows.map((row, index) => {
    if (!Array.isArray(row) || row.length !== 3 || row.some((value) => !Number.isInteger(value))) {
      throw new ZoneError(`时区 ${zoneName} 第 ${index + 1} 段必须是 [utcStart, utcEnd, offset] 三个整数`);
    }
    const [utcStart, utcEnd, offset] = row;
    if (utcStart >= utcEnd) throw new ZoneError(`时区 ${zoneName} 第 ${index + 1} 段非左闭右开`);
    return { utcStart, utcEnd, offset };
  });
  for (let i = 1; i < segments.length; i += 1) {
    if (segments[i].utcStart !== segments[i - 1].utcEnd) {
      throw new ZoneError(`时区 ${zoneName} 的分段必须首尾相接、不得重叠或留空`);
    }
  }
  return segments;
}

/** 该时区表覆盖的本地分钟范围（左闭右开），超出此范围的墙钟无法换算。 */
export function localCoverage(segments) {
  const first = segments[0];
  const last = segments[segments.length - 1];
  return [first.utcStart + first.offset, last.utcEnd + last.offset];
}

/** 在某时区取某 UTC 时刻生效的分段（UTC 落在段内，含起点不含终点）。 */
export function segmentAt(segments, utc) {
  let lo = 0;
  let hi = segments.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (utc < segments[mid].utcEnd) hi = mid;
    else lo = mid + 1;
  }
  const segment = segments[lo];
  if (utc < segment.utcStart || utc >= segment.utcEnd) {
    throw new ZoneError(`UTC ${utc} 超出合成时区表覆盖范围`);
  }
  return segment;
}

/** 某 UTC 时刻在该时区的当地分钟与偏移。 */
export function localAt(segments, utc) {
  const { offset } = segmentAt(segments, utc);
  return { local: utc + offset, offset };
}

/**
 * 把一个墙钟分钟解析为候选 UTC 时刻。
 * 返回三种形态：
 *   { kind: 'unique', candidates: [{utc, offset}] }
 *   { kind: 'fold',   candidates: [{utc, offset}, {utc, offset}] }
 *   { kind: 'gap',    candidates: [], gap: {fromUtc, toUtc, localFrom, localTo} }
 * 时钟回拨时，较早的候选排在前面；候选数即“该本地时间可对应几个绝对时刻”。
 */
export function resolveWall(segments, local) {
  const candidates = [];
  for (const segment of segments) {
    const localStart = segment.utcStart + segment.offset;
    const localEnd = segment.utcEnd + segment.offset;
    if (local >= localStart && local < localEnd) {
      candidates.push({ utc: local - segment.offset, offset: segment.offset });
    }
  }
  candidates.sort((a, b) => a.utc - b.utc);
  if (candidates.length > 0) {
    return { kind: candidates.length > 1 ? 'fold' : 'unique', candidates };
  }
  // 缺失：找出跳过该本地时间的相邻两段，给出洞的边界。
  for (let i = 0; i + 1 < segments.length; i += 1) {
    const before = segments[i];
    const after = segments[i + 1];
    const localFrom = before.utcEnd + before.offset;
    const localTo = after.utcStart + after.offset;
    if (local >= localFrom && local < localTo) {
      return {
        kind: 'gap',
        candidates: [],
        gap: { fromUtc: before.utcEnd, toUtc: after.utcStart, localFrom, localTo },
      };
    }
  }
  throw new ZoneError(`本地时间 ${local} 超出合成时区表覆盖范围`);
}

/**
 * 解析区间终点。
 * - nextDay=true 时终点按“开始所在当地日的次日”计算（跨午夜场次）。
 * - 终点落在缺失段（gap）时，跳到跳变后的第一个有效 UTC 时刻，并返回 shifted 标记，
 *   保证一场开窗不会因为不存在的墙钟时间而生成非法区间。
 */
export function resolveEndWall(segments, startLocal, endClock, nextDay) {
  // 终点声明的是当天（或次日）的 HH:MM；先还原成完整墙钟分钟。
  const startDay = Math.floor(startLocal / DAY) * DAY;
  const targetLocal = nextDay ? startDay + DAY + endClock : startDay + endClock;
  const resolved = resolveWall(segments, targetLocal);
  if (resolved.kind !== 'gap') {
    return { local: targetLocal, kind: resolved.kind, candidates: resolved.candidates, shifted: false };
  }
  return {
    local: resolved.gap.localTo,
    kind: 'gap-shift',
    shifted: true,
    shiftNote: { requested: targetLocal, movedTo: resolved.gap.localTo, gap: resolved.gap },
    candidates: resolveWall(segments, resolved.gap.localTo).candidates,
  };
}

/** 把一组候选按 occurrence 选择其一，找不到返回 null。 */
export function pickCandidate(resolved, occurrence) {
  if (resolved.kind === 'gap' || resolved.candidates.length === 0) return null;
  if (occurrence === 'earlier') return resolved.candidates[0];
  if (occurrence === 'later') return resolved.candidates[resolved.candidates.length - 1];
  return null;
}
