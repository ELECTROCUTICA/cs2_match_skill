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
const MATCH_PATH = '/csgo/matches/';
const TEAM_PATH = '/csgo/teams/detail/';

const ALIASES = new Map(Object.entries({
  '猎鹰': 'falcons',
  'teamfalcons': 'falcons',
  'ts': 'spirit',
  '绿龙': 'spirit',
  '雪碧': 'spirit',
  'A队': 'astralis',
  '100T': '100 Thieves',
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
  'ninjasinpyjamas': 'nip',
  '1win': '1W',
  '黑豹': 'furia'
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

function teamKeys(names) {
  return new Set(String(names ?? '').split(/[,，、]/).map(teamKey).filter(Boolean));
}

function readId(value, path, label) {
  const input = String(value ?? '').trim();
  if (!input) return null;
  if (/^[1-9]\d*$/.test(input)) return input;
  const url = URL.parse(input);
  const id = url?.pathname.startsWith(path) && url.pathname.slice(path.length).replace(/\/$/, '');
  if (url?.origin === SITE && id && /^[1-9]\d*$/.test(id)) return id;
  throw new Error('请提供完美电竞官网的' + label + '编号或详情页链接');
}

function list(value) {
  return Array.isArray(value) ? value : [];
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
    const response = await fetchResponse(fetchFn, API + route + '?' + query, timeoutMs, querySignal, {
      Accept: 'application/json', Origin: SITE, Referer: SITE + '/',
      'X-Timestamp': timestamp, 'X-Nonce': nonce,
      'X-Signature': createHmac('sha256', key).update(signed.toString()).digest('hex'),
    });
    const body = await response.json();
    if (body?.code !== 0) throw new Error(body?.message || '官网未返回有效数据');
    return body.result ?? null;
  };
}

async function fetchDay(request, date) {
  // The date passed to the site's calendar is the Beijing calendar day.
  const result = await request('getMatchList', { matchTime: date + ' 00:00:00' });
  const rows = result?.matchResponse?.dtoList;
  if (!Array.isArray(rows)) throw new Error('官网赛历格式异常');
  return rows;
}

async function settleInBatches(items, operation) {
  const output = [];
  const concurrency = 4;
  for (let index = 0; index < items.length; index += concurrency) {
    output.push(...await Promise.allSettled(items.slice(index, index + concurrency).map(operation)));
  }
  return output;
}

async function fetchCalendar(request, dates) {
  const replies = await settleInBatches(dates, date => fetchDay(request, date));
  const failures = dates.filter((_, index) => replies[index].status === 'rejected');
  if (failures.length === dates.length) {
    throw new Error('查询日期均读取失败（' + replies[0].reason?.message + '）');
  }
  return { replies, failures };
}

async function fetchMatch(request, matchId) {
  const result = await request('getMatchDetail', { matchId: String(matchId) });
  if (!result?.match) throw new Error('官网未返回单场详情');
  return result.match;
}

async function getDetails(request, row, withMaps) {
  const matchId = row.matchId ?? row.id;
  const seriesScore = scorePair(row);
  if (!matchId || (seriesScore && !withMaps)) return { score: seriesScore, maps: [] };
  const match = await fetchMatch(request, matchId);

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

function matchesFilters(row, teamFilters, eventFilter, requireAllTeams) {
  const teams = [row.team1DTO, row.team2DTO].map(team => teamKey(team?.name));
  if (requireAllTeams ? ![...teamFilters].every(team => teams.includes(team))
                      : teamFilters.size && !teams.some(team => teamFilters.has(team))) return false;
  const event = row.csgoEventDTO;
  return !eventFilter || [event?.nameZh, event?.name].some(
    name => String(name ?? '').normalize('NFKC').toLowerCase().includes(eventFilter),
  );
}

function matchingRows(dayReplies, dates, mode, now, args) {
  const uniqueRows = new Map();
  const requestedDays = new Set(dates);
  const teamFilters = teamKeys(args.teams);
  const eventFilter = String(args.event ?? '').normalize('NFKC').trim().toLowerCase();
  const results = mode !== 'schedule';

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
      if (!matchesFilters(row, teamFilters, eventFilter, mode === 'stats')) continue;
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
  const url = matchId ? SITE + MATCH_PATH + encodeURIComponent(matchId) : HOME;
  const score = detail.value?.score ?? scorePair(row);
  const result = mode === 'schedule' ? first + ' vs ' + second
    : score ? first + ' ' + score + ' ' + second : first + ' vs ' + second + '（官网未公布最终比分）';
  const line = '- ' + time + '｜' + result + '｜' + event + format + '｜[官网](' + url + ')';
  if (!withMaps) return line;
  if (detail.status === 'rejected') return line + '\n  地图比分暂未查到。';
  const maps = detail.value?.maps;
  return line + '\n  ' + (maps?.length ? '地图比分：' + maps.join('，') : '官网暂无地图比分。');
}

async function findTeams(request, name, now) {
  const found = new Map();
  const key = teamKey(name);
  const add = (teamName, id) => {
    if (Number(id) > 0 && teamKey(teamName) === key) found.set(String(id), teamName);
  };
  const pageSize = 200;
  for (let page = 1; page <= 5; page++) {
    const teams = await request('team/rank', { page, pageSize, type: 0 });
    if (!Array.isArray(teams)) throw new Error('官网战队榜格式异常');
    for (const team of teams) add(team.teamName, team.hltvId);
    if (teams.length < pageSize) break;
  }
  if (found.size) return { found, failures: [] };

  // Unranked teams can still have an official profile linked from the calendar.
  const dates = [...dateRange('schedule', {}, now), ...dateRange('results', { days: 7 }, now).slice(0, -1)];
  const { replies, failures } = await fetchCalendar(request, dates);
  for (const reply of replies) {
    for (const match of list(reply.value)) {
      add(match.team1DTO?.name, match.team1DTO?.teamId ?? match.team1Id);
      add(match.team2DTO?.name, match.team2DTO?.teamId ?? match.team2Id);
    }
  }
  return { found, failures };
}

async function queryRoster(request, args, now, id) {
  const name = String(args.team ?? '').trim();
  let failures = [];
  if (!id) {
    const lookup = await findTeams(request, name, now);
    failures = lookup.failures;
    const candidates = [...lookup.found];
    if (candidates.length !== 1) {
      const lines = candidates.length
        ? ['找到多支同名战队，请指定官网战队链接。', ...candidates.map(([id, name]) => `- ${name}｜[战队 ${id}](${SITE + TEAM_PATH + id})`)]
        : ['在完美电竞战队榜和近期赛历中未找到「' + name + '」。可用官网战队详情页链接直接查询。'];
      return appendFailures(lines, failures);
    }
    id = candidates[0][0];
  }

  const team = await request('team/detail', { teamId: id });
  const lines = [`**${team?.name || name || '战队 ' + id}｜官网阵容** [战队页](${SITE + TEAM_PATH + id})`];
  const groups = new Map([[1, '首发'], [2, '替补'], [3, '下放'], [4, '教练'], [0, '状态未知']]);
  const players = list(team?.playerList).filter(player => player?.name);
  for (const [status, label] of groups) {
    const names = players.filter(player => {
      const role = player.coach ? 4 : Number(player.status);
      return status === (groups.has(role) ? role : 0);
    }).map(player => player.name);
    if (names.length) lines.push(`- ${label}｜${names.join('、')}`);
  }
  if (!players.length) lines.push('官网暂无这支战队的阵容数据。');
  return appendFailures(lines, failures);
}

function statsTeams(stats) {
  return [list(stats?.team1PlayerStatsDTOList), list(stats?.team2PlayerStatsDTOList)];
}

function overviewCoversMaps(overview, maps) {
  return statsTeams(overview).every((players, index) => {
    if (!players.length) return false;
    const playerIds = new Set(players.map(player => String(player.playerId ?? player.playerDTO?.name)));
    return maps.every(map => statsTeams(map)[index].every(
      player => playerIds.has(String(player.playerId ?? player.playerDTO?.name)),
    ));
  });
}

function statsNumber(value, digits, unit = '') {
  return value != null && String(value).trim() && Number.isFinite(Number(value)) && Number(value) >= 0
    ? Number(value).toFixed(digits) + unit : '—';
}

function showPlayerStats(lines, heading, stats, match) {
  lines.push('', heading);
  const columns = ['选手', 'K-D', 'ADR', 'KAST', 'Rating'];
  const width = cell => cell.replace(/\p{Script=Han}/gu, '$& ').length;
  for (const [index, players] of statsTeams(stats).entries()) {
    const team = match[`team${index + 1}DTO`];
    lines.push('', team?.name || '第 ' + (index + 1) + ' 支战队');
    if (!players.length) {
      lines.push('官网暂无这支战队的选手数据。');
      continue;
    }
    const rows = [columns, ...players.map(player => {
      const name = player.playerDTO?.name || (player.playerId ? '选手 ' + player.playerId : '未知选手');
      const kills = statsNumber(player.kills, 0);
      const deaths = statsNumber(player.deaths, 0);
      const kd = kills === '—' && deaths === '—' ? '—' : `${kills}-${deaths}`;
      return [name, kd, statsNumber(player.adr, 1), statsNumber(player.kast, 1, '%'), statsNumber(player.rating, 2)];
    })];
    const widths = columns.map((_, column) => Math.max(...rows.map(row => width(row[column]))));
    lines.push(...rows.map(row => row.map((cell, column) => column === 0
      ? cell.padEnd(cell.length + widths[column] - width(cell))
      : cell.padStart(widths[column]),
    ).join(' | ')));
  }
}

async function fetchMapPlayerStats(request, match) {
  if (!(Number(match.namiMatchId) > 0)) return [];
  const maps = await request('match/getMatchPlayerStats', { namiId: String(match.namiMatchId) });
  const matchesTeam = (id, team) => id != null && String(id) !== '0' && [
    match[`namiTeam${team}Id`], match[`team${team}Id`], match[`team${team}DTO`]?.teamId,
  ].some(candidate => candidate != null && String(candidate) === String(id));
  const convert = players => list(players).map(player => ({
    playerId: player.playerId, playerDTO: { name: player.name },
    kills: player.kill, deaths: player.death, adr: player.adr, kast: player.kast, rating: player.rating,
  }));

  return list(maps).slice().sort((a, b) => a.boxNum - b.boxNum).flatMap((map, index) => {
    const homeFirst = matchesTeam(map.homeId, 1) || matchesTeam(map.awayId, 2);
    const awayFirst = matchesTeam(map.awayId, 1) || matchesTeam(map.homeId, 2);
    if (homeFirst === awayFirst) return [];
    const [first, second] = homeFirst ? ['home', 'away'] : ['away', 'home'];
    return [{
      mapDTO: { nameZh: '地图 ' + (map.boxNum || index + 1) },
      score1: map[`${first}Score`], score2: map[`${second}Score`],
      team1PlayerStatsDTOList: convert(map[`${first}PlayerStats`]),
      team2PlayerStatsDTOList: convert(map[`${second}PlayerStats`]),
    }];
  });
}

async function queryPlayerStats(request, args, dates, now, limit, matchId) {
  const lines = [];
  let row;
  if (!matchId) {
    const { replies, failures } = await fetchCalendar(request, dates);
    const rows = matchingRows(replies, dates, 'stats', now, args);
    const range = dates.length === 1 ? dates[0] : dates[0] + ' 至 ' + dates.at(-1);
    if (rows.length !== 1) {
      if (rows.length) {
        lines.push(`找到 ${rows.length} 场符合条件的已结束比赛（北京时间 ${range}），请指定一场。`);
        lines.push(...rows.slice(0, limit).map(match => showMatch(match, 'results', {}, false)));
        if (rows.length > limit) lines.push(`已列出前 ${limit} 场，可补充对手、日期或赛事。`);
      } else {
        lines.push(`完美电竞在已查到的 ${range} 赛历中没有符合条件的已结束比赛。`);
      }
      return appendFailures(lines, failures);
    }
    row = rows[0];
    matchId = row.matchId ?? row.id;
    if (!matchId) return appendFailures(['该场比赛缺少官网编号，暂时无法读取选手数据。'], failures);
    appendFailures(lines, failures);
  }

  const match = { ...row, ...await fetchMatch(request, matchId), matchId };
  if (Number(match.status) !== FINISHED_STATUS) return ['这场比赛尚未结束，暂无最终选手数据。'];

  const stats = list(match.statsDTOList);
  const isOverview = entry => String(entry.mapDTO?.nameEn ?? '').toLowerCase() === 'all' || entry.mapDTO?.nameZh === '总览';
  const hasPlayers = entry => statsTeams(entry).some(players => players.length);
  const overview = stats.find(entry => isOverview(entry) && hasPlayers(entry));
  let maps = stats.filter(entry => !isOverview(entry) && (scorePair(entry) || hasPlayers(entry)));
  const needsMaps = args.withMaps === true || !overviewCoversMaps(overview, maps);
  let fallbackFailed = false;
  if (needsMaps && !maps.some(hasPlayers)) {
    try {
      const fallback = await fetchMapPlayerStats(request, match);
      if (fallback.some(hasPlayers)) maps = fallback;
    } catch {
      fallbackFailed = true;
    }
  }

  // The calendar also encodes BO1s using the map abbreviation, such as "d2".
  const bo = String(match.bo ?? '').toLowerCase();
  const singleMap = maps.length === 1 && (bo === 'bo1' || (bo && !bo.startsWith('bo') && bo !== 'def'));
  const all = overview ?? (singleMap && hasPlayers(maps[0]) ? maps[0] : null);
  if (singleMap) match.bo = 'bo1';
  lines.unshift('**CS2 选手数据（北京时间）**', showMatch(match, 'results', {}, false));
  if (all) {
    const mapName = all !== overview && (all.mapDTO?.nameZh || all.mapDTO?.nameEn);
    showPlayerStats(lines, mapName ? '整场总览｜' + mapName : '整场总览', all, match);
  }
  if (!all) lines.push('官网暂无整场选手总览。');
  if (needsMaps) {
    for (const [index, map] of maps.entries()) {
      if (map === all) continue;
      const name = map.mapDTO?.nameZh || map.mapDTO?.nameEn || '地图 ' + (index + 1);
      const score = scorePair(map);
      if (hasPlayers(map)) showPlayerStats(lines, name + (score ? ' ' + score : ''), map, match);
      else lines.push(`- ${name}｜官网暂无选手数据。`);
    }
    if (fallbackFailed) lines.push('逐图选手数据接口查询失败。');
    else if (!maps.length) lines.push('官网暂无逐图选手数据。');
  }
  return lines;
}

function appendFailures(lines, failures) {
  if (failures.length) lines.push('以下日期查询失败，结果可能不完整：' + failures.join('、') + '。');
  return lines;
}

async function runQuery(mode, args, config, fetchFn) {
  if (!fetchFn) return { content: '未启用 web_fetch 权限，无法查询完美电竞赛事。', isError: true };
  try {
    const now = Date.now();
    const matchId = mode === 'stats' ? readId(args.matchId, MATCH_PATH, '比赛') : null;
    const teamId = mode === 'roster' ? readId(args.teamId, TEAM_PATH, '战队') : null;
    if (mode === 'roster' && !teamId && !teamKey(args.team)) throw new Error('请提供战队名或官网战队链接');
    const dates = mode === 'roster' || matchId ? [] : dateRange(mode === 'stats' ? 'results' : mode, args, now);
    const timeout = boundedInteger(config.timeoutMs, 12000, 1000, 30000);
    const limit = boundedInteger(config.maxResults, 8, 1, 20);
    const request = await openVisitorApi(fetchFn, timeout, AbortSignal.timeout(90_000));
    if (mode === 'roster') return { content: (await queryRoster(request, args, now, teamId)).join('\n') };
    if (mode === 'stats') return { content: (await queryPlayerStats(request, args, dates, now, limit, matchId)).join('\n') };
    const { replies, failures } = await fetchCalendar(request, dates);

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
    return { content: appendFailures(lines, failures).join('\n') };
  } catch (error) {
    return { content: '完美电竞 CS2 查询失败：' + error.message, isError: true };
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
  register('roster', 'team_roster', '完美电竞 CS2 战队阵容', '👥',
    '按战队名或官网战队详情页查询当前阵容，包含官网标注的首发、替补、下放选手和教练。', {
      team: { type: 'string', description: '一支战队的名称或常用别名，例如 Vitality、小蜜蜂、绿龙。' },
      teamId: { type: 'string', description: '可直接传完美电竞战队详情页链接或其中的数字 ID，优先于 team。' },
    });
  register('stats', 'match_player_stats', '完美电竞 CS2 单场选手数据', '📊',
    '查一场已结束比赛双方所有选手的数据，按选手、K-D、ADR、KAST、Rating 五列逐行输出。可从官网比赛链接直接查询，也可按日期、交手双方和赛事查找单场。', {
      ...DATE_PROPERTIES,
      teams: { type: 'string', description: '可选战队名。已知对阵双方时传两个名称，用逗号分隔，要求同时匹配。' },
      matchId: { type: 'string', description: '完美电竞比赛详情页链接或其中的数字 ID，提供时直接查该场。' },
      withMaps: { type: 'boolean', description: '是否同时返回逐地图选手数据，默认优先返回官网整场总览。' },
    });
}

export function available() {
  return webFetchAvailable || { ok: false, reason: '缺少 web_fetch 权限' };
}

export async function runCli(argv, fetchFn) {
  const [mode, ...args] = argv;
  if (!['results', 'schedule', 'roster', 'stats'].includes(mode)) {
    throw new Error('用法：<results|schedule|roster|stats> [--start-date YYYY-MM-DD] [--end-date YYYY-MM-DD] [--days 7] [--teams Spirit] [--event Major] [--with-maps] [--limit 8] [--team Spirit|--team-id 7020] [--match-id 2400786]');
  }
  const { values } = parseArgs({ args, options: {
    'start-date': { type: 'string' }, 'end-date': { type: 'string' },
    days: { type: 'string' }, teams: { type: 'string' }, event: { type: 'string' },
    'with-maps': { type: 'boolean' }, limit: { type: 'string' },
    team: { type: 'string' }, 'team-id': { type: 'string' }, 'match-id': { type: 'string' },
  } });
  return runQuery(mode, {
    startDate: values['start-date'], endDate: values['end-date'], days: values.days,
    teams: values.teams, event: values.event, withMaps: values['with-maps'],
    team: values.team, teamId: values['team-id'], matchId: values['match-id'],
  }, { maxResults: values.limit }, fetchFn);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.error('请在 QQ Agent 中调用此技能，或按 SKILL.md 的终端示例提供 QQ Agent 的受保护网络请求。');
  process.exitCode = 1;
}
