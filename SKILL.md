---
name: cs2-wanmei
description: 查询完美电竞 CS2 赛果、未来赛程、战队当前阵容，以及已结束比赛中全体选手的 K-D、ADR、KAST 和 Rating。
---

# 完美电竞 CS2 赛事查询

查询使用完美电竞 CS 赛事数据中心的公开数据。日期与开赛时间采用北京时间。[完美电竞 CS 赛事数据中心](https://data.wanmei.com/csgo)

## QQ Agent 查询

| 需求 | 工具 | 参数 |
| --- | --- | --- |
| 已结束赛果 | `cs2-wanmei__recent_results` | `startDate`、`endDate`、`days`、`teams`、`event`。用 `withMaps: true` 返回地图小分。 |
| 未来赛程 | `cs2-wanmei__recent_schedule` | `startDate`、`endDate`、`days`、`teams`、`event`。 |
| 战队当前阵容 | `cs2-wanmei__team_roster` | `team` 传战队名或别名，例如「绿龙」。也可把官网战队详情页链接或编号传给 `teamId`。 |
| 单场选手数据 | `cs2-wanmei__match_player_stats` | `matchId` 传官网比赛详情页链接或编号。也可用日期、`teams` 和 `event` 定位。用 `withMaps: true` 返回逐图数据。 |

- 日期格式为 `YYYY-MM-DD`。指定区间时包含首尾两天，最多 31 天。赛果和选手数据默认查今天及昨天，赛程默认查今天起 3 天内尚未开赛的比赛。
- 查单场选手数据时，`teams` 可传逗号分隔的对阵双方。若匹配多场，先用工具返回的比赛链接确定场次。赛果和赛程的 `teams` 仍匹配任意一个给定队名。
- 按战队逐行发送纯文本数据，保留每队表头 `选手 | K-D | ADR | KAST | Rating`，每位选手单独一行。K-D 为击杀数和死亡数，ADR、KAST 和 Rating 采用官网数据。BO1 可用单张地图作为整场总览。多图比赛缺少官方总览时展示可用的逐图数据。保留缺项及相关官网链接。
- 阵容按官网标注展示首发、替补、下放选手和教练。队名在战队榜和近期赛历中均无法定位时，可以使用完美电竞战队详情页编号或链接直接查阵容。

## 在终端查询

从 QQ Agent 安装目录内的本技能目录运行，需要 Node.js 22 或更新版本。终端调用复用 QQ Agent 的受保护网络请求。

```powershell
$wanmeiQuery = 'import { runCli } from "./index.js"; import { guardedFetch } from "../../src/safe-fetch.js"; const result = await runCli(process.argv.slice(1), guardedFetch); console.log(result.content); if (result.isError) process.exitCode = 1;'
node --input-type=module -e $wanmeiQuery -- roster --team "绿龙"
node --input-type=module -e $wanmeiQuery -- stats --match-id 2400786 --with-maps
node --input-type=module -e $wanmeiQuery -- results --start-date 2026-12-06 --teams NIP --with-maps
node --input-type=module -e $wanmeiQuery -- schedule --days 7 --event Major
```
