/* 不漏 · 工作任务提醒  v0.1
 * 本地优先：数据存在 localStorage，离线可用
 * 可选云同步：在「我的」里填后端地址，自动推送到服务器以触发微信提醒
 */
(function () {
  'use strict';

  const TKEY = 'bulou.tasks.v1';
  const SKEY = 'bulou.settings.v1';
  const SNAPKEY = 'bulou.snapshots.v1';
  const SNAP_MAX = 10;              // 本地最多留 10 份「改之前」的样子
  const SNAP_GAP = 3 * 60 * 1000;   // 平常 3 分钟才存一份，免得连点几下刷满了
  const DAY = 86400000;
  const $ = function (s) { return document.querySelector(s); };
  const $$ = function (s) { return Array.prototype.slice.call(document.querySelectorAll(s)); };

  const STATUS = { todo: '待办', doing: '在做', waiting: '等别人', done: '已完成', abandoned: '已放弃' };
  const TYPES = { track: '追踪', biz: '业务', renew: '续保' };
  const REPEATS = { week: '每周', month: '每月', quarter: '每季', half: '每半年', year: '每年' };
  const REPEAT_MONTHS = { month: 1, quarter: 3, half: 6, year: 12 };
  const WEEK_CN = ['日', '一', '二', '三', '四', '五', '六'];
  const FILTER_NAME = { track: '追踪', biz: '业务', renew: '续保' };

  let state = { tasks: [], tab: 'today', filter: 'all' };
  let settings = { apiBase: '', token: '', snapshotAt: 0, lastExportAt: 0, firstSeenAt: 0, backupSnooze: 0, persisted: false };
  let editingId = null;
  let addType = 'biz';
  let addTypeTouched = false;
  let addOffsets = [1];
  let addTime = '10:30';
  let addRemindTouched = false;
  let addRepeat = 'none';
  let addRepeatTouched = false;
  let calMonth = null;
  let dayDate = null;
  let presetDue = null;
  let timers = [];
  let pushTimer = null;

  /* ---------------- 工具 ---------------- */
  function uid() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function startOfDay(ts) {
    const d = new Date(ts);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }

  function weekStart(ts) {
    const d = new Date(startOfDay(ts));
    d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
    return d.getTime();
  }

  // 「放弃」和「完成」都不再出现在待办里，区别是放弃的能在「我的」里找回来
  function isOpen(t) { return t.status !== 'done' && t.status !== 'abandoned'; }

  /* ---------- 周期任务 ---------- */
  // 周期任务的规则：永远从「锚点日」往后数，不从上一次的日期往后数。
  // 否则 1月31日 → 2月28日 → 3月28日 会一路往前漂。
  function repeatOf(t) {
    const r = t && t.repeat;
    if (!r || !REPEATS[r.every]) return null;
    return r;
  }

  function repeatLabel(t) {
    const r = repeatOf(t);
    return r ? REPEATS[r.every] : '';
  }

  // 从锚点往后推 n 个月；目标月没有那一天就取月末（1/31 → 2/28 → 3/31）
  function shiftMonths(anchor, months) {
    const d = new Date(anchor);
    const day = d.getDate();
    let y = d.getFullYear();
    let m = d.getMonth() + months;
    y += Math.floor(m / 12);
    m = ((m % 12) + 12) % 12;
    const lastDay = new Date(y, m + 1, 0).getDate();
    return new Date(y, m, Math.min(day, lastDay), d.getHours(), d.getMinutes(), 0, 0).getTime();
  }

  // 从锚点推进 n 个周期
  function occurrenceAt(anchor, every, n) {
    if (every === 'week') {
      const d = new Date(anchor);
      return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 7 * n, d.getHours(), d.getMinutes(), 0, 0).getTime();
    }
    return shiftMonths(anchor, (REPEAT_MONTHS[every] || 1) * n);
  }

  // 下一次到期时间：按「已生成次数」推进，保证不漂移
  function nextOccurrence(t) {
    const r = repeatOf(t);
    if (!r || !t.due) return null;
    return occurrenceAt(r.anchor || t.due, r.every, (r.count || 0) + 1);
  }

  function fmtDateOnly(ts) {
    const d = new Date(ts);
    return (d.getMonth() + 1) + '月' + d.getDate() + '日';
  }

  function fmtYMD(ts) {
    const d = new Date(ts);
    return d.getFullYear() + '年' + (d.getMonth() + 1) + '月' + d.getDate() + '日';
  }

  function overdue(t) { return isOpen(t) && t.due && t.due < Date.now(); }

  function fmtDue(ts) {
    const d = new Date(ts);
    const today = startOfDay(Date.now());
    const dd = startOfDay(ts);
    const hm = pad(d.getHours()) + ':' + pad(d.getMinutes());
    const diff = Math.round((dd - today) / DAY);
    if (diff === 0) return '今天 ' + hm;
    if (diff === 1) return '明天 ' + hm;
    if (diff === 2) return '后天 ' + hm;
    if (diff === -1) return '昨天 ' + hm;
    if (diff > 2 && diff < 7) return '周' + WEEK_CN[d.getDay()] + ' ' + hm;
    if (diff < -1 && diff > -7) return '周' + WEEK_CN[d.getDay()] + ' ' + hm;
    if (d.getFullYear() === new Date().getFullYear()) return (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + hm;
    return d.getFullYear() + '年' + (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + hm;
  }

  function pad(n) { return n < 10 ? '0' + n : '' + n; }

  // 一条任务可以设多个提醒点：offsets 是「提前几天」的数组，time 是共用的时刻
  // 旧数据是 { offsetDays, time, fireAt }，这里统一转成数组，老任务照常能读
  function remindOffsets(t) {
    const r = (t && t.remind) || {};
    if (Array.isArray(r.offsets) && r.offsets.length) {
      return r.offsets.map(function (n) { return +n || 0; });
    }
    if (r.offsetDays !== undefined && r.offsetDays !== null) return [+r.offsetDays || 0];
    return [1];
  }

  function remindTime(t) {
    const r = (t && t.remind) || {};
    return r.time || '10:30';
  }

  // 所有触发时间，按先后排好、同刻去重
  function fireAts(t) {
    if (!t || !t.due) return [];
    const d = new Date(t.due);
    const parts = String(remindTime(t)).split(':');
    const hh = +parts[0] || 0;
    const mm = +parts[1] || 0;
    const list = remindOffsets(t).map(function (off) {
      return new Date(d.getFullYear(), d.getMonth(), d.getDate() - off, hh, mm, 0, 0).getTime();
    }).sort(function (a, b) { return a - b; });
    return list.filter(function (v, i) { return i === 0 || v !== list[i - 1]; });
  }

  // 兼容只关心「下一次」的旧调用
  function fireAt(t) {
    const list = fireAts(t);
    return list.length ? list[0] : null;
  }

  // 录入时按关键词猜类型：计划/方案/异议→追踪；周期性词→续保；其余→业务
  const TRACK_WORDS = ['计划', '方案', '异议'];
  const RENEW_WORDS = ['续保', '续期', '续签', '续单', '周期', '定期', '每月', '每周', '每年', '每季', '到期', '重签', '返保'];
  function guessType(text) {
    const s = String(text || '');
    if (TRACK_WORDS.some(function (w) { return s.indexOf(w) >= 0; })) return 'track';
    if (RENEW_WORDS.some(function (w) { return s.indexOf(w) >= 0; })) return 'renew';
    return 'biz';
  }

  function offsetText(n) {
    n = +n || 0;
    if (n === 0) return '当天';
    if (n === 1) return '1 天';
    if (n === 3) return '3 天';
    if (n === 7) return '1 周';
    if (n === 14) return '2 周';
    return n + ' 天';
  }

  function remindText(t) {
    if (!t || !t.due) return '';
    const list = fireAts(t);
    if (!list.length) return '';
    const now = Date.now();
    const parts = list.map(function (f) {
      return fmtDue(f) + (f <= now + 30000 ? '（已过）' : '');
    });
    return list.length === 1
      ? '提醒：' + parts[0]
      : list.length + ' 次提醒：' + parts.join('、');
  }

  // 给新任务挑一个"一定落在未来"的提醒时间
  // 远的先试提前 3 天，不成就退到提前 1 天、当天；10:30 都过了就用截止前 2 小时
  function defaultRemindFor(due) {
    const now = Date.now();
    const DAY = 86400000;
    if (!due) return { offsets: [0], time: '10:30' };
    const gap = due - now;
    const candidates = gap > 3 * DAY ? [3, 1, 0] : (gap > 1 * DAY ? [1, 0] : [0]);
    const d = new Date(due);
    for (let i = 0; i < candidates.length; i++) {
      const off = candidates[i];
      const t = new Date(d.getFullYear(), d.getMonth(), d.getDate() - off, 10, 30, 0, 0).getTime();
      if (t > now + 60000) return { offsets: [off], time: '10:30' };
    }
    const t2 = due - 2 * 3600000;
    const pick = t2 > now + 60000 ? t2 : Math.max(now + 60000, due - 600000);
    const dd = new Date(pick);
    return { offsets: [0], time: pad(dd.getHours()) + ':' + pad(dd.getMinutes()) };
  }

  function toLocalInput(ts) {
    const d = new Date(ts);
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + 'T' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  function fmtLongDate(ts) {
    const d = new Date(ts);
    return (d.getMonth() + 1) + '月' + d.getDate() + '日 周' + WEEK_CN[d.getDay()];
  }

  function toast(msg) {
    const el = $('#toast');
    el.textContent = msg;
    el.classList.add('is-open');
    clearTimeout(el._t);
    el._t = setTimeout(function () { el.classList.remove('is-open'); }, 1900);
  }

  /* ---------------- 存取 ---------------- */
  function load() {
    try {
      const raw = localStorage.getItem(TKEY);
      if (raw) state.tasks = JSON.parse(raw) || [];
    } catch (e) { state.tasks = []; }

    try {
      const s = localStorage.getItem(SKEY);
      if (s) settings = Object.assign(settings, JSON.parse(s));
    } catch (e) { /* ignore */ }

    if (!localStorage.getItem(TKEY)) {
      seed();
    }
    // 老任务没有类型/备注，统一补上默认值，旧备份导入也能直接用
    state.tasks.forEach(function (t) {
      if (!TYPES[t.type]) t.type = 'biz';
      if (typeof t.note !== 'string') t.note = '';
      if (!STATUS[t.status]) t.status = 'todo';
    });
    if (!settings.firstSeenAt) { settings.firstSeenAt = Date.now(); saveSettings(); }
  }

  function seed() {
    const now = Date.now();
    const t = now + 3600000;
    state.tasks = [
      { id: uid(), title: '把季度报表发给王总', note: '', due: now - 3 * 3600000, type: 'biz', status: 'todo', deferCount: 2, remind: { offsetDays: 3, time: '10:30' }, createdAt: now - 5 * DAY, updatedAt: now, completedAt: null },
      { id: uid(), title: '跟供应商确认下月排产', note: '', due: t, type: 'biz', status: 'doing', deferCount: 0, remind: { offsetDays: 1, time: '10:30' }, createdAt: now - DAY, updatedAt: now, completedAt: null },
      { id: uid(), title: '跟进客户保单续签', note: '', due: startOfDay(now) + 2 * DAY + 14 * 3600000, type: 'renew', status: 'todo', deferCount: 0, remind: { offsetDays: 7, time: '10:30' }, createdAt: now - DAY, updatedAt: now, completedAt: null },
      { id: uid(), title: '写周报', note: '', due: startOfDay(now) + DAY + 18 * 3600000, type: 'track', status: 'todo', deferCount: 0, remind: { offsetDays: 0, time: '09:00' }, createdAt: now - DAY, updatedAt: now, completedAt: null },
      { id: uid(), title: '整理报销单', note: '', due: null, type: 'biz', status: 'todo', deferCount: 0, remind: { offsetDays: 1, time: '10:30' }, createdAt: now - 2 * 3600000, updatedAt: now, completedAt: null }
    ];
    saveLocal();
  }

  function saveLocal() {
    const next = JSON.stringify(state.tasks);
    const prev = localStorage.getItem(TKEY);
    if (prev && prev !== next) pushSnap(prev);
    localStorage.setItem(TKEY, next);
  }

  /* ---------- 本地快照：每次改动前留一份「上一版」，最多 10 份 ---------- */
  function readSnaps() {
    try {
      const list = JSON.parse(localStorage.getItem(SNAPKEY) || '[]');
      return Array.isArray(list) ? list : [];
    } catch (e) { return []; }
  }

  function writeSnaps(list) {
    try { localStorage.setItem(SNAPKEY, JSON.stringify(list.slice(0, SNAP_MAX))); } catch (e) { /* 存不下就放弃 */ }
  }

  function pushSnap(prevRaw, force) {
    if (!prevRaw) return;
    const now = Date.now();
    const list = readSnaps();
    if (!force && list.length && now - list[0].at < SNAP_GAP) return;
    let tasks;
    try { tasks = JSON.parse(prevRaw); } catch (e) { return; }
    if (!Array.isArray(tasks) || !tasks.length) return;
    list.unshift({ at: now, tasks: tasks });
    writeSnaps(list);
  }

  // 删任务、清空前强制留一份，保证「删错了」一定能回滚
  function forceSnap() {
    pushSnap(localStorage.getItem(TKEY), true);
  }

  function saveSettings() {
    localStorage.setItem(SKEY, JSON.stringify(settings));
  }

  function touch() {
    saveLocal();
    render();
    scheduleNotifications();
    queuePush();
  }

  /* ---------------- 渲染 ---------------- */
  // 底部那条指示线，滑到当前页签下面
  function moveTabInd() {
    const ind = $('#tabInd');
    const on = $('.tab.is-active');
    if (!ind || !on || !ind.parentElement) return;
    const r = on.getBoundingClientRect();
    const b = ind.parentElement.getBoundingClientRect();
    if (!r.width) return;            // 页面还没排好版，等下次
    ind.style.transform = 'translateX(' + Math.round(r.left - b.left + r.width / 2 - 10) + 'px)';
  }

  window.addEventListener('resize', moveTabInd);
  window.addEventListener('orientationchange', function () { setTimeout(moveTabInd, 120); });

  function render() {
    const now = Date.now();
    $('#headerDate').textContent = fmtLongDate(now);

    const openToday = state.tasks.filter(function (t) {
      return isOpen(t) && t.due && t.due < startOfDay(now) + DAY;
    }).length;

    const titles = { today: '今天', calendar: '日历', inbox: '收件箱', review: '复盘', me: '我的' };
    $('#headerTitle').textContent = titles[state.tab];

    let sub = '';
    if (state.tab === 'today') {
      const late = state.tasks.filter(overdue).length;
      const dayEnd = startOfDay(now) + DAY;
      const nTomorrow = state.tasks.filter(function (t) { return isOpen(t) && t.due && t.due >= dayEnd && t.due < dayEnd + DAY; }).length;
      const nDayAfter = state.tasks.filter(function (t) { return isOpen(t) && t.due && t.due >= dayEnd + DAY && t.due < dayEnd + 2 * DAY; }).length;
      sub = '今天 ' + openToday + ' · 明天 ' + nTomorrow + ' · 后天 ' + nDayAfter +
        (late > 0 ? '　其中 ' + late + ' 件已逾期' : '');
    } else if (state.tab === 'calendar') {
      const catName = FILTER_NAME[state.filter] || '';
      sub = catName
        ? '只看「' + catName + '」，点格子看那天的安排'
        : '点格子看那天的全部任务';
    } else if (state.tab === 'inbox') {
      const n = state.tasks.filter(function (t) { return isOpen(t) && !t.due; }).length;
      sub = n > 0 ? n + ' 件还没定时间' : '没有悬着的事';
    } else if (state.tab === 'review') {
      sub = '本周完成 ' + completedSince(weekStart(now)).length + ' 件';
    } else {
      sub = '数据在本地，也可以推到微信';
    }
    // 统计数字变了才跳一下，避免每次重绘都在动
    const subEl = $('#headerSub');
    if (subEl.textContent !== sub) {
      subEl.textContent = sub;
      subEl.classList.remove('is-bump');
      void subEl.offsetWidth;
      subEl.classList.add('is-bump');
    }

    // 只在切换页签时触发一次进场动画；打勾/筛选等小更新不重播
    const tabChanged = state._lastTab !== state.tab;
    state._lastTab = state.tab;
    $$('.view').forEach(function (v) {
      v.hidden = v.getAttribute('data-view') !== state.tab;
    });
    if (tabChanged) {
      const activeView = $('.view[data-view="' + state.tab + '"]');
      activeView.classList.remove('is-entering');
      void activeView.offsetWidth;
      activeView.classList.add('is-entering');
      // 动画播完就摘掉标记，避免后续打勾/筛选时新建的卡片重播整页进场
      if (activeView._enterTimer) clearTimeout(activeView._enterTimer);
      activeView._enterTimer = setTimeout(function () {
        activeView.classList.remove('is-entering');
      }, 600);
    } else {
      $$('.view').forEach(function (v) { v.classList.remove('is-entering'); });
    }
    $$('.tab').forEach(function (b) {
      b.classList.toggle('is-active', b.getAttribute('data-tab') === state.tab);
    });
    moveTabInd();

    // 复盘和我的页面内容长，别让加号压住按钮
    $('#fab').classList.toggle('is-hide', state.tab === 'review' || state.tab === 'me');

    if (state.tab === 'today') renderToday();
    if (state.tab === 'calendar') renderCalendar();
    if (state.tab === 'inbox') renderInbox();
    if (state.tab === 'review') renderReview();
    if (state.tab === 'me') renderMe();
    markNew();
  }

  function taskHTML(t, size) {
    const late = overdue(t);
    const cls = ['task'];
    if (size) cls.push('task--' + size);
    if (late) cls.push('task--late');
    else if (t.status === 'doing') cls.push('task--doing');
    else if (t.status === 'waiting') cls.push('task--waiting');
    if (t.status === 'done') cls.push('is-done');
    if (t.status === 'abandoned') cls.push('is-abandoned');

    const meta = [];
    const type = TYPES[t.type] ? t.type : 'biz';
    meta.push('<span class="tag tag--' + type + '">' + TYPES[type] + '</span>');
    if (t.due) {
      meta.push('<span class="' + (late ? 'late' : '') + '">' + (late ? '已逾期 · ' : '') + fmtDue(t.due) + '</span>');
    } else {
      meta.push('<span>没定时间</span>');
    }
    const rp = repeatOf(t);
    if (rp) meta.push('<span class="sep"></span><span class="repeat">' + REPEATS[rp.every] + '</span>');
    if (t.status === 'doing') meta.push('<span class="sep"></span><span>在做</span>');
    if (t.status === 'waiting') meta.push('<span class="sep"></span><span class="wait">等别人</span>');
    if (t.deferCount > 0) meta.push('<span class="sep"></span><span>推迟 ' + t.deferCount + ' 次</span>');

    const note = String(t.note || '').trim();
    return '<div class="' + cls.join(' ') + '" data-id="' + t.id + '">' +
      '<button class="check" data-act="toggle" aria-label="完成"></button>' +
      '<div class="task__body" data-act="open">' +
      '<div class="task__title">' + esc(t.title) + '</div>' +
      (note && size !== 'sm' ? '<div class="task__note">' + esc(note) + '</div>' : '') +
      '<div class="task__meta">' + meta.join('') + '</div>' +
      '</div></div>';
  }

  function groupHTML(title, list, cls, size) {
    if (!list.length) return '';
    return '<div class="group group--' + (size || 'md') + '"><div class="group__head ' + (cls || '') + '">' +
      '<span>' + title + '</span><span class="group__count">' + list.length + '</span></div>' +
      list.map(function (t) { return taskHTML(t, size); }).join('') + '</div>';
  }

  function matchFilter(t) {
    return state.filter === 'all' || t.type === state.filter;
  }

  function filterHTML() {
    const opts = [['all', '全部'], ['track', '追踪'], ['biz', '业务'], ['renew', '续保']];
    return '<div class="filterbar">' + opts.map(function (o) {
      return '<button data-act="filter" data-f="' + o[0] + '" class="' +
        (state.filter === o[0] ? 'is-on' : '') + '">' + o[1] + '</button>';
    }).join('') + '</div>';
  }

  function renderToday() {
    const view = $('.view[data-view="today"]');
    const now = Date.now();
    const todayEnd = startOfDay(now) + DAY;
    const tomorrowEnd = todayEnd + DAY;
    const dayAfterEnd = tomorrowEnd + DAY;

    const open = state.tasks.filter(isOpen).filter(matchFilter);
    // 今天这一档：逾期 + 今天到期，逾期排最前，都算今天
    const today = open.filter(function (t) { return t.due && t.due < todayEnd; })
      .sort(function (a, b) { return a.due - b.due; });
    const tomorrow = open.filter(function (t) { return t.due && t.due >= todayEnd && t.due < tomorrowEnd; })
      .sort(function (a, b) { return a.due - b.due; });
    const dayAfter = open.filter(function (t) { return t.due && t.due >= tomorrowEnd && t.due < dayAfterEnd; })
      .sort(function (a, b) { return a.due - b.due; });

    const bar = filterHTML();
    let html = backupTipHTML() + bar;
    html += groupHTML('今天', today, 'group__head--today', 'lg');
    html += groupHTML('明天', tomorrow, '', 'md');
    html += groupHTML('后天', dayAfter, '', 'sm');

    if (!today.length && !tomorrow.length && !dayAfter.length) {
      html = bar + '<div class="empty"><strong>这三天干干净净</strong>按右下角的 + 记一件事，时间写在句子里就行。</div>';
    }
    view.innerHTML = html;
  }

  // 七天没导出就提醒一次；点「知道了」压三天
  function needBackupTip() {
    if (state.tasks.length < 3) return false;
    if (settings.backupSnooze && Date.now() < settings.backupSnooze) return false;
    const base = Math.max(settings.lastExportAt || 0, settings.firstSeenAt || 0);
    return Date.now() - base > 7 * DAY;
  }

  function backupTipHTML() {
    if (!needBackupTip()) return '';
    const base = Math.max(settings.lastExportAt || 0, settings.firstSeenAt || 0);
    const days = Math.max(1, Math.floor((Date.now() - base) / DAY));
    return '<div class="backuptip"><button class="backuptip__main" data-act="export">' +
      '已经 ' + days + ' 天没备份了，点这里导出一份' +
      '</button><button class="backuptip__x" data-act="snooze" aria-label="暂时不用">知道了</button></div>';
  }

  // 新加的任务单独浮入一次，之后就按普通卡片显示
  function markNew() {
    const id = state._justAdded;
    if (!id) return;
    state._justAdded = null;
    const el = document.querySelector('.task[data-id="' + id + '"]');
    if (!el) return;
    el.classList.add('is-new');
    el.addEventListener('animationend', function () { el.classList.remove('is-new'); }, { once: true });
  }

  function renderCalendar() {
    const view = $('.view[data-view="calendar"]');
    const now = new Date();
    if (!calMonth) calMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    const y = calMonth.getFullYear();
    const m = calMonth.getMonth();
    const first = new Date(y, m, 1);
    const offset = (first.getDay() + 6) % 7; // 周一开头
    const startDate = new Date(y, m, 1 - offset);
    const todayStart = startOfDay(Date.now());

    const cells = [];
    for (let i = 0; i < 42; i++) {
      const d = new Date(startDate.getFullYear(), startDate.getMonth(), startDate.getDate() + i);
      const ts = startOfDay(d.getTime());
      const list = state.tasks.filter(function (t) {
        return t.due && t.status !== 'abandoned' && startOfDay(t.due) === ts && matchFilter(t);
      }).sort(function (a, b) {
        return (a.status === 'done') - (b.status === 'done') || (a.due - b.due);
      });

      const cls = ['cal-cell'];
      if (d.getMonth() !== m) cls.push('muted');
      if (ts === todayStart) cls.push('today');

      const chips = list.slice(0, 3).map(function (t) {
        let k = TYPES[t.type] ? t.type : 'biz';
        if (t.status === 'done') k = 'done';
        return '<span class="cal-chip ' + k + '">' + esc(t.title) + '</span>';
      }).join('');
      const more = list.length > 3 ? '<span class="cal-more">+' + (list.length - 3) + '</span>' : '';

      cells.push(
        '<button class="' + cls.join(' ') + '" data-ts="' + ts + '">' +
        '<span class="cal-num">' + d.getDate() + '</span>' +
        '<div class="cal-chips">' + chips + more + '</div></button>'
      );
    }

    const catName = FILTER_NAME[state.filter] || '';
    view.innerHTML =
      '<div class="cal-head"><div class="cal-head__title">' + y + '年' + (m + 1) + '月</div>' +
      '<div class="cal-nav">' +
      '<button data-act="calprev" aria-label="上个月">‹</button>' +
      '<button class="today-btn" data-act="caltoday">今天</button>' +
      '<button data-act="calnext" aria-label="下个月">›</button>' +
      '</div></div>' +
      filterHTML() +
      '<div class="cal-week">' + ['一', '二', '三', '四', '五', '六', '日'].map(function (x) {
        return '<span>' + x + '</span>';
      }).join('') + '</div>' +
      '<div class="cal-grid' + calSlideCls(y, m) + '">' + cells.join('') + '</div>' +
      '<p class="hint">' + (catName
        ? '只看「' + catName + '」，点「全部」看回所有事。'
        : '蓝=追踪　黄=业务　紫=续保　灰=已完成') + '</p>';
  }

  // 只有换月（或第一次进来）才让格子滑入；打勾之类的小重绘不重播
  function calSlideCls(y, m) {
    const key = y * 12 + m;
    const prev = state._calShown;
    state._calShown = key;
    if (prev === undefined || prev === key) return '';
    return key > prev ? ' slide-l' : ' slide-r';
  }

  function openDaySheet(ts) {
    dayDate = ts;
    const catName = FILTER_NAME[state.filter] || '';
    const list = state.tasks.filter(function (t) {
      return t.due && t.status !== 'abandoned' && startOfDay(t.due) === ts && matchFilter(t);
    }).sort(function (a, b) { return a.due - b.due; });

    $('#dayTitle').textContent = fmtLongDate(ts) + ' · ' + list.length + ' 件' +
      (catName ? ' · 只看' + catName : '');

    // 筛选中时说清楚「还有些被藏起来了」，并给一个一键看全部
    const tip = catName
      ? '<div class="daysheet-tip"><span>只看「' + catName + '」，别的类别没列出来</span>' +
        '<button data-act="dayall">看全部</button></div>'
      : '';
    const blank = catName
      ? '<div class="empty" style="margin:14px 0;padding:22px 12px"><strong>这天没有「' + catName + '」</strong>点上面的「看全部」看看别的。</div>'
      : '<div class="empty" style="margin:14px 0;padding:22px 12px"><strong>这天还没事</strong>点下面按钮加一件。</div>';

    $('#dayList').innerHTML = tip + (list.length ? list.map(taskHTML).join('') : blank);
    if (!$('#daySheet').classList.contains('is-open')) openSheet('daySheet');
  }

  function renderInbox() {
    const view = $('.view[data-view="inbox"]');
    const list = state.tasks.filter(function (t) { return isOpen(t) && !t.due; })
      .sort(function (a, b) { return b.createdAt - a.createdAt; });

    if (!list.length) {
      view.innerHTML = '<div class="empty"><strong>没有悬着的事</strong>拿不准什么时候做的，先丢这儿，每天清一次。</div>';
      return;
    }
    view.innerHTML = '<div class="group"><div class="group__head"><span>待安排</span>' +
      '<span class="group__count">' + list.length + '</span></div>' +
      list.map(taskHTML).join('') + '</div>' +
      '<p class="hint" style="margin:14px 4px">点一条，给它定个时间。</p>';
  }

  function completedSince(ts) {
    return state.tasks.filter(function (t) { return t.status === 'done' && t.completedAt && t.completedAt >= ts; });
  }

  function renderReview() {
    const view = $('.view[data-view="review"]');
    const now = Date.now();
    const ws = weekStart(now);
    const done = completedSince(ws);
    const late = state.tasks.filter(overdue);
    const created = state.tasks.filter(function (t) { return t.createdAt >= ws; });

    const days = [];
    for (let i = 6; i >= 0; i--) {
      const d0 = startOfDay(now) - i * DAY;
      const d1 = d0 + DAY;
      const n = state.tasks.filter(function (t) {
        return t.status === 'done' && t.completedAt && t.completedAt >= d0 && t.completedAt < d1;
      }).length;
      days.push({ ts: d0, n: n });
    }
    const max = Math.max.apply(null, days.map(function (d) { return d.n; }).concat([1]));

    const rank = state.tasks.filter(function (t) { return isOpen(t) && t.deferCount > 0; })
      .sort(function (a, b) { return b.deferCount - a.deferCount; }).slice(0, 3);
    const openTasks = state.tasks.filter(isOpen);

    view.innerHTML =
      '<div class="stats" style="margin-top:20px">' +
      '<div class="stat"><div class="stat__num">' + done.length + '</div><div class="stat__label">本周完成</div></div>' +
      '<div class="stat"><div class="stat__num stat__num--accent">' + late.length + '</div><div class="stat__label">还没处理</div></div>' +
      '<div class="stat"><div class="stat__num">' + created.length + '</div><div class="stat__label">本周新增</div></div>' +
      '</div>' +
      '<div class="card"><p class="card__title">最近 7 天完成情况</p><div class="bars">' +
      days.map(function (d) {
        const ratio = Math.max(0.04, d.n / max);
        const isToday = startOfDay(d.ts) === startOfDay(now);
        return '<div class="bar-wrap"><div class="bar ' + (isToday ? 'bar--today' : '') + '" style="transform:scaleY(' + ratio.toFixed(3) + ')"></div>' +
          '<div class="bar__label">' + WEEK_CN[new Date(d.ts).getDay()] + '</div></div>';
      }).join('') +
      '</div></div>' +
      '<div class="card"><p class="card__title">推迟最多的事</p>' +
      (rank.length
        ? rank.map(function (t, i) {
          return '<div class="rank" data-id="' + t.id + '" data-act="open"><span class="rank__n">' + (i + 1) + '</span>' +
            '<span class="rank__t">' + esc(t.title) + '</span><span class="rank__c">' + t.deferCount + ' 次</span></div>';
        }).join('')
        : '<p class="hint" style="margin:0">还没有反复推迟的事，挺好。</p>') +
      '</div>' +
      '<div class="card"><p class="card__title">没处理的事分几类</p><div class="typestats">' +
      ['track', 'biz', 'renew'].map(function (k) {
        const n = openTasks.filter(function (t) { return t.type === k; }).length;
        return '<div class="typestat ' + k + '"><b>' + n + '</b><span>' + TYPES[k] + '</span></div>';
      }).join('') + '</div></div>';
  }

  function renderMe() {
    const view = $('.view[data-view="me"]');
    const perm = ('Notification' in window) ? Notification.permission : 'unsupported';
    const permText = perm === 'granted' ? '已开启' : (perm === 'denied' ? '被拒绝，去设置里开' : '未开启');
    const total = state.tasks.length;
    const snaps = readSnaps();
    const nAbandoned = state.tasks.filter(function (t) { return t.status === 'abandoned'; }).length;
    const standalone = window.matchMedia('(display-mode: standalone)').matches ||
      window.navigator.standalone === true;
    const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent);
    const installTip = standalone ? '' :
      '<p class="section-title">第一步：装到桌面</p>' +
      '<div class="rows"><div class="row" style="display:block;line-height:1.75">' +
      '<span class="row__label" style="font-weight:500;font-size:14.5px;display:block;line-height:1.6">' +
      (isIOS ? '用 Safari 打开这一页' : '用 Chrome 打开这一页') +
      '</span>' +
      '<span style="font-size:14px;color:var(--muted)">' +
      (isIOS ? '点底部「分享」→ 往下滑 →「添加到主屏幕」' : '点右上角「⋮」→「添加到主屏幕」') +
      '</span>' +
      '<p class="hint" style="margin:6px 0 0">装好后从桌面图标进，才是全屏、能离线的 App；用浏览器标签页打开只是网页。</p>' +
      '</div></div>';

    view.innerHTML = installTip +
      '<p class="section-title">提醒</p>' +
      '<div class="rows">' +
      '<button class="row" data-act="notify"><span class="row__label">手机通知</span><span class="row__value">' + permText + '</span></button>' +
      '<div class="row"><span class="row__label">微信推送</span><span class="row__value">' + (settings.apiBase ? '已连接' : '未配置') + '</span></div>' +
      '</div>' +
      '<p class="hint">手机通知只在页面开着时可靠。想要关掉页面也能收到，得把下面这个后端跑起来，接上微信。</p>' +

      '<p class="section-title">微信提醒（需要后端）</p>' +
      '<div class="rows" style="padding:14px 16px;display:block">' +
      '<div class="field" style="margin-top:0"><label class="field__label">后端地址</label>' +
      '<input class="input" id="apiBase" type="url" placeholder="https://你的域名" value="' + esc(settings.apiBase) + '"></div>' +
      '<div class="field"><label class="field__label">访问令牌</label>' +
      '<input class="input" id="apiToken" type="text" placeholder="和后端 .env 里的 TOKEN 一致" value="' + esc(settings.token) + '"></div>' +
      '<div class="sheet__actions" style="margin-top:14px">' +
      '<button class="btn btn--ghost" data-act="testpush">测试推送</button>' +
      '<button class="btn btn--primary" data-act="saveapi">保存并同步</button></div>' +
      '</div>' +

      '<p class="section-title">数据</p>' +
      '<div class="rows">' +
      '<button class="row" data-act="exportcal"><span class="row__label">导出到手机日历</span><span class="row__value">.ics 文件</span></button>' +
      '<button class="row" data-act="subscribe"><span class="row__label">日历订阅地址</span><span class="row__value">' + (settings.apiBase ? '复制' : '需后端') + '</span></button>' +
      '<button class="row" data-act="export"><span class="row__label">导出备份</span><span class="row__value">JSON</span></button>' +
      '<button class="row" data-act="import"><span class="row__label">导入备份</span><span class="row__value">选择文件</span></button>' +
      '<button class="row" data-act="abandoned"><span class="row__label">已放弃的事</span><span class="row__value">' + nAbandoned + ' 件</span></button>' +
      '<button class="row" data-act="clear"><span class="row__label" style="color:#C2543C">清空所有事</span><span class="row__value">' + total + ' 条</span></button>' +
      '</div>' +

      '<p class="section-title">数据安全</p>' +
      '<div class="rows">' +
      '<button class="row" data-act="snaps"><span class="row__label">本地快照</span><span class="row__value">' + (snaps.length ? snaps.length + ' 份 · 可回滚' : '还没有') + '</span></button>' +
      '<button class="row" data-act="archive"><span class="row__label">服务器存档</span><span class="row__value">' + (settings.apiBase ? '按天留 30 天' : '未连接') + '</span></button>' +
      '<button class="row" data-act="protect"><span class="row__label">防清缓存</span><span class="row__value">' + (settings.persisted ? '已保护' : '未申请') + '</span></button>' +
      '</div>' +
      '<p class="hint">每次改动前会自动留一份上一版，删错了能在「本地快照」里回滚。装到桌面后点「防清缓存」，系统清理的优先级会降低。</p>' +

      '<p class="section-title">关于</p>' +
      '<div class="rows">' +
      '<div class="row"><span class="row__label">不漏</span><span class="row__value">v0.1.15</span></div>' +
      '<div class="row"><span class="row__label">数据存哪</span><span class="row__value">只在这台设备</span></div>' +
      '</div>' +
      '<p class="hint" style="margin-top:16px">数据存在这台设备的浏览器里，清除网站数据会丢。重要的定期导出备份；误删了先在「本地快照」里回滚。</p>' +
      '<input type="file" id="importFile" accept="application/json" hidden>';
  }

  /* ---------------- 抽屉 ---------------- */
  function openSheet(id) {
    $('#scrim').classList.add('is-open');
    $('#' + id).classList.add('is-open');
    // 只有记事的抽屉会让加号转成叉（它就是这个抽屉的开关）
    if (id === 'addSheet') $('#fab').classList.add('is-open');
    document.body.style.overflow = 'hidden';
  }

  function closeSheets() {
    $('#scrim').classList.remove('is-open');
    $$('.sheet').forEach(function (s) { s.classList.remove('is-open'); });
    $('#fab').classList.remove('is-open');
    document.body.style.overflow = '';
    editingId = null;
  }

  function openAdd(preset) {
    addType = 'biz';
    addTypeTouched = false;
    addRemindTouched = false;
    addRepeat = 'none';
    addRepeatTouched = false;
    const init = preset ? defaultRemindFor(preset) : { offsets: [1], time: '10:30' };
    addOffsets = remindOffsets({ remind: init });
    addTime = init.time;
    presetDue = preset || null;
    $('#quickInput').value = '';
    $('#parseHint').innerHTML = presetDue
      ? '已选 ' + fmtDue(presetDue) + '，也可以直接改句子里的时间'
      : '说清时间，我自动帮你定闹钟';
    $('#addRemindTime').value = addTime;
    syncChips('#addType', 't', addType);
    syncChips('#addRepeat', 'r', 'none');
    syncChipsMulti('#addRemindOffset', 'o', addOffsets);
    updateRepeatHint();
    updateRemindHint();
    openSheet('addSheet');
    setTimeout(function () { $('#quickInput').focus(); }, 320);
  }

  function currentAddDue() {
    const raw = $('#quickInput').value.trim();
    if (!raw) return presetDue;
    const r = window.parseTask(raw);
    return r.due || presetDue;
  }

  // 续保天生是周期业务：没手动选过「重复」时，选续保就默认每年
  function syncRepeatWithType() {
    if (addRepeatTouched) return;
    const want = addType === 'renew' ? 'year' : 'none';
    if (addRepeat !== want) {
      addRepeat = want;
      syncChips('#addRepeat', 'r', addRepeat);
      updateRepeatHint();
    }
  }

  function updateRepeatHint() {
    const el = $('#addRepeatHint');
    if (!el) return;
    if (addRepeat === 'none') { el.textContent = '只提醒这一次'; return; }
    const due = currentAddDue();
    if (!due) { el.textContent = '定了截止时间后才会按周期重复'; return; }
    const next = nextOccurrence({ due: due, repeat: { every: addRepeat, anchor: due, count: 0 } });
    el.textContent = REPEATS[addRepeat] + '一次 · 下次 ' + fmtYMD(next) + '，完成后自动排下一条';
  }

  function updateDetailRepeatHint() {
    const el = $('#dRepeatHint');
    if (!el) return;
    const every = getChip('#dRepeat', 'r') || 'none';
    const dueVal = $('#dDue').value;
    if (every === 'none') { el.textContent = '只提醒这一次'; return; }
    if (!dueVal) { el.textContent = '先定一个截止时间'; return; }
    const due = new Date(dueVal).getTime();
    const next = nextOccurrence({ due: due, repeat: { every: every, anchor: due, count: 0 } });
    el.textContent = REPEATS[every] + '一次 · 下次 ' + fmtYMD(next);
  }

  function updateRemindHint() {
    const el = $('#addRemindHint');
    if (!el) return;
    const due = currentAddDue();
    if (!due) {
      el.textContent = '定了截止时间后才会提醒';
      return;
    }
    el.textContent = remindText({ due: due, remind: { offsets: addOffsets, time: addTime } });
  }

  function updateDetailRemindHint() {
    const el = $('#dRemindHint');
    if (!el) return;
    const dueVal = $('#dDue').value;
    if (!dueVal) {
      el.textContent = '定了截止时间后才会提醒';
      return;
    }
    const offs = getChips('#dRemindOffset', 'o');
    const time = $('#dRemindTime').value;
    el.textContent = remindText({
      due: new Date(dueVal).getTime(),
      remind: { offsets: offs.length ? offs : [0], time: time }
    });
  }

  function updateParseHint() {
    const raw = $('#quickInput').value.trim();
    if (!raw) {
      $('#parseHint').classList.remove('parse-track', 'parse-biz', 'parse-renew');
      $('#parseHint').innerHTML = presetDue
        ? '已选 ' + fmtDue(presetDue) + '，直接写标题就行'
        : '说清时间，我自动帮你定闹钟';
      // 清空后没手动选过的话，类型回到默认业务
      if (!addTypeTouched && addType !== 'biz') {
        addType = 'biz';
        syncChips('#addType', 't', addType);
      }
      syncRepeatWithType();
      updateRemindHint();
      return;
    }
    const r = window.parseTask(raw);
    if (r.matched && r.due) {
      $('#parseHint').innerHTML = '识别为 <b>' + fmtDue(r.due) + '</b> · ' + esc(r.title || raw);
    } else {
      $('#parseHint').innerHTML = presetDue
        ? '按选定日期 ' + fmtDue(presetDue) + ' 记下'
        : '没识别到时间，会先放进收件箱';
    }
    // 没手动选过类型时，按标题关键词自动归类，并高亮对应按钮
    if (!addTypeTouched) {
      const g = guessType(r.title || raw);
      if (g !== addType) {
        addType = g;
        syncChips('#addType', 't', addType);
      }
    }
    syncRepeatWithType();
    $('#parseHint').classList.remove('parse-track', 'parse-biz', 'parse-renew');
    $('#parseHint').classList.add('parse-' + addType);
    $('#parseHint').innerHTML += ' <span class="parse-type">归「' + TYPES[addType] + '」' + (addTypeTouched ? '' : '（自动）') + '</span>';

    // 没手动调过提醒时，挑一个一定落在未来的提醒点，避免"设了却不响"
    if (!addRemindTouched) {
      const best = defaultRemindFor(r.due || presetDue);
      if (best.offsets[0] !== addOffsets[0] || best.time !== addTime) {
        addOffsets = best.offsets.slice();
        addTime = best.time;
        $('#addRemindTime').value = addTime;
        syncChipsMulti('#addRemindOffset', 'o', addOffsets);
      }
    }
    updateRemindHint();
    updateRepeatHint();
  }

  function saveNew() {
    const raw = $('#quickInput').value.trim();
    if (!raw) { toast('先写点什么'); return; }
    const r = window.parseTask(raw);
    const now = Date.now();
    const due = r.due || presetDue || null;
    // 兜底：万一没触发 input（比如直接回车），这里再算一次
    const finalType = addTypeTouched ? addType : guessType(r.title || raw);
    // 周期只对「有截止时间」的任务有意义；没时间就没有下一次可算
    const finalRepeat = (addRepeat !== 'none' && due)
      ? { every: addRepeat, anchor: due, count: 0 }
      : null;
    const finalRemind = addRemindTouched
      ? { offsets: addOffsets.slice(), time: addTime || '10:30' }
      : defaultRemindFor(due);
    // 把算好的所有绝对触发时间一起存下来，前端显示什么时间，后端就在什么时间发
    if (due) {
      finalRemind.fires = fireAts({ due: due, remind: finalRemind });
      // 兼容旧字段：保留最早一次，旧备份/旧客户端仍可读
      finalRemind.fireAt = finalRemind.fires[0] || null;
    }
    const task = {
      id: uid(),
      title: r.title || raw,
      note: '',
      due: due,
      type: finalType,
      status: 'todo',
      deferCount: 0,
      repeat: finalRepeat,
      remind: finalRemind,
      createdAt: now,
      updatedAt: now,
      completedAt: null
    };
    state.tasks.unshift(task);
    state._justAdded = task.id;
    closeSheets();
    touch();
    askPersist();
    toast('归「' + TYPES[finalType] + '」· ' + (due ? remindText(task) : '在收件箱'));
  }

  function openDetail(id) {
    const t = state.tasks.find(function (x) { return x.id === id; });
    if (!t) return;
    editingId = id;
    $('#dTitle').value = t.title;
    $('#dNote').value = t.note || '';
    $('#dDue').value = t.due ? toLocalInput(t.due) : '';
    syncChipsMulti('#dRemindOffset', 'o', remindOffsets(t));
    $('#dRemindTime').value = remindTime(t);
    syncChips('#dType', 't', t.type || 'biz');
    syncChips('#dStatus', 's', t.status);
    const rp0 = repeatOf(t);
    syncChips('#dRepeat', 'r', rp0 ? rp0.every : 'none');
    $('#dAddCal').hidden = !t.due;
    $('#dHint').textContent = t.deferCount > 0 ? '这件事已经推迟 ' + t.deferCount + ' 次了。' : '';
    updateDetailRepeatHint();
    updateDetailRemindHint();
    openSheet('detailSheet');
  }

  function syncChips(sel, attr, value) {
    $$(sel + ' .chip').forEach(function (c) {
      c.classList.toggle('is-on', c.getAttribute('data-' + attr) === String(value));
    });
  }

  // 多选版：一组里可以同时选中多个
  function syncChipsMulti(sel, attr, values) {
    const set = (values || []).map(String);
    $$(sel + ' .chip').forEach(function (c) {
      c.classList.toggle('is-on', set.indexOf(c.getAttribute('data-' + attr)) >= 0);
    });
  }

  function getChips(sel, attr) {
    return $$(sel + ' .chip.is-on').map(function (c) { return +c.getAttribute('data-' + attr); });
  }

  function getChip(sel, attr) {
    const on = $(sel + ' .chip.is-on');
    return on ? on.getAttribute('data-' + attr) : null;
  }

  function saveDetail() {
    const t = state.tasks.find(function (x) { return x.id === editingId; });
    if (!t) return;
    const title = $('#dTitle').value.trim();
    if (!title) { toast('标题不能空'); return; }
    const prevDue = t.due;
    const dueVal = $('#dDue').value;
    t.title = title;
    t.note = $('#dNote').value.trim();
    t.due = dueVal ? new Date(dueVal).getTime() : null;
    const dueChanged = t.due !== prevDue;
    const picked = getChips('#dRemindOffset', 'o');
    t.remind = {
      offsets: picked.length ? picked : [0],
      time: $('#dRemindTime').value || '10:30'
    };
    // 改了截止时间后，把已经落在过去的提醒点去掉；一个不剩就自动挪一档
    let adjusted = false;
    if (t.due) {
      const nowMs = Date.now();
      const all = remindOffsets(t);
      const keep = all.filter(function (off) {
        const d = new Date(t.due);
        const p = String(t.remind.time).split(':');
        const f = new Date(d.getFullYear(), d.getMonth(), d.getDate() - off, +p[0] || 0, +p[1] || 0, 0, 0).getTime();
        return f > nowMs + 30000;
      });
      if (!keep.length) {
        const best = defaultRemindFor(t.due);
        t.remind.offsets = best.offsets;
        t.remind.time = best.time;
        adjusted = true;
      } else if (keep.length < all.length) {
        t.remind.offsets = keep;
        adjusted = true;
      }
      t.remind.fires = fireAts(t);
      t.remind.fireAt = t.remind.fires[0] || null;
    }
    // 周期：改了日期就把锚点挪到新日期、计数归零；改成不重复就彻底去掉
    const every = getChip('#dRepeat', 'r') || 'none';
    const rp = repeatOf(t);
    if (every !== 'none' && t.due) {
      if (rp && rp.every === every && !dueChanged) {
        t.repeat = { every: every, anchor: rp.anchor || t.due, count: rp.count || 0 };
      } else {
        t.repeat = { every: every, anchor: t.due, count: 0 };
      }
    } else {
      t.repeat = null;
    }
    t.type = getChip('#dType', 't') || 'biz';
    const st = getChip('#dStatus', 's') || 'todo';
    if (st === 'done' && t.status !== 'done') t.completedAt = Date.now();
    if (st !== 'done') t.completedAt = null;
    if (st === 'abandoned' && t.status !== 'abandoned') t.abandonedAt = Date.now();
    if (st !== 'abandoned') t.abandonedAt = null;
    const wasAbandoned = st === 'abandoned';
    t.status = st;
    t.updatedAt = Date.now();
    closeSheets();
    touch();
    const nRemind = (t.remind && t.remind.offsets) ? t.remind.offsets.length : 0;
    if (wasAbandoned) { toast('已放弃 · 在我的里能找回'); return; }
    toast(adjusted ? '已保存 · 提醒调整到 ' + nRemind + ' 次' : (nRemind > 1 ? '已保存 · ' + nRemind + ' 次提醒' : '已保存'));
  }

  function toggleDone(id, el) {
    const t = state.tasks.find(function (x) { return x.id === id; });
    if (!t) return;
    if (t.status === 'done') {
      t.status = 'todo';
      t.completedAt = null;
      t.updatedAt = Date.now();
      touch();
      return;
    }
    // 勾完先让卡片退场 200ms，再真正移出，避免「点了就消失」
    if (el) el.classList.add('is-just-done');   // 外圈闪一下绿光
    const finish = function () {
      t.status = 'done';
      t.completedAt = Date.now();
      t.updatedAt = Date.now();
      // 周期任务：这一条进历史，同时把下一条排出来（不完成就一直不排）
      const rp = repeatOf(t);
      let said = '';
      if (rp && t.due) {
        const anchor = rp.anchor || t.due;
        let n = (rp.count || 0) + 1;
        let next = occurrenceAt(anchor, rp.every, n);
        // 拖了好几个周期才完成时，一路推到未来，别生成一条已经过期的
        let guard = 0;
        while (next <= Date.now() && guard < 60) { n++; next = occurrenceAt(anchor, rp.every, n); guard++; }
        const keep = (t.remind && t.remind.offsets) ? t.remind.offsets.slice() : [0];
        const nt = {
          id: uid(),
          title: t.title,
          note: t.note || '',
          due: next,
          type: t.type,
          status: 'todo',
          deferCount: 0,
          repeat: { every: rp.every, anchor: anchor, count: n },
          remind: { offsets: keep, time: (t.remind && t.remind.time) || '10:30' },
          createdAt: Date.now(),
          updatedAt: Date.now(),
          completedAt: null
        };
        nt.remind.fires = fireAts(nt);
        nt.remind.fireAt = nt.remind.fires[0] || null;
        state.tasks.unshift(nt);
        said = '已完成 · 下次 ' + fmtYMD(next);
      }
      touch();
      if (said) toast(said);
    };
    if (el) {
      el.classList.add('is-leaving');
      let gone = false;
      const go = function () { if (gone) return; gone = true; finish(); };
      el.addEventListener('animationend', go, { once: true });
      setTimeout(go, 260); // 动画被打断时的兜底
    } else {
      finish();
    }
  }

  /* ---------------- 提醒 ---------------- */
  function scheduleNotifications() {
    timers.forEach(clearTimeout);
    timers = [];
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    const now = Date.now();

    state.tasks.filter(function (t) { return isOpen(t) && t.due; }).forEach(function (t) {
      fireAts(t).forEach(function (at) {
        const delay = at - now;
        if (delay > 500 && delay < 30 * 86400000) {
          timers.push(setTimeout(function () { fire(t); }, delay));
        }
      });
      // 逾期后每 2 小时再提醒一次，最多提醒到 8 小时后
      for (let i = 1; i <= 4; i++) {
        const at = t.due + i * 2 * 3600000;
        const delay = at - now;
        if (delay > 500 && delay < 6 * 3600000) {
          timers.push(setTimeout(function () { fire(t); }, delay));
        }
      }
    });
  }

  function fire(t) {
    if (!isOpen(t)) return;
    const late = t.due && t.due < Date.now();
    const typeName = TYPES[t.type] || '业务';
    try {
      new Notification(late ? '不漏 · 已经逾期' : '不漏 · 快到点了', {
        body: '[' + typeName + '] ' + t.title + (t.due ? '（' + fmtDue(t.due) + '）' : ''),
        tag: t.id,
        icon: 'icon-192.png'
      });
    } catch (e) { /* 忽略 */ }
  }

  function askNotify() {
    if (!('Notification' in window)) { toast('这个浏览器不支持通知'); return; }
    Notification.requestPermission().then(function (p) {
      toast(p === 'granted' ? '通知开了，页面开着时能响' : '没开成，去浏览器设置里允许通知');
      render();
      scheduleNotifications();
    });
  }

  /* ---------------- 同步 ---------------- */
  function apiUrl(path) {
    return settings.apiBase.replace(/\/+$/, '') + path;
  }

  function queuePush() {
    if (!settings.apiBase) return;
    clearTimeout(pushTimer);
    pushTimer = setTimeout(push, 2500);
  }

  function push() {
    if (!settings.apiBase) return;
    fetch(apiUrl('/api/snapshot'), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-Token': settings.token || '' },
      body: JSON.stringify({ tasks: state.tasks, snapshotAt: Date.now() })
    }).then(function (r) {
      if (!r.ok) throw new Error('bad');
      const el = $('#syncState');
      el.hidden = false;
      el.textContent = '已同步';
      setTimeout(function () { el.hidden = true; }, 2200);
    }).catch(function () { /* 离线就下次再推 */ });
  }

  function pull() {
    if (!settings.apiBase) return Promise.resolve();
    return fetch(apiUrl('/api/snapshot'), {
      headers: { 'X-Token': settings.token || '' }
    }).then(function (r) { return r.ok ? r.json() : null; }).then(function (data) {
      if (data && data.snapshotAt && data.snapshotAt > settings.snapshotAt && Array.isArray(data.tasks)) {
        state.tasks = data.tasks;
        settings.snapshotAt = data.snapshotAt;
        saveLocal();
        saveSettings();
        render();
      }
    }).catch(function () { /* 离线用本地 */ });
  }

  function testPush() {
    if (!settings.apiBase) { toast('先填后端地址'); return; }
    fetch(apiUrl('/api/push/test'), {
      method: 'POST',
      headers: { 'X-Token': settings.token || '' }
    }).then(function (r) { return r.json(); }).then(function (d) {
      toast(d && d.ok ? '已发到微信，去看看' : '发送失败：' + ((d && d.error) || '检查后端'));
    }).catch(function () { toast('连不上后端'); });
  }

  /* ---------------- 手机日历 ---------------- */
  function icsEscape(s) {
    const bs = String.fromCharCode(92);
    return String(s == null ? '' : s)
      .split(bs).join(bs + bs)
      .split(';').join(bs + ';')
      .split(',').join(bs + ',')
      .split(String.fromCharCode(13)).join('')
      .split(String.fromCharCode(10)).join(bs + 'n');
  }

  function icsStamp(ms) {
    const d = new Date(ms);
    return d.getUTCFullYear() + pad(d.getUTCMonth() + 1) + pad(d.getUTCDate()) + 'T' +
      pad(d.getUTCHours()) + pad(d.getUTCMinutes()) + pad(d.getUTCSeconds()) + 'Z';
  }

  function icsDuration(mins) {
    const negative = mins < 0 ? '-' : '';
    let m = Math.abs(Math.round(mins));
    const days = Math.floor(m / 1440); m -= days * 1440;
    const hh = Math.floor(m / 60); m -= hh * 60;
    let s = 'P';
    if (days) s += days + 'D';
    s += 'T';
    if (hh) s += hh + 'H';
    if (m) s += m + 'M';
    if (s === 'PT') s = 'PT0M';
    return negative + s;
  }

  function buildICS(tasks) {
    const lines = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Bulou//Tasks//CN',
      'CALSCALE:GREGORIAN',
      'METHOD:PUBLISH',
      'X-WR-CALNAME:不漏'
    ];
    const stamp = icsStamp(Date.now());
    (tasks || []).forEach(function (t) {
      if (!t || !t.due) return;
      const due = +t.due;
      const type = TYPES[t.type] ? t.type : 'biz';
      const fires = fireAts(t);
      lines.push('BEGIN:VEVENT');
      lines.push('UID:' + String(t.id).replace(/[^A-Za-z0-9._@-]/g, '') + '@bulou');
      lines.push('DTSTAMP:' + stamp);
      lines.push('DTSTART:' + icsStamp(due));
      lines.push('DTEND:' + icsStamp(due + 30 * 60000));
      lines.push('SUMMARY:' + icsEscape('[' + TYPES[type] + '] ' + t.title));
      lines.push('DESCRIPTION:' + icsEscape(
        '类型：' + TYPES[type] + '\n' +
        '状态：' + (STATUS[t.status] || '待办') + '\n' +
        '提醒：' + remindText(t) + '\n' +
        '推迟：' + (t.deferCount || 0) + ' 次'
      ));
      fires.forEach(function (f) {
        const triggerMin = Math.round((f - due) / 60000);
        if (triggerMin < 0) {
          lines.push('BEGIN:VALARM');
          lines.push('ACTION:DISPLAY');
          lines.push('TRIGGER:' + icsDuration(triggerMin));
          lines.push('DESCRIPTION:' + icsEscape('不漏提醒：' + t.title));
          lines.push('END:VALARM');
        }
      });
      lines.push('END:VEVENT');
    });
    lines.push('END:VCALENDAR');
    return lines.join('\r\n') + '\r\n';
  }

  function downloadICS(tasks, name) {
    const blob = new Blob([buildICS(tasks)], { type: 'text/calendar;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 1500);
    return true;
  }

  function exportCalendar() {
    // 只导还没完成的：周期任务每完成一次会生成下一条，
    // 把历史也导进去会让日历越积越乱
    const tasks = state.tasks.filter(function (t) { return !!t.due && isOpen(t); });
    if (!tasks.length) { toast('还没有定了时间的事'); return; }
    const d = new Date();
    downloadICS(tasks, 'bulou-日历-' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '.ics');
    toast('导出了 ' + tasks.length + ' 件 · 用手机日历打开这个文件');
  }

  /* ---------------- 数据 ---------------- */
  function fmtSnapTime(ts) {
    const d = new Date(ts);
    const diff = Math.round((startOfDay(Date.now()) - startOfDay(ts)) / DAY);
    const hm = pad(d.getHours()) + ':' + pad(d.getMinutes());
    if (diff === 0) return '今天 ' + hm;
    if (diff === 1) return '昨天 ' + hm;
    return (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + hm;
  }

  function openList(title, hint, html) {
    $('#listTitle').textContent = title;
    $('#listHint').textContent = hint || '';
    // 直接把条目包成卡片样式；空状态自带底板，不再包
    const needBox = html && html.indexOf('class="empty"') < 0;
    $('#listBody').innerHTML = needBox ? '<div class="rows" style="margin-top:4px">' + html + '</div>' : (html || '');
    openSheet('listSheet');
  }

  // 本地快照：每次改动前的备份，最多 10 份
  function openSnaps() {
    const list = readSnaps();
    if (!list.length) {
      openList('本地快照', '', '<div class="empty" style="margin:14px 0;padding:24px 14px"><strong>还没有快照</strong>改一次任务，就会自动留一份上一版。</div>');
      return;
    }
    openList('本地快照', '点「回到这版」把当时的任务换回来；现在这版会先自动存一份，不怕点错。',
      list.map(function (s, i) {
        return '<div class="row"><div class="row__label" style="display:block">' +
          '<b>' + fmtSnapTime(s.at) + '</b>' +
          '<span class="hint" style="margin:2px 0 0">' + ((s.tasks || []).length) + ' 件</span></div>' +
          '<button class="btn btn--ghost btn--mini" data-snaprestore="' + i + '">回到这版</button></div>';
      }).join(''));
  }

  function restoreSnap(i) {
    const list = readSnaps();
    const s = list[i];
    if (!s) { toast('这份快照不在了'); return; }
    if (!confirm('回到 ' + fmtSnapTime(s.at) + ' 的样子？现在这 ' + state.tasks.length + ' 件会先存成一份快照。')) return;
    pushSnap(JSON.stringify(state.tasks), true);
    state.tasks = s.tasks;
    closeSheets();
    touch();
    toast('已回到 ' + fmtSnapTime(s.at));
  }

  // 已放弃：不想做又不想删，先放这儿，随时能捡回来
  function openAbandoned() {
    const list = state.tasks.filter(function (t) { return t.status === 'abandoned'; })
      .sort(function (a, b) { return (b.abandonedAt || 0) - (a.abandonedAt || 0); });
    if (!list.length) {
      openList('已放弃的事', '', '<div class="empty" style="margin:14px 0;padding:24px 14px"><strong>没有放弃的事</strong>不想做又不想删的，在详情里选「已放弃」。</div>');
      return;
    }
    openList('已放弃的事', '改主意了点「捡回来」，它会回到待办里。',
      list.map(function (t) {
        return '<div class="row"><div class="row__label" style="display:block">' +
          '<b>' + esc(t.title) + '</b>' +
          '<span class="hint" style="margin:2px 0 0">' + (TYPES[t.type] || '业务') +
          (t.due ? ' · ' + fmtDue(t.due) : '') + ' · 放弃于 ' + fmtSnapTime(t.abandonedAt || t.updatedAt) + '</span></div>' +
          '<button class="btn btn--ghost btn--mini" data-restore="' + t.id + '">捡回来</button></div>';
      }).join(''));
  }

  function restoreTask(id) {
    const t = state.tasks.find(function (x) { return x.id === id; });
    if (!t) return;
    t.status = 'todo';
    t.abandonedAt = null;
    t.updatedAt = Date.now();
    closeSheets();
    touch();
    toast('捡回来了 · ' + t.title);
  }

  // 服务器按天存档（要在「我的」里填了后端地址才有）
  function openArchive() {
    if (!settings.apiBase) { toast('先在上面填后端地址'); return; }
    openList('服务器存档', '正在读…', '');
    fetch(apiUrl('/api/archive'), { headers: { 'X-Token': settings.token || '' } })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        const list = (d && d.days) || [];
        if (!list.length) {
          openList('服务器存档', '', '<div class="empty" style="margin:14px 0;padding:24px 14px"><strong>服务器上还没有存档</strong>连上后端后，每天会自动留一份。</div>');
          return;
        }
        openList('服务器存档', '服务器每天留一份，保留 30 天。点「恢复到这天」会用那天的任务替换现在的。',
          list.map(function (x) {
            return '<div class="row"><div class="row__label" style="display:block">' +
              '<b>' + esc(x.date) + '</b>' +
              '<span class="hint" style="margin:2px 0 0">' + x.count + ' 件 · ' + fmtSnapTime(x.at) + '</span></div>' +
              '<button class="btn btn--ghost btn--mini" data-archrestore="' + esc(x.date) + '">恢复到这天</button></div>';
          }).join(''));
      })
      .catch(function () { openList('服务器存档', '', '<div class="empty">连不上服务器，检查地址和令牌。</div>'); });
  }

  function restoreArchive(date) {
    if (!settings.apiBase) return;
    if (!confirm('用 ' + date + ' 的存档替换现在的全部任务？现在这 ' + state.tasks.length + ' 件会先存一份本地快照。')) return;
    fetch(apiUrl('/api/archive/' + encodeURIComponent(date)), { headers: { 'X-Token': settings.token || '' } })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        if (!d || !Array.isArray(d.tasks)) { toast('这天没有存档'); return; }
        pushSnap(JSON.stringify(state.tasks), true);
        state.tasks = d.tasks;
        closeSheets();
        touch();
        toast('已恢复 ' + d.tasks.length + ' 件');
      })
      .catch(function () { toast('连不上服务器'); });
  }

  // 日历订阅：手机日历订阅这个地址，App 里改了任务，日历自动跟着变
  function showSubscribe() {
    if (!settings.apiBase) { toast('先在上面填后端地址'); return; }
    const url = apiUrl('/api/calendar.ics') + '?token=' + encodeURIComponent(settings.token || '');
    openList('日历订阅地址',
      '手机日历里找「添加订阅日历」：苹果是 设置 → 日历 → 账户 → 添加账户 → 其他 → 添加订阅日历；安卓各机型略有不同。手机和电脑要在同一个 WiFi，而且电脑上的后端得开着，日历才刷新得动。',
      '<div class="row" style="display:block;padding:14px">' +
      '<code class="code">' + esc(url) + '</code>' +
      '<div class="sheet__actions" style="margin-top:12px">' +
      '<button class="btn btn--primary" data-act="copycal" data-url="' + esc(url) + '">复制地址</button></div></div>');
  }

  function copyText(s) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(s).then(function () { toast('复制好了'); })
        .catch(function () { toast('复制失败，长按选中吧'); });
    } else {
      toast('这个浏览器不支持一键复制，长按选中吧');
    }
  }

  // 申请「持久化存储」：降低系统清缓存时把数据带走的机会
  function askPersist() {
    if (settings.persisted) return;
    if (!navigator.storage || !navigator.storage.persist) return;
    if (navigator.storage.persisted) {
      navigator.storage.persisted().then(function (ok) {
        if (ok) { settings.persisted = true; saveSettings(); return; }
        navigator.storage.persist().then(function (g) {
          settings.persisted = !!g;
          saveSettings();
        }).catch(function () { /* 忽略 */ });
      }).catch(function () { /* 忽略 */ });
      return;
    }
    navigator.storage.persist().then(function (g) {
      settings.persisted = !!g;
      saveSettings();
    }).catch(function () { /* 忽略 */ });
  }

  function exportData() {
    const blob = new Blob([JSON.stringify({ tasks: state.tasks, exportedAt: Date.now() }, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'bulou-' + new Date().toISOString().slice(0, 10) + '.json';
    a.click();
    URL.revokeObjectURL(a.href);
    settings.lastExportAt = Date.now();
    saveSettings();
    toast('已导出');
  }

  function importData(file) {
    const reader = new FileReader();
    reader.onload = function () {
      try {
        const data = JSON.parse(reader.result);
        const list = Array.isArray(data) ? data : data.tasks;
        if (!Array.isArray(list)) throw new Error('格式不对');
        forceSnap();   // 导入会整份替换，先留一份现在的
        state.tasks = list;
        state.tasks.forEach(function (t) {
          if (!TYPES[t.type]) t.type = 'biz';
          if (typeof t.note !== 'string') t.note = '';
          if (!STATUS[t.status]) t.status = 'todo';
        });
        touch();
        render();
        toast('导入了 ' + list.length + ' 条');
      } catch (e) {
        toast('这个文件读不了');
      }
    };
    reader.readAsText(file);
  }

  /* ---------------- 事件 ---------------- */
  function bind() {
    $$('.tab').forEach(function (b) {
      b.addEventListener('click', function () {
        state.tab = b.getAttribute('data-tab');
        render();
        window.scrollTo({ top: 0 });
      });
    });

    $('#fab').addEventListener('click', function () { openAdd(); });
    $('#scrim').addEventListener('click', closeSheets);
    $('#addCancel').addEventListener('click', closeSheets);
    $('#addSave').addEventListener('click', saveNew);
    $('#dSave').addEventListener('click', saveDetail);
    $('#quickInput').addEventListener('input', updateParseHint);

    // 按 Esc 关掉抽屉（电脑上顺手，手机外接键盘也能用）
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') closeSheets();
    });

    $('#quickInput').addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        saveNew();
      }
    });

    ['#dStatus', '#addType', '#dType'].forEach(function (sel) {
      $(sel).addEventListener('click', function (e) {
        const chip = e.target.closest('.chip');
        if (!chip) return;
        $$(sel + ' .chip').forEach(function (c) { c.classList.remove('is-on'); });
        chip.classList.add('is-on');
        if (sel === '#addType') {
          addType = chip.getAttribute('data-t');
          addTypeTouched = true;
          syncRepeatWithType();
          updateRepeatHint();
        }
        if (sel === '#dType') updateDetailRepeatHint();
      });
    });

    // 重复是单选：点一个就换一个
    ['#addRepeat', '#dRepeat'].forEach(function (sel) {
      $(sel).addEventListener('click', function (e) {
        const chip = e.target.closest('.chip');
        if (!chip) return;
        $$(sel + ' .chip').forEach(function (c) { c.classList.remove('is-on'); });
        chip.classList.add('is-on');
        if (sel === '#addRepeat') {
          addRepeat = chip.getAttribute('data-r');
          addRepeatTouched = true;
          updateRepeatHint();
        } else {
          updateDetailRepeatHint();
        }
      });
    });

    // 提前提醒：多选，至少保留一个
    ['#addRemindOffset', '#dRemindOffset'].forEach(function (sel) {
      $(sel).addEventListener('click', function (e) {
        const chip = e.target.closest('.chip');
        if (!chip) return;
        const on = $$(sel + ' .chip.is-on');
        if (chip.classList.contains('is-on') && on.length <= 1) return; // 不能一个都不选
        chip.classList.toggle('is-on');
        if (sel === '#addRemindOffset') {
          addOffsets = getChips('#addRemindOffset', 'o');
          addRemindTouched = true;
          updateRemindHint();
        } else {
          updateDetailRemindHint();
        }
      });
    });

    $('#addRemindTime').addEventListener('input', function () {
      addTime = this.value || '10:30';
      addRemindTouched = true;
      updateRemindHint();
    });
    $('#dRemindTime').addEventListener('input', updateDetailRemindHint);
    $('#dDue').addEventListener('change', function () {
      updateDetailRemindHint();
      updateDetailRepeatHint();
    });

    $('.view[data-view="calendar"]').addEventListener('click', function (e) {
      const nav = e.target.closest('[data-act]');
      if (nav) {
        const a = nav.getAttribute('data-act');
        if (a === 'calprev') { calMonth = new Date(calMonth.getFullYear(), calMonth.getMonth() - 1, 1); render(); return; }
        if (a === 'calnext') { calMonth = new Date(calMonth.getFullYear(), calMonth.getMonth() + 1, 1); render(); return; }
        if (a === 'caltoday') {
          const n = new Date();
          calMonth = new Date(n.getFullYear(), n.getMonth(), 1);
          render();
          return;
        }
      }
      const cell = e.target.closest('[data-ts]');
      if (cell) openDaySheet(+cell.getAttribute('data-ts'));
    });

    $('#dayClose').addEventListener('click', closeSheets);    $('#dayAdd').addEventListener('click', function () {
      const d = new Date(dayDate || Date.now());
      closeSheets();
      openAdd(startOfDay(d.getTime()) + 18 * 3600000);
    });
    $('#dayList').addEventListener('click', function (e) {
      const el = e.target.closest('[data-act]');
      if (!el) return;
      const card = el.closest('[data-id]');
      const id = card && card.getAttribute('data-id');
      if (!id) return;
      if (el.getAttribute('data-act') === 'toggle') {
        toggleDone(id, el.closest('.task'));
        setTimeout(function () {
          if ($('#daySheet').classList.contains('is-open')) openDaySheet(dayDate);
        }, 220);
      } else if (el.getAttribute('data-act') === 'open') {
        closeSheets();
        openDetail(id);
      }
    });

    // 抽屉里「看全部」：清掉类别筛选，抽屉和后面的日历一起刷新
    $('#daySheet').addEventListener('click', function (e) {
      if (!e.target.closest('[data-act="dayall"]')) return;
      e.preventDefault();
      state.filter = 'all';
      render();
      openDaySheet(dayDate);
    });

    $('#deferDay').addEventListener('click', function () { defer(DAY); });
    $('#deferWeek').addEventListener('click', function () { defer(7 * DAY); });

    // 手机上一不小心双击：第一下完成后列表重排，第二下会落到下面那张卡上，
    // 结果连着完成两件事。同一位置 400ms 内只认第一次点击。
    let lastCheck = { t: 0, x: 0, y: 0 };
    document.addEventListener('click', function (e) {
      if (!e.target.closest('.check')) return;
      const now = Date.now();
      if (now - lastCheck.t < 400 &&
          Math.abs(e.clientX - lastCheck.x) < 14 &&
          Math.abs(e.clientY - lastCheck.y) < 14) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      lastCheck = { t: now, x: e.clientX, y: e.clientY };
    }, true);

    // 一次性把全部未完成的任务导出去：一个一个加太麻烦。
    // 和设置里的「导出到手机日历」走同一个函数，两边结果一致。
    $('#dAddCal').addEventListener('click', function () {
      exportCalendar();
    });

    $('#dDelete').addEventListener('click', function () {
      if (!editingId) return;
      const t = state.tasks.find(function (x) { return x.id === editingId; });
      if (!confirm('删掉「' + ((t && t.title) || '这件事') + '」？删了就找不回来了。')) return;
      forceSnap();   // 删之前先留一份，万一手滑还能回滚
      state.tasks = state.tasks.filter(function (x) { return x.id !== editingId; });
      closeSheets();
      touch();
      toast('删了');
    });

    $('#main').addEventListener('click', function (e) {
      const actEl = e.target.closest('[data-act]');
      if (!actEl) return;
      const act = actEl.getAttribute('data-act');
      const card = e.target.closest('[data-id]');
      const id = card && card.getAttribute('data-id');

      if (act === 'toggle') { toggleDone(id, card); return; }
      if (act === 'open') { openDetail(id); return; }
      if (act === 'filter') {
        state.filter = actEl.getAttribute('data-f') || 'all';
        render();
        // 换了一类，让当前这页轻轻换一茬，别像什么都没发生
        const v = $('.view[data-view="' + state.tab + '"]');
        if (v) {
          v.classList.remove('is-swap');
          void v.offsetWidth;
          v.classList.add('is-swap');
          setTimeout(function () { v.classList.remove('is-swap'); }, 320);
        }
        // 日历里点开了某天的话，抽屉跟着一起变
        if ($('#daySheet').classList.contains('is-open') && dayDate) openDaySheet(dayDate);
        return;
      }

      if (act === 'exportcal') { exportCalendar(); return; }
      if (act === 'saveapi') {
        const base = $('#apiBase').value.trim();
        settings.apiBase = base;
        settings.token = $('#apiToken').value.trim();
        saveSettings();
        toast(base ? '已保存，开始同步' : '已清空地址');
        if (base) { push(); pull(); }
        render();
        return;
      }
      if (act === 'testpush') { testPush(); return; }
      if (act === 'notify') { askNotify(); return; }
      if (act === 'export') { exportData(); return; }
      if (act === 'snooze') {
        settings.backupSnooze = Date.now() + 3 * DAY;
        saveSettings();
        render();
        return;
      }
      if (act === 'snaps') { openSnaps(); return; }
      if (act === 'abandoned') { openAbandoned(); return; }
      if (act === 'archive') { openArchive(); return; }
      if (act === 'subscribe') { showSubscribe(); return; }
      if (act === 'protect') {
        if (settings.persisted) { toast('已经开着数据保护'); return; }
        if (!navigator.storage || !navigator.storage.persist) { toast('这个浏览器不支持，靠导出备份更稳'); return; }
        askPersist();
        setTimeout(function () {
          toast(settings.persisted ? '已开启数据保护' : '浏览器没批，导出备份更稳');
          render();
        }, 400);
        return;
      }
      if (act === 'clear') {
        if (confirm('确定清空全部任务？这个操作不能撤销。')) {
          forceSnap();
          state.tasks = [];
          touch();
          toast('清空了');
        }
        return;
      }
      if (act === 'import') {
        const f = $('#importFile');
        if (f) f.click();
        return;
      }
    });

    $('#main').addEventListener('change', function (e) {
      if (e.target.id === 'importFile' && e.target.files[0]) {
        importData(e.target.files[0]);
      }
    });

    // 通用列表里的按钮：回滚快照、捡回任务、恢复存档、复制订阅地址
    $('#listBody').addEventListener('click', function (e) {
      const snap = e.target.closest('[data-snaprestore]');
      if (snap) { restoreSnap(+snap.getAttribute('data-snaprestore')); return; }
      const back = e.target.closest('[data-restore]');
      if (back) { restoreTask(back.getAttribute('data-restore')); return; }
      const arch = e.target.closest('[data-archrestore]');
      if (arch) { restoreArchive(arch.getAttribute('data-archrestore')); return; }
      const copy = e.target.closest('[data-act="copycal"]');
      if (copy) { copyText(copy.getAttribute('data-url') || ''); }
    });
    $('#listClose').addEventListener('click', closeSheets);

    // 点击涟漪：从手指落点扩散。挂在 document 上做事件委托，列表重渲染后依然有效
    bindRipple();

    // 每分钟刷新一次，让逾期状态保持准确
    setInterval(function () {
      if (state.tab === 'today' || state.tab === 'calendar' || state.tab === 'review') render();
    }, 60000);
  }

  function bindRipple() {
    // 系统开了「减少动态效果」就不生成波纹，CSS 已降级成瞬时透明度反馈
    const mq = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)');
    const HOST = '.btn, .chip, .tab, .fab, .filterbar button, .cal-nav button, .row, .task, .cal-cell';

    function spawn(e) {
      if (mq && mq.matches) return;
      if (e.button !== undefined && e.button !== 0) return;   // 只响应主键 / 触摸
      const host = e.target.closest && e.target.closest(HOST);
      if (!host || host.hidden) return;
      if (e.target.closest('.check')) return;                 // 勾选圈已有勾划动画

      const rect = host.getBoundingClientRect();
      const x = (e.clientX != null ? e.clientX : rect.left + rect.width / 2) - rect.left;
      const y = (e.clientY != null ? e.clientY : rect.top + rect.height / 2) - rect.top;
      const size = Math.max(rect.width, rect.height, 44) * 2.2;  // 确保扩散覆盖整块

      // 涟漪放在独立覆盖层：筛选/勾选等会触发 render() 重建按钮，波纹不能被连带清掉
      const layer = document.createElement('span');
      layer.className = 'ripple-layer';
      layer.style.left = rect.left + 'px';
      layer.style.top = rect.top + 'px';
      layer.style.width = rect.width + 'px';
      layer.style.height = rect.height + 'px';
      layer.style.borderRadius = window.getComputedStyle(host).borderRadius;
      layer.style.color = window.getComputedStyle(host).color;  // 波纹跟随按钮文字色
      document.body.appendChild(layer);

      // 全局最多 6 层，防止连点时 DOM 堆积
      const all = document.querySelectorAll('.ripple-layer');
      for (let i = 0; i < all.length - 6; i++) all[i].remove();

      const el = document.createElement('span');
      el.className = 'ripple';
      el.setAttribute('aria-hidden', 'true');
      el.style.width = el.style.height = size + 'px';
      el.style.left = (x - size / 2) + 'px';
      el.style.top = (y - size / 2) + 'px';
      layer.appendChild(el);

      let done = false;
      const cleanup = function () { if (done) return; done = true; layer.remove(); };
      el.addEventListener('animationend', cleanup);
      setTimeout(cleanup, 700);  // 动画被打断时的兜底清理
    }

    document.addEventListener('pointerdown', spawn, { passive: true });
  }

  function defer(ms) {
    const t = state.tasks.find(function (x) { return x.id === editingId; });
    if (!t) return;
    // 已经逾期的事，从「现在」往后推，否则推完还在过去
    const base = Math.max(t.due || 0, Date.now());
    t.due = base + ms;
    t.deferCount = (t.deferCount || 0) + 1;
    t.updatedAt = Date.now();
    $('#dDue').value = toLocalInput(t.due);
    $('#dHint').textContent = '这件事已经推迟 ' + t.deferCount + ' 次了。';
    touch();
    toast('推迟到 ' + fmtDue(t.due));
  }

  /* ---------------- 启动 ---------------- */
  function boot() {
    load();
    bind();
    render();
    scheduleNotifications();
    pull();

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('sw.js').catch(function () { /* 忽略 */ });
    }
  }

  window.BulouICS = { build: buildICS, download: downloadICS };

  document.addEventListener('DOMContentLoaded', boot);
})();
