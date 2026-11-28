// 时段语言（.time 目录源）的分词与解析。
// 解析器只负责语法与形态校验，产出带来源坐标的声明 AST；
// 语义校验（时区是否存在、服务是否已声明等）在编译器中结合目录上下文完成。

import { parseClock, parseDay } from './time.mjs';

export class SyntaxError extends Error {
  constructor(message, source, lineNumber, lineText) {
    super(`${source}:${lineNumber}: ${message}${lineText ? `（原文：${lineText}）` : ''}`);
    this.name = 'SyntaxError';
    this.source = source;
    this.lineNumber = lineNumber;
  }
}

function tokenize(line, source, lineNumber) {
  const withoutComment = line.replace(/#.*$/u, '');
  return withoutComment
    .replaceAll('..', ' .. ')
    .replaceAll(',', ' ')
    .trim()
    .split(/\s+/u)
    .filter(Boolean);
}

function fail(source, lineNumber, lineText, message) {
  throw new SyntaxError(message, source, lineNumber, lineText);
}

function readRange(tokens, index, source, lineNumber, lineText) {
  // 形态 A：HH:MM .. HH:MM；形态 B：HH:MM .. next HH:MM（跨午夜）
  const startText = tokens[index];
  let start;
  try {
    start = parseClock(startText);
  } catch (error) {
    fail(source, lineNumber, lineText, error.message);
  }
  if (tokens[index + 1] !== '..') fail(source, lineNumber, lineText, '时间区间缺少 ".."');
  let nextDay = false;
  let cursor = index + 2;
  if (tokens[cursor] === 'next') {
    nextDay = true;
    cursor += 1;
  }
  const endText = tokens[cursor];
  let end;
  try {
    end = parseClock(endText);
  } catch (error) {
    fail(source, lineNumber, lineText, error.message);
  }
  if (!nextDay && end <= start) fail(source, lineNumber, lineText, '不跨午夜的区间终点必须晚于起点');
  return { start, end, nextDay, nextIndex: cursor + 1 };
}

function readUtcRange(tokens, index) {
  const start = Number(tokens[index]);
  if (!Number.isInteger(start) || start < 0) throw new Error('UTC 起点必须是非负整数分钟');
  if (tokens[index + 1] !== '..') throw new Error('UTC 区间缺少 ".."');
  const end = Number(tokens[index + 2]);
  if (!Number.isInteger(end) || end <= start) throw new Error('UTC 终点必须是大于起点的整数分钟');
  return { start, end, nextIndex: index + 3 };
}

function splitServiceRef(token, source, lineNumber, lineText) {
  const at = token.indexOf('@');
  if (at <= 0 || at === token.length - 1) {
    fail(source, lineNumber, lineText, '服务引用必须写成 名称@站点');
  }
  return { service: token.slice(0, at), station: token.slice(at + 1) };
}

function readTail(tokens, startIndex, source, lineNumber, lineText) {
  // 读取行尾通用修饰：occurrence earlier|later、label <词>、repeated choose|earlier|later、visible utc a..b
  const tail = { occurrence: null, label: null, repeated: null, visible: null };
  let i = startIndex;
  while (i < tokens.length) {
    const keyword = tokens[i];
    if (keyword === 'occurrence') {
      const value = tokens[i + 1];
      if (value !== 'earlier' && value !== 'later') fail(source, lineNumber, lineText, 'occurrence 只接受 earlier 或 later');
      tail.occurrence = value;
      i += 2;
    } else if (keyword === 'label') {
      if (!tokens[i + 1]) fail(source, lineNumber, lineText, 'label 缺少名称');
      tail.label = tokens[i + 1];
      i += 2;
    } else if (keyword === 'repeated') {
      const value = tokens[i + 1];
      if (!['choose', 'earlier', 'later'].includes(value)) {
        fail(source, lineNumber, lineText, 'repeated 只接受 choose、earlier 或 later');
      }
      tail.repeated = value;
      i += 2;
    } else if (keyword === 'visible') {
      if (tokens[i + 1] !== 'utc') fail(source, lineNumber, lineText, '可见时间须写作 visible utc <起>..<止>');
      try {
        const range = readUtcRange(tokens, i + 2);
        tail.visible = { start: range.start, end: range.end };
        i = range.nextIndex;
      } catch (error) {
        fail(source, lineNumber, lineText, error.message);
      }
    } else {
      fail(source, lineNumber, lineText, `无法识别的行尾修饰 "${keyword}"`);
    }
  }
  return tail;
}

/** 解析一份 .time 源文本，返回 { source, extends, declarations }。 */
export function parseSource(text, source) {
  const declarations = [];
  let extendsBase = null;
  const lines = text.split(/\r?\n/u);

  lines.forEach((rawLine, zeroBased) => {
    const lineNumber = zeroBased + 1;
    const lineText = rawLine.trim();
    const tokens = tokenize(rawLine, source, lineNumber);
    if (tokens.length === 0) return;
    const head = tokens[0];
    const ref = { source, line: lineNumber, text: lineText, order: declarations.length };

    if (head === 'zone') {
      // zone Harbor on synthetic/H
      if (tokens[2] !== 'on' || !tokens[3]?.startsWith('synthetic/') || tokens.length !== 4) {
        fail(source, lineNumber, lineText, 'zone 声明须写作 zone <站名> on synthetic/<时区ID>');
      }
      declarations.push({ ...ref, kind: 'zone', station: tokens[1], zoneId: tokens[3].slice('synthetic/'.length) });
      return;
    }

    if (head === 'extend') {
      if (tokens.length !== 2) fail(source, lineNumber, lineText, 'extend 声明只接受一个源名称');
      if (extendsBase !== null) fail(source, lineNumber, lineText, '一份源只能 extend 一个基础目录');
      extendsBase = tokens[1];
      return;
    }

    if (head === 'service') {
      // service desk@Harbor weekly|once DayN 区间 [尾缀]
      const { service, station } = splitServiceRef(tokens[1], source, lineNumber, lineText);
      const cadence = tokens[2];
      if (cadence !== 'weekly' && cadence !== 'once') {
        fail(source, lineNumber, lineText, 'service 节奏须为 weekly 或 once');
      }
      const day = parseDay(tokens[3]);
      let range;
      try {
        range = readRange(tokens, 4, source, lineNumber, lineText);
      } catch (error) {
        fail(source, lineNumber, lineText, error.message);
      }
      const tail = readTail(tokens, range.nextIndex, source, lineNumber, lineText);
      declarations.push({
        ...ref,
        kind: cadence === 'weekly' ? 'window-weekly' : 'window-once',
        service,
        station,
        day,
        start: range.start,
        end: range.end,
        nextDay: range.nextDay,
        ...tail,
      });
      return;
    }

    if (head === 'add') {
      // 修订目录中的单次补班开窗
      const { service, station } = splitServiceRef(tokens[1], source, lineNumber, lineText);
      if (tokens[2] !== 'local') fail(source, lineNumber, lineText, 'add 声明须写作 add <服务>@<站> local DayN 区间');
      const day = parseDay(tokens[3]);
      let range;
      try {
        range = readRange(tokens, 4, source, lineNumber, lineText);
      } catch (error) {
        fail(source, lineNumber, lineText, error.message);
      }
      const tail = readTail(tokens, range.nextIndex, source, lineNumber, lineText);
      declarations.push({
        ...ref,
        kind: 'window-once',
        service,
        station,
        day,
        start: range.start,
        end: range.end,
        nextDay: range.nextDay,
        ...tail,
      });
      return;
    }

    if (head === 'suspend') {
      // suspend desk local DayN 01:20..01:35 [occurrence earlier|later]
      const service = tokens[1];
      if (tokens[2] !== 'local') fail(source, lineNumber, lineText, 'suspend 声明须写作 suspend <服务> local DayN 区间');
      const day = parseDay(tokens[3]);
      let range;
      try {
        range = readRange(tokens, 4, source, lineNumber, lineText);
      } catch (error) {
        fail(source, lineNumber, lineText, error.message);
      }
      if (range.nextDay) fail(source, lineNumber, lineText, '暂停区间按当地日书写，不使用 next；跨午夜请分两段声明');
      const tail = readTail(tokens, range.nextIndex, source, lineNumber, lineText);
      if (tail.label || tail.repeated || tail.visible) {
        fail(source, lineNumber, lineText, 'suspend 只接受 occurrence 修饰');
      }
      declarations.push({ ...ref, kind: 'suspend', service, day, start: range.start, end: range.end, occurrence: tail.occurrence });
      return;
    }

    if (head === 'replace') {
      // replace desk by park within suspension
      if (tokens[2] !== 'by' || tokens[4] !== 'within' || tokens[5] !== 'suspension' || tokens.length !== 6) {
        fail(source, lineNumber, lineText, '替代声明须写作 replace <服务> by <替代服务> within suspension');
      }
      declarations.push({ ...ref, kind: 'replace', service: tokens[1], replacement: tokens[3] });
      return;
    }

    if (head === 'staff') {
      // staff k supports desk, park
      if (tokens[2] !== 'supports' || tokens.length < 4) {
        fail(source, lineNumber, lineText, '值守声明须写作 staff <值守ID> supports <服务>, ...');
      }
      declarations.push({ ...ref, kind: 'staff', attendant: tokens[1], services: tokens.slice(3) });
      return;
    }

    if (head === 'visible') {
      // visible desk utc 60..900
      if (tokens[2] !== 'utc') fail(source, lineNumber, lineText, '可见时间须写作 visible <服务> utc <起>..<止>');
      let range;
      try {
        range = readUtcRange(tokens, 3);
      } catch (error) {
        fail(source, lineNumber, lineText, error.message);
      }
      if (range.nextIndex !== tokens.length) fail(source, lineNumber, lineText, 'visible 行尾存在多余标记');
      declarations.push({ ...ref, kind: 'visible', service: tokens[1], start: range.start, end: range.end });
      return;
    }

    fail(source, lineNumber, lineText, `未知声明类型 "${head}"`);
  });

  return { source, extends: extendsBase, declarations };
}
