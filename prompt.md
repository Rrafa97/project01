# PROMPT · PROJECT01 / splat 涂地射击

> 把这个文件作为新会话的项目说明书 / 首条 prompt 使用。配套项目技能：`.codewhale/skills/splat-game/SKILL.md`。

## 一句话

一个单页 Three.js 的 2.5D 俯视涂地射击网页游戏：8 色自由混战，喷墨占地，拾取武器/技能/圣诞美食，单人模式自带最多 4 个会放技能的 AI，支持 WebSocket 联机与账号系统；默认画境为圣诞主题。

## 目录

| 路径 | 作用 |
| --- | --- |
| `splat.html` | 全部前端（约 8600 行：CSS + DOM + 主脚本 + HUD/加载页/登录/结算）。主要改这个文件 |
| `server.js` | Node 服务（端口 3032，仅依赖 `ws`）：账号 API + `/ws` 联机 + 30 分钟回合结算；SQLite 不可用时回退 JSON |
| `server.online.js` | 旧的简化在线服务，非主线 |
| `data/store.json` | JSON 回退存储（用户/会话/战绩），测试可能写入，不当源码改 |
| `three.min.js` | 本地 Three.js r128 |
| `bgm.m4a` | 当前唯一 BGM（`BGM_SRC = "bgm.m4a"`） |
| `Candlelit Carol.m4a` / `Neon Pentatonic Rush.m4a` | 额外音乐，当前未被引用 |
| `splat.local-old.bak.html` | 旧备份，不维护 |
| `.codewhale/skills/splat-game/SKILL.md` | 本项目的 Codewhale 技能（修改/验证流程与坑） |

## 运行与调试

```bash
node server.js                     # 监听 3032；可选 PORT=xxxx、SPLAT_ROUND_MS=xxxx
# 浏览器打开（免登录调试）：
#   http://localhost:3032/splat.html?debug=1&name=Tester
#   file:///…/splat.html?debug=1&name=Tester （需先起 server 供 WS/API）
# 额外调试参数：?weapon=pistol&skill=dash&skill2=iron&theme=moon
```

- 无头验证：`node --check` 检查从 `splat.html` 提取的最后一个 `<script>`；用无头 Chrome + CDP 读取 `window.__SPLAT__`（`state / mapState / xmasScene / bgmState / loadingState / bots / pickups / christmasDrops / legendState / renderInfo` 及大量技能与 AI 函数），等待 `#loading` 移除且 `state.started === true` 后再断言。
- 测试结束 kill 掉 `node server.js` 与 `remote-debugging-port=9333` 的 Chrome。

## 当前玩法与系统（都已在代码里）

- **地图**：`GRID=100, HALF=50, TEX=1024`；8 个出生点；25 个碰撞体（礼物盒障碍 + 圣诞树）；16 个升级方向随机自动生效（不再手选）。
- **画境传说主题**：默认 `christmas`（画境传说·圣诞）。另有 `grey / moon / polar / rain / neon / mountain`；**所有主题视觉统一为圣诞雪景/配色/场景**，各主题只保留机制差异（新月 2.5D+新月斩+技能封印；极地减速+冰封技能球；落雨灰云雨滴擦除地面；开山 2.5D+高低方块+自动跳跃+高方块阻挡弹丸；霓虹/圣诞还原初始状态并清理残留）。
- **武器**：dagger / sword / axe / pistol / rifle / shotgun / sniper；装备栏与技能槽 2 个（`SKILLS`）。
- **技能**：wave、rain、tsunami（已缩小：宽 22 / 2.4s / 速度 13）、fog、burrow、scope、dash、beam、triple、roll、quake、heal、iron（铁布衫 10s 霸体金光）、secret（秘刃 95 伤害）、kick（回旋踢 68 伤害 + 击退 11）、invincible（无敌 4s 彩虹光、不造成/不受伤害）、branch（疏枝 8 树枝 360° 飞出收回，两次 32 伤害）。
- **圣诞掉落**：圣诞袜（随机惊喜）+ 拐杖糖/姜饼人/姜饼屋/圣诞布丁/烤火鸡（回血 20/30/45/35/60）。
- **AI**：单人最多 4 个，名字从 20 个圣诞名池随机不重复，随机武器 + 2 个随机技能并会主动施放；**AI 之间也会互相攻击、互相击杀**（目标在玩家与其他 AI 之间切换）。
- **移动**：玩家基础速度 7；冲刺 15/16；土行 22；相机跟随系数 5.5。
- **HUD**：顶部纯文字（描边+阴影，无圆角/背景/边框）；排行榜左上角；装备信息左上。
- **加载页**：`#loading` 圣诞雪夜场景 + 进度条，等场景、BGM 预加载、着色器预编译、字体就绪后淡出进入。
- **BGM**：自动播放被拦截时显示「点击任意位置开启圣诞音乐」并持续监听手势重试；按钮变「音乐 · 点击播」。
- **墨迹吸收**：踩己方墨迹回血/涨上限/经验，期间 `suppressHitstop` 不触发停止帧。
- **性能**：圣诞静态场景合批为 InstancedMesh（约 2174 实例 / 92 batch）；掉落物与玩家部件内部也合批；地面贴图 ~30Hz 上传；pixelRatio 上限 1.5。

## 约定与红线

1. 单文件前端，无构建工具，不引入新依赖（服务端仅 `ws`）。
2. 地图保持 100×100，别再扩大到 200（会卡）。
3. 不删用户可见特效来换性能；优先合批 / 节流。
4. 主题视觉统一圣诞，新增主题只加机制并注册 `THEME_NAMES / LEGEND_SKILLS / THEME_LOOK / onRemoteSkill`。
5. 新增技能三件套：`SKILLS` 定义 → `trySkill` 分支 → `onRemoteSkill` 远程表现；AI 技能补 `botCastSkill` 与 `BOT_SKILL_POOL`。
6. 无敌/铁布衫要在所有伤害与击退入口生效，别只改一处。
7. 改完必须：`node --check` + 无头浏览器实跑（无 console error）+ 用 `__SPLAT__` 断言关键数值 + 必要时截图确认。
