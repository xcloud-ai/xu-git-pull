/* XU Git Pull v2 — 远程资料拉取：从 GitHub/GitCode/Gitee 整仓克隆或限速增量同步到 vault
 * v2 重写要点：设置页回归经典 display() API（下载模式下拉单选，根治声明式双开关三次翻车）；
 * 设置加载 normalizeSettings 逐字段类型校验（根治旧格式穿透）；下载链路沿用已验证设计。
 * v2.2：级联列表改统一「刷新列表」按钮（缓存无 TTL，远端新建条目需手动强刷）+
 * 本地目标目录 FolderSuggest 建议弹层（可选可手填，新目录下载时逐级创建）。 */
'use strict';

const obsidianApi = require('obsidian');
const { Plugin, Notice, Setting, PluginSettingTab, Modal, AbstractInputSuggest, requestUrl, normalizePath, Platform } = obsidianApi;

// isomorphic-git bundle（v1.44.2 + LightningFS）：源码形态静态 require（Node e2e 可 mock），
// 发版经 build.sh 内联进 main.js——移动端 Capacitor 对 require 相对路径不可靠，内联是唯一可靠形态
let isogit = null;
try { isogit = require('./isogit.bundle.js'); } catch (e) {
  console.warn('[xu-git-pull] isogit.bundle.js 加载失败（未打包环境属预期）:', (e && e.message) || e);
}

const PLUGIN_ID = 'xu-git-pull';
const REPO_URL = 'https://github.com/xcloud-ai/xu-git-pull';
const CLONE_TIMEOUT_MS = 300000; // 单个 git 请求超时（大仓慢网 upload-pack 可能要几分钟）
const API_TIMEOUT_MS = 60000; // API 请求超时：禁止 verify/tree/blob 无限挂起
const CLONE_FS_DB = 'xu-git-pull-fs';
const CLONE_DIR = '/repo';
// 设备本地状态文件：覆盖会让手机端插件「消失」/工作区错乱，恒排除且不可配置
const BUILTIN_EXCLUDES = ['community-plugins.json', 'workspace.json'];

const PLATFORMS = [
  { id: 'gitcode', name: 'GitCode', apiBase: 'https://api.gitcode.com/api/v5', gitBase: 'https://gitcode.com', rpm: 40, tokenDoc: 'https://gitcode.com/docs/zh/docs/auth/token.html', available: true },
  { id: 'github', name: 'GitHub', apiBase: 'https://api.github.com', gitBase: 'https://github.com', rpm: 60, tokenDoc: 'https://github.com/settings/personal-access-tokens/new', available: true },
  { id: 'gitee', name: 'Gitee', apiBase: 'https://gitee.com/api/v5', gitBase: 'https://gitee.com', rpm: 50, tokenDoc: 'https://gitee.com/profile/personal_access_tokens', available: true },
];

// ================================================================
//  设置：默认值 + 逐字段类型校验（v2 根治：任何旧格式/污染数据在加载时归位）
// ================================================================
const DEFAULT_SETTINGS = {
  language: 'zh',
  platform: 'gitcode',
  tokens: { github: '', gitcode: '', gitee: '' },
  profiles: {
    github: { repo: '', ref: '', remotePath: '', localPath: '' },
    gitcode: { repo: '', ref: '', remotePath: '', localPath: '' },
    gitee: { repo: '', ref: '', remotePath: '', localPath: '' },
  },
  downloadMode: { desktop: 'clone', mobile: 'clone' },
  ratePerMin: { github: 60, gitcode: 40, gitee: 50 },
  // 显式允许覆盖 .obsidian：默认关闭；关闭时整个 .obsidian/** 受保护
  allowObsidianOverwrite: false,
  keepAwake: true,
  exclude: '',
};

/** 逐字段校验归位：类型不符（旧格式字符串/数字、缺失、污染）一律用默认值，不深合并不保留坏数据 */
function normalizeSettings(raw) {
  const d = DEFAULT_SETTINGS;
  const out = {};
  out.language = raw && raw.language === 'en' ? 'en' : 'zh';
  out.platform = PLATFORMS.some((p) => p.id === (raw && raw.platform)) ? raw.platform : d.platform;
  out.tokens = { github: '', gitcode: '', gitee: '' };
  if (raw && raw.tokens && typeof raw.tokens === 'object') {
    for (const k of Object.keys(out.tokens)) if (typeof raw.tokens[k] === 'string') out.tokens[k] = raw.tokens[k].trim();
  }
  out.profiles = {};
  for (const pf of Object.keys(d.profiles)) {
    const src = raw && raw.profiles && typeof raw.profiles === 'object' ? raw.profiles[pf] : null;
    out.profiles[pf] = {};
    for (const k of ['repo', 'ref', 'remotePath', 'localPath']) {
      out.profiles[pf][k] = src && typeof src === 'object' && typeof src[k] === 'string' ? src[k] : '';
    }
  }
  out.downloadMode = { desktop: 'clone', mobile: 'clone' };
  if (raw && raw.downloadMode && typeof raw.downloadMode === 'object') {
    for (const k of ['desktop', 'mobile']) if (raw.downloadMode[k] === 'incremental') out.downloadMode[k] = 'incremental';
  } else if (raw && typeof raw.downloadMode === 'string') {
    // 旧版单字符串格式一次性归位（两端同值）
    const mode = raw.downloadMode === 'incremental' ? 'incremental' : 'clone';
    out.downloadMode = { desktop: mode, mobile: mode };
  }
  out.ratePerMin = { github: d.ratePerMin.github, gitcode: d.ratePerMin.gitcode, gitee: d.ratePerMin.gitee };
  if (raw && raw.ratePerMin && typeof raw.ratePerMin === 'object') {
    for (const k of Object.keys(out.ratePerMin)) {
      const v = Number(raw.ratePerMin[k]);
      if (Number.isFinite(v) && v >= 0) out.ratePerMin[k] = Math.floor(v);
    }
  } else if (raw && typeof raw.ratePerMin === 'number' && Number.isFinite(raw.ratePerMin) && raw.ratePerMin >= 0) {
    const v = Math.floor(raw.ratePerMin);
    out.ratePerMin = { github: v, gitcode: v, gitee: v };
  }
  // 旧版 includeObsidian 不再读取：安全默认（保护 .obsidian），需要覆盖必须显式开启新开关
  out.allowObsidianOverwrite = raw && typeof raw.allowObsidianOverwrite === 'boolean' ? raw.allowObsidianOverwrite : false;
  out.keepAwake = raw && typeof raw.keepAwake === 'boolean' ? raw.keepAwake : d.keepAwake;
  out.exclude = raw && typeof raw.exclude === 'string' ? raw.exclude : '';
  return out;
}

// ================================================================
//  工具函数
// ================================================================
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b64ToBytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

function trimSlashes(s) {
  return String(s || '').replace(/^\/+/, '').replace(/\/+$/, '');
}

function makeAbortError(message) {
  const e = new Error(message || 'aborted');
  e.code = 'aborted';
  return e;
}

/**
 * 远端路径 → 可信的 POSIX 相对路径。所有过滤/归因/写盘必须先过这里，杜绝
 * 反斜杠、`..`、绝对路径、盘符、百分号编码、控制字符造成的绕过。
 * 返回 null 表示不安全；allowEmpty 时空串合法（用于 remotePath/localPath）。
 */
function sanitizeRelPath(input, opts) {
  const allowEmpty = !!(opts && opts.allowEmpty);
  if (input == null) return allowEmpty ? '' : null;
  let p = String(input);
  if (/[\u0000-\u001f\u007f]/.test(p)) return null;
  if (/%[0-9a-fA-F]{2}/.test(p)) return null;
  p = p.replace(/\\/g, '/');
  if (/^[A-Za-z]:/.test(p)) return null;
  if (p.startsWith('/') || p.includes('//')) return null;
  const out = [];
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') return null;
    out.push(seg);
  }
  const joined = out.join('/');
  if (!joined) return allowEmpty ? '' : null;
  return joined;
}

/**
 * .obsidian 保护（大小写不敏感）：
 * - community-plugins.json / workspace.json 恒保护（任意层级 basename）；
 * - 未显式允许时整个 .obsidian/** 保护；
 * - 显式允许后仍恒保护上述两个设备本地状态文件。
 */
function isProtectedPath(key, includeObsidian) {
  const lower = String(key || '').toLowerCase();
  const base = lower.split('/').pop();
  if (base === 'community-plugins.json' || base === 'workspace.json') return true;
  if (lower === '.obsidian' || lower.startsWith('.obsidian/')) {
    if (!includeObsidian) return true;
    if (lower === '.obsidian/community-plugins.json' || lower === '.obsidian/workspace.json') return true;
  }
  return false;
}

/** glob 行编译为正则；匹配 / 分隔的相对路径。
 * 语义对齐 gitignore：无斜杠模式按 basename 全层级匹配（*.md 命中 a/b/c.md）；
 * 以 / 结尾的目录规则匹配该目录及其全部后代（tmp/ 命中 tmp、tmp/x.log、tmp/a/b.md） */
function compileGlob(pattern) {
  const raw = String(pattern || '').trim();
  const dirAll = /\/$/.test(raw);
  const p = trimSlashes(raw);
  if (!p) return null;
  let re = '';
  const parts = p.split('**');
  for (let i = 0; i < parts.length; i++) {
    if (i > 0) re += '.*';
    re += parts[i]
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '[^/]*')
      .replace(/\?/g, '[^/]');
  }
  return new RegExp('^(.*/)?' + re + (dirAll ? '(/.*)?' : '') + '$');
}

function matchAny(pathRel, matchers) {
  for (const m of matchers) if (m && m.test(pathRel)) return true;
  return false;
}

/** 32 位 FNV-1a：给底账文件名加短指纹，防止 slug 截断后不同目标落到同一文件 */
function shortHash(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/** 路径片段 → 安全文件名片段（保留可读性，非法字符归一为 -） */
function slugify(s) {
  const v = String(s == null ? '' : s).replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return v || 'root';
}

/** 回收目录/清单用的时间戳（本地时间，秒级） */
function formatStamp(d) {
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate())
    + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}

// ================================================================
//  i18n（zh 主语言）
// ================================================================
const I18N = {
  zh: {
    setting_title: 'XU Git Pull（远程资料拉取）',
    plugin_desc: '从 GitHub/GitCode/Gitee 整仓克隆或限速增量同步仓库文件到笔记库',
    cmd_pull: '拉取远程仓库文件',
    ribbon_pull: '拉取远程仓库文件',
    set_language: '界面语言', set_language_desc: '切换设置页与通知语言',
    set_platform: '平台', set_platform_desc: '选择远程仓库托管平台',
    set_token: '访问令牌（Token）', set_token_desc: '私有库必填；公开库可不填。仅存本机，不上传',
    set_token_doc: '创建 Token', set_token_copied: '令牌创建页链接已复制，请在浏览器打开',
    cascade_retry: '⚠ 加载失败，点击重试',
    set_repo: '仓库', set_repo_desc: '格式 owner/repo，支持嵌套命名空间',
    set_repo_placeholder: 'owner/repo',
    set_ref: '分支', set_ref_desc: '留空 = 跟随默认分支最新',
    set_ref_default: '默认分支（最新）',
    set_remote_path: '仓库子目录', set_remote_path_desc: '只拉取该子目录；「/」表示整个仓库',
    set_remote_root: '/（整个仓库）',
    set_local_path: '本地目标目录', set_local_path_desc: '下载到库中的位置，留空表示库根目录；点击输入框可从建议中选择',
    suggest_root: '（库根目录）',
    set_mode: '下载模式', set_mode_desc: '全量覆盖=速度最快；限速增量=只下变更、内存占用极小、断点续传',
    set_mode_clone: '全量覆盖（整仓克隆，桌面推荐）',
    set_mode_incr: '限速增量（逐文件下载，手机/大仓推荐）',
    set_rpm: '每分钟请求数', set_rpm_desc: '限速增量的下载节奏；0 = 全速（易触发平台限流）',
    set_obsidian: '显式允许覆盖 .obsidian 配置目录', set_obsidian_desc: '默认关闭：保护 plugins/**（main.js/manifest.json/data.json/styles.css）、app.json、appearance.json、hotkeys.json、community-plugins.json、workspace.json 等本机配置。开启后会覆盖本机插件与外观设置，请先确认仓库里的 .obsidian 可信；community-plugins.json 与 workspace.json 仍恒受保护',
    set_exclude: '额外排除规则（每行一个 glob）', set_exclude_desc: '已内置排除 .git/、.trash/、community-plugins.json、workspace.json；** 跨级、* 单级、tmp/ 匹配整个目录',
    set_pull: '立即拉取', set_pull_desc: '按当前配置从远程同步到本地',
    set_stop: '停止下载', set_stop_desc: '中断插件正在进行的下载（克隆/增量全程生效，点击即停）',
    notice_stop_idle: '当前没有进行中的下载',
    set_keep_awake: '下载时保持屏幕常亮', set_keep_awake_desc: '防自动锁屏中断下载；手动锁屏仍会暂停，解锁后重新拉取可断点续传',
    notice_wakelock_unsupported: '当前设备不支持保持屏幕常亮，下载期间请保持屏幕亮起',
    set_docs: '使用文档',
    pull_btn: '立即拉取',
    loading: '加载中…', refresh: '刷新',
    notice_pull_busy: '拉取进行中，请等待本次完成',
    notice_isogit_missing: '克隆组件缺失，请重新安装插件',
    notice_no_repo: '请先在设置中填写仓库（owner/repo）',
    notice_repo_invalid: '仓库格式不正确，应为 owner/repo',
    notice_platform_unsupported: '平台不可用：{name}',
    notice_unauthorized: 'Token 无效或权限不足（401），请检查设置中的令牌',
    notice_repo_not_found: '仓库不存在或无权访问（404），请检查仓库名与 Token 权限',
    notice_rate_limited: 'API 限流中，请稍后重试',
    notice_ref_not_found: '分支不存在：{ref}',
    notice_path_invalid: '路径不安全：不允许绝对路径、盘符、..、反斜杠或百分号编码',
    notice_aborted_simple: '已取消',
    notice_token_doc_copy: 'Token 创建页链接已复制',
    clone_checking: '正在验证远程仓库…',
    clone_verified: '验证通过：{repo}（{ref}），开始整仓克隆…',
    clone_progress: '克隆中… {s}s',
    write_progress: '写入 {i}/{n}',
    clone_ok: '拉取完成：写入 {n} 个文件（跳过未变 {s} 个·过滤 {m} 个）· 验证 {v}s + 下载 {c}s + 写盘 {w}s',
    clone_fail: '克隆失败：{reason}',
    clone_fail_mobile_hint: '手机端内存不足可能导致克隆失败，建议切换到「限速增量」模式',
    err_download_timeout: '下载超时：网络无响应',
    incremental_hint: '限速增量同步：{rpm} 个/分钟，只下载有变更的文件',
    incremental_hint_full: '限速增量同步：不限速（全速），只下载有变更的文件',
    status_wait_release: '等待连接释放…',
    incr_write_failed: '增量同步：{n} 个文件写入失败，已记录，下次将重试',
    write_failed_files: '{n} 个文件写入失败，已记录，下次将重试',
    incr_tree: '正在获取远程文件清单…',
    incr_start: '增量下载 {n}/{total}（{skip} 个无变更跳过）',
    incr_wait: '触发限流，等待 {s}s 后重试…',
    incr_none: '增量同步：无变更（{total} 个文件均为最新）',
    incr_done: '增量同步完成：更新 {n} 个、清理远程已删除 {d} 个（{m} 个无变更跳过），耗时 {s}s',
    incr_truncated: '远程文件清单不完整（超过 2 万条），已中止以防误删，请缩小子目录范围',
    incr_skipped: '已跳过 {n} 个超大文件（>20MB）：{list}',
    incr_deleted: '增量同步：远程已删除 {n} 个文件，已移入回收目录（清单：{list}）',
    incr_ignored: '增量同步：{n} 个文件因排除规则/目标范围变化被忽略，本地文件已保留',
    incr_del_failed: '增量同步：{n} 个文件移入回收目录失败，已原样保留待下次重试',
    incr_del_skipped: '增量同步：{n} 个远程已删除文件按你的选择跳过清理',
    del_title: '远程已删除文件，确认清理？',
    del_desc: '以下 {n} 个文件在远端清单中已不存在，且排除规则无法解释其消失。文件不会被永久删除，将移入 .xu-git-pull/trash/{stamp}/，可随时复制回来。',
    del_skip: '本轮跳过',
    del_confirm: '移入回收目录',
    del_more: '…以及另外 {n} 个',
    ref_default: '默认分支',
    statusbar_cancel_hint: '点击取消拉取',
  },
  en: {
    setting_title: 'XU Git Pull',
    plugin_desc: 'Clone or incrementally sync repository files from GitHub/GitCode/Gitee into your vault',
    cmd_pull: 'Pull remote repository files',
    ribbon_pull: 'Pull remote repository files',
    set_language: 'Language', set_language_desc: 'Switch settings page and notice language',
    set_platform: 'Platform', set_platform_desc: 'Choose the remote hosting platform',
    set_token: 'Access Token', set_token_desc: 'Required for private repos; optional for public ones. Stored locally only',
    set_token_doc: 'Create Token', set_token_copied: 'Token creation link copied, open it in your browser',
    cascade_retry: '⚠ Load failed, click to retry',
    set_repo: 'Repository', set_repo_desc: 'Format owner/repo, nested namespaces supported',
    set_repo_placeholder: 'owner/repo',
    set_ref: 'Branch', set_ref_desc: 'Empty = follow the default branch',
    set_ref_default: 'Default branch (latest)',
    set_remote_path: 'Repository subfolder', set_remote_path_desc: 'Only pull this subfolder; "/" means the whole repo',
    set_remote_root: '/ (whole repo)',
    set_local_path: 'Local target folder', set_local_path_desc: 'Where files land in the vault; empty = vault root; click the box to pick from suggestions',
    suggest_root: '(vault root)',
    set_mode: 'Download mode', set_mode_desc: 'Full clone = fastest; Rate-limited incremental = only changes, tiny memory, resumable',
    set_mode_clone: 'Full clone (desktop recommended)',
    set_mode_incr: 'Rate-limited incremental (mobile/large repos)',
    set_rpm: 'Requests per minute', set_rpm_desc: 'Pace of incremental downloads; 0 = full speed (may trigger rate limits)',
    set_obsidian: 'Explicitly allow overwriting .obsidian', set_obsidian_desc: 'Off by default: protects plugins/** (main.js/manifest.json/data.json/styles.css), app.json, appearance.json, hotkeys.json, community-plugins.json, workspace.json. Turning it on overwrites local plugin/appearance settings — only do so if the repo config is trusted; community-plugins.json and workspace.json stay protected either way',
    set_exclude: 'Extra exclude rules (one glob per line)', set_exclude_desc: '.git/, .trash/, community-plugins.json, workspace.json always excluded; ** spans levels, * single level, tmp/ matches a whole folder',
    set_pull: 'Pull now', set_pull_desc: 'Sync from remote with current settings',
    set_stop: 'Stop download', set_stop_desc: 'Abort any in-progress download (clone and incremental alike, stops immediately)',
    notice_stop_idle: 'No download in progress',
    set_keep_awake: 'Keep screen awake during download', set_keep_awake_desc: "Prevents auto-lock from interrupting downloads; a manual lock still pauses it — resume by pulling again (checkpointed)",
    notice_wakelock_unsupported: 'Screen wake lock is not supported on this device; keep the screen on during the download',
    set_docs: 'Documentation',
    pull_btn: 'Pull now',
    loading: 'Loading…', refresh: 'Refresh',
    notice_pull_busy: 'A pull is already in progress',
    notice_isogit_missing: 'Clone component missing, please reinstall the plugin',
    notice_no_repo: 'Please set a repository (owner/repo) in settings first',
    notice_repo_invalid: 'Invalid repository format, expected owner/repo',
    notice_platform_unsupported: 'Platform unavailable: {name}',
    notice_unauthorized: 'Token invalid or insufficient (401), check the token in settings',
    notice_repo_not_found: 'Repository not found or no access (404), check repo name and token scope',
    notice_rate_limited: 'Rate limited, please retry later',
    notice_ref_not_found: 'Branch not found: {ref}',
    notice_path_invalid: 'Unsafe path: absolute paths, drive letters, .., backslashes and percent-encoding are not allowed',
    notice_aborted_simple: 'Cancelled',
    notice_token_doc_copy: 'Token creation link copied',
    clone_checking: 'Verifying remote repository…',
    clone_verified: 'Verified: {repo} ({ref}), cloning…',
    clone_progress: 'Cloning… {s}s',
    write_progress: 'Writing {i}/{n}',
    clone_ok: 'Done: wrote {n} files (skipped {s} unchanged, filtered {m}) · verify {v}s + download {c}s + write {w}s',
    clone_fail: 'Clone failed: {reason}',
    clone_fail_mobile_hint: 'Mobile memory may be insufficient for cloning; switch to rate-limited incremental mode',
    err_download_timeout: 'Download timed out: no network response',
    incremental_hint: 'Incremental sync: {rpm} files/min, only changed files are downloaded',
    incremental_hint_full: 'Incremental sync: unlimited speed, only changed files are downloaded',
    status_wait_release: 'Waiting for connection release…',
    incr_write_failed: 'Incremental: {n} files failed to write; recorded and will retry next run',
    write_failed_files: '{n} files failed to write; recorded and will retry next run',
    incr_tree: 'Fetching remote file list…',
    incr_start: 'Incremental {n}/{total} ({skip} unchanged skipped)',
    incr_wait: 'Rate limited, retrying in {s}s…',
    incr_none: 'Incremental: no changes ({total} files up to date)',
    incr_done: 'Incremental done: {n} updated, {d} remote-deleted cleaned ({m} unchanged skipped), {s}s',
    incr_truncated: 'Remote file list incomplete (>20k entries), aborted to prevent mis-deletion; narrow the subfolder',
    incr_skipped: 'Skipped {n} oversized files (>20MB): {list}',
    incr_deleted: 'Incremental: {n} remote-deleted files moved to the trash folder (list: {list})',
    incr_ignored: 'Incremental: {n} files ignored by exclude rules / scope change; local files kept',
    incr_del_failed: 'Incremental: {n} files could not be moved to trash; kept untouched for the next run',
    incr_del_skipped: 'Incremental: {n} remote-deleted files skipped by your choice',
    del_title: 'Remote-deleted files: confirm cleanup?',
    del_desc: '{n} files are no longer in the remote file list and no exclude rule explains it. Nothing is deleted permanently — they are moved to .xu-git-pull/trash/{stamp}/ and can be copied back at any time.',
    del_skip: 'Skip this run',
    del_confirm: 'Move to trash',
    del_more: '…and {n} more',
    ref_default: 'default branch',
    statusbar_cancel_hint: 'Click to cancel',
  },
};

// ================================================================
//  git smart HTTP 适配器（clone/ls-remote 共用，认证在此注入）
// ================================================================
const createGitHttp = (plugin) => ({
  async request({ url, method, headers, body }) {
    // 取消/卸载后立刻中止在网络层的克隆请求，避免 isogit 继续下载到超时
    if (plugin._cancelAll) throw Object.assign(new Error('aborted'), { code: 'aborted' });
    const h = Object.assign({}, headers || {});
    const token = plugin.token();
    if (token && /^https:\/\/(github\.com|gitcode\.com|gitee\.com)\//.test(url)) {
      h.Authorization = 'Basic ' + btoa('oauth2:' + token);
    }
    let payload = null;
    if (body) {
      if (body instanceof Uint8Array || body instanceof ArrayBuffer) {
        payload = body instanceof Uint8Array ? body : new Uint8Array(body);
      } else {
        const chunks = [];
        for await (const c of body) chunks.push(c instanceof Uint8Array ? c : new TextEncoder().encode(String(c)));
        const merged = new Uint8Array(chunks.reduce((a, c) => a + c.length, 0));
        let off = 0;
        for (const c of chunks) { merged.set(c, off); off += c.length; }
        payload = merged;
      }
    }
    let res;
    try {
      res = await plugin.trackedRequest({
        url, method: method || 'GET', headers: h,
        body: payload ? payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength) : undefined,
        throw: false,
      }, CLONE_TIMEOUT_MS);
    } catch (e) {
      if (e && e.response) res = e.response;
      else throw e;
    }
    const buf = res.arrayBuffer;
    return {
      statusCode: res.status,
      statusMessage: String(res.status),
      headers: Object.keys(res.headers || {}).reduce((acc, k) => {
        acc[String(k).toLowerCase()] = String(res.headers[k]);
        return acc;
      }, {}),
      body: (async function* () { if (buf && buf.byteLength) yield new Uint8Array(buf); })(),
    };
  },
});

// ================================================================
//  主插件
// ================================================================
class GitPullPlugin extends Plugin {
  async onload() {
    this.settings = normalizeSettings(await this.loadData());
    this._listCache = {};
    this._pullBusy = false;
    this._cancelAll = false;
    this._activeAbort = null;
    this._inFlight = new Set(); // 已发出、底层尚未 settle 的请求：停止后仍需等它们结束才允许下一次拉取

    this.addRibbonIcon('download-cloud', this.t('ribbon_pull'), () => this.pull());
    this.addCommand({ id: 'pull', name: this.t('cmd_pull'), callback: () => this.pull() });
    this._statusEl = this.addStatusBarItem();
    if (this._statusEl && this._statusEl.addClass) this._statusEl.addClass('xgp-status');
    this.registerDomEvent(this._statusEl, 'click', () => { if (this._activeAbort) this._activeAbort(); });
    // Wake Lock 在应用切后台/锁屏时被系统自动释放，回到前台若下载仍在进行则重新获取
    this.registerDomEvent(document, 'visibilitychange', () => {
      if (document.visibilityState === 'visible' && this._pullBusy) void this.acquireWakeLock();
    });
    this.addSettingTab(new GitPullSettingTab(this.app, this));
  }

  onunload() {
    // register* 系资源自动清理；状态栏元素随插件卸载自动移除
    // 但进行中的下载/克隆不受事件生命周期管理：必须显式取消，否则卸载后仍会继续写盘
    this._cancelAll = true;
    if (this._activeAbort) {
      try { this._activeAbort(); } catch (e) { /* 忽略 */ }
      this._activeAbort = null;
    }
    void this.releaseWakeLock();
  }

  t(key, vars) {
    const pack = I18N[this.settings.language] || I18N.zh;
    let s = pack[key] != null ? pack[key] : (I18N.zh[key] || key);
    if (vars) for (const k of Object.keys(vars)) s = s.split('{' + k + '}').join(String(vars[k]));
    return s;
  }

  async saveSettings() {
    await this.saveData(JSON.parse(JSON.stringify(this.settings)));
  }

  /**
   * 所有网络请求的统一入口：登记在途请求 + 超时。
   * Obsidian 的 requestUrl 不支持 AbortSignal，无法真正中断底层传输；因此停止时立即
   * 让等待方以 aborted 结束（UI 立刻响应），底层请求继续跑但被 _inFlight 记录，
   * 拉取 busy 会一直保持到它 settle，避免出现两次传输重叠。
   */
  trackedRequest(options, timeoutMs) {
    if (!this._inFlight) this._inFlight = new Set();
    if (this._cancelAll) return Promise.reject(makeAbortError());
    const entry = { timer: null, abort: null };
    const underlying = Promise.resolve().then(() => requestUrl(options));
    const wait = new Promise((resolve, reject) => {
      let done = false;
      const finish = (fn, v) => {
        if (done) return;
        done = true;
        if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
        fn(v);
      };
      entry.abort = () => finish(reject, makeAbortError());
      underlying.then((v) => finish(resolve, v), (e) => finish(reject, e));
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => finish(reject, Object.assign(new Error('request timeout'), { code: 'timeout' })), timeoutMs);
      }
    });
    this._inFlight.add(entry);
    // 无论成功/失败/已被停止，都以底层真正 settle 为释放条件
    underlying.then(() => {}, () => {}).then(() => { this._inFlight.delete(entry); });
    return wait;
  }

  /** 让所有等待中的请求立刻以 aborted 结束（底层传输仍在跑，由 drainInFlight 兜底等待） */
  abortInFlight() {
    for (const entry of Array.from(this._inFlight || [])) {
      try { if (entry.abort) entry.abort(); } catch (e) { /* 忽略 */ }
    }
  }

  /** 等待底层请求真正结束；期间保持 busy，禁止第二次拉取 */
  async drainInFlight() {
    if (!this._inFlight || this._inFlight.size === 0) return;
    if (this._statusEl) this._statusEl.setText('⬇ ' + this.t('status_wait_release'));
    while (this._inFlight.size > 0) await sleep(100);
    if (this._statusEl) this._statusEl.setText('');
  }

  /** 可中断的等待：停止/卸载后最迟 250ms 内退出，避免长 sleep 拖住 busy */
  async sleepAbortable(ms) {
    const end = Date.now() + Math.max(0, ms);
    while (Date.now() < end) {
      if (this._cancelAll) throw makeAbortError();
      await sleep(Math.min(250, end - Date.now()));
    }
    if (this._cancelAll) throw makeAbortError();
  }

  /** 当前平台的令牌 */
  token() {
    const t = this.settings.tokens || {};
    return String(t[this.settings.platform] || '').trim();
  }

  platformCfg() {
    return PLATFORMS.find((p) => p.id === this.settings.platform) || PLATFORMS[0];
  }

  apiBase() { return this.platformCfg().apiBase; }

  headers() {
    const h = {};
    if ((this.settings.platform || 'github') === 'github') {
      h.Accept = 'application/vnd.github+json';
      h['X-GitHub-Api-Version'] = '2022-11-28';
    }
    const token = this.token();
    if (token) h.Authorization = 'Bearer ' + token;
    return h;
  }

  /** 解析并校验设置 → 下载配置（错误以 error 返回） */
  resolveConfig() {
    const repoRaw = trimSlashes(this.settings.profiles[this.settings.platform].repo);
    if (!repoRaw) return { error: this.t('notice_no_repo') };
    const m = repoRaw.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_./-]+?)(?:\.git)?$/);
    if (!m) return { error: this.t('notice_repo_invalid') };
    const badSeg = (s) => s.split('/').some((seg) => seg === '' || seg === '.' || seg === '..');
    if (badSeg(m[1]) || badSeg(m[2]) || m[2].startsWith('/')) return { error: this.t('notice_repo_invalid') };
    const pf = this.settings.profiles[this.settings.platform];
    const rawRemote = String(pf.remotePath || '');
    const rawLocal = String(pf.localPath || '');
    // 先判断「是否为空」，再对非空原值做安全校验：绝对路径必须报错，不能被 trim 洗白
    const remotePath = trimSlashes(rawRemote) === '' ? '' : sanitizeRelPath(rawRemote);
    const localPath = trimSlashes(rawLocal) === '' ? '' : sanitizeRelPath(rawLocal);
    if (remotePath === null || localPath === null) return { error: this.t('notice_path_invalid') };
    const allowObsidian = !!this.settings.allowObsidianOverwrite;
    const patterns = ['.git/**', '.trash/**'].concat(BUILTIN_EXCLUDES);
    if (!allowObsidian) patterns.push('.obsidian/**');
    const matchers = patterns
      .concat(String(this.settings.exclude || '').split('\n').map((s) => s.trim()))
      .map(compileGlob)
      .filter(Boolean);
    return {
      platform: this.settings.platform,
      owner: m[1],
      repo: m[2],
      ref: trimSlashes(pf.ref),
      remotePath,
      localPath,
      includeObsidian: allowObsidian,
      matchers,
    };
  }

  async apiGetJson(url) {
    let res;
    try {
      res = await this.trackedRequest({ url, method: 'GET', headers: this.headers() }, API_TIMEOUT_MS);
    } catch (err) {
      if (err && err.status === 401) throw Object.assign(new Error(this.t('notice_unauthorized')), { code: 'unauthorized' });
      if (err && (err.status === 404 || err.status === 422)) throw Object.assign(new Error(this.t('notice_repo_not_found')), { code: 'not_found' });
      if (err && err.status === 403) {
        const remain = err.response?.headers?.['x-ratelimit-remaining'];
        if (remain === '0' || remain === 0) throw Object.assign(new Error(this.t('notice_rate_limited')), { code: 'rate_limited' });
        throw Object.assign(new Error(this.t('notice_unauthorized')), { code: 'unauthorized' });
      }
      throw err;
    }
    return res.json;
  }

  /** 全量文件清单：GitHub/Gitee 单请求；GitCode 分页自动翻页取全（短页=最后一页；失败退避重试后中止） */
  async fetchTreeAll(owner, repo, ref) {
    const base = this.apiBase() + '/repos/' + owner + '/' + repo + '/git/trees/' + encodeURIComponent(ref);
    if (!this.paginatesTree()) return this.apiGetJson(base + '?recursive=1');
    const merged = [];
    const fetchPage = async (page) => {
      let lastErr = null;
      for (let t = 0; t < 3; t++) {
        try { return await this.apiGetJson(base + '?recursive=1&per_page=100&page=' + page); }
        catch (e) { lastErr = e; await sleep(400 * (t + 1)); }
      }
      throw lastErr; // 翻页失败绝不伪装成最后一页——残缺清单会让增量误删本地文件
    };
    let page = 1;
    let more = true;
    while (more && merged.length <= 20000) {
      const batch = [];
      for (let k = 0; k < 5; k++) batch.push(page++);
      const results = await Promise.all(batch.map(fetchPage));
      for (const d of results) {
        const items = Array.isArray(d.tree) ? d.tree : [];
        merged.push(...items);
        if (items.length < 100) more = false;
      }
    }
    return { tree: merged.slice(0, 20000), truncated: merged.length > 20000 };
  }

  paginatesTree() { return (this.settings.platform || 'github') === 'gitcode'; }

  gitRemoteUrl(owner, repo) {
    return this.platformCfg().gitBase + '/' + owner + '/' + repo + '.git';
  }

  gitAuth() {
    const token = this.token();
    if (!token) return undefined;
    return () => ({ username: 'oauth2', password: token });
  }

  gitHttp() {
    if (!this._gitHttpInst) this._gitHttpInst = createGitHttp(this);
    return this._gitHttpInst;
  }

  cloneFs() {
    if (!this._cloneFs) this._cloneFs = new isogit.fs(CLONE_FS_DB);
    return this._cloneFs;
  }

  async fsRmrf(fsp, p) {
    let entries;
    try { entries = await fsp.promises.readdir(p); } catch (e) { return; }
    for (const e of entries) {
      const full = (p === '/' ? '' : p) + '/' + e;
      let st;
      try { st = await fsp.promises.stat(full); } catch (e2) { continue; }
      if (st.isDirectory()) {
        await this.fsRmrf(fsp, full);
        try { await fsp.promises.rmdir(full); } catch (e2) { /* 忽略 */ }
      } else {
        try { await fsp.promises.unlink(full); } catch (e2) { /* 忽略 */ }
      }
    }
  }

  async verifyRemote(url) {
    const info = await isogit.git.getRemoteInfo({ http: this.gitHttp(), url });
    return { refs: (info && info.refs) || {} };
  }

  /** vault 目录逐级创建（adapter.mkdir 只建单级） */
  async ensureDirFor(localPath) {
    const parts = localPath.split('/').filter(Boolean);
    parts.pop();
    let cur = '';
    for (const seg of parts) {
      cur = cur ? cur + '/' + seg : seg;
      try {
        if (!(await this.app.vault.adapter.exists(cur))) await this.app.vault.adapter.mkdir(cur);
      } catch (e) { /* 已存在等场景忽略 */ }
    }
  }

  /** 目标指纹：底账必须能区分「拉的是哪一份东西」，任一维度变化都视为换目标 */
  targetFingerprint(cfg) {
    return {
      platform: cfg.platform || this.settings.platform || 'github',
      owner: cfg.owner || '',
      repo: cfg.repo || '',
      ref: cfg.ref || 'HEAD',
      remotePath: cfg.remotePath || '',
      localPath: cfg.localPath || '',
    };
  }

  /** 增量底账路径：平台-仓库-分支-子目录-本地目录 + 短指纹（换目标 = 新账，互不干扰） */
  manifestKey(cfg) {
    const t = this.targetFingerprint(cfg);
    const sig = [t.platform, t.owner, t.repo, t.ref, t.remotePath, t.localPath].join('|');
    return normalizePath('.xu-git-pull/'
      + slugify(t.platform) + '-' + slugify(t.owner) + '-' + slugify(t.repo) + '-'
      + slugify(t.ref) + '-' + slugify(t.remotePath) + '-' + slugify(t.localPath)
      + '-' + shortHash(sig) + '.json');
  }

  /** v1 旧底账（无分支/本地目录维度）：只用于一次性安全迁移，绝不参与删除判定 */
  legacyManifestKey(cfg) {
    const t = this.targetFingerprint(cfg);
    return normalizePath('.xu-git-pull/' + slugify(t.platform) + '-' + t.owner + '-' + t.repo + '-' + slugify(t.remotePath) + '.json');
  }

  /**
   * 读底账并判定本轮能否删除：
   * - 同目标 v2 账 → 正常复用，允许按规则删除；
   * - 目标不同（理论上换键就不会命中，这里是指纹碰撞兜底）→ 本轮禁删；
   * - 只有 v1 旧账 → 借用 sha 跳过重复下载，但本轮禁删（旧账没有分支/本地目录维度，无法证明同目标）。
   */
  async loadManifest(cfg, refName) {
    const target = this.targetFingerprint(cfg);
    let manifest = this.emptyManifest(cfg);
    let blockReason = null;
    try {
      const prev = JSON.parse(await this.app.vault.adapter.read(this.manifestKey(cfg)));
      if (prev && prev.version === 2 && prev.files && typeof prev.files === 'object') {
        if (this.sameTarget(prev.target, target)) {
          manifest = {
            version: 2,
            ref: refName,
            target,
            files: prev.files,
            ignored: (prev.ignored && typeof prev.ignored === 'object') ? prev.ignored : {},
          };
        } else {
          blockReason = 'target-changed';
        }
      }
    } catch (e) {
      try {
        const legacy = JSON.parse(await this.app.vault.adapter.read(this.legacyManifestKey(cfg)));
        if (legacy && legacy.ref === refName && legacy.files && typeof legacy.files === 'object') {
          manifest = { version: 2, ref: refName, target, files: legacy.files, ignored: {} };
          blockReason = 'legacy-unverified';
        }
      } catch (e2) { /* 无旧账 → 全量建账 */ }
    }
    return { manifest, blockReason };
  }

  /**
   * 远程删除对账（不碰网络，可离线夹具测试）：读账 → 归类 → 用户确认 → 移入回收目录 → 落账。
   * 只有 classifyMissing 返回 null 的路径才进入 delete；其余一律 dropped（只摘账，不碰本地）。
   */
  async reconcileRemote(cfg, refName, remotePaths) {
    const mKey = this.manifestKey(cfg);
    const { manifest, blockReason } = await this.loadManifest(cfg, refName);
    const prefix = cfg.remotePath ? cfg.remotePath.replace(/\/+$/, '') + '/' : '';
    const plan = this.planDeletions({ manifest, remotePaths, prefix, cfg, blockReason });
    const stamp = formatStamp(new Date());
    const result = { moved: [], absent: [], failed: [], listKey: null, userSkipped: 0, plan, manifest, blockReason };
    if (plan.delete.length > 0) {
      const ok = await this.confirmDeletions(plan.delete.slice(), stamp);
      if (!ok) {
        // 用户拒绝（或弹窗不可用）：整批转「跳过并记录」，本地文件一律保留
        result.userSkipped = plan.delete.length;
        plan.dropped = plan.dropped.concat(plan.delete.map((p) => ({ path: p, reason: 'user-skipped' })));
        plan.delete = [];
      }
    }
    if (plan.delete.length > 0 || plan.dropped.length > 0) {
      const applied = await this.applyDeletionPlan({ plan, manifest, prefix, cfg, stamp });
      Object.assign(result, applied);
      await this.saveManifestSafe(mKey, manifest);
    }
    return result;
  }

  markIgnored(manifest, path, reason) {
    manifest.ignored = manifest.ignored || {};
    const prev = manifest.ignored[path];
    if (prev && prev.reason === reason) return; // 原因未变不刷新时间戳，避免底账无意义重写
    manifest.ignored[path] = { reason, at: Date.now() };
  }

  /** v2 底账骨架：files（已同步）与 ignored（被本地规则忽略）是两种状态，不可混用 */
  emptyManifest(cfg) {
    return { version: 2, ref: this.targetFingerprint(cfg).ref, target: this.targetFingerprint(cfg), files: {}, ignored: {} };
  }

  sameTarget(a, b) {
    if (!a || !b) return false;
    return a.platform === b.platform && a.owner === b.owner && a.repo === b.repo
      && a.ref === b.ref && a.remotePath === b.remotePath && a.localPath === b.localPath;
  }

  /** 缺失归因：返回 null 才算「远端确认删除」；返回字符串表示本地规则已解释，禁止删本地文件 */
  classifyMissing(p, prefix, cfg, manifest) {
    const safe = sanitizeRelPath(p);
    if (!safe || safe !== p) return 'unsafe-path'; // 旧账里的反斜杠/.. 等一律只摘账，不碰本地
    if (prefix && !safe.startsWith(prefix)) return 'out-of-scope';
    const key = prefix ? safe.slice(prefix.length) : safe;
    if (!key) return 'out-of-scope';
    if (isProtectedPath(key, cfg.includeObsidian)) return 'obsidian-off';
    if (matchAny(key, cfg.matchers)) return 'excluded';
    const meta = manifest.ignored && manifest.ignored[p];
    if (meta && meta.reason === 'big') return 'big';
    return null;
  }

  /** 删除计划（纯函数，便于本地夹具断言）：delete=可删，dropped=只从底账摘除并记录原因 */
  planDeletions({ manifest, remotePaths, prefix, cfg, blockReason }) {
    const have = new Set(remotePaths);
    const plan = { delete: [], dropped: [] };
    for (const p of Object.keys(manifest.files || {})) {
      if (have.has(p)) continue;
      const reason = this.classifyMissing(p, prefix, cfg, manifest);
      if (reason) { plan.dropped.push({ path: p, reason }); continue; }
      if (blockReason) { plan.dropped.push({ path: p, reason: blockReason }); continue; }
      plan.delete.push(p);
    }
    return plan;
  }

  /** 删除前必须用户确认（SKILL 数据安全：删/移文件一律弹窗）；弹窗不可用或关闭 = 不删 */
  confirmDeletions(paths, stamp) {
    return new Promise((resolve) => {
      let settled = false;
      const done = (v) => { if (!settled) { settled = true; resolve(v); } };
      try {
        const modal = new DeletionReviewModal(this.app, {
          title: this.t('del_title'),
          desc: this.t('del_desc', { n: paths.length, stamp }),
          more: (n) => this.t('del_more', { n }),
          skip: this.t('del_skip'),
          confirm: this.t('del_confirm'),
          paths,
          onResolve: (v) => { done(v); try { modal.close(); } catch (e) { /* 已关闭 */ } },
        });
        modal.open();
      } catch (e) {
        done(false);
      }
    });
  }

  /** 执行删除计划：先写可核对清单 → 逐个移入回收目录（绝不直接删）→ 失败保留底账待重试 */
  async applyDeletionPlan({ plan, manifest, prefix, cfg, stamp }) {
    const adapter = this.app.vault.adapter;
    const out = { moved: [], absent: [], failed: [], aborted: [], listKey: null };
    for (const d of plan.dropped) {
      delete manifest.files[d.path];
      this.markIgnored(manifest, d.path, d.reason);
    }
    if (plan.delete.length === 0) return out;

    // 同一秒内可能连续触发：回收目录不覆盖已有清单，改用 -2/-3 后缀
    let root = '.xu-git-pull/trash/' + stamp;
    for (let n = 2; n < 50 && (await adapter.exists(normalizePath(root + '/deleted.md'))); n++) {
      root = '.xu-git-pull/trash/' + stamp + '-' + n;
    }
    const listKey = normalizePath(root + '/deleted.md');
    const rows = plan.delete.map((p) => ['`' + p + '`', '待移入回收目录', '—']);
    const fmtRow = (r) => '| ' + r.map((c) => String(c).replace(/\|/g, '\\|')).join(' | ') + ' |';
    const render = (r) => [
      '# 增量同步删除清单 ' + stamp,
      '',
      '- 目标：' + (cfg.platform || '') + ' ' + (cfg.owner || '') + '/' + (cfg.repo || '') + ' @' + (cfg.ref || 'HEAD'),
      '- 远程子目录：' + (cfg.remotePath || '/'),
      '- 本地目录：' + (cfg.localPath || '/'),
      '- 判定口径：远端清单里已无该路径，且排除规则、范围规则、超大文件规则均无法解释',
      '- 处理方式：文件未被永久删除，按相对路径移入本目录，可原样复制还原',
      '',
      '| 远端路径 | 状态 | 回收位置 |',
      '| --- | --- | --- |',
      ...r.map(fmtRow),
      '',
    ].join('\n');
    // 清单必须先落盘成功：写不出来就不删，宁可漏删也不留无记录的删除
    try {
      await this.ensureDirFor(listKey);
      await adapter.write(listKey, render(rows));
      out.listKey = listKey;
    } catch (e) {
      for (const p of plan.delete) out.failed.push({ path: p, error: 'deletion list unavailable: ' + ((e && e.message) || e) });
      return out;
    }

    for (let i = 0; i < plan.delete.length; i++) {
      if (this._cancelAll) {
        // 取消/卸载：剩余路径不做任何移动，底账条目保留，下次重试
        for (let j = i; j < plan.delete.length; j++) out.aborted.push(plan.delete[j]);
        break;
      }
      const p = plan.delete[i];
      const key = prefix ? p.slice(prefix.length) : p;
      const src = normalizePath((cfg.localPath ? cfg.localPath + '/' : '') + key);
      try {
        if (!(await adapter.exists(src))) {
          delete manifest.files[p];
          if (manifest.ignored) delete manifest.ignored[p];
          out.absent.push(p);
          rows[i] = ['`' + p + '`', '本地已不存在（仅摘账）', '—'];
          continue;
        }
        const dot = key.lastIndexOf('.');
        const ext = dot > 0 ? key.slice(dot) : '';
        const stem = ext ? key.slice(0, dot) : key;
        let dest = '';
        for (let n = 0; n < 50; n++) {
          dest = normalizePath(root + '/' + stem + (n === 0 ? '' : '-' + n) + ext);
          if (!(await adapter.exists(dest))) break;
        }
        await this.ensureDirFor(dest);
        // 优先 rename（移动端不把整文件读进内存）；失败再退回「读→写→校验→删源」
        let moved = false;
        if (typeof adapter.rename === 'function') {
          try { await adapter.rename(src, dest); moved = await adapter.exists(dest); } catch (e) { moved = false; }
        }
        if (!moved) {
          const buf = await adapter.readBinary(src);
          await adapter.writeBinary(dest, buf);
          if (!(await adapter.exists(dest))) throw new Error('quarantine verify failed');
          await adapter.remove(src);
        }
        delete manifest.files[p];
        if (manifest.ignored) delete manifest.ignored[p];
        out.moved.push({ path: p, trash: dest });
        rows[i] = ['`' + p + '`', '已移入回收目录', '`' + dest + '`'];
      } catch (e) {
        // 保留 files 条目：下次同步重试，本地文件保持原样
        out.failed.push({ path: p, error: String((e && e.message) || e) });
        rows[i] = ['`' + p + '`', '移入失败，已保留待重试', '—'];
      }
    }
    try { await adapter.write(listKey, render(rows)); } catch (e) { /* 首次清单已在，结果列失败不致命 */ }
    return out;
  }

  async saveManifestSafe(key, obj) {
    const dir = key.split('/').slice(0, -1).join('/');
    try {
      if (dir && !(await this.app.vault.adapter.exists(dir))) await this.app.vault.adapter.mkdir(dir);
      await this.app.vault.adapter.write(key, JSON.stringify(obj));
    } catch (e) {
      console.error('[' + PLUGIN_ID + '] manifest save failed:', e);
    }
  }

  // ---------------- 拉取入口 ----------------

  async pull() {
    const cfg = this.resolveConfig();
    if (cfg.error) { new Notice(cfg.error, 4000); return; }
    if (this._pullBusy) { new Notice(this.t('notice_pull_busy'), 3000); return; }
    this._pullBusy = true;
    const n1 = new Notice(this.t('clone_checking'), 0);
    this._cancelAll = false;
    this._activeAbort = () => { this._cancelAll = true; this.abortInFlight(); };
    if (this._statusEl) {
      this._statusEl.setAttribute('title', this.t('statusbar_cancel_hint'));
      this._statusEl.setText('⬇ ' + this.t('clone_checking'));
    }
    await this.acquireWakeLock();
    try {
      const platKey = Platform.isMobile ? 'mobile' : 'desktop';
      const dm = (this.settings.downloadMode && this.settings.downloadMode[platKey]) || 'clone';
      if (dm === 'incremental') {
        const rpm = this.effectiveRpm();
        const msg = rpm > 0 ? this.t('incremental_hint', { rpm }) : this.t('incremental_hint_full');
        n1.setMessage(msg);
        new Notice(msg, 4000);
        await this.pullIncremental(cfg, n1);
        return;
      }
      await this.pullViaClone(cfg, n1);
    } catch (err) {
      n1.hide();
      if (this._cancelAll || (err && err.code === 'aborted')) { new Notice(this.t('notice_aborted_simple'), 4000); return; }
      if (err && err.code === 'timeout') { new Notice(this.t('err_download_timeout'), 6000); return; }
      if (err && err.code === 'verify') { new Notice(err.message, 6000); return; }
      console.error('[' + PLUGIN_ID + '] pull failed:', err);
      if (Platform.isMobile) new Notice(this.t('clone_fail_mobile_hint'), 8000);
      new Notice(this.t('clone_fail', { reason: String((err && err.message) || err) }), 6000);
    } finally {
      void this.releaseWakeLock();
      this._activeAbort = null;
      // 停止/超时后底层请求可能仍在传输：保持 busy 直到真正 settle，绝不允许两次传输重叠
      await this.drainInFlight();
      this._pullBusy = false;
      if (this._statusEl) this._statusEl.setText('');
    }
  }

  /** 当前平台限速：0 = 全速（不能被 `|| 40` 吞掉）；未配置时回退平台默认值 */
  effectiveRpm() {
    const raw = this.settings.ratePerMin ? this.settings.ratePerMin[this.settings.platform] : undefined;
    const n = Number(raw);
    if (raw !== undefined && raw !== null && raw !== '' && Number.isFinite(n) && n >= 0) return Math.floor(n);
    return this.platformCfg().rpm || 40;
  }

  /** 停止当前下载：置 _cancelAll 标志位，克隆/增量全链路的检查点（清单获取/逐文件下载/写盘前）立即抛 aborted，
   *  pull() 的 finally 统一复位。空闲时点击仅提示，无副作用 */
  stopAll() {
    if (!this._pullBusy || !this._activeAbort) { new Notice(this.t('notice_stop_idle'), 3000); return; }
    this._activeAbort();
  }

  // ---------------- Wake Lock（下载期间防自动锁屏：仅防“自动锁屏”，手动锁屏仍会暂停，断点续传兜底） ----------------
  async acquireWakeLock() {
    if (!this.settings.keepAwake || this._wakeLock || !Platform.isMobile) return;
    try {
      if (!navigator.wakeLock) { new Notice(this.t('notice_wakelock_unsupported'), 5000); return; }
      this._wakeLock = await navigator.wakeLock.request('screen');
      this._wakeLock.addEventListener('release', () => { this._wakeLock = null; });
    } catch (e) { console.warn('[' + PLUGIN_ID + '] Wake Lock 获取失败:', (e && e.message) || e); }
  }

  async releaseWakeLock() {
    const wl = this._wakeLock;
    this._wakeLock = null;
    try { if (wl) await wl.release(); } catch (e) { /* 系统已自动释放属预期 */ }
  }

  // ---------------- 全量克隆（depth=1 浅克隆 + 树遍历 + 对账跳写） ----------------

  async pullViaClone(cfg, notice) {
    const url = this.gitRemoteUrl(cfg.owner, cfg.repo);
    let vS = 0;
    if (cfg.ref) {
      notice.setMessage(this.t('clone_checking'));
      const tv = Date.now();
      const { refs } = await this.verifyRemote(url);
      if (!(refs.heads && refs.heads[cfg.ref] !== undefined)) {
        throw Object.assign(new Error(this.t('notice_ref_not_found', { ref: cfg.ref })), { code: 'verify' });
      }
      vS = Math.max(1, Math.round((Date.now() - tv) / 1000));
    }
    const ref = cfg.ref || undefined;
    const refName = cfg.ref || 'HEAD';
    const refLabel = cfg.ref || this.t('ref_default');
    if (this._cancelAll) throw makeAbortError();

    notice.setMessage(this.t('clone_verified', { repo: cfg.owner + '/' + cfg.repo, ref: refLabel }));
    const fsp = this.cloneFs();
    await this.fsRmrf(fsp, CLONE_DIR);
    const t1 = Date.now();
    const hb = setInterval(() => {
      if (this._cancelAll) {
        notice.setMessage(this.t('notice_aborted_simple'));
        if (this._statusEl) this._statusEl.setText('⬇ ' + this.t('notice_aborted_simple'));
        return;
      }
      const s = Math.round((Date.now() - t1) / 1000);
      notice.setMessage(this.t('clone_progress', { s }));
      if (this._statusEl) this._statusEl.setText('⬇ ' + this.t('clone_progress', { s }));
    }, 1000);
    try {
      // 超时由 trackedRequest 的单个请求超时兜底；不再用 Promise.race 假装取消（底层仍在传输）
      await isogit.git.clone({
        fs: fsp, http: this.gitHttp(), url, dir: CLONE_DIR,
        depth: 1, singleBranch: true, ref, noCheckout: true,
      });
    } finally {
      clearInterval(hb);
    }

    if (this._cancelAll) throw makeAbortError();
    try {
      const t2 = Date.now();
      const headOid = await isogit.git.resolveRef({ fs: fsp, dir: CLONE_DIR, ref: 'HEAD' });
      const commit = await isogit.git.readCommit({ fs: fsp, dir: CLONE_DIR, oid: headOid });
      const all = [];
      const walkTree = async (oid, prefix) => {
        const { tree } = await isogit.git.readTree({ fs: fsp, dir: CLONE_DIR, oid });
        for (const it of tree) {
          const full = prefix ? prefix + '/' + it.path : it.path;
          if (it.type === 'tree') await walkTree(it.oid, full);
          else if (it.type === 'blob') all.push({ path: full, oid: it.oid });
        }
      };
      await walkTree(commit.commit.tree, '');
      const prefix = cfg.remotePath ? cfg.remotePath.replace(/\/+$/, '') + '/' : '';
      // 与增量完全一致：先规范化路径，再过滤/保护，最后才允许落地
      const targets = [];
      for (const it of all) {
        const full = sanitizeRelPath(it.path);
        if (!full) continue;
        if (full === '.git' || full.startsWith('.git/') || full === '.trash' || full.startsWith('.trash/')) continue;
        const key = prefix ? (full.startsWith(prefix) ? full.slice(prefix.length) : null) : full;
        if (!key) continue;
        const safeKey = sanitizeRelPath(key);
        if (!safeKey) continue;
        if (isProtectedPath(safeKey, cfg.includeObsidian)) continue;
        if (matchAny(safeKey, cfg.matchers)) continue;
        targets.push({ path: full, key: safeKey, oid: it.oid });
      }
      let written = 0;
      let skipped = 0;
      let failed = 0;
      const manifestMap = {};
      for (const it of targets) {
        if (this._cancelAll) throw makeAbortError();
        const localPath = normalizePath(cfg.localPath ? cfg.localPath + '/' + it.key : it.key);
        try {
          const buf = await this.app.vault.adapter.readBinary(localPath);
          const { oid: localOid } = await isogit.git.hashBlob({ object: new Uint8Array(buf) });
          if (localOid === it.oid) { skipped++; manifestMap[it.path] = it.oid; continue; }
        } catch (e) { /* 本地不存在/读取失败 → 覆盖写 */ }
        try {
          const { blob } = await isogit.git.readBlob({ fs: fsp, dir: CLONE_DIR, oid: it.oid });
          await this.ensureDirFor(localPath);
          await this.app.vault.adapter.writeBinary(localPath, blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength));
          manifestMap[it.path] = it.oid;
          written++;
        } catch (e) {
          // 单文件失败不中断整轮；不在底账登记 → 下次重拉会重试
          failed++;
          console.error('[' + PLUGIN_ID + '] clone write failed:', it.path, (e && e.message) || e);
        }
        notice.setMessage(this.t('write_progress', { i: written + failed, n: targets.length }));
        if (this._statusEl) this._statusEl.setText('⬇ ' + this.t('write_progress', { i: written + failed, n: targets.length }));
      }
      // 克隆模式同样按底账对账远程删除（移入回收目录），与增量口径一致
      let rec = null;
      if (!this._cancelAll) {
        try { rec = await this.reconcileRemote(cfg, refName, targets.map((t) => t.path)); }
        catch (e) { console.error('[' + PLUGIN_ID + '] clone reconcile failed:', (e && e.message) || e); }
      }
      try {
        const mKey = this.manifestKey(cfg);
        const base = rec ? rec.manifest : this.emptyManifest(cfg);
        await this.ensureDirFor(mKey);
        await this.app.vault.adapter.write(mKey, JSON.stringify({ ...base, files: manifestMap }));
      } catch (e) { /* 底账失败只影响下次增量效率 */ }
      const cS = Math.max(1, Math.round((t2 - t1) / 1000));
      const wS = Math.max(1, Math.round((Date.now() - t2) / 1000));
      notice.hide();
      new Notice(this.t('clone_ok', { n: written, m: all.length - targets.length, s: skipped, v: vS, c: cS, w: wS }), 8000);
      if (failed > 0) new Notice(this.t('write_failed_files', { n: failed }), 8000);
      console.log('[' + PLUGIN_ID + '] clone: verify=' + vS + 's clone=' + cS + 's write=' + wS + 's (' + written + ' written, ' + skipped + ' skipped, ' + failed + ' failed)');
    } finally {
      try {
        await this.fsRmrf(fsp, CLONE_DIR + '/.git');
        await fsp.promises.rmdir(CLONE_DIR + '/.git');
      } catch (e) { /* 忽略 */ }
    }
  }

  // ---------------- 限速增量（tree 清单对比 + 逐文件限速下载 + 断点续传） ----------------

  async pullIncremental(cfg, notice) {
    const owner = cfg.owner;
    const repo = cfg.repo;
    const refName = cfg.ref || 'HEAD';
    const url = this.gitRemoteUrl(owner, repo);
    const { refs } = await this.verifyRemote(url);
    if (cfg.ref && !(refs.heads && refs.heads[cfg.ref] !== undefined)) {
      throw Object.assign(new Error(this.t('notice_ref_not_found', { ref: cfg.ref })), { code: 'verify' });
    }
    if (this._cancelAll) throw makeAbortError();
    notice.setMessage(this.t('incr_tree'));
    const data = await this.fetchTreeAll(owner, repo, refName);
    if (data.truncated) throw new Error(this.t('incr_truncated'));

    const prefix = cfg.remotePath ? cfg.remotePath.replace(/\/+$/, '') + '/' : '';
    const targets = [];
    for (const it of data.tree || []) {
      if (it.type !== 'blob') continue;
      // 先规范化再过滤：反斜杠/绝对路径/.. 等在这里全部出局，后续不再出现原始路径
      const p = sanitizeRelPath(it.path);
      if (!p) continue;
      if (p === '.git' || p.startsWith('.git/') || p === '.trash' || p.startsWith('.trash/')) continue;
      const key = prefix ? (p.startsWith(prefix) ? p.slice(prefix.length) : null) : p;
      if (!key) continue;
      const safeKey = sanitizeRelPath(key);
      if (!safeKey) continue;
      if (isProtectedPath(safeKey, cfg.includeObsidian)) continue;
      if (matchAny(safeKey, cfg.matchers)) continue;
      targets.push({ key: safeKey, path: p, sha: it.sha, size: Number(it.size) || 0 });
    }

    const mKey = this.manifestKey(cfg);
    // 远程删除对账：必须在 changed==0 提前返回之前完成
    const rec = await this.reconcileRemote(cfg, refName, targets.map((t) => t.path));
    const manifest = rec.manifest;
    const deleted = rec.moved.length;
    const droppedByRule = rec.plan.dropped.filter((d) => d.reason !== 'user-skipped').length;
    const reportDeletion = () => {
      if (deleted > 0 && rec.listKey) new Notice(this.t('incr_deleted', { n: deleted, list: rec.listKey }), 10000);
      if (droppedByRule > 0) new Notice(this.t('incr_ignored', { n: droppedByRule }), 8000);
      if (rec.failed.length > 0) new Notice(this.t('incr_del_failed', { n: rec.failed.length }), 10000);
      if (rec.userSkipped > 0) new Notice(this.t('incr_del_skipped', { n: rec.userSkipped }), 8000);
    };

    // 变更集 = 远端有变（底账 sha 不同）+ 本地缺失（底账最新但本地文件不存在）。
    // 本地缺失补下（优化点③-lite）：换本地目标目录、误删文件后，增量也能自愈，不再出现
    // 「底账说无变更而本地是空的」的死角；超大文件从不落盘，缺失不视为需补（见下载循环跳过逻辑）。
    const BIG_FILE = 20 * 1024 * 1024;
    const changed = [];
    for (const t of targets) {
      if (manifest.files[t.path] !== t.sha) { changed.push(t); continue; }
      if (t.size > BIG_FILE) continue;
      try {
        const fp = normalizePath(cfg.localPath ? cfg.localPath + '/' + t.key : t.key);
        if (!(await this.app.vault.adapter.exists(fp))) changed.push(t);
      } catch (e) { changed.push(t); }
    }
    const t0 = Date.now();
    // 进度通知口径：total = 真实待下载（变更集），skip = 无变更跳过——避免显示全库数造成「从头重下」错觉
    const skip = targets.length - changed.length;
    if (changed.length === 0) {
      notice.hide();
      if (deleted > 0) new Notice(this.t('incr_done', { n: 0, m: 0, d: deleted, s: 0 }), 8000);
      else new Notice(this.t('incr_none', { total: targets.length }), 8000);
      reportDeletion();
      return;
    }
    notice.setMessage(this.t('incr_start', { n: 0, total: changed.length, skip }));
    if (this._statusEl) this._statusEl.setText('⬇ 0/' + changed.length);

    const rpm = this.effectiveRpm();
    const gap = rpm > 0 ? Math.ceil(60000 / rpm) : 0;
    const blobBase = this.apiBase() + '/repos/' + owner + '/' + repo + '/git/blobs/';
    let lastTs = 0;
    let done = 0;
    let dirty = 0;
    let writeFailed = 0;
    const skipped = [];
    for (const t of changed) {
      if (t.size > BIG_FILE) { skipped.push(t.key); manifest.files[t.path] = t.sha; this.markIgnored(manifest, t.path, 'big'); continue; }
      if (this._cancelAll) {
        if (dirty > 0) await this.saveManifestSafe(mKey, manifest);
        throw makeAbortError();
      }
      const now = Date.now();
      if (lastTs > 0 && gap > 0 && now - lastTs < gap) await this.sleepAbortable(gap - (now - lastTs));
      lastTs = Date.now();
      let bytes = null;
      let lastErr = null;
      let tooBig = false;
      for (let attempt = 0; attempt <= 5; attempt++) {
        if (this._cancelAll) {
          if (dirty > 0) await this.saveManifestSafe(mKey, manifest);
          throw makeAbortError();
        }
        try {
          const info = await this.apiGetJson(blobBase + t.sha);
          if (info && typeof info.content === 'string' && info.encoding === 'base64') {
            if (info.content.length > BIG_FILE * 1.4) { tooBig = true; break; }
            bytes = b64ToBytes(info.content.replace(/\s+/g, ''));
          }
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          if (attempt < 5 && (err.code === 'rate_limited' || err.status === 429)) {
            notice.setMessage(this.t('incr_wait', { s: 60 }));
            if (this._statusEl) this._statusEl.setText('⬇ ' + done + '/' + changed.length + ' (...60s)');
            await this.sleepAbortable(60000);
            notice.setMessage(this.t('incr_start', { n: done, total: changed.length, skip }));
          } else if (err.code === 'unauthorized' || err.code === 'not_found') {
            throw err;
          } else {
            await this.sleepAbortable(1000 * (attempt + 1));
          }
        }
      }
      if (tooBig) { skipped.push(t.key); manifest.files[t.path] = t.sha; this.markIgnored(manifest, t.path, 'big'); continue; }
      if (!bytes) {
        if (lastErr) throw lastErr;
        throw new Error(this.t('clone_fail', { reason: 'blob ' + t.path + ' (empty content)' }));
      }
      const localPath = normalizePath(cfg.localPath ? cfg.localPath + '/' + t.key : t.key);
      try {
        await this.ensureDirFor(localPath);
        await this.app.vault.adapter.writeBinary(localPath, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
        manifest.files[t.path] = t.sha;
        if (manifest.ignored) delete manifest.ignored[t.path]; // 重新落盘 → 不再处于「被忽略」状态
        dirty++;
        done++;
      } catch (e) {
        // 单文件写失败：记录后继续整轮，底账不登记（下次自动重试）
        writeFailed++;
        delete manifest.files[t.path];
        this.markIgnored(manifest, t.path, 'write-failed');
        dirty++;
        console.error('[' + PLUGIN_ID + '] incremental write failed:', t.path, (e && e.message) || e);
      }
      if (dirty >= 20) { await this.saveManifestSafe(mKey, manifest); dirty = 0; }
      notice.setMessage(this.t('incr_start', { n: done + writeFailed, total: changed.length, skip }));
      if (this._statusEl) this._statusEl.setText('⬇ ' + (done + writeFailed) + '/' + changed.length);
    }
    await this.saveManifestSafe(mKey, manifest);
    const secs = Math.max(1, Math.round((Date.now() - t0) / 1000));
    notice.hide();
    new Notice(this.t('incr_done', { n: done, m: targets.length - changed.length, d: deleted, s: secs }), 8000);
    if (writeFailed > 0) new Notice(this.t('incr_write_failed', { n: writeFailed }), 8000);
    if (skipped.length > 0) {
      const list = skipped.slice(0, 3).join(', ') + (skipped.length > 3 ? ' …' : '');
      new Notice(this.t('incr_skipped', { n: skipped.length, list }), 8000);
    }
    reportDeletion();
  }

  // ---------------- 级联下拉数据（仓库 → 分支 → 子目录；仅设置页低频调用） ----------------

  cacheGet(key) { return (this._listCache ||= {})[key]; }
  cacheSet(key, value) { (this._listCache ||= {})[key] = value; return value; }
  cacheClear(prefix) {
    const c = this._listCache ||= {};
    for (const k of Object.keys(c)) if (!prefix || k.startsWith(prefix)) delete c[k];
  }

  async fetchRepoList(force) {
    const token = this.token();
    const key = 'repos:' + token;
    if (!force) { const hit = this.cacheGet(key); if (hit) return hit; }
    if (!token) return [];
    const all = [];
    for (let page = 1; page <= 5; page++) {
      const data = await this.apiGetJson(this.apiBase() + '/user/repos?per_page=100&page=' + page + '&sort=updated&affiliation=owner,collaborator,organization_member');
      all.push(...data);
      if (data.length < 100) break;
    }
    const names = all.map((r) => r.full_name).sort((a, b) => a.localeCompare(b));
    this.cacheClear('branches:');
    this.cacheClear('folders:');
    return this.cacheSet(key, names);
  }

  async fetchBranchList(owner, repo, force) {
    const key = 'branches:' + (this.token() ? 't' : 'a') + ':' + owner + '/' + repo;
    if (!force) { const hit = this.cacheGet(key); if (hit) return hit; }
    const all = [];
    for (let page = 1; page <= 5; page++) {
      const data = await this.apiGetJson(this.apiBase() + '/repos/' + owner + '/' + repo + '/branches?per_page=100&page=' + page);
      all.push(...data.map((b) => b.name));
      if (data.length < 100) break;
    }
    this.cacheClear('folders:');
    return this.cacheSet(key, all);
  }

  async fetchFolderList(owner, repo, branch, force) {
    const key = 'folders:' + (this.token() ? 't' : 'a') + ':' + owner + '/' + repo + '@' + (branch || ':default');
    if (!force) { const hit = this.cacheGet(key); if (hit) return hit; }
    let ref = branch;
    if (!ref) {
      const info = await this.apiGetJson(this.apiBase() + '/repos/' + owner + '/' + repo);
      ref = info.default_branch || 'main';
    }
    const tree = await this.fetchTreeAll(owner, repo, ref);
    const folders = (tree.tree || [])
      .filter((it) => it.type === 'tree')
      .map((it) => it.path)
      .sort((a, b) => a.localeCompare(b));
    return this.cacheSet(key, folders);
  }
}

// ================================================================
//  设置页（经典 display() API）
// ================================================================

/** 本地目录建议弹层（官方 AbstractInputSuggest 模式）：输入框聚焦/输入时列出库内目录，
 *  点击选中回填；不拦截手填——不存在的新目录仍可输入，下载时逐级自动创建。
 *  两条官方源码实证的雷区：①基类字段是 textInputEl 且不存在 inputEl（访问即 TypeError、
 *  点击回填整链路静默失效），必须自存引用；②基类默认 limit=100 截断列表，0 = 不限量 */
class FolderSuggest extends AbstractInputSuggest {
  constructor(app, inputEl, onPick, rootLabel) {
    super(app, inputEl);
    this._inputEl = inputEl;
    this._onPick = onPick;
    this._rootLabel = rootLabel || '/';
    this.limit = 0;
  }
  /** 深度优先收集全部目录（父目录在前，排序稳定），按输入过滤，不做数量截断 */
  getSuggestions(query) {
    const q = String(query || '').toLowerCase().replace(/^\/+|\/+$/g, '');
    const folders = [];
    const walk = (f) => {
      for (const c of f.children) {
        if (c.children) { folders.push(c); walk(c); }
      }
    };
    walk(this.app.vault.getRoot());
    const all = [{ xgpRoot: true, path: '' }].concat(folders);
    return q ? all.filter((x) => x.path.toLowerCase().includes(q)) : all;
  }
  renderSuggestion(item, el) {
    el.setText(item.xgpRoot ? this._rootLabel : item.path);
  }
  selectSuggestion(item) {
    this._inputEl.value = item.path;
    this.close();
    if (this._onPick) void this._onPick(item.path);
  }
}

/** 删除前核对清单：关闭/跳过一律按「不删」处理，本地文件保持不变 */
class DeletionReviewModal extends Modal {
  constructor(app, opts) {
    super(app);
    this.opts = opts;
  }
  onOpen() {
    const o = this.opts;
    const { contentEl } = this;
    contentEl.createDiv({ cls: 'setting-item-name', text: o.title });
    contentEl.createDiv({ cls: 'setting-item-description', text: o.desc });
    const list = contentEl.createDiv({ cls: 'xgp-del-list' });
    for (const p of o.paths.slice(0, 20)) list.createDiv({ cls: 'xgp-del-item', text: p });
    if (o.paths.length > 20) list.createDiv({ cls: 'xgp-del-item', text: o.more(o.paths.length - 20) });
    const bar = contentEl.createDiv({ cls: 'modal-button-container' });
    const skip = bar.createEl('button', { text: o.skip });
    skip.addEventListener('click', () => o.onResolve(false));
    const ok = bar.createEl('button', { cls: 'mod-cta', text: o.confirm });
    ok.addEventListener('click', () => o.onResolve(true));
  }
  onClose() {
    this.contentEl.empty();
    // 直接关闭（Esc/点遮罩）也算跳过：不合规的删除一律不执行
    if (this.opts) this.opts.onResolve(false);
  }
}

class GitPullSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
    this._cascadeSeq = 0; // 级联刷新轮次：快速连续切换时旧轮结果按 seq 作废
    this._cascadeLast = 0; // 上一轮级联刷新完成时间（display 自动刷新 30s 节流，防重绘循环）
    this._cascadeFailed = {}; // 级联键失败标记（repos/br/fo）→ 对应下拉注入「点击重试」项
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();
    const p = this.plugin;
    const s = p.settings;

    // 标准头（官方审核要求：设置页标题必须 Setting.setHeading，禁止 createEl('hX')）
    new Setting(containerEl).setName(p.t('setting_title')).setDesc(p.t('plugin_desc')).setHeading();

    // 1. 语言
    new Setting(containerEl)
      .setName(p.t('set_language'))
      .setDesc(p.t('set_language_desc'))
      .addDropdown((dd) => dd
        .addOption('zh', '中文')
        .addOption('en', 'English')
        .setValue(s.language)
        .onChange(async (v) => { s.language = v; await p.saveSettings(); this.display(); }));

    // 2. 平台
    const pf = s.profiles[s.platform] || {};
    new Setting(containerEl)
      .setName(p.t('set_platform'))
      .setDesc(p.t('set_platform_desc'))
      .addDropdown((dd) => {
        for (const cfg of PLATFORMS) dd.addOption(cfg.id, (cfg.id === 'gitcode' ? '🇨🇳 ' : '🌐 ') + cfg.name);
        dd.setValue(s.platform).onChange(async (v) => {
          s.platform = v;
          await p.saveSettings();
          this.display();
          void this.refreshCascade({ force: true }); // 新平台 → 实时重拉仓库/分支/目录
        });
      });

    // 3. Token（失焦保存 + 清下游缓存）
    new Setting(containerEl)
      .setName(p.t('set_token'))
      .setDesc(p.t('set_token_desc'))
      .addText((tx) => {
        tx.inputEl.type = 'password';
        tx.inputEl.addClass('xgp-wide');
        tx.setPlaceholder('token')
          .setValue(s.tokens[s.platform] || '')
          .onChange(async (v) => {
            s.tokens[s.platform] = v.trim();
            p.cacheClear('repos:');
            await p.saveSettings();
          });
        tx.inputEl.addEventListener('blur', () => { this.display(); void this.refreshCascade({ force: true }); });
      })
      .addExtraButton((btn) => btn
        .setIcon('file-text')
        .setTooltip(p.t('set_token_doc'))
        .onClick(() => {
          navigator.clipboard.writeText(p.platformCfg().tokenDoc);
          new Notice(p.t('notice_token_doc_copy'), 4000);
        }));

    // 4. 仓库（级联下拉：token 仓库列表 + 当前值兜底；切换后分支/子目录自动实时重拉）
    const repoSetting = new Setting(containerEl)
      .setName(p.t('set_repo'))
      .setDesc(p.t('set_repo_desc'));
    this.buildCascade(repoSetting, {
      key: 'repos',
      getValue: () => pf.repo || '',
      setValue: async (v) => {
        pf.repo = v;
        await p.saveSettings();
        // 切仓库：分支/子目录立即失效（下拉显示「加载中…」占位），按新仓库实时重拉
        p.cacheClear('branches:');
        p.cacheClear('folders:');
        this.display();
        void this.refreshCascade({ force: true, keys: ['br', 'fo'] });
      },
      placeholder: p.t('set_repo_placeholder'),
      getCached: () => p.cacheGet('repos:' + p.token()),
    });

    // 5. 分支
    const refSetting = new Setting(containerEl)
      .setName(p.t('set_ref'))
      .setDesc(p.t('set_ref_desc'));
    this.buildBranchCascade(refSetting);

    // 6. 子目录
    const rpSetting = new Setting(containerEl)
      .setName(p.t('set_remote_path'))
      .setDesc(p.t('set_remote_path_desc'));
    this.buildFolderCascade(rpSetting);

    // 7. 本地目标目录（FolderSuggest：点击/输入弹出库内目录建议，点击选中；保留手填新目录能力）
    new Setting(containerEl)
      .setName(p.t('set_local_path'))
      .setDesc(p.t('set_local_path_desc'))
      .addText((tx) => {
        tx.setPlaceholder('e.g. notes/remote')
          .setValue(pf.localPath || '')
          .onChange(async (v) => { pf.localPath = v; await p.saveSettings(); });
        new FolderSuggest(this.app, tx.inputEl, async (path) => { pf.localPath = path; await p.saveSettings(); }, p.t('suggest_root'));
      });

    // 8. 下载模式（单个下拉，二选一，无互斥）
    const platKey = Platform.isMobile ? 'mobile' : 'desktop';
    new Setting(containerEl)
      .setName(p.t('set_mode'))
      .setDesc(p.t('set_mode_desc'))
      .addDropdown((dd) => dd
        .addOption('clone', p.t('set_mode_clone'))
        .addOption('incremental', p.t('set_mode_incr'))
        .setValue(s.downloadMode[platKey] || 'clone')
        .onChange(async (v) => {
          s.downloadMode[platKey] = v;
          await p.saveSettings();
          this.display(); // 限速行随模式显隐
        }));

    // 9. 每分钟请求数（仅增量模式显示）
    if ((s.downloadMode[platKey] || 'clone') === 'incremental') {
      new Setting(containerEl)
        .setName(p.t('set_rpm'))
        .setDesc(p.t('set_rpm_desc'))
        .addText((tx) => {
          tx.inputEl.type = 'number';
          tx.inputEl.addClass('xgp-narrow');
          tx.setValue(String(s.ratePerMin[s.platform] != null ? s.ratePerMin[s.platform] : ''))
            .setPlaceholder(String(p.platformCfg().rpm))
            .onChange(async (v) => {
              const n = Number(v);
              s.ratePerMin[s.platform] = Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
              await p.saveSettings();
            });
        });
    }

    // 10. 过滤组
    new Setting(containerEl)
      .setName(p.t('set_obsidian'))
      .setDesc(p.t('set_obsidian_desc'))
      .addToggle((tg) => tg.setValue(!!s.allowObsidianOverwrite).onChange(async (v) => {
        s.allowObsidianOverwrite = v;
        await p.saveSettings();
        this.display(); // 重新渲染描述，明确当前风险状态
      }));

    new Setting(containerEl)
      .setName(p.t('set_exclude'))
      .setDesc(p.t('set_exclude_desc'))
      .addTextArea((tx) => {
        tx.inputEl.addClass('xgp-wide');
        tx.inputEl.rows = 3;
        tx.setValue(s.exclude || '')
          .setPlaceholder('*.log\ntmp/')
          .onChange(async (v) => { s.exclude = v; await p.saveSettings(); });
      });

    // 10.5 下载时保持屏幕常亮（Wake Lock 防自动锁屏；手动锁屏仍暂停，断点续传兜底）
    new Setting(containerEl)
      .setName(p.t('set_keep_awake'))
      .setDesc(p.t('set_keep_awake_desc'))
      .addToggle((tg) => tg.setValue(s.keepAwake).onChange(async (v) => { s.keepAwake = v; await p.saveSettings(); }));

    // 11. 立即拉取
    new Setting(containerEl)
      .setName(p.t('set_pull'))
      .setDesc(p.t('set_pull_desc'))
      .addButton((btn) => btn
        .setButtonText(p.t('pull_btn'))
        .setCta()
        .onClick(() => p.pull()));

    // 11.5 停止下载（中断插件全部下载操作：克隆/增量/清单获取/写盘前检查点）
    new Setting(containerEl)
      .setName(p.t('set_stop'))
      .setDesc(p.t('set_stop_desc'))
      .addButton((btn) => btn
        .setButtonText(p.t('set_stop'))
        .onClick(() => p.stopAll()));

    // 12. 使用文档
    new Setting(containerEl)
      .setName(p.t('set_docs'))
      .addExtraButton((btn) => btn
        .setIcon('github')
        .setTooltip(REPO_URL)
        .onClick(() => window.open(REPO_URL)));

    // 渲染完成后后台实时刷新级联列表（仓库/分支/目录）；30s 节流防重绘循环，交互路径走 force 绕过节流
    void this.refreshCascade();
  }

  /** 级联列表统一刷新：按依赖顺序串行 force 拉取（仓库→分支→子目录，上游 fetch 会级联清下游缓存，
   *  并行会互相踩），完成或失败后重绘。交互触发（force）绕过 30s 节流；display() 自动触发受节流约束
   *  防「display→拉取→重绘→再拉取」死循环；seq 守卫保证快速连续切换时旧轮结果作废不重绘。
   *  失败不打断链路（逐键标记 _cascadeFailed，对应下拉出现「点击重试」项），失败轮同样推进节流时间戳。 */
  async refreshCascade(opts = {}) {
    const keys = opts.keys || ['repos', 'br', 'fo'];
    if (!opts.force && Date.now() - this._cascadeLast < 30000) return;
    const seq = (this._cascadeSeq = this._cascadeSeq + 1);
    const p = this.plugin;
    const s = p.settings;
    const pf = s.profiles[s.platform] || {};
    const parts = (pf.repo || '').split('/');
    const owner = parts[0] || '';
    const repo = parts.slice(1).join('/');
    const chain = [];
    if (keys.includes('repos') && p.token()) chain.push(['repos', () => p.fetchRepoList(true)]);
    if (owner && repo && keys.includes('br')) chain.push(['br', () => p.fetchBranchList(owner, repo, true)]);
    if (owner && repo && keys.includes('fo')) chain.push(['fo', () => p.fetchFolderList(owner, repo, pf.ref, true)]);
    if (!chain.length) return;
    for (const [k, run] of chain) {
      if (seq !== this._cascadeSeq) return; // 新一轮触发 → 本轮过期中止
      try { await run(); delete this._cascadeFailed[k]; } catch (e) {
        this._cascadeFailed[k] = true;
        console.warn('[xu-git-pull] 级联列表刷新失败(' + k + '):', (e && e.message) || e);
      }
    }
    if (seq !== this._cascadeSeq) return;
    this._cascadeLast = Date.now();
    this.display();
  }

  /** 仓库级联：下拉（token 列表 + 当前值兜底）；缓存空注入「加载中…」、失败注入「点击重试」，
   *  特殊值（__xgp_loading__/__xgp_retry__）在 change 中拦截，不落入 setValue */
  buildCascade(setting, opts) {
    const current = opts.getValue();
    const cached = opts.getCached ? opts.getCached() : null;
    const hasData = !!(cached && cached.length);
    const list = hasData ? cached : (current ? [current] : []);
    const options = list.slice();
    if (!options.some((x) => x === '')) options.unshift(''); // 首项恒为空值（显示 placeholder，可主动清空）
    const special = this._cascadeFailed[opts.key] ? { v: '__xgp_retry__', label: this.plugin.t('cascade_retry') }
      : (!hasData && this.plugin.token()) ? { v: '__xgp_loading__', label: this.plugin.t('loading') } : null;
    setting.addDropdown((dd) => {
      for (const item of options) dd.addOption(item, item || opts.placeholder || ' ');
      if (special) dd.addOption(special.v, special.label);
      dd.selectEl.addClass('xgp-dropdown-wide');
      dd.setValue(current);
      dd.selectEl.addEventListener('change', async (ev) => {
        const v = ev.target.value;
        if (v === '__xgp_loading__') { dd.setValue(current); return; }
        if (v === '__xgp_retry__') { dd.setValue(current); void this.refreshCascade({ force: true, keys: [opts.key] }); return; }
        await opts.setValue(v);
      });
    });
  }

  buildBranchCascade(setting) {
    const p = this.plugin;
    const s = p.settings;
    const pf = s.profiles[s.platform] || {};
    const m = (pf.repo || '').split('/');
    const owner = m[0], repo = m.slice(1).join('/');
    const current = pf.ref || '';
    const cached = owner && repo ? p.cacheGet('branches:' + (p.token() ? 't' : 'a') + ':' + owner + '/' + repo) : null;
    const hasData = !!(cached && cached.length);
    const options = [{ v: '', label: p.t('set_ref_default') }].concat((hasData ? cached : []).map((b) => ({ v: b, label: b })));
    if (current && !options.some((o) => o.v === current)) options.push({ v: current, label: current });
    const special = this._cascadeFailed.br ? { v: '__xgp_retry__', label: p.t('cascade_retry') }
      : (!hasData && owner && repo) ? { v: '__xgp_loading__', label: p.t('loading') } : null;
    setting.addDropdown((dd) => {
      for (const o of options) dd.addOption(o.v, o.label);
      if (special) dd.addOption(special.v, special.label);
      dd.selectEl.addClass('xgp-dropdown-wide');
      dd.setValue(current);
      dd.selectEl.addEventListener('change', async (ev) => {
        const v = ev.target.value;
        if (v === '__xgp_loading__') { dd.setValue(current); return; }
        if (v === '__xgp_retry__') { dd.setValue(current); void this.refreshCascade({ force: true, keys: ['br'] }); return; }
        pf.ref = v;
        await p.saveSettings();
        // 分支变化 → 子目录立即失效并按新分支实时重拉
        p.cacheClear('folders:');
        this.display();
        void this.refreshCascade({ force: true, keys: ['fo'] });
      });
      if (!owner || !repo) dd.setDisabled(true);
    });
  }

  buildFolderCascade(setting) {
    const p = this.plugin;
    const s = p.settings;
    const pf = s.profiles[s.platform] || {};
    const m = (pf.repo || '').split('/');
    const owner = m[0], repo = m.slice(1).join('/');
    const current = pf.remotePath || '';
    const cached = owner && repo ? p.cacheGet('folders:' + (p.token() ? 't' : 'a') + ':' + owner + '/' + repo + '@' + (pf.ref || ':default')) : null;
    const hasData = !!(cached && cached.length);
    const options = [{ v: '', label: p.t('set_remote_root') }].concat((hasData ? cached : []).map((f) => ({ v: f, label: '/' + f })));
    if (current && !options.some((o) => o.v === current)) options.push({ v: current, label: '/' + current });
    const special = this._cascadeFailed.fo ? { v: '__xgp_retry__', label: p.t('cascade_retry') }
      : (!hasData && owner && repo) ? { v: '__xgp_loading__', label: p.t('loading') } : null;
    setting.addDropdown((dd) => {
      for (const o of options) dd.addOption(o.v, o.label);
      if (special) dd.addOption(special.v, special.label);
      dd.selectEl.addClass('xgp-dropdown-wide');
      dd.setValue(current);
      dd.selectEl.addEventListener('change', async (ev) => {
        const v = ev.target.value;
        if (v === '__xgp_loading__') { dd.setValue(current); return; }
        if (v === '__xgp_retry__') { dd.setValue(current); void this.refreshCascade({ force: true, keys: ['fo'] }); return; }
        pf.remotePath = v;
        await p.saveSettings();
      });
      if (!owner || !repo) dd.setDisabled(true);
    });
  }
}

// Obsidian 插件加载器约定：默认导出插件类本身；SettingTab 挂静态属性供加载器注册
GitPullPlugin.SettingTab = GitPullSettingTab;
// 纯函数挂静态属性，供 e2e 直接断言（运行时无副作用）
GitPullPlugin.normalizeSettings = normalizeSettings;
GitPullPlugin.compileGlob = compileGlob;
GitPullPlugin.matchAny = matchAny;
GitPullPlugin.sanitizeRelPath = sanitizeRelPath;
GitPullPlugin.isProtectedPath = isProtectedPath;
GitPullPlugin.DEFAULT_SETTINGS = DEFAULT_SETTINGS;
module.exports = GitPullPlugin;
