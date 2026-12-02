/**
 * 中文时间识别
 * 输入：一句话，如「周五下午3点交报表」
 * 输出：{ title, due, matched }
 * due 是毫秒时间戳，识别不出时间时为 null
 */
(function (root) {
  const WEEK_MAP = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 0, 天: 0, 1: 1, 2: 2, 3: 3, 4: 4, 5: 5, 6: 6, 7: 0 };
  const REL_DAY = { 今天: 0, 今日: 0, 明天: 1, 明日: 1, 后天: 2, 大后天: 3 };

  function startOfDay(d) {
    const t = new Date(d);
    t.setHours(0, 0, 0, 0);
    return t;
  }

  // 以周一为一周起点，返回本周一 0 点
  function weekStart(d) {
    const t = startOfDay(d);
    const offset = (t.getDay() + 6) % 7;
    t.setDate(t.getDate() - offset);
    return t;
  }

  function addDays(d, n) {
    const t = new Date(d);
    t.setDate(t.getDate() + n);
    return t;
  }

  const CN_NUM = { 一: 1, 两: 2, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };

  function toNum(s) {
    return /^\d+$/.test(s) ? +s : (CN_NUM[s] || 0);
  }

  function cleanTitle(s) {
    let t = String(s).replace(/\s{2,}/g, ' ').trim();
    t = t.replace(/^(提醒我|记得|帮我|要|得)/, '');
    t = t.replace(/^(之前|以前|前|截止|在|于)\s*/, '');
    t = t.replace(/^[，,。.、:：;；\s\-—]+/, '');
    t = t.replace(/[，,。.、:：;；\s\-—]+$/, '');
    return t.trim();
  }

  function parseTask(input, base) {
    const now = base ? new Date(base) : new Date();
    // 先把口语化的「今晚/明晚」补全，交给时间规则统一处理
    let rest = ' ' + String(input || '')
      .replace(/今晚|今夜/g, '今天晚上')
      .replace(/明晚/g, '明天晚上')
      .replace(/今早/g, '今天早上')
      .replace(/明早/g, '明天早上') + ' ';

    let y = now.getFullYear(), m = null, d = null;
    let hh = null, mi = 0;
    let dateSet = false;
    let timeSet = false;
    let mt;

    // 1) 完整日期 2026-03-05 / 2026年3月5日
    mt = rest.match(/(\d{4})\s*[-\/年]\s*(\d{1,2})\s*[-\/月]\s*(\d{1,2})\s*[日号]?/);
    if (mt) {
      y = +mt[1]; m = +mt[2]; d = +mt[3];
      dateSet = true;
      rest = rest.replace(mt[0], ' ');
    }

    // 2) 月日 3月5日 / 3月5号
    if (!dateSet) {
      mt = rest.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]?/);
      if (mt) {
        m = +mt[1]; d = +mt[2];
        dateSet = true;
        rest = rest.replace(mt[0], ' ');
      }
    }

    // 3) 今天/明天/后天
    if (!dateSet) {
      for (const key in REL_DAY) {
        if (rest.indexOf(key) > -1) {
          const t = addDays(now, REL_DAY[key]);
          y = t.getFullYear(); m = t.getMonth() + 1; d = t.getDate();
          dateSet = true;
          rest = rest.replace(key, ' ');
          break;
        }
      }
    }

    // 4) 3天后 / 两周后
    if (!dateSet) {
      mt = rest.match(/(\d{1,2}|[一两二三四五六七八九十])\s*天(?:之)?后/);
      if (mt) {
        const t = addDays(now, toNum(mt[1]));
        y = t.getFullYear(); m = t.getMonth() + 1; d = t.getDate();
        dateSet = true;
        rest = rest.replace(mt[0], ' ');
      }
    }
    if (!dateSet) {
      mt = rest.match(/(\d{1,2}|[一两二三四五六七八九十])\s*(?:个)?(?:星期|周)(?:之)?后/);
      if (mt) {
        const t = addDays(now, 7 * toNum(mt[1]));
        y = t.getFullYear(); m = t.getMonth() + 1; d = t.getDate();
        dateSet = true;
        rest = rest.replace(mt[0], ' ');
      }
    }

    // 5) 周五 / 下周一 / 本周三
    if (!dateSet) {
      mt = rest.match(/(下下|下|这|本)?\s*(?:周|星期|礼拜)\s*([一二三四五六日天1-7])/);
      if (mt) {
        const prefix = mt[1] || '';
        const target = WEEK_MAP[mt[2]];
        const ws = weekStart(now);
        let offset = (target + 6) % 7; // 周一=0 … 周日=6
        let t;
        if (prefix === '下下') t = addDays(ws, 14 + offset);
        else if (prefix === '下') t = addDays(ws, 7 + offset);
        else {
          t = addDays(ws, offset);
          if (t < startOfDay(now)) t = addDays(t, 7);
        }
        y = t.getFullYear(); m = t.getMonth() + 1; d = t.getDate();
        dateSet = true;
        rest = rest.replace(mt[0], ' ');
      }
    }

    // 6) 月底 / 本月底
    if (!dateSet && /月底|月末/.test(rest)) {
      const t = new Date(now.getFullYear(), now.getMonth() + 1, 0);
      y = t.getFullYear(); m = t.getMonth() + 1; d = t.getDate();
      dateSet = true;
      rest = rest.replace(/(本)?月[底末]/g, ' ');
    }

    // 7) 时间 15:30
    mt = rest.match(/(\d{1,2}):(\d{2})/);
    if (mt) {
      hh = +mt[1]; mi = +mt[2];
      timeSet = true;
      rest = rest.replace(mt[0], ' ');
    }

    // 8) 时间 下午3点 / 3点半 / 晚上8点20
    if (!timeSet) {
      mt = rest.match(/(凌晨|早上|早晨|上午|中午|下午|傍晚|晚上)?\s*(\d{1,2})\s*[点時时]\s*(半|\d{1,2})?\s*分?/);
      if (mt) {
        const period = mt[1] || '';
        hh = +mt[2];
        mi = mt[3] === '半' ? 30 : (mt[3] ? +mt[3] : 0);
        if (period === '下午' || period === '傍晚' || period === '晚上') {
          if (hh < 12) hh += 12;
        } else if (period === '中午') {
          if (hh < 11) hh += 12;
        } else if (period === '凌晨') {
          if (hh === 12) hh = 0;
        } else if (period === '早上' || period === '早晨' || period === '上午') {
          if (hh === 12) hh = 0;
        }
        timeSet = true;
        rest = rest.replace(mt[0], ' ');
      }
    }

    const title = cleanTitle(rest) || cleanTitle(input);

    if (!dateSet && !timeSet) {
      return { title: title, due: null, matched: false };
    }

    let due;
    if (dateSet) {
      due = new Date(y, m - 1, d, timeSet ? hh : 18, mi, 0, 0);
    } else {
      // 只有时间：落到今天，已过则明天
      due = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hh, mi, 0, 0);
      if (due.getTime() < now.getTime()) due = new Date(due.getTime() + 86400000);
    }

    return { title: title, due: due.getTime(), matched: true };
  }

  root.parseTask = parseTask;
  if (typeof module !== 'undefined' && module.exports) module.exports = { parseTask: parseTask };
})(typeof window !== 'undefined' ? window : globalThis);
