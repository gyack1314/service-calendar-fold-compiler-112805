// 命令行入口：
//   node src/cli.mjs run [资料目录]            执行 requests.json 的完整操作序列
//   node src/cli.mjs compile <目录名> [资料目录] 只输出某命名目录的编译结果
//   node src/cli.mjs probe [资料目录]           输出时区表 gap/fold 探针与缺时/重复时刻
// 全部输出为 UTF-8 JSON，前台与管理员共用同一结构。

import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DirectoryService, loadWorkspace } from './directory.mjs';
import { runRequests } from './directory.mjs';

async function load(root) {
  const workspace = await loadWorkspace(root);
  const rangeUTC = workspace.zonesDoc.rangeUTC ?? [0, 10080];
  const service = new DirectoryService({
    zones: workspace.zones,
    parsedSources: workspace.parsedSources,
    rangeUTC,
  });
  return { workspace, service, rangeUTC };
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const defaultRoot = fileURLToPath(new URL('../inputs/', import.meta.url));
  const rootArg = command === 'compile' ? args[1] : args[0];
  const root = resolve(rootArg ?? defaultRoot);

  if (command === 'compile') {
    const catalogName = args[0];
    if (!catalogName) throw new Error('用法：compile <目录名> [资料目录]');
    const { service } = await load(root);
    console.log(JSON.stringify(service.compile(catalogName), null, 2));
    return;
  }

  if (command === 'probe') {
    const { workspace, service, rangeUTC } = await load(root);
    const doc = workspace.zonesDoc;
    const compiled = service.compile(Object.keys(workspace.parsedSources)[0]);
    const probeZone = (spec) => {
      if (!spec) return null;
      const station = compiled.stations.find((entry) => entry.zoneId === spec.zone)?.station;
      if (!station) return { zone: spec.zone, local: spec.local, error: '没有站点使用该时区' };
      return compiled.explain.at(station, spec.local);
    };
    console.log(JSON.stringify({
      unit: doc.unit ?? 'minute',
      rangeUTC,
      gapProbe: probeZone(doc.gapProbe),
      foldProbe: probeZone(doc.foldProbe),
      missingLocals: compiled.explain.missing,
      foldLocals: compiled.explain.folds,
    }, null, 2));
    return;
  }

  if (!command || command === 'run') {
    const { service } = await load(root);
    const requests = JSON.parse(await readFile(join(root, 'requests.json'), 'utf8'));
    console.log(JSON.stringify(runRequests(service, requests), null, 2));
    return;
  }

  throw new Error(`未知命令 "${command}"，支持 run | compile | probe`);
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
