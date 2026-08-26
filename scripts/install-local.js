#!/usr/bin/env node
'use strict';
/**
 * 把扩展直接装进 Kiro 的本地扩展目录（不经 CLI）。
 *
 *   node scripts/install-local.js            安装 / 覆盖安装
 *   node scripts/install-local.js --uninstall 卸载并移除本扩展索引条目
 *
 * 优先用官方 CLI，这个脚本只作为 CLI 不可用时的退路：
 *   node scripts/package.js
 *   /Applications/Kiro.app/Contents/Resources/app/bin/code \
 *       --install-extension dist/<publisher>.<name>-<version>.vsix --force
 *
 * 原因（实测踩过）：手写索引条目时，IDE 会把 metadata 字段规范化掉，
 * 留下一条没有 metadata 的记录。那样的扩展在某些启动路径下会被直接跳过 ——
 * exthost 日志里 onStartupFinished 阶段根本不出现它，且没有任何报错。
 * 走 CLI 安装则会写入完整 metadata（source: "vsix"）并把旧版本标记进 .obsolete。
 *
 * 做两件事：
 *   1. 按白名单把运行时文件拷到 ~/.kiro/extensions/<publisher>.<name>-<version>/
 *   2. 往 ~/.kiro/extensions/extensions.json 里登记一条，IDE 重载后才会加载
 *
 * extensions.json 是 IDE 自己维护的索引，改之前一定先备份。备份只用于人工灾难恢复；
 * 正常卸载只删除本扩展条目，绝不整份恢复旧索引，以免回滚其他扩展的后续变化。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const EXT_HOME = path.join(os.homedir(), '.kiro', 'extensions');
const INDEX = path.join(EXT_HOME, 'extensions.json');

const FILES = [
  'package.json',
  'src/extension.js',
  'src/legacySessionStore.js',
  'src/muxClient.js',
  'src/presets.js',
  'src/relay.js',
  'src/sessionStore.js',
  'src/wsClient.js',
  'src/wsServer.js',
  'media/app.html',
  'media/manifest.json',
  'media/qr.js',
  'media/icon.svg',
];

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const ID = `${pkg.publisher}.${pkg.name}`;
const DIR_NAME = `${ID}-${pkg.version}`;
const TARGET = path.join(EXT_HOME, DIR_NAME);

function readIndex() {
  const raw = fs.readFileSync(INDEX, 'utf8');
  const arr = JSON.parse(raw);
  if (!Array.isArray(arr)) throw new Error('extensions.json 不是数组，格式与预期不符，中止');
  return arr;
}

function writeIndexAtomic(entries, expectedRaw) {
  if (!Array.isArray(entries)) throw new Error('拒绝写入非数组扩展索引');
  const text = JSON.stringify(entries);
  JSON.parse(text);
  const tmp = `${INDEX}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  let fd;
  try {
    fd = fs.openSync(tmp, 'wx');
    fs.writeFileSync(fd, text, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    const check = JSON.parse(fs.readFileSync(tmp, 'utf8'));
    if (!Array.isArray(check) || check.length !== entries.length) {
      throw new Error('临时索引写后校验失败');
    }
    // 同目录 rename：不会暴露半份 JSON；失败时原索引保持不变。
    // expectedRaw 是乐观并发检查：暂存期间 Kiro/其他安装器改过索引就中止，不覆盖它。
    if (expectedRaw !== undefined && fs.readFileSync(INDEX, 'utf8') !== expectedRaw) {
      throw new Error('extensions.json 在本次操作期间已被其他进程修改，请重试');
    }
    fs.renameSync(tmp, INDEX);
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch (_) { /* ignore */ }
    }
    fs.rmSync(tmp, { force: true });
  }
}

function backupIndex() {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const bak = `${INDEX}.bak-${stamp}`;
  fs.copyFileSync(INDEX, bak);
  // 校验备份可读且内容一致，避免「以为备份了其实没成功」
  const a = fs.readFileSync(INDEX);
  const b = fs.readFileSync(bak);
  if (!a.equals(b)) throw new Error('备份内容与原文件不一致，中止');
  JSON.parse(b.toString('utf8'));
  return bak;
}

function extensionDirs() {
  if (!fs.existsSync(EXT_HOME)) return [];
  return fs.readdirSync(EXT_HOME, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(`${ID}-`))
    .map((entry) => path.join(EXT_HOME, entry.name));
}

function install() {
  const missing = FILES.filter((f) => !fs.existsSync(path.join(ROOT, f)));
  if (missing.length) {
    throw new Error(`缺少必需文件：${missing.join(', ')}`);
  }
  if (!fs.existsSync(INDEX)) throw new Error(`找不到 ${INDEX}，无法登记扩展`);

  const bak = backupIndex();
  console.log(`已备份索引 -> ${path.basename(bak)}（仅供人工灾难恢复）`);

  const stage = `${TARGET}.tmp-${process.pid}`;
  const oldTarget = `${TARGET}.rollback-${process.pid}`;
  let movedOldTarget = false;
  let indexCommitted = false;
  let commitBase = null;
  let committedIndexText = null;
  let installedCount = 0;
  try {
    fs.rmSync(stage, { recursive: true, force: true });
    fs.rmSync(oldTarget, { recursive: true, force: true });
    for (const rel of FILES) {
      const dest = path.join(stage, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(path.join(ROOT, rel), dest);
    }
    console.log(`已暂存 ${FILES.length} 个文件 -> ${stage}`);

    if (fs.existsSync(TARGET)) {
      fs.renameSync(TARGET, oldTarget);
      movedOldTarget = true;
    }
    fs.renameSync(stage, TARGET);

    // 暂存和目录交换可能耗时；提交前重新读取索引，合并期间其他扩展的变化。
    const commitRaw = fs.readFileSync(INDEX, 'utf8');
    const currentIndex = JSON.parse(commitRaw);
    if (!Array.isArray(currentIndex)) throw new Error('extensions.json 不是数组，格式与预期不符，中止');
    commitBase = currentIndex;
    const kept = currentIndex.filter((e) => !(e.identifier && e.identifier.id === ID));
    kept.push({
      identifier: { id: ID, uuid: crypto.randomUUID() },
      version: pkg.version,
      location: { $mid: 1, path: TARGET, scheme: 'file' },
      relativeLocation: DIR_NAME,
      metadata: {
        isApplicationScoped: false,
        isMachineScoped: false,
        isBuiltin: false,
        installedTimestamp: Date.now(),
        pinned: true,
        source: 'vsix',
        targetPlatform: 'undefined',
        updated: false,
        private: false,
        isPreReleaseVersion: false,
        hasPreReleaseVersion: false,
        preRelease: false,
      },
    });
    committedIndexText = JSON.stringify(kept);
    writeIndexAtomic(kept, commitRaw);
    indexCommitted = true;
    const found = readIndex().find((e) => e.identifier && e.identifier.id === ID);
    if (!found || found.relativeLocation !== DIR_NAME) throw new Error('写后复核失败：扩展索引条目不正确');
    installedCount = kept.length;
  } catch (err) {
    // 只有本进程已经提交过索引才回滚；乐观并发检查失败时保留其他进程的新内容。
    if (indexCommitted && commitBase) {
      try {
        writeIndexAtomic(commitBase, committedIndexText);
      } catch (restoreErr) {
        console.error(`索引自动恢复失败，请人工使用 ${bak}: ${restoreErr.message}`);
      }
    }
    fs.rmSync(stage, { recursive: true, force: true });
    fs.rmSync(TARGET, { recursive: true, force: true });
    if (movedOldTarget && fs.existsSync(oldTarget)) fs.renameSync(oldTarget, TARGET);
    throw err;
  }

  // 索引与目标目录已经提交成功。旧版本清理失败不应回滚一份已成功安装的索引，
  // 否则刚删除的 rollback 目录可能已无法恢复，只会把一次清理告警升级成损坏安装。
  for (const dir of extensionDirs()) {
    if (dir === TARGET) continue;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      console.warn(`旧版本目录清理失败，可稍后手工删除 ${dir}: ${err.message}`);
    }
  }
  console.log(`已登记索引：${ID}@${pkg.version}（索引现有 ${installedCount} 项）`);
  console.log('\n安装完成。下一步：在 Kiro 里执行 Developer: Reload Window');
}

function uninstall() {
  if (!fs.existsSync(INDEX)) throw new Error(`找不到 ${INDEX}，无法卸载`);
  const bak = backupIndex();
  console.log(`已备份当前索引 -> ${path.basename(bak)}（仅供人工灾难恢复）`);
  const raw = fs.readFileSync(INDEX, 'utf8');
  const arr = JSON.parse(raw);
  if (!Array.isArray(arr)) throw new Error('extensions.json 不是数组，格式与预期不符，中止');
  const kept = arr.filter((e) => !(e.identifier && e.identifier.id === ID));
  writeIndexAtomic(kept, raw);
  console.log(`已从当前索引移除 ${arr.length - kept.length} 条 ${ID} 记录`);
  for (const dir of extensionDirs()) {
    fs.rmSync(dir, { recursive: true, force: true });
    console.log(`已删除 ${dir}`);
  }
  console.log('\n卸载完成。下一步：在 Kiro 里执行 Developer: Reload Window');
}

try {
  if (process.argv.includes('--uninstall')) uninstall();
  else install();
} catch (err) {
  console.error(`操作失败：${err && err.message ? err.message : err}`);
  process.exitCode = 1;
}
