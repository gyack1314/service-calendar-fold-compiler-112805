# 跨站服务日程的本地时刻与预约身份

把各站维护的“窗口目录”编译成 UTC 分钟轴上的场次，并在目录修订后核对已经约好的那一场
是不是同一场。全程使用合成时区表，不依赖系统时区或 `Date`。

- 时间单位为整数分钟，`local = utc + offset`；时区表与所有开窗都是左闭右开。
- Day0 当地午夜为第 0 分钟，一周七天（Day0…Day6）。
- 活动引用由 **服务、站点、场次真实开始 UTC** 共同解释；墙钟时间只用于人类选择，
  时钟回拨时必须再带 `occurrence earlier|later` 才能唯一指向“那一次”。
- 值守人的重合比较使用服务有效开窗的实际 UTC 区间。

## 目录结构

```
src/
  time.mjs       分钟轴工具：HH:MM/DayN 解析、区间相交、墙钟格式化
  zones.mjs      合成时区表：墙钟 -> UTC 的唯一/fold/gap 三态解析
  parser.mjs     时段语言（.time）分词与解析，产出带来源行号的声明 AST
  compiler.mjs   编译器：展开场次、暂停/补班分层覆盖、替代、可见时间、值守冲突
  booking.mjs    预约校验入口与修订后的再核对（retained/continuity/manual-review/missing）
  directory.mjs  资料装载、命名目录管理、操作序列运行入口
  cli.mjs        命令行：run / compile / probe
test/            node:test 测试（46 个），零依赖
inputs/          联调资料：zones.json、rules/*.time、requests.json
```

## 时段语言

`rules/*.time` 每行一条声明，`#` 之后为注释，来源坐标形如 `rules/opening.time#L3`。

```text
zone Harbor on synthetic/H                 # 站点绑定合成时区
service desk@Harbor weekly Day0 01:15..01:45 repeated choose
service late@Harbor weekly Day0 23:30..next 00:30   # 跨午夜，仍是一场
service park@Park once Day0 02:00..02:45
add desk@Harbor local Day0 01:15..01:45 occurrence earlier label morning
suspend desk local Day0 01:20..01:35 occurrence later
replace desk by park within suspension
staff k supports desk, park
visible desk utc 60..900
extend opening                             # 修订目录：在基础目录之上叠加声明
```

- `repeated choose`：回拨的两个真实发生都保留，预约必须选 `earlier` 或 `later`；
  `repeated earlier|later` 表示作者明确指定自动取哪一次。
- `suspend` 可带 `occurrence`，只暂停回拨中的指定一次；不带则两次都暂停。
- 暂停/补班/替代按层级裁决（周期 10 < 单次/补班 20 < 暂停 40 < 替代 50），
  同层级按声明先后；每个输出片段都保留 `suspendedBy` 与替代来源引用。
- `visible` 支持服务级与开窗内联两种写法，公开菜单取两者交集；不可见场次仍在
  `allSlots` 中可被内部核对。

## 编译器对本地时间的三态判定

`explain.at(station, local)` 与 `adminIndex` 给出管理员视角的归因：

| 本地时间情形 | 判定 | 含义 |
| --- | --- | --- |
| 时钟前跳过的墙钟（gap） | `resolution: 'gap'`，无候选 | 该本地时间**缺失**，没有任何 UTC 时刻对应 |
| 普通墙钟 | `resolution: 'unique'`，一个候选 | 只对应一个绝对时刻 |
| 时钟回拨的墙钟（fold） | `resolution: 'fold'`，两个候选 | 可对应多个绝对时刻，按 UTC 先早后晚排序 |

每个场次带 `recurrenceConformance`，说明该场是否满足作者明确给出的重复时间规则。

## 预约校验与修订核对

`validateBooking` 的结论：

- `accepted`：成立，返回带 UTC 身份的预约记录；
- `ambiguity`：回拨墙钟未指定 occurrence（或多站点未选站），返回候选供前台追问客户；
- `unavailable`：本地时间缺失、无开窗、超出可见时间或开始时刻已被暂停（附替代选项）；
- `blocked`：共享值守在该 UTC 时段与另一服务重合，新预约不可接受，给出替代场次。

目录修订后 `recheckBooking` 对每条已确认预约给四种结论：

- `retained`：原 UTC 场次仍在且开放，预约继续有效；
- `continuity`：原身份消失，但同服务同站的新场次覆盖原区间（同一服务衔接点），
  是否沿用须问清客户选过哪个时段或人工确认，不自动合并身份；
- `manual-review`：原场次被暂停或出现新的值守冲突，明示复议，已确认时段不会静默丢弃；
- `missing`：衔接点也无法核对。

查询旧预约时若引用超出当前菜单范围，会自动扩大 `rangeUTC` 重编译再核对（`lookup`）。
不同站点的开窗即使绝对时间重合，也永远是不同服务，身份里带 `service@station` 与来源声明。

## 本地运行

Node.js 22，无需安装依赖。

```sh
node src/cli.mjs run                 # 执行 inputs/requests.json 的完整操作序列
node src/cli.mjs compile change      # 只编译某个命名目录（含其 extends 链）
node src/cli.mjs probe               # gap/fold 探针、缺时与重复时刻清单
node src/cli.mjs run /path/to/data   # 也可以传入其他资料目录
npm test                             # 运行全部测试
node inspect-inputs.mjs              # 原有资料清单检查
```

`requests.json` 的 `revisions` 是操作序列，支持：

```jsonc
["calendar", "opening"],  // 选定并编译命名目录
["options", "desk"],      // 滚动生成某服务当前可预约场次
["book", "b1"],           // 提交 bookings 中的一条选择
["lookup", "b1"]          // 核对一条已有预约（必要时扩范围重编译）
```

所有命令输出 UTF-8 JSON：前台用同一份结构看日程、提交选择、检查修订和查询旧预约，
管理员字段（`adminIndex`、`audits`、`conflicts`、`replacementLinks`、`explain`）
说明缺时、重复时刻、冲突与替代各由哪条源声明引起。
