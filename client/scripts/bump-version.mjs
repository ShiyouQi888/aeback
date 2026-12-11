/**
 * 版本号递增：同步 package.json / tauri.conf.json / Cargo.toml / package-lock.json
 *
 * 用法：
 *   node scripts/bump-version.mjs patch     # 0.2.0 -> 0.2.1
 *   node scripts/bump-version.mjs minor     # 0.2.0 -> 0.3.0
 *   node scripts/bump-version.mjs major     # 0.2.0 -> 1.0.0
 *   node scripts/bump-version.mjs 1.2.3     # 显式指定
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const arg = process.argv[2] ?? 'patch';

const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const writeJson = (p, obj) => fs.writeFileSync(p, JSON.stringify(obj, null, 2) + '\n', 'utf8');

const pkgPath = path.join(ROOT, 'package.json');
const confPath = path.join(ROOT, 'src-tauri', 'tauri.conf.json');
const cargoPath = path.join(ROOT, 'src-tauri', 'Cargo.toml');
const lockPath = path.join(ROOT, 'package-lock.json');

const current = readJson(pkgPath).version;
const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(current);
if (!m) throw new Error(`当前版本号格式异常: ${current}`);

let next;
if (/^\d+\.\d+\.\d+$/.test(arg)) {
  next = arg;
} else if (arg === 'patch') {
  next = `${m[1]}.${m[2]}.${Number(m[3]) + 1}`;
} else if (arg === 'minor') {
  next = `${m[1]}.${Number(m[2]) + 1}.0`;
} else if (arg === 'major') {
  next = `${Number(m[1]) + 1}.0.0`;
} else {
  throw new Error(`未知参数: ${arg}（用 patch/minor/major 或显式 x.y.z）`);
}

// 1) package.json
const pkg = readJson(pkgPath);
pkg.version = next;
writeJson(pkgPath, pkg);

// 2) tauri.conf.json
const conf = readJson(confPath);
conf.version = next;
writeJson(confPath, conf);

// 3) Cargo.toml —— 只替换 [package] 段里的第一处 version
let cargo = fs.readFileSync(cargoPath, 'utf8');
cargo = cargo.replace(/^(version\s*=\s*)"[^"]+"/m, `$1"${next}"`);
fs.writeFileSync(cargoPath, cargo, 'utf8');

// 4) package-lock.json（保持与 package.json 一致，避免 npm 警告）
if (fs.existsSync(lockPath)) {
  const lock = readJson(lockPath);
  lock.version = next;
  if (lock.packages && lock.packages['']) lock.packages[''].version = next;
  writeJson(lockPath, lock);
}

// 5) 安装器条款里的版本行
const licensePath = path.join(ROOT, 'src-tauri', 'installer', 'LICENSE.txt');
if (fs.existsSync(licensePath)) {
  let text = fs.readFileSync(licensePath, 'utf8');
  text = text.replace(/Aeback \d+\.\d+\.\d+\s*$/, `Aeback ${next}\n`);
  fs.writeFileSync(licensePath, text, 'utf8');
}

console.log(`版本号: ${current} → ${next}`);
