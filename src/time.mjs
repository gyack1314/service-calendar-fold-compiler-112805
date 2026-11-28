// 分钟轴上的纯时间工具：所有时刻都用整数分钟表示，Day0 当地午夜为 0。
// 这里不使用 Date/时区数据库，墙钟时间与 UTC 的换算完全交给合成时区表。

export const MINUTE = 1;
export const HOUR = 60;
export const DAY = 24 * HOUR;
export const WEEK = 7 * DAY;

/** 当地分钟 -> 第几天（Day0 起算，可为负，一般非负）。 */
export function dayIndex(localMinute) {
  return Math.floor(localMinute / DAY);
}

/** 当地分钟 -> 星期序号，0=Day0（周一语义由源声明的 DayN 承担，这里只做模 7）。 */
export function weekdayIndex(localMinute) {
  return ((dayIndex(localMinute) % 7) + 7) % 7;
}

/** 解析 "HH:MM" 为当天内的分钟数，非法格式抛错。 */
export function parseClock(text) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(text);
  if (!match) throw new Error(`时间格式应为 HH:MM，收到 "${text}"`);
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) throw new Error(`时间越界："${text}"`);
  return hour * HOUR + minute;
}

/** 解析 "DayN" 为天序号。 */
export function parseDay(text) {
  const match = /^Day(\d+)$/.exec(text);
  if (!match) throw new Error(`日期标记应为 DayN，收到 "${text}"`);
  return Number(match[1]);
}

/** DayN + HH:MM -> 当地绝对分钟（相对 Day0 午夜）。 */
export function wallMinute(day, clockText) {
  return day * DAY + parseClock(clockText);
}

/** 当地分钟格式化为 "DayN HH:MM"，用于人类可读输出。 */
export function formatWall(localMinute) {
  const day = dayIndex(localMinute);
  const inside = ((localMinute % DAY) + DAY) % DAY;
  const hour = Math.floor(inside / HOUR);
  const minute = inside % HOUR;
  const pad = (value) => String(value).padStart(2, '0');
  return `Day${day} ${pad(hour)}:${pad(minute)}`;
}

/** 左闭右开区间是否有交集。 */
export function overlaps(startA, endA, startB, endB) {
  return startA < endB && startB < endA;
}

/** 两个左闭右开区间的交集，无交集返回 null。 */
export function intersect(startA, endA, startB, endB) {
  const start = Math.max(startA, startB);
  const end = Math.min(endA, endB);
  return start < end ? [start, end] : null;
}
