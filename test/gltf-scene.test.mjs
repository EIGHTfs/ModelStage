// test/gltf-scene.test.mjs —— glTF 接入的契约级用例（容器探测 / kind 映射 / ignore / 插件认领与产物 / 列举过滤）
//
// 为什么这些用例不碰浏览器：它们钉的全是"纯逻辑"——
//   魔数识别、kind 翻译、ignore 匹配、canHandle 规则、resolve 的产物形状、名册过滤。
//   真正"画出来对不对"只能靠页面验收（orbit/缩放/居中），不在这里假装。

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { detectBundleContainer } from '../src/server/plugins/registry.mjs';
import { fileKindOfContainer, containerKinds } from '../src/shared/container-kind.mjs';
import { createIgnoreMatcher, normalizeIgnorePatterns } from '../src/server/data/ignore.mjs';
import { listBundleEntries } from '../src/server/data/catalog.mjs';
import { resolveSafe } from '../src/server/assets/probe.mjs';

// 用 fileURLToPath 而不是 URL.pathname：项目路径含中文，pathname 会保留 %XX 转义导致 ENOENT
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 最小 glb：magic + version2 + 长度 + JSON 块（内容只要能被 GLTFLoader 当作 JSON 解析） */
function makeGlb(jsonText = '{"asset":{"version":"2.0"}}') {
  const json = Buffer.from(jsonText, 'utf8');
  const padding = (4 - (json.length % 4)) % 4;
  const chunk = Buffer.concat([json, Buffer.alloc(padding, 0x20)]);
  const header = Buffer.alloc(12);
  header.write('glTF', 0, 'latin1');
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(12 + 8 + chunk.length, 8);
  const chunkHeader = Buffer.alloc(8);
  chunkHeader.writeUInt32LE(chunk.length, 0);
  chunkHeader.writeUInt32LE(0x4e4f534a, 4);  // 'JSON'
  return Buffer.concat([header, chunkHeader, chunk]);
}

/** 在临时目录里造一棵 glTF 资源根的样本（含主模型、附件、契约、无关文件） */
function makeTempRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gltf-root-'));
  const modelDir = path.join(dir, 'characters', 'hero');
  fs.mkdirSync(modelDir, { recursive: true });
  fs.writeFileSync(path.join(modelDir, 'model.glb'), makeGlb());
  fs.writeFileSync(path.join(modelDir, 'animations.glb'), makeGlb('{"asset":{"version":"2.0"},"animations":[]}'));
  fs.writeFileSync(path.join(modelDir, 'weapon-1.glb'), makeGlb());
  fs.writeFileSync(path.join(modelDir, 'contract.json'), '{"materials":[]}');
  // 无主模型的目录：只有附件命名 + 一个正常命名的模型
  fs.mkdirSync(path.join(dir, 'props'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'props', 'animations.glb'), makeGlb());
  fs.writeFileSync(path.join(dir, 'props', 'crate.glb'), makeGlb());
  // 被 ignore 的一堆杂项
  fs.mkdirSync(path.join(dir, '_app'), { recursive: true });
  fs.writeFileSync(path.join(dir, '_app', 'ui.glb'), makeGlb());
  // 损坏文件：扩展名对、魔数不对
  fs.writeFileSync(path.join(dir, 'characters', 'hero', 'broken.glb'), 'NOTGLTF');
  return dir;
}

/** 造一个只声明 glTF 能力的假插件注册表（readPlugins 的形状与真实注册表一致的最小子集） */
function makeFakePlugins() {
  return {
    readPlugins: () => [
      {
        id: 'gltf-scene',
        provides: ['asset-provider'],
        fileKinds: ['gltf'],
        produces: { kind: 'gltf' },
        matchPriority: 15,
        accent: '#7c5cd6',
        listFilter: {
          preferBasename: 'model',
          excludeBasenamePrefixes: ['animations', 'animation', 'weapon', 'weapons'],
          nameFromParentDir: true,
        },
      },
    ],
    detectBundleContainer,
    enabledPluginKinds: () => new Set(['gltf']),
  };
}

/** 在隔离上下文里加载插件（浏览器侧形态：install() 返回 api） */
function loadPlugin() {
  const sandbox = {
    console: { log() {}, warn() {}, error() {}, info() {} },
    TextDecoder,
    TextEncoder,
    Blob,
    setTimeout,
    clearTimeout,
  };
  sandbox.globalThis = sandbox;
  sandbox.window = undefined;   // 走 node 分支：不注册到宿主，直接用返回的 api
  vm.createContext(sandbox);
  for (const file of ['glb.js', 'index.js']) {
    const abs = path.join(ROOT, 'plugins', 'gltf-scene', file);
    vm.runInContext(fs.readFileSync(abs, 'utf8'), sandbox, { filename: `gltf-scene/${file}` });
  }
  return sandbox.__PLUGIN_API__;
}

// ─────────────────────────────────────────────────────────────── 容器探测与 kind 映射

test('容器探测：UnityFS / GLB 魔数 / JSON glTF 各自认得，其它一律 null', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gltf-detect-'));
  const unity = path.join(dir, 'pkg');
  fs.writeFileSync(unity, Buffer.concat([Buffer.from('UnityFS\0', 'latin1'), Buffer.alloc(8)]));
  const glb = path.join(dir, 'model.glb');
  fs.writeFileSync(glb, makeGlb());
  const gltf = path.join(dir, 'scene.gltf');
  fs.writeFileSync(gltf, '\n  {"asset":{"version":"2.0"}}');
  const fake = path.join(dir, 'fake.gltf');
  fs.writeFileSync(fake, 'not json at all');
  const empty = path.join(dir, 'empty');

  assert.equal(detectBundleContainer(unity), 'unityfs');
  assert.equal(detectBundleContainer(glb), 'gltf', 'GLB 的 glTF 魔数必须被识别');
  assert.equal(detectBundleContainer(gltf), 'gltf', '.gltf（JSON）必须被识别');
  assert.equal(detectBundleContainer(fake), null, '扩展名对但内容不是 JSON ⇒ 不认');
  assert.equal(detectBundleContainer(empty), null, '空文件 ⇒ 不认');
});

test('kind 映射：容器魔数 → 插件 fileKind（unityfs→bundle、gltf→gltf，未知原样）', () => {
  assert.equal(fileKindOfContainer('unityfs'), 'bundle', '既有资源包插件声明的是 bundle，不能改名');
  assert.equal(fileKindOfContainer('gltf'), 'gltf');
  assert.equal(fileKindOfContainer('future-kind'), 'future-kind', '未知容器原样透传（不是白名单）');
  assert.equal(fileKindOfContainer(null), null);
  assert.deepEqual(containerKinds().sort(), ['gltf', 'unityfs']);
});

// ─────────────────────────────────────────────────────────────── 根级 ignore

test('ignore：精确名 / 通配符 / 目录限定 三种写法都生效，且不匹配前缀误伤', () => {
  const isIgnored = createIgnoreMatcher(['_app', '*.png', 'contracts/']);
  assert.equal(isIgnored('_app', '_app', true), true, '精确目录名');
  assert.equal(isIgnored('ui/x.png', 'x.png', false), true, '通配符按末段名字命中');
  assert.equal(isIgnored('contracts', 'contracts', true), true, '带 / 的目录规则命中目录');
  assert.equal(isIgnored('contracts', 'contracts', false), false, '带 / 的规则不命中同名文件');
  assert.equal(isIgnored('_applegacy', '_applegacy', true), false, '精确规则不按前缀误伤');
  assert.equal(isIgnored('models/hero', 'hero', true), false, '不相关路径不命中');
});

test('ignore：形状归一（非数组 / null / 绝对路径 / .. 一律丢弃，不抛）', () => {
  assert.deepEqual(normalizeIgnorePatterns('nope'), []);
  assert.deepEqual(normalizeIgnorePatterns([null, 42, '  ', './ui', '/abs', '../up', 'ok']),
    [{ pattern: 'ui', dirOnly: false }, { pattern: 'ok', dirOnly: false }]);
});

// ─────────────────────────────────────────────────────────────── 插件：认领与产物

test('canHandle：主模型认、附件命名不认、魔数不对不认、同目录有 model.glb 时其它不认', () => {
  const plugin = loadPlugin();
  const good = makeGlb();
  const file = (rel, bytes, extra = {}) => ({ rootId: 'r', rel, name: rel.split('/').pop(), bytes, ...extra });

  assert.equal(plugin.canHandle(file('hero/model.glb', good)), true, 'model.glb 应认领');
  assert.equal(plugin.canHandle(file('hero/animations.glb', good)), false, 'animations.glb 是附件，不认领');
  assert.equal(plugin.canHandle(file('hero/weapon-1.glb', good)), false, 'weapon-1.glb 是附件，不认领');
  assert.equal(plugin.canHandle(file('hero/animationsomething.glb', good)), true,
    'animationsomething 不是附件命名（没有紧跟分隔符），应认领');
  assert.equal(plugin.canHandle(file('hero/broken.glb', Buffer.from('NOTGLTF'))), false, '魔数不对不认领');
  assert.equal(plugin.canHandle(file('hero/readme.txt', good)), false, '扩展名不对不认领');
  assert.equal(plugin.canHandle(file('hero/other.glb', good, { siblings: ['model.glb', 'other.glb'] })), false,
    '同目录已有 model.glb ⇒ other.glb 视为附件');
});

test('resolve：有宿主时带上附件与契约，产物形状符合契约（prefix / files / entry.json）', async () => {
  const plugin = loadPlugin();
  const rootDir = makeTempRoot();
  const heroDir = path.join(rootDir, 'characters', 'hero');
  const bytes = new Uint8Array(fs.readFileSync(path.join(heroDir, 'model.glb')));
  const readFile = (rel) => {
    const abs = path.join(rootDir, rel);
    return fs.existsSync(abs) ? new Uint8Array(fs.readFileSync(abs)) : null;
  };
  const host = {
    fetchFile: async (rootId, rel) => {
      const got = readFile(rel);
      if (!got) throw new Error('404');
      return { bytes: got, size: got.length };
    },
  };

  const res = await plugin.resolve({ rootId: 'r1', rel: 'characters/hero/model.glb', name: 'model.glb', bytes, host });
  assert.match(res.prefix, /^vfs:\/\/gltf-scene\/r1\/characters\/hero\/$/, 'prefix 必须符合契约 §1.2');
  assert.equal(res.entry, 'entry.json');
  const names = [...res.files.keys()];
  assert.ok(names.includes('model.glb'), `产物应有 model.glb，实际 ${names.join(',')}`);
  assert.ok(names.includes('animations.glb'), '同目录有 animations.glb 时应带上');
  assert.ok(names.includes('contract.json'), '同目录有 contract.json 时应带上');

  const entryJson = JSON.parse(await res.files.get('entry.json').text());
  assert.equal(entryJson.kind, 'gltf');
  assert.equal(entryJson.model, 'model.glb');
  assert.equal(entryJson.animations, 'animations.glb');
  assert.equal(entryJson.contract, 'contract.json');
});

test('resolve：没有宿主（worker / 服务端）也能产出合法产物（附件降级为 null，不抛）', async () => {
  const plugin = loadPlugin();
  const bytes = new Uint8Array(makeGlb());
  const res = await plugin.resolve({ rootId: 'r2', rel: 'solo.glb', name: 'solo.glb', bytes });
  const entryJson = JSON.parse(await res.files.get('entry.json').text());
  assert.equal(entryJson.model, 'solo.glb', '没有宿主时用入参自身的文件名');
  assert.equal(entryJson.animations, null, '读不到兄弟文件时该字段为 null');
  assert.equal(entryJson.contract, null);
  assert.deepEqual(entryJson.textures, []);
});

test('resolve：字节不是 glTF 2.0 时抛带 code 的错误（不产出半成品）', async () => {
  const plugin = loadPlugin();
  await assert.rejects(
    () => plugin.resolve({ rootId: 'r3', rel: 'bad.glb', name: 'bad.glb', bytes: new Uint8Array(Buffer.from('NOTGLTF')) }),
    (err) => {
      assert.match(String(err.code), /NOT_GLTF/, `错误码应指向 NOT_GLTF，实际 ${err.code}`);
      return true;
    },
  );
});

// ─────────────────────────────────────────────────────────────── 列举过滤（进不进名册）

test('列举过滤：同目录只列 model.glb；无主模型的目录按附件前缀排除；被 ignore 的目录不列', () => {
  const rootDir = makeTempRoot();
  const cfg = { id: 'r', name: 'R', path: rootDir, ignore: ['_app'] };
  const { entries } = listBundleEntries(cfg, { plugins: makeFakePlugins() });
  const rels = entries.map((e) => e.rel).sort();
  assert.deepEqual(rels, ['characters/hero/model.glb', 'props/crate.glb'],
    `名册应只含主模型与被允许的模型，实际 ${JSON.stringify(rels)}`);
  assert.equal(entries.every((e) => e.container === 'gltf'), true, '容器标记应是 gltf');
  assert.equal(entries.every((e) => e.kind === 'gltf'), true, 'kind 取插件声明的 produces.kind');
});

test('ignore 只影响列举：被忽略目录里的文件仍可被解析（/api/file 走 resolveSafe，不看 ignore）', () => {
  const rootDir = makeTempRoot();
  // 关键判据：读取路径（resolveSafe）与列举路径（ignore 匹配器）是两条独立实现，
  //   ignore 误伤读取会让"契约/贴图读不到 ⇒ 模型打不开"，这是本功能最容易踩的坑。
  const abs = resolveSafe(rootDir, '_app/ui.glb');
  assert.ok(abs && fs.existsSync(abs), `_app 被 ignore 了，但读取必须仍能解析：${abs}`);
  // 越界防护仍生效（ignore 不得放宽 ../）
  assert.equal(resolveSafe(rootDir, '../outside.glb'), null, '../ 仍必须被拒绝');
});

// ─────────────────────────────────────────────────────────────── 命名（nameFromParentDir）

test('命名：声明 nameFromParentDir 时条目名取父目录名（同目录同名 model.glb 也能区分）', () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gltf-name-'));
  for (const character of ['alice', 'anby-demara', 'aria-robot']) {
    const dir = path.join(rootDir, 'models', character);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'model.glb'), makeGlb());
    fs.writeFileSync(path.join(dir, 'animations.glb'), makeGlb());
  }
  const { entries } = listBundleEntries({ id: 'z', name: 'Z', path: rootDir }, { plugins: makeFakePlugins() });
  assert.equal(entries.length, 3, '三个角色目录应各出一个条目');
  assert.deepEqual(entries.map((e) => e.name).sort(), ['alice', 'anby-demara', 'aria-robot'],
    '条目名必须是父目录名，而不是三个 ' + "'model.glb'");
  // id / rel 仍由 rel 派生：改名不得动选中态与缓存键
  assert.equal(new Set(entries.map((e) => e.id)).size, 3, 'id 必须各不相同');
  assert.deepEqual(entries.map((e) => e.rel).sort(),
    ['models/alice/model.glb', 'models/anby-demara/model.glb', 'models/aria-robot/model.glb']);
  assert.equal(entries.every((e) => e.entry && e.entry.name === e.name), true,
    'entry.name（源文件展示名）要跟着改，否则变体行还是 model.glb');
});

test('命名：未声明 nameFromParentDir 的根行为不变（名字仍是文件名）', () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gltf-name-off-'));
  const dir = path.join(rootDir, 'models', 'alice');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'model.glb'), makeGlb());
  const plugins = makeFakePlugins();
  const meta = plugins.readPlugins()[0];
  // 去掉命名声明（保留过滤声明）：用来钉住"这条能力是声明式的、没声明就不发生"
  plugins.readPlugins = () => [{ ...meta, listFilter: { ...meta.listFilter, nameFromParentDir: false } }];
  const { entries } = listBundleEntries({ id: 'z', name: 'Z', path: rootDir }, { plugins });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].name, 'model.glb', '没声明就必须保持文件名');
});
