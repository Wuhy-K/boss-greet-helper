// BOSS直聘·收藏职位一键AI打招呼 —— Chrome/Edge 扩展版 content script
// 由 boss-greet-helper.user.js 改造而来：移除 GM_*，改用 chrome.storage / chrome.runtime.sendMessage
(async function () {
  'use strict';

  /* ============================================================
   * 0. Constants & storage helpers
   * ============================================================ */
  const COLLECT_URL = 'https://www.zhipin.com/web/geek/collect?tab=1';
  const K_CFG = 'bgh_cfg_v1';
  const K_STATE = 'bgh_state_v1';
  const K_DONE = 'bgh_done_v1';
  const K_LOG = 'bgh_log_v1';
  const K_MSG = 'bgh_recent_msg_v1';
  const K_FLAGS = 'bgh_flags_v2';

  /* ---- 扩展环境：chrome.storage.local 异步桥接 ---- */
  const HAS_CHROME_STORAGE = !!(typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local && chrome.runtime && chrome.runtime.sendMessage);
  const storageMem = {}; // 同步兜底缓存（首次异步读完成前使用）

  async function storageGet(key, def) {
    if (HAS_CHROME_STORAGE) {
      try {
        const o = await chrome.storage.local.get(key);
        const v = o[key];
        if (v === null || v === undefined) return def;
        return typeof v === 'string' ? JSON.parse(v) : v;
      } catch (e) { return def; }
    }
    if (typeof GM_getValue === 'function') {
      const v = GM_getValue(key, null);
      if (v === null || v === undefined) return def;
      return typeof v === 'string' ? JSON.parse(v) : v;
    }
    const s = localStorage.getItem(key);
    return s ? JSON.parse(s) : def;
  }

  async function storageSet(key, val) {
    const v = JSON.stringify(val);
    storageMem[key] = v;
    if (HAS_CHROME_STORAGE) {
      try { await chrome.storage.local.set({ [key]: v }); return; } catch (e) { /* fall through */ }
    }
    if (typeof GM_setValue === 'function') { GM_setValue(key, v); return; }
    localStorage.setItem(key, v);
  }

  const DEFAULT_RULES = [
    '结构（一段话，按顺序）：',
    '1. 以"您好，"开头，紧接着写可到岗时间与实习安排（可立即到岗、每周 4-5 天、连续 3 个月以上、开学后可持续）。',
    '2. 一句身份：xxx大学xxx专业 xxx届本科生。',
    '3. 从岗位名称 / JD 技能 / 职责里提炼 1-2 个匹配点，尽量引用 JD 原词，并对应"我的真实信息"里的技能或项目，说明为什么适合。',
    '4. 结尾固定："期待和您进一步沟通，谢谢～"。',
    '硬性要求：',
    '- 全文 120-{maxLen} 字，口语真诚；只使用"我的真实信息"，严禁编造公司、实习、奖项、年限。',
    '- 不提薪资，不问"还招人吗"，不用"贵司/贵公司"，不用"我对该岗位非常感兴趣"这类空话。',
    '- 不放链接，不用 emoji、不用 markdown、不加引号、不加标题；只输出招呼正文。',
    '- 岗位明显要求xxx等不相关专业时，用一句话说明专业背景并强调可迁移能力，不超过一句。'
  ].join('\n');

  const DEFAULT_PROFILE = [
    '【身份】xxx届本科在读，xxx大学xxx专业 xxx届本科生，长沙，可立即到岗，每周 4-5 天，连续 3 个月以上。',
    '【技能】xxx',
    '【AI】Prompt 工程、RAG 混合检索与规则重排、LangChain ReAct 工具调用、引用溯源、检索评测（Hit@K / MRR）。',
    '【项目】1) xxx',
    '2)xxx',
    '【作品】xxx',
    '【禁止】简历中不存在的内容一律不许编。'
  ].join('\n');

  const DEFAULT_CFG = {
    apiUrl: 'https://api.deepseek.com/v1/chat/completions',
    apiKey: '',
    model: 'deepseek-chat',
    temperature: 0.9,
    maxLen: 180,
    batchSize: 10,
    delayMin: 8,
    delayMax: 16,
    dailyLimit: 60,
    autoSend: true,
    skipChated: true,
    dryRun: false,
    ignoreDone: false,
    profile: DEFAULT_PROFILE,
    rules: DEFAULT_RULES
  };

  async function getRaw(key, def) {
    return await storageGet(key, def);
  }

  async function setRaw(key, val) {
    await storageSet(key, val);
  }

  async function getCfg() {
    const c = (await getRaw(K_CFG, {})) || {};
    return Object.assign({}, DEFAULT_CFG, c);
  }

  async function getState() {
    const s = await getRaw(K_STATE, null);
    if (!s || typeof s !== 'object') return { running: false, queue: [], cursor: 0 };
    if (!Array.isArray(s.queue)) s.queue = [];
    return s;
  }

  async function saveState(s) {
    await setRaw(K_STATE, s);
  }

  async function getDone() {
    const d = await getRaw(K_DONE, {});
    return d && typeof d === 'object' ? d : {};
  }

  /* Job flags: { jobId: { s: 'closed' | 'chated', t: timestamp } } */
  async function getFlags() {
    const f = await getRaw(K_FLAGS, {});
    return f && typeof f === 'object' ? f : {};
  }

  async function getFlag(jobId) {
    const f = await getFlags();
    return f[jobId] && f[jobId].s ? f[jobId].s : '';
  }

  async function markFlag(job, kind) {
    if (!job || !job.jobId) return;
    const flags = await getFlags();
    flags[job.jobId] = { s: kind, t: Date.now() };
    const keys = Object.keys(flags);
    if (keys.length > 2000) {
      keys.sort((a, b) => flags[a].t - flags[b].t).slice(0, keys.length - 2000).forEach((k) => delete flags[k]);
    }
    await setRaw(K_FLAGS, flags);
  }

  // "推荐岗位 / 推荐职位" on a collect card means the original job is gone and BOSS shows alternatives.
  const CLOSED_CARD_WORDS = ['已关闭', '已结束', '已下线', '停止招聘', '已停招', '不再招聘', '已过期', '推荐岗位', '推荐职位'];
  const CLOSED_PAGE_WORDS = [
    '职位已关闭', '该职位已关闭', '职位已停止招聘', '该职位已停止招聘', '已停止招聘',
    '职位不存在', '该职位不存在', '职位已下线', '该职位已下线', '该Boss已停止招聘',
    '该职位已过期', '职位已过期', '职位已失效', '该职位已失效', '已关闭该职位',
    '页面不存在', '你访问的页面不存在', '职位已被删除', '该职位已被删除'
  ];

  function findWord(text, words) {
    if (!text) return '';
    for (let i = 0; i < words.length; i++) {
      if (text.indexOf(words[i]) !== -1) return words[i];
    }
    return '';
  }

  function pageText() {
    return (document.body && document.body.innerText) || '';
  }

  function detectClosedPage(scope) {
    const root = scope || document.body;
    return findWord((root && root.innerText) || '', CLOSED_PAGE_WORDS);
  }

  // Closed job detection limited to the job detail area, to avoid false positives
  // from "similar jobs" cards on the right side of a valid detail page.
  function detectClosedDetail() {
    const scope = document.querySelector('.job-banner, .job-detail-box, .job-detail-container, .job-detail, .job-primary, .job-detail-header');
    const word = detectClosedPage(scope);
    if (word) return word;
    if (!scope) return detectClosedPage(document.body);
    return '';
  }

  function isLoginPage() {
    if (document.querySelector('.login-form, #login-form, [class*="login-container"], [class*="login-box"]')) return true;
    return /扫码登录|密码登录|短信登录/.test(pageText());
  }

  /* ============================================================
   * 1. Small utils
   * ============================================================ */
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const rand = (min, max) => {
    const a = Math.max(1, parseInt(min, 10) || 8);
    const b = Math.max(a + 1, parseInt(max, 10) || 16);
    return Math.floor(a + Math.random() * (b - a));
  };

  function waitFor(fn, timeout, interval) {
    const t0 = Date.now();
    const step = interval || 300;
    return new Promise((resolve) => {
      const tick = () => {
        let v = null;
        try {
          v = fn();
        } catch (e) {
          v = null;
        }
        if (v) return resolve(v);
        if (Date.now() - t0 > (timeout || 10000)) return resolve(null);
        setTimeout(tick, step);
      };
      tick();
    });
  }

  function pickText(root, sels, max) {
    if (!root) return '';
    for (let i = 0; i < sels.length; i++) {
      let el = null;
      try {
        el = root.querySelector(sels[i]);
      } catch (e) {
        el = null;
      }
      if (!el) continue;
      const t = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
      if (t) return t.slice(0, max || 80);
    }
    return '';
  }

  function cleanSalary(s) {
    if (!s) return '';
    const t = s.replace(/[\uE000-\uF8FF]/g, '').replace(/\s+/g, '').trim();
    return t.length >= 2 && /[0-9Kk千万元\-]/.test(t) ? t : '';
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  const PAGES = {
    collect: () => /^\/web\/geek\/collect/.test(location.pathname),
    detail: () => /^\/job_detail\//.test(location.pathname),
    chat: () => /^\/web\/geek\/chat/.test(location.pathname)
  };

  function canCollectHere() {
    if (PAGES.detail() || PAGES.chat()) return false;
    if (PAGES.collect()) return true;
    return document.querySelectorAll('a[href*="/job_detail/"]').length >= 2;
  }

  function detectBlock() {
    const t = (document.body && document.body.innerText) || '';
    const keys = ['今日沟通人数已达上限', '操作过于频繁', '账号存在异常', '请完成验证'];
    for (let i = 0; i < keys.length; i++) {
      if (t.indexOf(keys[i]) !== -1) return keys[i];
    }
    return '';
  }

  /* ============================================================
   * 2. Logger
   * ============================================================ */
  const LOGS = [];
  let logBox = null;

  function log(msg, level) {
    const line = { t: new Date().toLocaleTimeString(), m: String(msg), l: level || 'info' };
    LOGS.push(line);
    if (LOGS.length > 120) LOGS.shift();
    setRaw(K_LOG, LOGS.slice(-120)); // fire-and-forget
    if (logBox) appendLogLine(line);
  }

  function appendLogLine(line) {
    if (!logBox) return;
    const div = document.createElement('div');
    div.className = 'bgh-log-line bgh-log-' + (line.l || 'info');
    div.textContent = '[' + line.t + '] ' + line.m;
    logBox.appendChild(div);
    while (logBox.childNodes.length > 150) logBox.removeChild(logBox.firstChild);
    logBox.scrollTop = logBox.scrollHeight;
  }

  /* ============================================================
   * 3. UI
   * ============================================================ */
  const CSS = [
    '#bgh-panel{position:fixed;left:16px;bottom:16px;width:334px;z-index:2147483000;background:#fff;color:#1f2329;',
    'font-family:-apple-system,BlinkMacSystemFont,"Microsoft YaHei",sans-serif;font-size:12px;line-height:1.5;',
    'border:1px solid #e5e7eb;border-radius:10px;box-shadow:0 10px 30px rgba(0,0,0,.16);overflow:hidden}',
    '#bgh-panel *{box-sizing:border-box}',
    '#bgh-panel .bgh-head{display:flex;align-items:center;gap:6px;padding:8px 10px;cursor:move;user-select:none;',
    'background:linear-gradient(90deg,#00bebd,#00a0a8);color:#fff;font-weight:600}',
    '#bgh-panel .bgh-head .bgh-badge{margin-left:auto;font-weight:400;font-size:11px;background:rgba(255,255,255,.22);',
    'padding:1px 7px;border-radius:10px;max-width:120px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}',
    '#bgh-panel .bgh-min{cursor:pointer;padding:0 2px;font-weight:400}',
    '#bgh-panel.bgh-collapsed .bgh-body{display:none}',
    '#bgh-panel .bgh-body{padding:9px 10px 10px;max-height:72vh;overflow-y:auto}',
    '#bgh-panel .bgh-status{font-size:12px;color:#00a0a8;font-weight:600;margin-bottom:2px}',
    '#bgh-panel .bgh-current{color:#5b6570;font-size:11px;margin-bottom:6px;word-break:break-all}',
    '#bgh-panel .bgh-sec-title{cursor:pointer;color:#00a0a8;font-size:11px;margin:6px 0 4px;user-select:none}',
    '#bgh-panel .bgh-adv{display:none;border-top:1px dashed #e5e7eb;padding-top:6px}',
    '#bgh-panel .bgh-adv.open{display:block}',
    '#bgh-panel .bgh-grid{display:grid;grid-template-columns:1fr 1fr;gap:5px 6px}',
    '#bgh-panel .bgh-field{display:flex;flex-direction:column;gap:2px}',
    '#bgh-panel .bgh-field.bgh-full{grid-column:1 / -1}',
    '#bgh-panel .bgh-field label{font-size:11px;color:#6b7280}',
    '#bgh-panel input[type=text],#bgh-panel input[type=password],#bgh-panel input[type=number],#bgh-panel textarea{',
    'width:100%;border:1px solid #dcdfe6;border-radius:5px;padding:3px 6px;font-size:11px;color:#1f2329;',
    'background:#fff;outline:none;font-family:inherit}',
    '#bgh-panel input:focus,#bgh-panel textarea:focus{border-color:#00bebd}',
    '#bgh-panel textarea{resize:vertical;min-height:52px;line-height:1.45}',
    '#bgh-panel .bgh-checks{display:flex;flex-wrap:wrap;gap:4px 10px;margin:6px 0 2px;font-size:11px;color:#4b5563}',
    '#bgh-panel .bgh-checks label{display:flex;align-items:center;gap:3px;cursor:pointer}',
    '#bgh-panel .bgh-btns{display:flex;gap:6px;margin-top:8px}',
    '#bgh-panel .bgh-btn{flex:1;border:1px solid #dcdfe6;background:#f7f8fa;color:#374151;border-radius:5px;',
    'padding:5px 0;font-size:11px;cursor:pointer;font-family:inherit}',
    '#bgh-panel .bgh-btn:hover{background:#eef1f4}',
    '#bgh-panel .bgh-btn.primary{background:#00bebd;border-color:#00bebd;color:#fff;font-weight:600}',
    '#bgh-panel .bgh-btn.primary:hover{background:#00a8a7}',
    '#bgh-panel .bgh-btn.danger{color:#e5484d;border-color:#f3c2c4;background:#fff5f5}',
    '#bgh-panel .bgh-log{margin-top:8px;height:110px;overflow-y:auto;background:#0f1720;color:#c6d0da;border-radius:6px;',
    'padding:5px 6px;font-size:10.5px;line-height:1.5;font-family:Consolas,Menlo,monospace;word-break:break-all}',
    '#bgh-panel .bgh-log-warn{color:#ffd479}',
    '#bgh-panel .bgh-log-err{color:#ff8f8f}',
    '#bgh-panel .bgh-hint{font-size:10.5px;color:#9aa3ad;margin-top:6px;line-height:1.45}',
    '.bgh-modal{position:fixed;inset:0;z-index:2147483001;background:rgba(15,23,32,.45);display:flex;',
    'align-items:center;justify-content:center;font-family:-apple-system,"Microsoft YaHei",sans-serif}',
    '.bgh-modal-box{width:400px;background:#fff;border-radius:10px;padding:14px 16px;box-shadow:0 20px 50px rgba(0,0,0,.25)}',
    '.bgh-modal-title{font-size:13px;font-weight:600;color:#1f2329}',
    '.bgh-modal-sub{font-size:11px;color:#8b949e;margin:3px 0 8px}',
    '.bgh-modal textarea{width:100%;border:1px solid #dcdfe6;border-radius:6px;padding:6px 8px;font-size:12px;',
    'line-height:1.5;resize:vertical;font-family:inherit;outline:none}',
    '.bgh-modal .bgh-modal-btns{display:flex;gap:8px;margin-top:10px}',
    '.bgh-modal .bgh-btn{flex:1;border:1px solid #dcdfe6;background:#f7f8fa;color:#374151;border-radius:5px;padding:6px 0;font-size:12px;cursor:pointer}',
    '.bgh-modal .bgh-btn.primary{background:#00bebd;border-color:#00bebd;color:#fff}',
    '.bgh-modal .bgh-btn.danger{color:#e5484d;border-color:#f3c2c4;background:#fff5f5}'
  ].join('');

  const PANEL_HTML = [
    '<div class="bgh-head" id="bgh-head">',
    '<span>BOSS 一键打招呼</span>',
    '<span class="bgh-badge" id="bgh-badge">待机</span>',
    '<span class="bgh-min" id="bgh-min" title="收起/展开">—</span>',
    '</div>',
    '<div class="bgh-body" id="bgh-body">',
    '<div class="bgh-status" id="bgh-status">未开始</div>',
    '<div class="bgh-current" id="bgh-current">当前页面：-</div>',
    '<div class="bgh-sec-title" id="bgh-adv-toggle">接口与话术规则设置 ▾</div>',
    '<div class="bgh-adv" id="bgh-adv">',
    '<div class="bgh-grid">',
    '<div class="bgh-field bgh-full"><label>API 地址（OpenAI 兼容）</label><input type="text" id="bgh-cfg-apiUrl" autocomplete="off" spellcheck="false" placeholder="https://api.deepseek.com/v1/chat/completions"></div>',
    '<div class="bgh-field bgh-full"><label>API Key</label><input type="password" id="bgh-cfg-apiKey" autocomplete="new-password" data-lpignore="true" data-1p-ignore="true" spellcheck="false" placeholder="sk-..."></div>',
    '<div class="bgh-field"><label>模型</label><input type="text" id="bgh-cfg-model" autocomplete="off" spellcheck="false" placeholder="deepseek-chat"></div>',
    '<div class="bgh-field"><label>字数上限</label><input type="number" id="bgh-cfg-maxLen" min="30" max="300"></div>',
    '<div class="bgh-field"><label>本批数量</label><input type="number" id="bgh-cfg-batchSize" min="1" max="100"></div>',
    '<div class="bgh-field"><label>每日上限</label><input type="number" id="bgh-cfg-dailyLimit" min="1" max="100"></div>',
    '<div class="bgh-field"><label>间隔最小(秒)</label><input type="number" id="bgh-cfg-delayMin" min="3" max="120"></div>',
    '<div class="bgh-field"><label>间隔最大(秒)</label><input type="number" id="bgh-cfg-delayMax" min="4" max="180"></div>',
    '<div class="bgh-field bgh-full"><label>我的真实信息（简历要点，禁止编造）</label><textarea id="bgh-cfg-profile" rows="5"></textarea></div>',
    '<div class="bgh-field bgh-full"><label>话术规则（{maxLen} 会被替换为字数上限）</label><textarea id="bgh-cfg-rules" rows="6"></textarea></div>',
    '</div>',
    '<div class="bgh-checks">',
    '<label><input type="checkbox" id="bgh-cfg-autoSend"> 自动发送（不逐条确认）</label>',
    '<label><input type="checkbox" id="bgh-cfg-skipChated"> 有聊天记录就跳过（已关闭总是跳过）</label>',
    '<label><input type="checkbox" id="bgh-cfg-dryRun"> 演练（只生成不发送）</label>',
    '<label><input type="checkbox" id="bgh-cfg-ignoreDone"> 忽略本地记录</label>',
    '</div>',
    '</div>',
    '<div class="bgh-btns">',
    '<button class="bgh-btn primary" id="bgh-start">开始打招呼</button>',
    '<button class="bgh-btn" id="bgh-stop">停止</button>',
    '</div>',
    '<div class="bgh-btns">',
    '<button class="bgh-btn" id="bgh-save">保存配置</button>',
    '<button class="bgh-btn" id="bgh-test">测试 API</button>',
    '<button class="bgh-btn danger" id="bgh-clear-key">清空 Key</button>',
    '</div>',
    '<div class="bgh-btns">',
    '<button class="bgh-btn" id="bgh-diag">诊断当前页面（导出结构）</button>',
    '</div>',
    '<div class="bgh-log" id="bgh-log"></div>',
    '<div class="bgh-hint">判断规则：卡片显示「推荐职位/已关闭」→ 跳过；按钮「立即沟通」→ 正常投递；按钮「继续沟通」→ 打开会话看记录，有真实聊天记录才跳过，只有 PK/职位卡片这类系统消息则正常投递。<br>频率过高有风控风险，建议间隔 ≥8 秒、每批 ≤20 个。</div>',
    '</div>'
  ].join('');

  const CFG_KEYS = ['apiUrl', 'apiKey', 'model', 'maxLen', 'batchSize', 'dailyLimit', 'delayMin', 'delayMax', 'profile', 'rules'];
  const CFG_BOOLS = ['autoSend', 'skipChated', 'dryRun', 'ignoreDone'];

  function mount() {
    if (document.getElementById('bgh-panel')) return;
    const style = document.createElement('style');
    style.textContent = CSS;
    (document.head || document.documentElement).appendChild(style);

    const panel = document.createElement('div');
    panel.id = 'bgh-panel';
    panel.innerHTML = PANEL_HTML;
    document.body.appendChild(panel);

    logBox = panel.querySelector('#bgh-log');
    LOGS.length = 0;
    getRaw(K_LOG, []).then((saved) => {
      if (Array.isArray(saved)) saved.forEach((l) => { LOGS.push(l); appendLogLine(l); });
    });

    getCfg().then((cfg) => fillUI(cfg));
    bindUI(panel);
    makeDraggable(panel);
    // Keep the panel collapsed outside the collect page to avoid blocking the chat editor.
    if (!PAGES.collect()) panel.classList.add('bgh-collapsed');
    getState().then((st) => renderState(st));
  }

  function fillUI(cfg) {
    CFG_KEYS.forEach((k) => {
      const el = document.getElementById('bgh-cfg-' + k);
      if (el) el.value = cfg[k] == null ? '' : cfg[k];
    });
    CFG_BOOLS.forEach((k) => {
      const el = document.getElementById('bgh-cfg-' + k);
      if (el) el.checked = !!cfg[k];
    });
  }

  async function saveCfgFromUI() {
    const cfg = await getCfg();
    CFG_KEYS.forEach((k) => {
      const el = document.getElementById('bgh-cfg-' + k);
      if (!el) return;
      const num = ['maxLen', 'batchSize', 'dailyLimit', 'delayMin', 'delayMax'].indexOf(k) !== -1;
      cfg[k] = num ? (parseInt(el.value, 10) || DEFAULT_CFG[k]) : el.value.trim();
    });
    CFG_BOOLS.forEach((k) => {
      const el = document.getElementById('bgh-cfg-' + k);
      if (el) cfg[k] = el.checked;
    });
    ['apiUrl', 'apiKey', 'model'].forEach((k) => {
      const el = document.getElementById('bgh-cfg-' + k);
      if (!el) return;
      const cleaned = cleanAscii(cfg[k]);
      if (cleaned !== cfg[k]) {
        el.value = cleaned;
        cfg[k] = cleaned;
        log((k === 'apiKey' ? 'API Key' : k) + ' 含中文/全角/空格等非 ASCII 字符，已自动清理，请核对后重试', 'warn');
      }
    });
    if (cfg.apiKey.length > 300) {
      log('API Key 长度异常（' + cfg.apiKey.length + ' 字符），不是合法的 Key，已自动清空', 'err');
      cfg.apiKey = '';
      const el = document.getElementById('bgh-cfg-apiKey');
      if (el) el.value = '';
    }
    await setRaw(K_CFG, cfg);
    return cfg;
  }

  function bindUI(panel) {
    panel.querySelector('#bgh-adv-toggle').addEventListener('click', () => {
      const adv = panel.querySelector('#bgh-adv');
      const open = adv.classList.toggle('open');
      panel.querySelector('#bgh-adv-toggle').textContent = open ? '接口与话术规则设置 ▴' : '接口与话术规则设置 ▾';
    });
    panel.querySelector('#bgh-min').addEventListener('click', () => {
      panel.classList.toggle('bgh-collapsed');
    });
    panel.querySelector('#bgh-save').addEventListener('click', () => {
      saveCfgFromUI();
      log('配置已保存');
    });
    panel.querySelector('#bgh-start').addEventListener('click', () => {
      startRun().catch((e) => log('启动失败：' + e.message, 'err'));
    });
    panel.querySelector('#bgh-stop').addEventListener('click', () => stopRun('手动停止'));
    panel.querySelector('#bgh-test').addEventListener('click', () => testApi().catch((e) => log('测试失败：' + e.message, 'err')));
    panel.querySelector('#bgh-clear-key').addEventListener('click', async () => {
      const cfg = await getCfg();
      cfg.apiKey = '';
      await setRaw(K_CFG, cfg);
      const el = document.getElementById('bgh-cfg-apiKey');
      if (el) el.value = '';
      log('已清空 API Key，请重新粘贴');
    });
    panel.querySelector('#bgh-diag').addEventListener('click', () => {
      showDiagnostics().catch((e) => log('诊断失败：' + e.message, 'err'));
    });
  }

  function makeDraggable(panel) {
    const head = panel.querySelector('#bgh-head');
    let sx = 0, sy = 0, ox = 0, oy = 0, dragging = false;
    head.addEventListener('mousedown', (e) => {
      if (e.target.id === 'bgh-min') return;
      dragging = true;
      const r = panel.getBoundingClientRect();
      sx = e.clientX; sy = e.clientY; ox = r.left; oy = r.top;
      panel.style.left = r.left + 'px';
      panel.style.top = r.top + 'px';
      panel.style.right = 'auto';
      panel.style.bottom = 'auto';
      e.preventDefault();
    });
    document.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      panel.style.left = Math.max(0, ox + e.clientX - sx) + 'px';
      panel.style.top = Math.max(0, oy + e.clientY - sy) + 'px';
    });
    document.addEventListener('mouseup', () => { dragging = false; });
  }

  function setStatus(text, badge) {
    const s = document.getElementById('bgh-status');
    const b = document.getElementById('bgh-badge');
    if (s) s.textContent = text;
    if (b) b.textContent = badge || text;
  }

  function renderState(st) {
    if (!document.getElementById('bgh-status')) return;
    const total = st.queue ? st.queue.length : 0;
    const cur = st.queue ? st.queue[st.cursor] : null;
    todayGreetCount().then((today) => {
      if (st.running && total) {
        setStatus('运行中 ' + Math.min(st.cursor + 1, total) + '/' + total, '运行中');
        const c = document.getElementById('bgh-current');
        if (c) c.textContent = '当前：' + ((cur && cur.title) || '-') + '（今日已发 ' + today + '）';
      } else {
        setStatus('待机', '待机');
        const c = document.getElementById('bgh-current');
        if (c) c.textContent = '当前页面：' + (PAGES.collect() ? '收藏职位页' : PAGES.detail() ? '岗位详情页' : PAGES.chat() ? '聊天页' : location.pathname) + '（今日已发 ' + today + '）';
      }
    });
    const btn = document.getElementById('bgh-start');
    if (btn) btn.textContent = canCollectHere() ? '开始打招呼' : '打开收藏页并开始';
  }

  async function todayGreetCount() {
    const done = await getDone();
    const today = new Date().toDateString();
    return Object.keys(done).filter((k) => new Date(done[k]).toDateString() === today).length;
  }

  /* ============================================================
   * 4. LLM
   * ============================================================ */
  // HTTP header values must be ASCII; pasted keys often carry Chinese/full-width
  // characters (quotes, spaces, notes) that break header construction.
  function cleanAscii(v) {
    return String(v == null ? '' : v).replace(/[^\x21-\x7E]/g, '');
  }

  // Accept base URLs like "https://api.deepseek.com", ".../v1" or ".../v1/chat/completions"
  function normalizeApiUrl(raw) {
    let u = String(raw || '').trim().replace(/\s+/g, '');
    if (!u) return '';
    if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
    u = u.replace(/\/+$/, '');
    if (/\/chat\/completions$/i.test(u)) return u;
    if (/\/v\d+(\.\d+)?$/i.test(u)) return u + '/chat/completions';
    let path = '';
    try {
      path = new URL(u).pathname.replace(/\/+$/, '');
    } catch (e) {
      path = '';
    }
    if (!path || path === '/') return u + '/v1/chat/completions';
    return u + '/chat/completions';
  }

  // 扩展环境：通过 background service worker 转发跨域请求（绕过 CORS）；
  // 油猴/普通环境：回退到 GM_xmlhttpRequest 或页面 fetch。
  function httpPostJson(url, headers, body, timeout) {
    return new Promise((resolve, reject) => {
      if (HAS_CHROME_STORAGE) {
        try {
          chrome.runtime.sendMessage({ type: 'bghHttpPost', url: url, headers: headers, body: body, timeout: timeout || 60000 }, (resp) => {
            if (chrome.runtime.lastError) {
              // background 不可达时回退到 fetch
              fetch(url, { method: 'POST', headers: headers, body: body })
                .then(async (r) => resolve({ status: r.status, text: await r.text() }))
                .catch(reject);
              return;
            }
            if (!resp) return reject(new Error('background 无响应'));
            if (resp.error) return reject(new Error(resp.error));
            resolve({ status: resp.status, text: resp.text });
          });
          return;
        } catch (e) { /* fall through */ }
      }
      if (typeof GM_xmlhttpRequest === 'function') {
        GM_xmlhttpRequest({
          method: 'POST',
          url: url,
          headers: headers,
          data: body,
          timeout: timeout || 60000,
          onload: (r) => resolve({ status: r.status, text: r.responseText }),
          onerror: (r) => reject(new Error('网络请求失败' + (r && (r.error || r.statusText) ? '：' + (r.error || r.statusText) : ''))),
          ontimeout: () => reject(new Error('请求超时'))
        });
      } else {
        fetch(url, { method: 'POST', headers: headers, body: body })
          .then(async (r) => resolve({ status: r.status, text: await r.text() }))
          .catch(reject);
      }
    });
  }

  async function callLLM(messages, cfg) {
    const url = normalizeApiUrl(cfg.apiUrl);
    if (!url) throw new Error('未填写 API 地址');
    const rawKey = String(cfg.apiKey || '');
    const key = cleanAscii(rawKey);
    if (key !== rawKey.trim()) log('API Key 中含中文/全角/空格等非 ASCII 字符，已自动清理', 'warn');
    if (key.length > 300) {
      throw new Error('API Key 长度异常（' + key.length + ' 字符），不是合法的 Key，请点「清空 Key」后重新粘贴');
    }
    if (key && key.length < 10) {
      throw new Error('API Key 太短（' + key.length + ' 字符），请检查是否粘贴完整');
    }
    const headers = { 'Content-Type': 'application/json' };
    if (key) headers.Authorization = 'Bearer ' + key;
    const payload = JSON.stringify({
      model: cleanAscii(cfg.model) || 'deepseek-chat',
      messages: messages,
      temperature: Number(cfg.temperature) || 0.9,
      max_tokens: 500,
      stream: false
    });
    let res = null;
    try {
      res = await httpPostJson(url, headers, payload, 60000);
    } catch (e) {
      // Fallback: some environments block GM_xmlhttpRequest; page fetch works only
      // when the API server allows CORS.
      try {
        const r = await fetch(url, { method: 'POST', headers: headers, body: payload });
        res = { status: r.status, text: await r.text() };
        log('GM 请求失败，已用页面 fetch 重试成功', 'warn');
      } catch (e2) {
        throw new Error(e.message + '，备用 fetch 也失败：' + e2.message + '（请求地址 ' + url + '）');
      }
    }
    let data = null;
    try {
      data = JSON.parse(res.text);
    } catch (e) {
      throw new Error('返回不是 JSON（HTTP ' + res.status + '）：' + String(res.text).slice(0, 100) + '，请求地址 ' + url);
    }
    if (data.error) throw new Error((data.error.message || JSON.stringify(data.error).slice(0, 120)) + '，请求地址 ' + url);
    if (res.status >= 400) throw new Error('HTTP ' + res.status + '，请求地址 ' + url);
    const choice = data.choices && data.choices[0];
    const content = choice && ((choice.message && choice.message.content) || choice.text);
    if (!content) throw new Error('返回内容为空，请求地址 ' + url);
    return String(content);
  }

  function buildMessages(job, cfg) {
    const rules = String(cfg.rules || '').replace(/\{maxLen\}/g, String(cfg.maxLen || 100));
    const system = '你是求职者本人，正在 BOSS 直聘给招聘方发第一条打招呼消息。必须遵守以下规则：\n' + rules + '\n\n输出要求：只输出消息正文，不要任何解释、前缀、序号、引号或 emoji。';
    const lines = [
      '岗位：' + (job.title || '未知'),
      '公司：' + (job.company || '未知'),
      job.salary ? '薪资：' + job.salary : '',
      '职位描述：' + (job.jd ? String(job.jd).slice(0, 1200) : '（未获取到，只能依据岗位名称概括，不要编造具体业务）')
    ].filter(Boolean);
    const user = lines.join('\n') + '\n\n我的真实信息：\n' + (cfg.profile || '') + '\n\n请生成一条不超过 ' + (cfg.maxLen || 100) + ' 字的打招呼消息。';
    return [
      { role: 'system', content: system },
      { role: 'user', content: user }
    ];
  }

  function sanitizeMessage(raw, maxLen) {
    let t = String(raw == null ? '' : raw).trim();
    t = t.replace(/^```[a-z]*\s*/i, '').replace(/```$/g, '');
    t = t.replace(/^(话术|消息|打招呼语|回复|招呼语)\s*[:：]\s*/, '');
    t = t.replace(/^["'“”‘’「」]+|["'“”‘’「」]+$/g, '');
    t = t.replace(/\s*\n+\s*/g, ' ');
    t = t.replace(/\s{2,}/g, ' ');
    t = t.replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, '');
    const limit = Math.max(20, parseInt(maxLen, 10) || 180);
    if (t.length > limit) {
      const cut = t.slice(0, limit);
      // Prefer cutting on a sentence end; never leave a dangling comma.
      const endIdx = Math.max(cut.lastIndexOf('。'), cut.lastIndexOf('！'), cut.lastIndexOf('？'), cut.lastIndexOf('；'));
      const commaIdx = Math.max(cut.lastIndexOf('，'), cut.lastIndexOf(','));
      if (endIdx > limit * 0.55) {
        t = cut.slice(0, endIdx + 1);
      } else if (commaIdx > limit * 0.7) {
        t = cut.slice(0, commaIdx) + '。';
      } else {
        t = cut;
      }
      t = t.replace(/[，、；：,;:\s]+$/, '');
    }
    return t.trim();
  }

  async function recentMsgs() {
    const arr = await getRaw(K_MSG, []);
    return Array.isArray(arr) ? arr : [];
  }

  async function pushRecentMsg(msg) {
    const arr = await recentMsgs();
    arr.push(msg);
    while (arr.length > 30) arr.shift();
    await setRaw(K_MSG, arr);
  }

  async function isDuplicate(msg) {
    const norm = (s) => String(s).replace(/[\s，。！？；、,.!?;]/g, '');
    const n = norm(msg);
    const arr = await recentMsgs();
    return arr.some((m) => norm(m) === n);
  }

  function templateMessage(job, cfg) {
    const parts = String(cfg.profile || '').split(/[\n，。；]/).filter((s) => s.trim().length >= 4);
    const who = parts.length ? parts[0].trim().slice(0, 18) : '应届求职者';
    const jobName = job.title || '这个岗位';
    const company = job.company ? job.company + '的' : '';
    return sanitizeMessage('您好，我是' + who + '，看到' + company + jobName + '，方向和我比较匹配，方便的话想和您聊两句了解下具体工作内容。', cfg.maxLen);
  }

  async function genMessage(job) {
    const cfg = await getCfg();
    if (!cfg.apiKey || !cfg.apiUrl) {
      log('未配置 API，使用本地模板话术', 'warn');
      return templateMessage(job, cfg);
    }
    const messages = buildMessages(job, cfg);
    for (let i = 0; i < 2; i++) {
      try {
        const raw = await callLLM(messages, cfg);
        const msg = sanitizeMessage(raw, cfg.maxLen);
        if (!msg) throw new Error('模型返回为空');
        if (await isDuplicate(msg)) {
          log('生成内容与历史重复，重新生成一次', 'warn');
          messages.push({ role: 'user', content: '这条和之前发过的重复了，请换一种表达，规则保持不变，只输出正文。' });
          continue;
        }
        return msg;
      } catch (e) {
        log('API 调用失败：' + e.message, 'warn');
        if (i === 1) break;
        await sleep(1200);
      }
    }
    return templateMessage(job, cfg);
  }

  async function testApi() {
    const cfg = await saveCfgFromUI();
    if (!cfg.apiKey) return log('请先填写 API Key', 'warn');
    setStatus('测试 API 中…');
    log('请求地址：' + normalizeApiUrl(cfg.apiUrl) + '，模型：' + cfg.model);
    log('Key 校验：长度 ' + cfg.apiKey.length + '，以 sk- 开头：' + (cfg.apiKey.indexOf('sk-') === 0 ? '是' : '否'));
    try {
      const msg = await callLLM(buildMessages({ title: '数据分析实习生', company: '某科技公司', jd: '负责业务数据取数与报表，熟悉 SQL 与 Python 数据分析。' }, cfg), cfg);
      log('API 正常，示例输出：' + sanitizeMessage(msg, 200));
    } catch (e) {
      log('API 测试失败：' + e.message, 'err');
      log('排查顺序：1) URL 是否为 OpenAI 兼容接口 2) Key 是否有效 3) 代理/VPN 是否挡住了该域名 4) 余额是否为 0', 'warn');
    }
    setStatus('待机');
  }

  /* ============================================================
   * 4.1 Page diagnostics (works without DevTools)
   * ============================================================ */
  async function collectDiagnostics() {
    const out = { url: location.href, time: new Date().toLocaleString(), page: '' };
    if (PAGES.chat()) {
      out.page = 'chat';
      const scope = chatScopeEl() || document.body;
      out.scopeClass = String(scope.className || '');
      out.messages = Array.prototype.slice.call(scope.querySelectorAll('.message-item')).slice(0, 20).map((el) => {
        const tEl = el.querySelector('.message-content .text') || el.querySelector('.message-content');
        return {
          cls: String(el.className || ''),
          hasCard: !!el.querySelector('.message-card-wrap, .message-card'),
          text: ((tEl && (tEl.innerText || tEl.textContent)) || '').replace(/\s+/g, ' ').trim().slice(0, 40)
        };
      });
      out.header = ((document.querySelector('.chat-job, .chat-header, .chat-title') || {}).innerText || '').replace(/\s+/g, ' ').trim().slice(0, 60);
      out.jobCardTitle = chatDisplayedJobTitle();
      out.stat = chatMessageStats();
    } else if (PAGES.detail()) {
      out.page = 'detail';
      const btn = findStartChatBtn();
      out.title = cleanTitle(pickText(document, ['.job-banner .name h1', '.job-banner .name', 'h1'], 60));
      out.btnText = btn ? (btn.textContent || '').trim() : '';
      out.sidebarCards = Array.prototype.slice.call(document.querySelectorAll('a[href*="/job_detail/"]')).slice(0, 5)
        .map((a) => ((a.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 30)));
    } else {
      out.page = 'list';
      const seen = new Set();
      const cards = [];
      let anchors = Array.prototype.slice.call(document.querySelectorAll('.item-boss a[href*="/job_detail/"]'));
      if (!anchors.length) anchors = Array.prototype.slice.call(document.querySelectorAll('a[href*="/job_detail/"]'));
      for (let i = 0; i < anchors.length && cards.length < 6; i++) {
        const a = anchors[i];
        const m = (a.getAttribute('href') || '').match(/job_detail\/([^/?#]+)\.html/);
        if (!m) continue;
        const card = closestCard(a);
        if (!card || seen.has(card) || !isVisibleEl(card)) continue;
        seen.add(card);
        try {
          card.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
          card.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false }));
          card.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
        } catch (e) {
          /* ignore */
        }
        await sleep(260);
        cards.push({
          jobId: m[1],
          cardCls: String(card.className || ''),
          title: pickText(card, ['.job-name', '[class*="job-name"]'], 30),
          text: ((card.innerText || '').replace(/\s+/g, ' ').trim()).slice(0, 80),
          btns: Array.prototype.slice.call(card.querySelectorAll('a,button,span'))
            .map((b) => ((b.textContent || '').trim()))
            .filter((t) => t && t.length <= 8).slice(0, 8),
          opText: findOpText(card)
        });
      }
      out.cards = cards;
    }
    return out;
  }

  function showTextModal(title, text) {
    const wrap = document.createElement('div');
    wrap.className = 'bgh-modal';
    wrap.innerHTML =
      '<div class="bgh-modal-box" style="width:560px">' +
      '<div class="bgh-modal-title">' + escapeHtml(title) + '</div>' +
      '<textarea id="bgh-diag-text" rows="14" style="margin-top:8px"></textarea>' +
      '<div class="bgh-modal-btns">' +
      '<button class="bgh-btn primary" data-act="copy">复制</button>' +
      '<button class="bgh-btn" data-act="close">关闭</button>' +
      '</div></div>';
    document.body.appendChild(wrap);
    const ta = wrap.querySelector('#bgh-diag-text');
    ta.value = text;
    wrap.addEventListener('click', (e) => {
      const act = e.target && e.target.getAttribute && e.target.getAttribute('data-act');
      if (!act) return;
      if (act === 'copy') {
        try {
          ta.select();
          document.execCommand('copy');
          log('诊断结果已复制到剪贴板');
        } catch (err) {
          log('复制失败，请手动全选复制', 'warn');
        }
        return;
      }
      wrap.remove();
    });
  }

  async function showDiagnostics() {
    setStatus('诊断中…');
    try {
      const data = await collectDiagnostics();
      const json = JSON.stringify(data, null, 1);
      log('诊断结果已生成（' + data.page + ' 页），请复制弹窗文本');
      showTextModal('页面诊断结果（点复制后发给我）', json);
    } catch (e) {
      log('诊断失败：' + e.message, 'err');
    }
    setStatus('待机');
  }

  /* ============================================================
   * 5. Page extraction
   * ============================================================ */
  async function autoScroll(times) {
    const getScrollers = () => {
      const out = [];
      const all = document.querySelectorAll('div,ul,main,section');
      for (let i = 0; i < all.length && out.length < 4; i++) {
        const el = all[i];
        const st = getComputedStyle(el);
        if (/(auto|scroll)/.test(st.overflowY) && el.scrollHeight - el.clientHeight > 120) out.push(el);
      }
      return out;
    };
    for (let i = 0; i < times; i++) {
      window.scrollTo(0, document.body.scrollHeight);
      getScrollers().forEach((el) => { el.scrollTop = el.scrollHeight; });
      await sleep(800);
    }
    window.scrollTo(0, 0);
    await sleep(300);
  }

  // The action area (立即沟通 / 继续沟通 / 推荐职位) is only rendered on mouse hover,
  // so each card must be hovered before its text/buttons can be read.
  async function harvestCards() {
    const seen = new Set();
    const cards = [];
    Array.prototype.slice.call(document.querySelectorAll('a[href*="/job_detail/"]')).forEach((a) => {
      const card = closestCard(a);
      if (!card || seen.has(card) || !isVisibleEl(card)) return;
      seen.add(card);
      cards.push(card);
    });
    for (let i = 0; i < cards.length; i++) {
      const card = cards[i];
      try {
        card.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, cancelable: true, view: window }));
        card.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false, cancelable: true, view: window }));
        card.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true, view: window }));
        if (typeof PointerEvent === 'function') {
          card.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, cancelable: true }));
          card.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true }));
        }
      } catch (e) {
        /* ignore */
      }
      await sleep(120);
    }
    await sleep(200);
  }

  // Hidden tab panels (沟通过/已投递/面试/...) stay in the DOM, so visibility must
  // be checked or jobs from other tabs get collected by mistake.
  function isVisibleEl(el) {
    if (!el || !el.getBoundingClientRect) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width < 2 && rect.height < 2) return false;
    const st = getComputedStyle(el);
    if (!st || st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') === 0) return false;
    if (el.offsetParent === null && st.position !== 'fixed') return false;
    return true;
  }

  function closestCard(anchor) {
    // Confirmed on the live site: each job item is .item-boss. Use it first so a
    // wrapper that contains several items can never be mistaken for one card.
    const direct = anchor.closest && anchor.closest('.item-boss, .job-card-wrapper, .job-card-box, .job-card');
    if (direct) return direct;
    let el = anchor;
    let best = anchor.parentElement || anchor;
    for (let i = 0; i < 8; i++) {
      const p = el.parentElement;
      if (!p || p === document.body) break;
      if (p.querySelectorAll('a[href*="/job_detail/"]').length > 1) break;
      el = p;
      best = p;
      if (/立即沟通|继续沟通|打招呼/.test(el.innerText || '')) break;
    }
    return best;
  }

  function findOpText(root) {
    const els = root.querySelectorAll('a,button,span,i');
    for (let i = 0; i < els.length; i++) {
      const t = (els[i].textContent || '').trim();
      if (t && t.length <= 8 && /立即沟通|继续沟通|继续联系|已沟通|已投递|打招呼|推荐职位|推荐岗位/.test(t)) return t;
    }
    return '';
  }

  function cleanTitle(t) {
    return String(t || '').replace(/\s*[[【][^\]】]*[\]】]\s*$/, '').replace(/\s+/g, ' ').trim();
  }

  function extractCollectJobs() {
    const map = new Map();
    // Prefer the confirmed list item class; fall back to every job link.
    let anchors = Array.prototype.slice.call(document.querySelectorAll('.item-boss a[href*="/job_detail/"]'));
    if (!anchors.length) anchors = Array.prototype.slice.call(document.querySelectorAll('a[href*="/job_detail/"]'));
    anchors.forEach((a) => {
      const href = a.getAttribute('href') || '';
      const m = href.match(/job_detail\/([^/?#]+)\.html/);
      if (!m) return;
      const jobId = m[1];
      if (map.has(jobId)) return;
      const card = closestCard(a);
      if (!isVisibleEl(card)) return;
      let title = pickText(card, ['.job-name', '[class*="job-name"]', '[class*="jobName"]', '.job-title'], 60);
      if (!title) title = ((a.innerText || '').trim().split('\n')[0] || '').slice(0, 60);
      title = cleanTitle(title);
      const company = pickText(card, ['.company-name', '[class*="company-name"]', '[class*="brand-name"]', '[class*="brandName"]', '[class*="company"]'], 40);
      const salary = cleanSalary(pickText(card, ['.salary', '[class*="salary"]'], 30));
      let url = a.href || '';
      if (url.indexOf('/job_detail/') === -1) {
        try {
          url = new URL(href, location.origin).href;
        } catch (e) {
          url = location.origin + href;
        }
      }
      const cardText = ((card.innerText || card.textContent || '') + ' ' + (a.innerText || '')).replace(/\s+/g, ' ').trim();
      const opText = findOpText(card);
      // Closed cards are also rendered greyed out / with a disabled class.
      const cls = String(card.className || '') + ' ' + String((card.parentElement && card.parentElement.className) || '');
      const closedByStyle = /closed|expired|invalid|disabled|offline|gray|grey/i.test(cls);
      const closedWord = findWord(cardText, CLOSED_CARD_WORDS) ||
        (/推荐职位|推荐岗位/.test(opText) ? opText : '') ||
        (closedByStyle ? '卡片禁用样式' : '');
      const chated = /继续沟通|继续联系|已沟通|已投递/.test(opText) || /已沟通|已投递/.test(cardText);
      map.set(jobId, {
        jobId: jobId,
        url: url,
        title: title,
        company: company,
        salary: salary,
        jd: '',
        opText: opText,
        state: closedWord ? 'closed' : (chated ? 'chated' : 'open'),
        closedReason: closedWord
      });
    });
    return Array.from(map.values());
  }

  function extractDetailInfo() {
    const title = cleanTitle(pickText(document, ['.job-banner .info-primary .name h1', '.job-banner .name h1', '.job-banner .name', '.job-name', 'h1'], 60));
    const company = pickText(document, ['.job-banner .company-info .name', '.job-banner .company-name', '.sider-company .name', '.company-info .name', '.company-name'], 40);
    const salary = cleanSalary(pickText(document, ['.job-banner .salary', '.job-banner .info-primary .salary', '.salary'], 30));
    let jd = pickText(document, ['.job-sec-text', '.job-detail-section .job-sec-text', '.job-detail .job-sec-text', '[class*="job-sec-text"]'], 1500);
    if (!jd) {
      const sec = document.querySelector('.job-detail-section, .job-detail');
      if (sec) jd = (sec.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 1500);
    }
    return { title: title, company: company, salary: salary, jd: jd };
  }

  function findStartChatBtn() {
    const b = document.querySelector('.btn-startchat');
    if (b) return b;
    const cands = Array.prototype.slice.call(document.querySelectorAll('a,button,span,div'));
    for (let i = 0; i < cands.length; i++) {
      const el = cands[i];
      const t = (el.textContent || '').trim();
      if (!/^(立即沟通|继续沟通|打招呼)$/.test(t)) continue;
      // ignore buttons inside job cards from "similar jobs" lists
      if (el.closest && el.closest('.job-card-wrapper, [class*="job-card"], [class*="job-list"]')) continue;
      return el;
    }
    return null;
  }

  function findChatInput() {
    return document.querySelector('#chat-input') ||
      document.querySelector('.chat-editor [contenteditable="true"]') ||
      document.querySelector('.edit-area[contenteditable="true"]') ||
      document.querySelector('[contenteditable="true"][class*="input"]');
  }

  function findSendBtn() {
    const b = document.querySelector('.btn-send') || document.querySelector('.chat-editor .btn-send') || document.querySelector('.chat-input-area .btn-send');
    if (b) return b;
    const cands = Array.prototype.slice.call(document.querySelectorAll('button,a,span,div'));
    for (let i = 0; i < cands.length; i++) {
      const el = cands[i];
      const t = (el.textContent || '').trim();
      if (t === '发送' && el.offsetParent) return el;
    }
    return null;
  }

  const CHAT_SYSTEM_HINTS = ['你与该职位竞争者', 'PK情况', '查看详细分析', '您正在与Boss', '沟通如下职位', '职位已关闭'];

  function normalizeText(s) {
    return String(s || '').replace(/[\s\u00a0]+/g, '');
  }

  function chatScopeEl() {
    return document.querySelector('.chat-message .im-list, .chat-record .im-list, .chat-message, .chat-record');
  }

  // Inspect the currently opened conversation: system cards (PK card / job card)
  // are not real chat records, they must not count as "already contacted".
  function chatMessageStats() {
    const scope = chatScopeEl() || document.body;
    const items = Array.prototype.slice.call(scope.querySelectorAll('.message-item'));
    const hints = CHAT_SYSTEM_HINTS.map(normalizeText);
    let real = 0;
    let system = 0;
    const texts = [];
    items.forEach((el) => {
      if (el.classList.contains('item-time')) return;
      const cardWrap = el.querySelector('.message-card-wrap, .message-card, .message-card-wrap-v2');
      const tEl = el.querySelector('.message-content .text') || el.querySelector('.message-content');
      const t = ((tEl && (tEl.innerText || tEl.textContent)) || '').trim();
      if (!t) {
        if (cardWrap) system += 1;
        return;
      }
      const norm = normalizeText(t);
      const isSystem = !!cardWrap || el.classList.contains('item-system') || norm.length < 2 ||
        hints.some((h) => norm.indexOf(h) !== -1);
      if (isSystem) {
        system += 1;
        return;
      }
      real += 1;
      if (texts.length < 2) texts.push(t.slice(0, 18));
    });
    return { total: items.length, real: real, system: system, texts: texts };
  }

  // Title of the job shown in the opened chat header/card.
  function chatDisplayedJobTitle() {
    const sels = ['.chat-job .job-name', '.chat-job-card .job-name', '.message-card-wrap .job-name',
      '.message-card .job-name', '.chat-header .job-name', '.chat-title .job-name'];
    for (let i = 0; i < sels.length; i++) {
      const el = document.querySelector(sels[i]);
      const t = el && (el.textContent || '').trim();
      if (t) return t;
    }
    return '';
  }

  function chatLooksLikeJob(job) {
    if (!job || !job.title) return true;
    const key = job.title.replace(/\s/g, '').slice(0, 6);
    if (!key) return true;
    const t = ((document.body && document.body.innerText) || '').replace(/\s/g, '');
    return t.indexOf(key) !== -1;
  }

  function hasSentText(text) {
    if (!text) return false;
    const t0 = String(text).slice(0, 12);
    const items = document.querySelectorAll('.message-item.item-myself .text, .item-myself .message-content .text');
    for (let i = 0; i < items.length; i++) {
      if ((items[i].textContent || '').indexOf(t0) !== -1) return true;
    }
    return false;
  }

  /* ============================================================
   * 6. Message sending
   * ============================================================ */
  function getEditorText(el) {
    if (!el) return '';
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') return el.value || '';
    return el.textContent || '';
  }

  function clearEditor(el) {
    if (!el) return;
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
      el.value = '';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    } else {
      el.textContent = '';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }

  function setEditorText(el, text) {
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
      el.value = text;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
      el.textContent = text;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }

  async function typeAndSend(input, text) {
    for (let attempt = 0; attempt < 2; attempt++) {
      input.focus();
      clearEditor(input);
      if (input.tagName !== 'TEXTAREA' && input.tagName !== 'INPUT') {
        document.execCommand('insertText', false, text);
      }
      await sleep(400);
      if (!getEditorText(input).trim()) {
        setEditorText(input, text);
        await sleep(250);
      }
      const btn = findSendBtn();
      if (btn) {
        btn.click();
      } else {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 13, which: 13, bubbles: true }));
      }
      const ok = await waitFor(() => getEditorText(input).trim() === '' || hasSentText(text), 8000, 300);
      if (ok) return true;
      log('第 ' + (attempt + 1) + ' 次发送未确认成功，重试', 'warn');
      await sleep(1200);
    }
    return false;
  }

  function askConfirm(job, msg) {
    return new Promise((resolve) => {
      const wrap = document.createElement('div');
      wrap.className = 'bgh-modal';
      wrap.innerHTML =
        '<div class="bgh-modal-box">' +
        '<div class="bgh-modal-title">确认发送 · ' + escapeHtml(job.title || '') + '</div>' +
        '<div class="bgh-modal-sub">' + escapeHtml(job.company || '') + '　' + escapeHtml(job.salary || '') + '</div>' +
        '<textarea id="bgh-confirm-text" rows="5">' + escapeHtml(msg) + '</textarea>' +
        '<div class="bgh-modal-btns">' +
        '<button class="bgh-btn primary" data-act="send">发送</button>' +
        '<button class="bgh-btn" data-act="skip">跳过</button>' +
        '<button class="bgh-btn danger" data-act="stop">停止</button>' +
        '</div></div>';
      document.body.appendChild(wrap);
      wrap.addEventListener('click', (e) => {
        const act = e.target && e.target.getAttribute && e.target.getAttribute('data-act');
        if (!act) return;
        const ta = wrap.querySelector('#bgh-confirm-text');
        const text = ta ? ta.value.trim() : msg;
        wrap.remove();
        resolve({ action: act, text: text });
      });
    });
  }

  /* ============================================================
   * 7. Flow: collect -> detail -> chat -> next
   * ============================================================ */
  async function markDone(job) {
    const done = await getDone();
    done[job.jobId] = Date.now();
    const keys = Object.keys(done);
    if (keys.length > 1200) {
      keys.sort((a, b) => done[a] - done[b]).slice(0, keys.length - 1200).forEach((k) => delete done[k]);
    }
    await setRaw(K_DONE, done);
  }

  async function gotoNext(st, status) {
    const job = st.queue[st.cursor];
    if (job) job.status = status || 'done';
    if (status === 'done') {
      st.sent = (st.sent || 0) + 1;
    } else if (status === 'failed') {
      st.failed = (st.failed || 0) + 1;
    }
    st.cursor += 1;
    st.phase = 'detail';
    st.stepAt = Date.now();
    const next = st.queue[st.cursor];
    if (!next) {
      await saveState(st);
      return finishRun();
    }
    await saveState(st);
    renderState(st);
    const cfg = await getCfg();
    const d = rand(cfg.delayMin, cfg.delayMax);
    log('等待 ' + d + ' 秒后处理：' + (next.title || next.jobId));
    return sleep(d * 1000).then(() => {
      location.href = next.url;
    });
  }

  async function finishRun() {
    const st = await getState();
    st.running = false;
    st.phase = 'done';
    await saveState(st);
    const countBy = (s) => (st.queue || []).filter((j) => j.status === s).length;
    log('本轮结束：成功 ' + (st.sent || 0) + ' 个，失败 ' + (st.failed || 0) + ' 个，' +
      '已打招呼跳过 ' + countBy('chated') + ' 个，已关闭跳过 ' + countBy('closed') + ' 个，其他跳过 ' + countBy('skipped') + ' 个');
    setStatus('已完成', '已完成');
    renderState(st);
  }

  async function stopRun(reason) {
    const st = await getState();
    st.running = false;
    await saveState(st);
    log('已停止：' + (reason || ''), 'warn');
    setStatus('已停止', '已停止');
    renderState(st);
  }

  async function startRun() {
    const cfg = await saveCfgFromUI();
    const st0 = await getState();
    if (st0.running && st0.queue && st0.queue.length) {
      log('已有任务在运行中，如需重新开始请先点「停止」', 'warn');
      return;
    }
    if (!canCollectHere()) {
      const s = await getState();
      s.autoStart = true;
      s.running = false;
      await saveState(s);
      log('正在打开收藏职位页…');
      location.href = COLLECT_URL;
      return;
    }
    if (!cfg.apiKey) log('未配置 API Key，将使用本地模板话术（建议先填写）', 'warn');
    if (!cfg.profile || cfg.profile.trim().length < 10) log('个人信息过短，话术针对性会下降', 'warn');
    const used = await todayGreetCount();
    if (cfg.dailyLimit > 0 && used >= cfg.dailyLimit) {
      return log('今日已发送 ' + used + ' 个，达到设定上限（' + cfg.dailyLimit + '），已停止', 'warn');
    }
    setStatus('正在采集收藏职位…', '采集中');
    await autoScroll(5);
    await harvestCards();
    const done = await getDone();
    const all = extractCollectJobs();
    const useFlags = !cfg.ignoreDone;
    const stat = { total: all.length, closed: 0, chated: 0, cont: 0 };
    let jobs = [];
    for (const j of all) {
      const flag = useFlags ? await getFlag(j.jobId) : '';
      if (j.state === 'closed' || flag === 'closed') {
        stat.closed += 1;
        if (j.state === 'closed') await markFlag(j, 'closed');
        continue;
      }
      if (useFlags && (flag === 'chated' || done[j.jobId])) {
        stat.chated += 1;
        continue;
      }
      if (j.state === 'chated') stat.cont += 1;
      jobs.push(j);
    }
    if (cfg.batchSize > 0) jobs = jobs.slice(0, cfg.batchSize);
    log('收藏岗位 ' + stat.total + ' 个：已关闭 ' + stat.closed + ' 个，已确认有聊天记录 ' + stat.chated + ' 个，入口为「继续沟通」待检查记录 ' + stat.cont + ' 个，本次处理 ' + jobs.length + ' 个');
    if (!jobs.length) {
      setStatus('没有可处理的岗位', '待机');
      return log('没有可打招呼的收藏职位，请检查是否都已关闭或打过招呼', 'warn');
    }
    const st = {
      running: true,
      queue: jobs.map((j) => Object.assign({}, j, { status: 'pending' })),
      cursor: 0,
      phase: 'detail',
      startedAt: Date.now(),
      sent: 0,
      failed: 0,
      stepAt: Date.now()
    };
    await saveState(st);
    renderState(st);
    location.href = jobs[0].url;
  }

  async function resume() {
    const st = await getState();
    const job = st.queue[st.cursor];
    if (!job) return finishRun();
    if (PAGES.detail()) return stepDetail(st, job);
    if (PAGES.chat()) return stepChat(st, job);
    if (isLoginPage()) {
      log('登录状态可能已失效，请重新登录后再点开始', 'warn');
      st.running = false;
      await saveState(st);
      renderState(st);
      return;
    }
    if (st.phase === 'detail') {
      await markFlag(job, 'closed');
      log('岗位详情页已跳转（可能已关闭/下线），跳过：' + (job.title || job.jobId), 'warn');
      return gotoNext(st, 'closed');
    }
    log('当前页面不在任务流程中，已暂停，请回到收藏页重新开始', 'warn');
    st.running = false;
    await saveState(st);
    renderState(st);
  }

  async function stepDetail(st, job) {
    const cfg = await getCfg();
    setStatus('处理 ' + (st.cursor + 1) + '/' + st.queue.length, '运行中');
    renderState(st);
    log('进入岗位：' + (job.title || job.jobId));

    const probe = await waitFor(() => {
      const closed = detectClosedDetail();
      if (closed) return { closed: closed };
      const b = findStartChatBtn();
      if (b) return { btn: b };
      return null;
    }, 25000, 400);
    if (!probe) {
      const late = detectClosedDetail();
      if (late) {
        await markFlag(job, 'closed');
        log('岗位已关闭（' + late + '），跳过：' + (job.title || job.jobId), 'warn');
        return gotoNext(st, 'closed');
      }
      log('未找到「立即沟通」按钮，跳过', 'warn');
      return gotoNext(st, 'failed');
    }
    if (probe.closed) {
      await markFlag(job, 'closed');
      log('岗位已关闭/下线（' + probe.closed + '），跳过：' + (job.title || job.jobId), 'warn');
      return gotoNext(st, 'closed');
    }
    const btn = probe.btn;
    const info = extractDetailInfo();
    if (info.title) job.title = job.title || info.title;
    if (info.company) job.company = job.company || info.company;
    if (info.salary) job.salary = job.salary || info.salary;
    if (info.jd) job.jd = info.jd;
    await saveState(st);

    const btnText = (btn.textContent || '').trim();
    const bannerText = (document.querySelector('.job-banner, .job-detail-header') || {}).innerText || '';
    const isContinue = /继续/.test(btnText) || /已沟通|继续沟通/.test(bannerText);
    const needHistoryCheck = isContinue && cfg.skipChated;

    const usedCount = await todayGreetCount();
    if (cfg.dailyLimit > 0 && usedCount >= cfg.dailyLimit) {
      log('今日已达设定上限，停止', 'warn');
      return stopRun('达到每日上限');
    }

    if (isContinue) {
      job.fromContinue = true;
      job.needHistoryCheck = needHistoryCheck;
      await saveState(st);
      log(needHistoryCheck ? '入口为「继续沟通」，先打开会话检查是否有聊天记录' : '入口为「继续沟通」，按配置仍然投递');
    }

    if (!needHistoryCheck) {
      const msg = await genMessage(job);
      if (!msg) {
        log('话术生成失败，跳过', 'warn');
        return gotoNext(st, 'failed');
      }
      job.msg = msg;
      await saveState(st);
      log('话术：' + msg);
    }

    if (cfg.dryRun) {
      if (!job.msg) {
        const preview = await genMessage(job);
        if (preview) log('演练话术：' + preview);
      }
      log('演练模式：不点击沟通，直接下一个', 'warn');
      return gotoNext(st, 'skipped');
    }

    if (!cfg.autoSend && !needHistoryCheck) {
      const r = await askConfirm(job, job.msg);
      if (r.action === 'stop') return stopRun('用户停止');
      if (r.action === 'skip') return gotoNext(st, 'skipped');
      job.msg = r.text || job.msg;
      job.confirmed = true;
      await saveState(st);
    }

    btn.click();
    job.sendAttempted = true;
    await saveState(st);

    const input = await waitFor(findChatInput, 9000, 300);
    if (!input) {
      const fresh = await getState();
      if (!fresh.running || fresh.cursor !== st.cursor) {
        log('任务已由其他标签页继续，本页停止推进');
        return;
      }
      if (document.hidden || document.visibilityState === 'hidden') {
        log('聊天页可能已在新标签页打开，本页停止推进（新标签页会自动继续）', 'warn');
        return;
      }
      const blocked = detectBlock();
      if (blocked) return stopRun('触发限制：' + blocked);
      const dlg = document.querySelector('.dialog-con, .dialog-container, .boss-dialog');
      const dlgText = dlg ? (dlg.innerText || '') : '';
      const closedWord = findWord(dlgText, CLOSED_PAGE_WORDS) || detectClosedPage();
      if (closedWord) {
        await markFlag(job, 'closed');
        log('岗位已关闭（' + closedWord + '），跳过：' + (job.title || job.jobId), 'warn');
        return gotoNext(st, 'closed');
      }
      log('点击后未进入聊天页' + (dlg ? '：' + dlgText.slice(0, 80) : '，请检查是否被弹窗拦截'), 'warn');
      return stopRun('未能进入聊天页');
    }
    await stepChat(st, job, input);
  }

  async function stepChat(st, job, inputOpt) {
    setStatus('发送话术中', '运行中');
    renderState(st);
    const chatScope = document.querySelector('.chat-message, .chat-content, .chat-main') || document.body;
    const closedWord = detectClosedPage(chatScope);
    if (closedWord) {
      await markFlag(job, 'closed');
      log('岗位已关闭（' + closedWord + '），跳过：' + (job.title || job.jobId), 'warn');
      return gotoNext(st, 'closed');
    }
    const cfg = await getCfg();
    const input = inputOpt || await waitFor(findChatInput, 20000, 400);
    if (!input) {
      const late = detectClosedPage();
      if (late) {
        await markFlag(job, 'closed');
        log('岗位已关闭（' + late + '），跳过', 'warn');
        return gotoNext(st, 'closed');
      }
      log('未找到聊天输入框，跳过', 'warn');
      return gotoNext(st, 'failed');
    }

    // Existing conversation: history means it was greeted before; an empty
    // conversation (only PK/job cards) means it can still be greeted.
    if (job.needHistoryCheck && cfg.skipChated) {
      await waitFor(() => (chatMessageStats().total > 0 ? true : null), 4000, 300);
      await sleep(800);
      const shown = chatDisplayedJobTitle();
      if (shown && job.title) {
        const a = normalizeText(shown);
        const b = normalizeText(job.title);
        if (a.indexOf(b.slice(0, 4)) === -1 && b.indexOf(a.slice(0, 4)) === -1) {
          log('聊天页当前显示的是「' + shown + '」，不是该岗位，可能切换未完成；本轮跳过，下轮重试', 'warn');
          return gotoNext(st, 'failed');
        }
      }
      const stat = chatMessageStats();
      log('会话检查：共 ' + stat.total + ' 条消息，其中真实聊天记录 ' + stat.real + ' 条' +
        (stat.texts.length ? '（' + stat.texts.join(' / ') + '…）' : ''));
      if (stat.real > 0) {
        await markFlag(job, 'chated');
        log('该岗位已有聊天记录，不重复投递，跳过：' + (job.title || job.jobId));
        return gotoNext(st, 'chated');
      }
      log('会话内没有聊天记录，正常投递：' + (job.title || job.jobId));
    }

    if (!job.msg) {
      const msg = await genMessage(job);
      if (!msg) {
        log('话术生成失败，跳过', 'warn');
        return gotoNext(st, 'failed');
      }
      job.msg = msg;
      await saveState(st);
      log('话术：' + msg);
    }

    if (!cfg.autoSend && !job.confirmed) {
      const r = await askConfirm(job, job.msg);
      if (r.action === 'stop') return stopRun('用户停止');
      if (r.action === 'skip') return gotoNext(st, 'skipped');
      job.msg = r.text || job.msg;
      job.confirmed = true;
      await saveState(st);
    }
    await sendChat(st, job, input);
  }

  async function sendChat(st, job, input) {
    if (!chatLooksLikeJob(job)) {
      log('提示：聊天页未匹配到该岗位名称，请留意是否进入了正确的会话', 'warn');
    }
    if (hasSentText(job.msg)) {
      log('检测到该话术已发送，直接下一个');
      await markDone(job);
      return gotoNext(st, 'done');
    }
    await sleep(600 + Math.random() * 800);
    const ok = await typeAndSend(input, job.msg);
    if (!ok) {
      log('发送未确认成功，跳过该岗位', 'warn');
      return gotoNext(st, 'failed');
    }
    await markDone(job);
    await pushRecentMsg(job.msg);
    log('已发送 ✓ ' + (job.title || job.jobId) + ' → ' + (job.company || ''));
    return gotoNext(st, 'done');
  }

  /* ============================================================
   * 8. Boot
   * ============================================================ */
  async function boot() {
    if (!document.body) {
      setTimeout(boot, 300);
      return;
    }
    mount();
    const st = await getState();
    renderState(st);
    if (st.autoStart && !st.running) {
      st.autoStart = false;
      await saveState(st);
      if (canCollectHere()) {
        sleep(1200).then(() => startRun().catch((e) => log('启动失败：' + e.message, 'err')));
      }
      return;
    }
    if (st.running) {
      const age = Date.now() - (st.stepAt || 0);
      if (age < 5 * 60 * 1000) {
        log('检测到未完成任务，自动继续（' + (st.cursor + 1) + '/' + st.queue.length + '）');
        sleep(800).then(() => resume().catch((e) => log('继续失败：' + e.message, 'err')));
      } else {
        st.running = false;
        await saveState(st);
        renderState(st);
        log('上次任务已过期，已暂停，请重新点击开始', 'warn');
      }
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
