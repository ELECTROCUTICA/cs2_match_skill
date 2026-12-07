import { createHmac, randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const SITE = 'https://data.wanmei.com';
const HOME = SITE + '/csgo';
const API = 'https://esports.wanmei.com/apg/eventcenter/csgo/';
const DAY_MS = 86_400_000;
const BEIJING_OFFSET_MS = 8 * 3_600_000;
const UPCOMING_STATUS = 2;
const FINISHED_STATUS = 3;

const ALIASES = new Map(Object.entries({
  '猎鹰': 'falcons',
  'teamfalcons': 'falcons',
  'TS': 'spirit',
  '绿龙': 'spirit',
  'teamspirit': 'spirit',
  '小蜜蜂': 'vitality',
  'teamvitality': 'vitality',
  '天生赢家': 'natusvincere',
  'navi': 'natusvincere',
  '天禄': 'tyloo',
  'lvg': 'lynnvision',
  'lynnvisiongaming': 'lynnvision',
  'fazeclan': 'faze',
  '液体': 'liquid',
  'teamliquid': 'liquid',
  '老鼠': 'mouz',
  'mousesports': 'mouz',
}));

const FORMAT_TIME = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

function boundedInteger(value, fallback, min, max) {
  const number = Number(value);
  return Number.isFinite(number) && value != null ? Math.max(min, Math.min(max, Math.trunc(number))) : fallback;
}

function dayLabel(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function readDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error('请使用 YYYY-MM-DD 格式输入日期');
  const day = Date.parse(value + 'T00:00:00Z');
  if (!Number.isFinite(day) || dayLabel(day) !== value) throw new Error('日期无效：' + value);
  return day;
}

function dateRange(mode, args, now) {
  if (args.startDate || args.endDate) {
    const start = readDate(args.startDate || args.endDate);
    const end = readDate(args.endDate || args.startDate);
    const count = (end - start) / DAY_MS + 1;
    if (count < 1 || count > 31) throw new Error('结束日期须在起始日期当天或之后，区间最多 31 天');
    return Array.from({ length: count }, (_, index) => dayLabel(start + index * DAY_MS));
  }
  const results = mode === 'results';
  const today = readDate(dayLabel(now + BEIJING_OFFSET_MS));
  const days = boundedInteger(args.days, results ? 2 : 3, 1, 31);
  const first = results ? today - (days - 1) * DAY_MS : today;
  return Array.from({ length: days }, (_, index) => dayLabel(first + index * DAY_MS));
}

function teamKey(name) {
  const key = String(name ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  return ALIASES.get(key) ?? key;
}

function scorePair(row) {
  const scores = [row.score1, row.score2];
  return scores.every(score => /^\d+$/.test(String(score))) && scores.some(score => Number(score) > 0)
    ? scores.map(Number).join(':') : null;
}

async function fetchResponse(fetchFn, url, timeoutMs, querySignal, headers) {
  querySignal.throwIfAborted();
  const response = await fetchFn(url, {
    method: 'GET', signal: AbortSignal.any([querySignal, AbortSignal.timeout(timeoutMs)]),
    redirect: 'error', headers,
  });
  if (!response.ok) throw new Error('HTTP ' + response.status);
  return response;
}

async function openVisitorApi(fetchFn, timeoutMs, querySignal) {
  const page = await (await fetchResponse(fetchFn, HOME, timeoutMs, querySignal)).text();
  const script = page.match(/<script\b[^>]*\bsrc=["'](\/asset\/csgo\/js\/csgo-[\w-]+\.js)["']/i)?.[1];
  if (!script) throw new Error('官网页面未提供赛事脚本');
  const bundle = await (await fetchResponse(fetchFn, SITE + script, timeoutMs, querySignal)).text();

  // Read the public web client's visitor signing parameter without executing its code.
  const key = bundle.match(/\b[\w$]+=["']([a-f0-9]{64})["'];function [\w$]+\([^)]*\)\{return encodeURIComponent\(/i)?.[1];
  if (!key) throw new Error('官网访客请求格式已变更');

  return async (route, params) => {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const nonce = randomBytes(16).toString('hex');
    const signed = new URLSearchParams({ ...params, timestamp, nonce });
    signed.sort();
    const query = new URLSearchParams(params);
    console.log(API + route + '?' + query)
    const response = await fetchResponse(fetchFn, API + route + '?' + query, timeoutMs, querySignal, {
      Accept: 'application/json', Origin: SITE, Referer: SITE + '/',
      'X-Timestamp': timestamp, 'X-Nonce': nonce,
      'X-Signature': createHmac('sha256', key).update(signed.toString()).digest('hex'),
    });
    const body = await response.json();
    if (body?.code !== 0 || !body.result) throw new Error('官网未返回有效赛事数据');
    return body.result;
  };
}

async function fetchDay(request, date) {
  // The date passed to the site's calendar is the Beijing calendar day.
  const result = await request('getMatchList', { matchTime: date + ' 00:00:00' });
  const list = result.matchResponse?.dtoList;
  if (!Array.isArray(list)) throw new Error('官网赛历格式异常');
  return list;
}

async function settleInBatches(items, operation) {
  const output = [];
  const concurrency = 4;
  for (let index = 0; index < items.length; index += concurrency) {
    output.push(...await Promise.allSettled(items.slice(index, index + concurrency).map(operation)));
  }
  return output;
}

async function getDetails(request, row, withMaps) {
  const matchId = row.matchId ?? row.id;
  const seriesScore = scorePair(row);
  if (!matchId || (seriesScore && !withMaps)) return { score: seriesScore, maps: [] };
  const { match } = await request('getMatchDetail', { matchId: String(matchId) });
  if (!match) throw new Error('官网未返回单场详情');

  const maps = [];
  if (withMaps) {
    for (const map of match.statsDTOList ?? []) {
      const english = map.mapDTO?.nameEn;
      const name = map.mapDTO?.nameZh || english;
      const score = scorePair(map);
      if (name && english?.toLowerCase() !== 'all' && score) maps.push(name + ' ' + score);
    }
  }
  return { score: seriesScore ?? scorePair(match), maps };
}

function matchesFilters(row, teamFilters, eventFilter) {
  const teams = [row.team1DTO, row.team2DTO].map(team => teamKey(team?.name));
  if (teamFilters.size && !teams.some(team => teamFilters.has(team))) return false;
  const event = row.csgoEventDTO;
  return !eventFilter || [event?.nameZh, event?.name].some(
    name => String(name ?? '').normalize('NFKC').toLowerCase().includes(eventFilter),
  );
}

function matchingRows(dayReplies, dates, mode, now, args) {
  const uniqueRows = new Map();
  const requestedDays = new Set(dates);
  const teamFilters = new Set(String(args.teams ?? '').split(/[,，、]/).map(teamKey).filter(Boolean));
  const eventFilter = String(args.event ?? '').normalize('NFKC').trim().toLowerCase();
  const results = mode === 'results';

  for (const reply of dayReplies) {
    if (reply.status !== 'fulfilled') continue;
    for (const row of reply.value) {
      const start = Number(row?.startTime);
      if (!Number.isSafeInteger(start) || start <= 0 || start > 8.63e15) continue;
      if (!requestedDays.has(dayLabel(start + BEIJING_OFFSET_MS))) continue;
      const status = Number(row.status);
      // A scheduled match can still carry a placeholder score.
      if (results ? status !== FINISHED_STATUS || start > now
                  : status !== UPCOMING_STATUS || start < now) continue;
      if (!matchesFilters(row, teamFilters, eventFilter)) continue;
      uniqueRows.set(row.matchId ?? row.id ?? row, row);
    }
  }
  return Array.from(uniqueRows.values()).sort(
    (left, right) => results ? right.startTime - left.startTime : left.startTime - right.startTime,
  );
}

function showMatch(row, mode, detail, withMaps) {
  const first = row.team1DTO?.name || '待定';
  const second = row.team2DTO?.name || '待定';
  const event = row.csgoEventDTO?.nameZh || row.csgoEventDTO?.name || '赛事名未公布';
  const time = FORMAT_TIME.format(row.startTime);
  const format = row.bo ? '｜' + row.bo.toUpperCase() : '';
  const matchId = row.matchId ?? row.id;
  const url = matchId ? SITE + '/csgo/matches/' + encodeURIComponent(matchId) : HOME;
  const score = detail.value?.score ?? scorePair(row);
  const result = mode === 'schedule' ? first + ' vs ' + second
    : score ? first + ' ' + score + ' ' + second : first + ' vs ' + second + '（官网未公布最终比分）';
  const line = '- ' + time + '｜' + result + '｜' + event + format + '｜[官网](' + url + ')';
  if (!withMaps) return line;
  if (detail.status === 'rejected') return line + '\n  地图比分暂未查到。';
  const maps = detail.value?.maps;
  return line + '\n  ' + (maps?.length ? '地图比分：' + maps.join('，') : '官网暂无地图比分。');
}

async function runQuery(mode, args, config, fetchFn) {
  if (!fetchFn) return { content: '未启用 web_fetch 权限，无法查询完美电竞赛事。', isError: true };
  try {
    const now = Date.now();
    const dates = dateRange(mode, args, now);
    const timeout = boundedInteger(config.timeoutMs, 12000, 1000, 30000);
    const limit = boundedInteger(config.maxResults, 8, 1, 20);
    const request = await openVisitorApi(fetchFn, timeout, AbortSignal.timeout(90_000));
    const replies = await settleInBatches(dates, date => fetchDay(request, date));
    const failures = dates.filter((_, index) => replies[index].status === 'rejected');
    if (failures.length === dates.length) {
      throw new Error('查询日期均读取失败（' + replies[0].reason?.message + '）');
    }

    const rows = matchingRows(replies, dates, mode, now, args);
    const selected = rows.slice(0, limit);
    const results = mode === 'results';
    const withMaps = results && args.withMaps === true;
    const details = results ? await settleInBatches(selected, row => getDetails(request, row, withMaps)) : [];
    const range = dates.length === 1 ? dates[0] : dates[0] + ' 至 ' + dates.at(-1);
    const lines = ['**CS2 ' + (results ? '赛果' : '赛程') + '｜' + range + '（北京时间）**'];
    if (selected.length) {
      lines.push(...selected.map((row, index) => showMatch(row, mode, details[index] ?? {}, withMaps)));
      if (selected.length < rows.length) lines.push('显示 ' + selected.length + ' 场，已查到 ' + rows.length + ' 场。');
    } else {
      lines.push(failures.length ? '已成功查询的日期暂无符合条件的比赛。' : '该时段暂无符合条件的比赛。');
    }
    if (failures.length) lines.push('以下日期查询失败，结果可能不完整：' + failures.join('、') + '。');
    // lines.push('来源：[完美电竞 CS 赛事数据中心](' + HOME + ')');
    return { content: lines.join('\n') };
  } catch (error) {
    // return { content: '完美电竞 CS2 查询失败：' + error.message + '。\n[完美电竞官网](' + HOME + ')', isError: true };
    return { content: '完美电竞 CS2 查询失败：' + error.message , isError: true };
  }
}

const DATE_PROPERTIES = {
  startDate: { type: 'string', description: '开始日期，使用北京时间 YYYY-MM-DD。查单日时只传此参数。' },
  endDate: { type: 'string', description: '结束日期，使用北京时间 YYYY-MM-DD。包含当天，区间最多 31 天。' },
  days: { type: 'integer', minimum: 1, maximum: 31, description: '未指定日期时的查询天数。默认赛果 2 天、赛程 3 天，均含今天。' },
  teams: { type: 'string', description: '可选战队名，多个名称用逗号分隔。支持常用别名，例如绿龙、猎鹰、LVG。' },
  event: { type: 'string', description: '可选赛事名关键词，例如 Major、科隆。' },
};

let webFetchAvailable = false;

export function setup(api) {
  const fetchFn = typeof api.fetch === 'function' ? (...args) => api.fetch(...args) : null;
  webFetchAvailable = Boolean(fetchFn);
  const register = (mode, id, name, icon, description, properties) => api.registerTool({
    id, name, category: 'query', icon, description,
    parameters: { type: 'object', properties, additionalProperties: false },
    execute: (_ctx, args = {}) => runQuery(mode, args, api.config?.() ?? {}, fetchFn),
  });
  register('results', 'recent_results', '完美电竞 CS2 赛果', '🏆',
    '查询完美电竞已结束的 CS2 比赛、最终系列赛比分及可选地图小分。', {
      ...DATE_PROPERTIES,
      withMaps: { type: 'boolean', description: '是否查询已结束比赛的地图小比分，默认关闭。' },
    });
  register('schedule', 'recent_schedule', '完美电竞 CS2 赛程', '📅',
    '查询完美电竞尚未开赛的 CS2 对阵和北京时间。', DATE_PROPERTIES);
}

export function available() {
  return webFetchAvailable || { ok: false, reason: '缺少 web_fetch 权限' };
}

async function main() {
  const [mode, ...args] = process.argv.slice(2);
  if (!['results', 'schedule'].includes(mode)) {
    throw new Error('用法：node index.js <results|schedule> [--start-date YYYY-MM-DD] [--end-date YYYY-MM-DD] [--days 7] [--teams Spirit] [--event Major] [--with-maps] [--limit 8]');
  }
  const { values } = parseArgs({ args, options: {
    'start-date': { type: 'string' }, 'end-date': { type: 'string' },
    days: { type: 'string' }, teams: { type: 'string' }, event: { type: 'string' },
    'with-maps': { type: 'boolean' }, limit: { type: 'string' },
  } });
  const output = await runQuery(mode, {
    startDate: values['start-date'], endDate: values['end-date'], days: values.days,
    teams: values.teams, event: values.event, withMaps: values['with-maps'],
  }, { maxResults: values.limit }, globalThis.fetch);
  console.log(output.content);
  if (output.isError) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
