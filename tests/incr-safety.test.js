'use strict';
/*
 * 增量同步「删除安全性」离线夹具测试（无网络、无真实 vault）
 *   node tests/incr-safety.test.js
 *
 * 覆盖：过滤规则变化、换 localPath、换分支、换子目录、远端真实删除、用户跳过、
 *       超大文件、.obsidian 开关、v1 旧账迁移、重复执行幂等、rename 不可用回退。
 * 结果口径固定为三类：moved（移入回收目录）/ dropped（只摘账 + 记录原因）/ absent（本地本就没有）。
 */

const Module = require('module');
const fs = require('fs');
const os = require('os');
const path = require('path');

// ---------------- obsidian 桩 ----------------
const NoticeLog = [];
const obsidianStub = {
  Plugin: class Plugin {
    constructor(app, manifest) { this.app = app; this.manifest = manifest || {}; }
    registerDomEvent() {}
    registerInterval() {}
    addStatusBarItem() { return null; }
    addRibbonIcon() {}
    addCommand() {}
    addSettingTab() {}
    async loadData() { return null; }
    async saveData() {}
  },
  Notice: class Notice {
    constructor(msg) { NoticeLog.push(String(msg)); }
    setMessage() {}
    hide() {}
  },
  Setting: class Setting {
    setName() { return this; }
    setDesc() { return this; }
    setHeading() { return this; }
    addText() { return this; }
    addDropdown() { return this; }
    addToggle() { return this; }
    addButton() { return this; }
  },
  PluginSettingTab: class PluginSettingTab {
    constructor(app, plugin) { this.app = app; this.plugin = plugin; this.containerEl = { empty() {} }; }
  },
  Modal: class Modal {
    constructor(app) { this.app = app; this.contentEl = { empty() {}, createDiv() { return { createDiv() {}, createEl() { return { addEventListener() {} }; } }; }, createEl() { return { addEventListener() {} }; } }; }
    open() {}
    close() {}
  },
  AbstractInputSuggest: class AbstractInputSuggest {},
  requestUrl: async () => { throw new Error('network disabled'); },
  normalizePath: (p) => String(p).replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/^\.\//, '').replace(/^\/+|\/+$/g, ''),
  Platform: { isMobile: false, isDesktop: true },
};

const origLoad = Module._load;
Module._load = function (request) {
  if (request === 'obsidian') return obsidianStub;
  return origLoad.apply(this, arguments);
};
const GitPullPlugin = require('../src/main.js');
Module._load = origLoad;

const np = obsidianStub.normalizePath;

// ---------------- 临时目录 + 适配器 ----------------
function makeAdapter(root, opts = {}) {
  const abs = (p) => path.join(root, p);
  return {
    async exists(p) { try { await fs.promises.access(abs(p)); return true; } catch (e) { return false; } },
    async read(p) { return fs.promises.readFile(abs(p), 'utf8'); },
    async write(p, v) { await fs.promises.mkdir(path.dirname(abs(p)), { recursive: true }); await fs.promises.writeFile(abs(p), v); },
    async readBinary(p) { return new Uint8Array(await fs.promises.readFile(abs(p))); },
    async writeBinary(p, b) { await fs.promises.mkdir(path.dirname(abs(p)), { recursive: true }); await fs.promises.writeFile(abs(p), Buffer.from(b)); },
    async remove(p) { await fs.promises.unlink(abs(p)); },
    async mkdir(p) { await fs.promises.mkdir(abs(p), { recursive: true }); },
    async rename(a, b) {
      if (opts.renameBroken) throw new Error('rename unsupported');
      await fs.promises.mkdir(path.dirname(abs(b)), { recursive: true });
      await fs.promises.rename(abs(a), abs(b));
    },
  };
}

function newCase(opts = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xgp-'));
  const plugin = new GitPullPlugin({ vault: { adapter: makeAdapter(root, opts) }, workspace: {} }, { id: 'xu-git-pull', version: '0.0.0' });
  plugin.settings = GitPullPlugin.normalizeSettings(null);
  plugin.settings.language = 'zh';
  plugin._cancelAll = false;
  plugin.confirmDeletions = async () => opts.confirm !== false;
  return { root, plugin, adapter: plugin.app.vault.adapter };
}

function cfg(plugin, over = {}) {
  return Object.assign({
    platform: 'gitcode', owner: 'u', repo: 'r', ref: 'main',
    remotePath: '', localPath: 'notes/remote',
    includeObsidian: false, matchers: [],
  }, over);
}

const keyOf = (c, p) => (c.remotePath ? p.slice(c.remotePath.replace(/\/+$/, '').length + 1) : p);
const localOf = (c, p) => np((c.localPath ? c.localPath + '/' : '') + keyOf(c, p));

async function seed(plugin, adapter, c, files) {
  const manifest = { version: 2, ref: c.ref, target: plugin.targetFingerprint(c), files: {}, ignored: {} };
  for (const [rp, spec] of Object.entries(files)) {
    manifest.files[rp] = spec.sha || ('sha:' + rp);
    if (spec.ignored) manifest.ignored[rp] = { reason: spec.ignored, at: Date.now() };
    if (spec.content !== undefined) await adapter.write(localOf(c, rp), spec.content);
  }
  await adapter.write(plugin.manifestKey(c), JSON.stringify(manifest));
  return manifest;
}

// ---------------- 断言框架 ----------------
let pass = 0; let fail = 0; const failures = [];
function ok(name, cond, detail) {
  if (cond) { pass++; console.log('  PASS ' + name); }
  else { fail++; failures.push(name + (detail ? ' — ' + detail : '')); console.log('  FAIL ' + name + (detail ? ' — ' + detail : '')); }
}
function eq(name, actual, expected) {
  ok(name, JSON.stringify(actual) === JSON.stringify(expected), '期望 ' + JSON.stringify(expected) + '，实际 ' + JSON.stringify(actual));
}

async function main() {
  // ---------- T1 过滤规则变窄：新增排除 glob ----------
  console.log('\n[T1] 过滤规则从「全收」变「排除 b.md」');
  {
    const { plugin, adapter } = newCase();
    const c0 = cfg(plugin);
    await seed(plugin, adapter, c0, { 'a.md': { content: 'A' }, 'b.md': { content: 'B' } });
    const c1 = cfg(plugin, { matchers: [GitPullPlugin.compileGlob('b.md')] });
    const rec = await plugin.reconcileRemote(c1, c1.ref, ['a.md']);
    eq('b.md 归入 dropped(excluded)', rec.plan.dropped, [{ path: 'b.md', reason: 'excluded' }]);
    eq('没有任何文件被移走', rec.moved.length, 0);
    ok('本地 b.md 仍在（回归断言）', await adapter.exists(localOf(c1, 'b.md')));
    eq('底账 files 已摘除 b.md', Object.keys(rec.manifest.files), ['a.md']);
    eq('底账 ignored 记为 excluded', rec.manifest.ignored['b.md'].reason, 'excluded');
  }

  // ---------- T2 远端真实删除 + 移入回收目录 ----------
  console.log('\n[T2] 远端真实删除（无规则可解释）');
  {
    const { plugin, adapter } = newCase();
    const c = cfg(plugin);
    await seed(plugin, adapter, c, { 'a.md': { content: 'A' }, 'c.md': { content: 'C-content' } });
    const rec = await plugin.reconcileRemote(c, c.ref, ['a.md']);
    eq('c.md 进入待删清单', rec.plan.delete, ['c.md']);
    eq('移走 1 个', rec.moved.map((m) => m.path), ['c.md']);
    ok('本地 c.md 已不在原位置', !(await adapter.exists(localOf(c, 'c.md'))));
    ok('回收目录存在同名文件', await adapter.exists(rec.moved[0].trash));
    eq('回收内容与原文一致', await adapter.read(rec.moved[0].trash), 'C-content');
    ok('写了可核对的删除清单', !!rec.listKey && (await adapter.exists(rec.listKey)));
    ok('清单里标注了回收位置', (await adapter.read(rec.listKey)).includes('已移入回收目录'));
    eq('底账已摘除 c.md', Object.keys(rec.manifest.files), ['a.md']);
  }

  // ---------- T3 用户跳过 ----------
  console.log('\n[T3] 用户在弹窗选择「本轮跳过」');
  {
    const { plugin, adapter } = newCase({ confirm: false });
    const c = cfg(plugin);
    await seed(plugin, adapter, c, { 'a.md': { content: 'A' }, 'c.md': { content: 'C' } });
    const rec = await plugin.reconcileRemote(c, c.ref, ['a.md']);
    eq('跳过计数 1', rec.userSkipped, 1);
    eq('移走 0 个', rec.moved.length, 0);
    ok('本地 c.md 保留', await adapter.exists(localOf(c, 'c.md')));
    eq('底账记为 user-skipped', rec.manifest.ignored['c.md'].reason, 'user-skipped');
  }

  // ---------- T4 换 localPath ----------
  console.log('\n[T4] 换本地目录（旧账保留、不得删除）');
  {
    const { plugin, adapter } = newCase();
    const c0 = cfg(plugin, { localPath: 'notes/remote' });
    const oldKey0 = plugin.manifestKey(c0);
    await seed(plugin, adapter, c0, { 'a.md': { content: 'A' }, 'c.md': { content: 'C' } });
    const c1 = cfg(plugin, { localPath: 'notes/other' });
    ok('换 localPath 后底账键不同', plugin.manifestKey(c1) !== oldKey0);
    const rec = await plugin.reconcileRemote(c1, c1.ref, []);
    eq('新目标下无删除计划', rec.plan.delete.length, 0);
    eq('新目标下无移走', rec.moved.length, 0);
    ok('旧底账文件保留可回滚', await adapter.exists(oldKey0));
    ok('旧目录文件未被触碰', await adapter.exists(localOf(c0, 'c.md')));
  }

  // ---------- T5 换分支 ----------
  console.log('\n[T5] 换分支（不得删除）');
  {
    const { plugin, adapter } = newCase();
    const c0 = cfg(plugin, { ref: 'main' });
    const k0 = plugin.manifestKey(c0);
    await seed(plugin, adapter, c0, { 'c.md': { content: 'C' } });
    const c1 = cfg(plugin, { ref: 'dev' });
    ok('换分支后底账键不同', plugin.manifestKey(c1) !== k0);
    const rec = await plugin.reconcileRemote(c1, c1.ref, []);
    eq('无删除计划', rec.plan.delete.length, 0);
    ok('本地文件仍在', await adapter.exists(localOf(c1, 'c.md')));
    ok('旧底账保留', await adapter.exists(k0));
  }

  // ---------- T6 换子目录（路径规则变化） ----------
  console.log('\n[T6] 换远程子目录（不得删除）');
  {
    const { plugin, adapter } = newCase();
    const c0 = cfg(plugin, { remotePath: 'docs', localPath: 'notes/docs' });
    const k0 = plugin.manifestKey(c0);
    await seed(plugin, adapter, c0, { 'docs/c.md': { content: 'C' } });
    const c1 = cfg(plugin, { remotePath: 'wiki', localPath: 'notes/docs' });
    ok('换子目录后底账键不同', plugin.manifestKey(c1) !== k0);
    const rec = await plugin.reconcileRemote(c1, c1.ref, []);
    eq('无删除计划', rec.plan.delete.length, 0);
    ok('本地 docs/c.md 仍在', await adapter.exists('notes/docs/c.md'));
    ok('旧底账保留', await adapter.exists(k0));
  }

  // ---------- T7 超大文件（从未落盘） ----------
  console.log('\n[T7] 超大文件跳过登记');
  {
    const { plugin, adapter } = newCase();
    const c = cfg(plugin);
    await seed(plugin, adapter, c, { 'a.md': { content: 'A' }, 'huge.bin': { ignored: 'big' } });
    const rec = await plugin.reconcileRemote(c, c.ref, ['a.md']);
    eq('huge.bin 归入 dropped(big)', rec.plan.dropped, [{ path: 'huge.bin', reason: 'big' }]);
    eq('无移走', rec.moved.length, 0);
    ok('本地从未有 huge.bin，也不会报错', !(await adapter.exists(localOf(c, 'huge.bin'))));
    eq('ignored 保持 big', rec.manifest.ignored['huge.bin'].reason, 'big');
  }

  // ---------- T8 .obsidian 开关关闭 ----------
  console.log('\n[T8] includeObsidian=false');
  {
    const { plugin, adapter } = newCase();
    const c = cfg(plugin, { includeObsidian: false });
    await seed(plugin, adapter, c, { 'a.md': { content: 'A' }, '.obsidian/app.json': { content: '{}' } });
    const rec = await plugin.reconcileRemote(c, c.ref, ['a.md']);
    eq('.obsidian/app.json 归入 dropped(obsidian-off)', rec.plan.dropped, [{ path: '.obsidian/app.json', reason: 'obsidian-off' }]);
    ok('本地 .obsidian/app.json 保留', await adapter.exists(localOf(c, '.obsidian/app.json')));
  }

  // ---------- T9 v1 旧账迁移 ----------
  console.log('\n[T9] v1 旧账迁移：借用 sha，但本轮禁止删除');
  {
    const { plugin, adapter } = newCase();
    const c = cfg(plugin, { localPath: '' });
    const legacyKey = plugin.legacyManifestKey(c);
    await adapter.write(legacyKey, JSON.stringify({ ref: 'main', files: { 'a.md': 'sha:a', 'old.md': 'sha:old' } }));
    await adapter.write('old.md', 'OLD');
    const rec = await plugin.reconcileRemote(c, c.ref, ['a.md']);
    eq('标记旧账未核实', rec.blockReason, 'legacy-unverified');
    eq('无移走', rec.moved.length, 0);
    ok('本地 old.md 保留', await adapter.exists('old.md'));
    eq('从底账摘除并记录原因', rec.manifest.ignored['old.md'].reason, 'legacy-unverified');
    ok('v1 旧账文件原样保留', await adapter.exists(legacyKey));
  }

  // ---------- T10 重复执行幂等 ----------
  console.log('\n[T10] 同一状态重复对账（幂等，不产生二次移动）');
  {
    const { plugin, adapter } = newCase();
    const c = cfg(plugin);
    await seed(plugin, adapter, c, { 'a.md': { content: 'A' }, 'c.md': { content: 'C' } });
    const r1 = await plugin.reconcileRemote(c, c.ref, ['a.md']);
    const r2 = await plugin.reconcileRemote(c, c.ref, ['a.md']);
    eq('第一次移走 1 个', r1.moved.length, 1);
    eq('第二次移走 0 个', r2.moved.length, 0);
    eq('第二次无删除计划', r2.plan.delete.length + r2.plan.dropped.length, 0);
  }

  // ---------- T11 rename 不可用 → 读回退 ----------
  console.log('\n[T11] adapter.rename 抛错时回退「读→写→删源」');
  {
    const { plugin, adapter } = newCase({ renameBroken: true });
    const c = cfg(plugin);
    await seed(plugin, adapter, c, { 'a.md': { content: 'A' }, 'c.md': { content: 'C-rename-fallback' } });
    const rec = await plugin.reconcileRemote(c, c.ref, ['a.md']);
    eq('仍然移走 1 个', rec.moved.length, 1);
    eq('回收内容正确', await adapter.read(rec.moved[0].trash), 'C-rename-fallback');
    ok('原文件已移除', !(await adapter.exists(localOf(c, 'c.md'))));
  }

  // ---------- T12 三类结果总表 ----------
  console.log('\n[T12] 三态汇总校验（moved / dropped / absent）');
  {
    const { plugin, adapter } = newCase();
    const c = cfg(plugin, { matchers: [GitPullPlugin.compileGlob('skip/**')] });
    await seed(plugin, adapter, c, {
      'keep.md': { content: 'K' },
      'skip/x.md': { content: 'X' },
      'gone.md': { content: 'G' },
      'ghost.md': {},
    });
    const rec = await plugin.reconcileRemote(c, c.ref, ['keep.md']);
    eq('moved = gone.md', rec.moved.map((m) => m.path), ['gone.md']);
    eq('dropped = skip/x.md(excluded)', rec.plan.dropped, [{ path: 'skip/x.md', reason: 'excluded' }]);
    eq('absent = ghost.md（本地本就没有）', rec.absent, ['ghost.md']);
    ok('keep.md 未被触碰', await adapter.exists(localOf(c, 'keep.md')));
    ok('skip/x.md 保留', await adapter.exists(localOf(c, 'skip/x.md')));
    ok('gone.md 已移走', !(await adapter.exists(localOf(c, 'gone.md'))));
  }

  // ---------- T13 卸载/取消时中止删除 ----------
  console.log('\n[T13] _cancelAll 置位后不移动任何文件');
  {
    const { plugin, adapter } = newCase();
    const c = cfg(plugin);
    await seed(plugin, adapter, c, { 'a.md': { content: 'A' }, 'c.md': { content: 'C' } });
    plugin._cancelAll = true;
    const rec = await plugin.reconcileRemote(c, c.ref, ['a.md']);
    eq('未移走', rec.moved.length, 0);
    eq('归入 aborted', rec.aborted, ['c.md']);
    ok('本地 c.md 保留', await adapter.exists(localOf(c, 'c.md')));
    eq('底账条目保留待重试', Object.keys(rec.manifest.files).sort(), ['a.md', 'c.md']);
  }

  console.log('\n[T14] sanitizeRelPath：反斜杠/.. /绝对路径/盘符/编码/控制字符');
  {
    const S = GitPullPlugin.sanitizeRelPath;
    eq('反斜杠归一为 /', S('notes\\sub\\a.md'), 'notes/sub/a.md');
    eq('多余 ./ 折叠', S('./a/./b.md'), 'a/b.md');
    eq('拒绝 .. 片段', S('a/../b.md'), null);
    eq('拒绝纯 ..', S('..'), null);
    eq('拒绝绝对路径', S('/etc/passwd'), null);
    eq('拒绝盘符', S('C:/Windows/x'), null);
    eq('拒绝百分号编码', S('a/%2e%2e/b.md'), null);
    eq('拒绝控制字符', S('a/\u0000b.md'), null);
    eq('拒绝双斜杠', S('a//b.md'), null);
    eq('空串默认非法', S(''), null);
    eq('allowEmpty 空串合法', S('', { allowEmpty: true }), '');
  }

  console.log('\n[T15] .obsidian 保护：默认全保护，显式允许后仍保护两个设备文件（大小写不敏感）');
  {
    const P = GitPullPlugin.isProtectedPath;
    ok('默认保护插件 main.js', P('.obsidian/plugins/x/main.js', false));
    ok('默认保护 app.json', P('.obsidian/app.json', false));
    ok('大小写绕过失败', P('.OBSIDIAN/App.JSON', false));
    ok('显式允许后普通配置放行', !P('.obsidian/app.json', true));
    ok('显式允许后 community-plugins 仍保护', P('.obsidian/community-plugins.json', true));
    ok('显式允许后 workspace 仍保护（大小写）', P('.obsidian/Workspace.json', true));
    ok('任意层级 community-plugins 恒保护', P('notes/community-plugins.json', true));
  }

  console.log('\n[T16] 增量路径过滤：反斜杠/.. /编码/绝对路径全部出局');
  {
    const { plugin, adapter } = newCase();
    const matchers = ['.git/**', '.trash/**', 'community-plugins.json', 'workspace.json', '.obsidian/**']
      .map(GitPullPlugin.compileGlob).filter(Boolean);
    const c = cfg(plugin, { matchers, includeObsidian: false });
    plugin.settings.ratePerMin.gitcode = 0;
    plugin.verifyRemote = async () => ({ refs: { heads: { main: 'x' } } });
    plugin.fetchTreeAll = async () => ({
      truncated: false,
      tree: [
        { type: 'blob', path: 'a.md', sha: 's1', size: 1 },
        { type: 'blob', path: '.obsidian\\app.json', sha: 's2', size: 1 },
        { type: 'blob', path: '.obsidian/plugins/xu-git-pull/main.js', sha: 's3', size: 1 },
        { type: 'blob', path: 'notes\\bs.md', sha: 's4', size: 1 },
        { type: 'blob', path: '%2e%2e/evil.md', sha: 's5', size: 1 },
        { type: 'blob', path: 'dir/../x.md', sha: 's6', size: 1 },
        { type: 'blob', path: 'C:/evil.md', sha: 's7', size: 1 },
        { type: 'blob', path: '/abs.md', sha: 's8', size: 1 },
      ],
    });
    plugin.apiGetJson = async () => ({ encoding: 'base64', content: Buffer.from('X').toString('base64') });
    await plugin.pullIncremental(c, { setMessage() {}, hide() {} });
    ok('安全文件已写入', await adapter.exists('notes/remote/a.md'));
    ok('反斜杠路径被归一后写入', await adapter.exists('notes/remote/notes/bs.md'));
    ok('.obsidian/app.json 未被写', !(await adapter.exists('notes/remote/.obsidian/app.json')));
    ok('插件 main.js 未被写', !(await adapter.exists('notes/remote/.obsidian/plugins/xu-git-pull/main.js')));
    ok('编码路径未落盘', !(await adapter.exists('notes/remote/evil.md')));
    ok('库外绝对路径未落盘', !(await adapter.exists('notes/remote/abs.md')));
    const mf = JSON.parse(await adapter.read(plugin.manifestKey(c)));
    eq('底账只记录安全路径', Object.keys(mf.files).sort(), ['a.md', 'notes/bs.md']);
  }

  console.log('\n[T17] 单文件写失败：记录后继续，下一轮只重试失败项');
  {
    const { plugin, adapter } = newCase();
    const c = cfg(plugin);
    const origWriteBinary = adapter.writeBinary.bind(adapter);
    let failBad = true;
    adapter.writeBinary = async (p, b) => {
      if (failBad && p.endsWith('bad.md')) throw new Error('disk full');
      return origWriteBinary(p, b);
    };
    plugin.verifyRemote = async () => ({ refs: { heads: { main: 'x' } } });
    plugin.fetchTreeAll = async () => ({
      truncated: false,
      tree: [
        { type: 'blob', path: 'good.md', sha: 'g1', size: 1 },
        { type: 'blob', path: 'bad.md', sha: 'b1', size: 1 },
      ],
    });
    plugin.apiGetJson = async () => ({ encoding: 'base64', content: Buffer.from('X').toString('base64') });
    await plugin.pullIncremental(c, { setMessage() {}, hide() {} });
    ok('成功文件已写入', await adapter.exists(localOf(c, 'good.md')));
    ok('失败文件未写入', !(await adapter.exists(localOf(c, 'bad.md'))));
    let mf = JSON.parse(await adapter.read(plugin.manifestKey(c)));
    eq('底账只登记成功文件', Object.keys(mf.files), ['good.md']);
    eq('失败项记为 write-failed', mf.ignored['bad.md'].reason, 'write-failed');
    failBad = false;
    await plugin.pullIncremental(c, { setMessage() {}, hide() {} });
    ok('下一轮补写失败文件', await adapter.exists(localOf(c, 'bad.md')));
    mf = JSON.parse(await adapter.read(plugin.manifestKey(c)));
    eq('补写成功后登记进底账', Object.keys(mf.files).sort(), ['bad.md', 'good.md']);
  }

  console.log('\n[T18] deleted.md 表格行是合法 Markdown');
  {
    const { plugin, adapter } = newCase();
    const c = cfg(plugin);
    await seed(plugin, adapter, c, { 'a.md': { content: 'A' }, 'c.md': { content: 'C' } });
    const rec = await plugin.reconcileRemote(c, c.ref, ['a.md']);
    const text = await adapter.read(rec.listKey);
    ok('每行是 | 分隔的表格行', text.split('\n').filter((l) => l.includes('c.md')).every((l) => /^\|.*\|.*\|.*\|$/.test(l)));
    ok('不再出现逗号拼接的退化行', !/`c\.md`,/.test(text));
  }

  console.log('\n[T19] ratePerMin=0 真正全速（不被 || 40 吞掉）');
  {
    const { plugin } = newCase();
    plugin.settings.ratePerMin.gitcode = 0;
    eq('0 → 全速', plugin.effectiveRpm(), 0);
    plugin.settings.ratePerMin.gitcode = 25;
    eq('显式 25 生效', plugin.effectiveRpm(), 25);
    delete plugin.settings.ratePerMin.gitcode;
    eq('未配置回退平台默认', plugin.effectiveRpm(), 40);
  }

  console.log('\n==== 结果：' + pass + ' passed, ' + fail + ' failed ====');
  if (fail > 0) {
    console.log('失败项：');
    for (const f of failures) console.log(' - ' + f);
  }
  process.exit(fail > 0 ? 1 : 0);
}

main().catch((e) => { console.error('FATAL', e); process.exit(2); });
