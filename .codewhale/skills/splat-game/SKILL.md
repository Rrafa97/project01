---
name: splat-game
description: Use when modifying, debugging, or extending the PROJECT01/splat 2.5D paint shooter in this repo (splat.html, server.js): gameplay mechanics, skills, AI bots, HUD/CSS, Christmas theme/scene, BGM and loading page, map/grid size, multiplayer WS sync.
---

# splat-game（PROJECT01 涂地射击）

单页 `splat.html`（约 8600 行，内联 CSS + JS，使用本地 `three.min.js` r128） + `server.js`（仅依赖 `ws` 的 Node 服务，端口 3032，HTTP 账号接口 + `/ws` 联机）。

## 何时用

- 改 `splat.html` 里的任何游戏逻辑 / 技能 / AI / HUD / 主题 / 场景 / 音效 / 加载页。
- 改 `server.js` 的账号接口、房间同步、回合结算、网格尺寸。
- 排查“卡顿、画面不对、音效/音乐不响、联机不同步、技能无效”等问题。

## 目录与职责

- `splat.html`：全部前端。结构顺序：`<style>` → 加载页 `#loading` → HUD/登录/结算等 DOM → `three.min.js` → 主脚本。
- `server.js`：`GET/POST /api/{register,verify,login,me,change-password}`；`/ws` 处理 `auth/move/ink/abs/shot/skill/hit/ko`；30 分钟一回合（`SPLAT_ROUND_MS` 可调）；存储优先后端 SQLite，失败回退 `data/store.json`。
- `server.online.js`：旧的简化在线服务，非当前主线。
- `data/store.json`：JSON 回退存储（用户/会话/战绩），测试可能改动它，不要当源码改。
- `bgm.m4a`：当前唯一的背景音乐（`BGM_SRC = "bgm.m4a"`）；`Candlelit Carol.m4a`、`Neon Pentatonic Rush.m4a` 未被引用。
- `splat.local-old.bak.html`：旧备份，不维护。
- `three.min.js`：本地 Three.js，不要替换版本。

## 修改流程

1. 先 `grep -n` 定位函数/常量，只读相关片段；`splat.html` 很大，避免整文件读入。
2. 优先在最小函数里改；保持单文件风格（无构建步骤）。
3. 常量必须前后端一致：`GRID=100, HALF=50, TEX=1024`；`server.js` 与 `server.online.js` 的 `GRID`、`SPAWNS` 同步。修改出生点同时改客户端 `SPAWN_POINTS` 与 `paintGroundBase` 出生点绘制（共用同一数组）。
4. 提取内联主脚本做语法检查（即最后一个 `<script>`）：
   ```bash
   python3 - <<'PY'
   import re
   s=open('splat.html',encoding='utf-8').read()
   open('/tmp/splat_main.js','w',encoding='utf-8').write(re.findall(r'<script>(.*?)</script>',s,re.S)[-1])
   PY
   node --check /tmp/splat_main.js && node --check server.js
   ```
5. 实机验证：`node server.js` 后用无头 Chrome 打开
   `file://.../splat.html?debug=1&name=Tester`（或 `http://localhost:3032/splat.html?debug=1&name=Tester`），用 CDP（`--remote-debugging-port=9333`）读 `window.__SPLAT__` 调试钩子、截图。等待加载页消失（`document.getElementById('loading')` 不存在且 `__SPLAT__.loadingState.done`、`state.started` 为 true）后再测。
6. 检查 `Runtime.exceptionThrown` / console error 为空，并读关键数值（位移、伤害、冷却、计数）而不是只看退出码。

## 代码地图（按功能找入口，行号会漂移）

- **启动/加载页**：`bootGame()`、`preloadBgmFile()`、`finishLoading()`、`setLoadingUI()`；`#loading` 在 `<body>` 开头，CSS 在 `@keyframes ldFall` 附近。
- **BGM**：`getBgm / startMusic / fadeBgmTo / armBgmGesture / preloadBgmFile / showMusicHint / toggleMusic`；`bgmState` 钩子。
- **配置表**：`WEAPONS`、`SKILLS`、`LEGEND_SKILLS`、`SPECIAL_SKILLS`、`CHRISTMAS_DROPS`、`UPGRADES`；状态在 `const state = {...}`。
- **世界**：`initWorld()`（场景/灯光/地面/竞技场/装饰/合批）、`initGround()`、`buildArena()`、`buildScenery()`、`batchChristmasScene()`、`initLegendScenery()`、`initMountainTerrain()`。
- **主题**：`DEFAULT_THEME="christmas"`，`THEME_NAMES`，`XMAS_*` 调色板，`inkCssFor/inkHexFor`（全部主题统一圣诞色），`THEME_LOOK`/`XMAS_LOOK`，`themeGroundCfg()` 统一返回 `XMAS_GROUND`，`applySceneTheme()`，`applyThemeLook()`，`resetLegendTheme()`，`castLegend()/updateLegendFx()/finishLegendFx()`（方块波切主题）。
- **玩家/镜头**：`makePlayerEntry()`（圣诞装 + 铁布衫/无敌光环）、`updateLocalPlayerMesh()`、`updateCamera()`（2.5D 斜俯视 `camThird`）、`updateMovement()`（基础速度 7）。
- **战斗**：`updateFiring()`、`meleeSwing()`、`fireWeapon()`、`spawnProjectile()`、`updateProjectiles()`、`explodeAt()`、`localHitEnemy()`、`hurtFeedback()`、`doHitstop()`。
- **技能**：`trySkill(slot)` 分发；实现：`startWave / castInkRain / castTsunami / castFog / startBurrow / startDash / fireBeam / skillTripleBlast / skillQuake / skillHeal / startScope / castIronShirt / skillSecretBlade / skillSpinKick / castInvincible / skillBranchWhirl`；远程表现：`onRemoteSkill()`；掉落/拾取：`createPickup / collectPickup / offerSkill / equipSkill / updateSkillUI`。
- **AI**：`addBot()`（随机名字 `BOT_NAME_POOL`、随机武器/技能，目标数量 `BOT_TARGET=4`）、`updateBots()`、`pickBotTarget/botTargetPos`（目标在玩家与其它 AI 间切换）、`botShoot/botMelee/botCastSkill`、`botHitPlayer/botHitBot/botKo`（AI 之间会互相攻击、互相击杀）。
- **圣诞掉落/美食**：`CHRISTMAS_DROPS`、`buildChristmasDropModel()`、`createChristmasDrop()`、`updateChristmasDrops()`、`collectChristmasDrop()`、`clearChristmasDrops()`。
- **墨迹吸收**：`updateInkAbsorb()`（己方回血/涨上限/经验；`state.suppressHitstop` 抑制停止帧）。
- **开山地形**：`initMountainTerrain()`、`terrainHeightAt()`、`updateMountainTerrain()`、`updateLocalTerrainJump()`；方块波里 `mountainRaiseBlock/mountainSinkBlock`。
- **落雨**：`initRainLegendScenery()`、`updateRainLegend()`、`eraseRainAt()`。
- **HUD/UI**：`updateHud()`、`updateLocalLabelAndHud()`、`updateSkillUI()`、`updateGearUI()`、`updateLeaderboard()`；顶部 HUD 是纯文字描边+阴影（无圆角背景边框），排行榜在左上。
- **调试钩子**：`window.__SPLAT__`（`state/mePos/grid/bots/pickups/christmasDrops/legendState/bgmState/loadingState/xmasScene/mapState/renderInfo` 以及大量技能/机器人函数）。新增技能或系统时顺手在此暴露，便于无头验证。

## 关键约束与坑

- **别加回 200 格**：地图是 100×100（2 倍会明显卡）。所有坐标、碰撞、装饰都按 ±50 世界坐标（`HALF=50`）。
- **性能**：圣诞静态场景在 `initWorld()` 里由 `batchChristmasScene()` 合并为 InstancedMesh（约 2174 实例 / 92 batch）。**合批后再往 `christmasGroup` 加新 Mesh 不会自动合批**；大量装饰请先在构建阶段加好再合批，或自行合批。像素比上限 1.5；地面贴图上传节流 ~30Hz。不要为了优化删用户可见特效。
- **主题统一**：所有主题视觉都是圣诞（`ink*For` 忽略主题参数、`themeGroundCfg` 固定返回 `XMAS_GROUND`、`applyThemeLook` 永远加 `theme-christmas` 类）。各主题只保留玩法机制（新月 2.5D+新月斩+技能封印、极地减速+冰封、落雨擦除、开山方块、霓虹/圣诞重置）。新增主题需同时改 `THEME_NAMES/LEGEND_SKILLS/THEME_LOOK` 和 `onRemoteSkill` 链路。
- **无敌与铁布衫**：`state.invincibleT` 需在**所有**伤害/命中入口拦截（`localHitEnemy`、`botHitPlayer`、`applyLocalHurt`、`applyInkHurt`、弹丸/爆炸命中）；`bot.invT` 同理。铁布衫 `state.ironShirtT` 在 `hurtFeedback` 中跳过 `doHitstop` 与击退并置 `ironFlash`；击退统一走 `pushEnemy()` 以尊重铁布衫。新增击退/受击逻辑不要绕过这些检查。
- **停止帧**：`doHitstop(sec)` 全局唯一入口；`state.suppressHitstop` 期间（吃己方墨迹）直接 return。
- **BGM 自动播放**：`audio.play()` 会被浏览器策略拦截，必须保留 `armBgmGesture()` 的持续监听重试、失败提示 `#musicHint` 和按钮文案「音乐 · 点击播」；`preloadBgmFile()` 需用事件 + 轮询 + 超时兜底。
- **加载页**：`bootGame()` 必须等场景、BGM、着色器/首帧、字体全部就绪才 `finishLoading()`；DEBUG 模式在加载完成后 `enterGame()`，否则 `checkSession()`。
- **技能接入三件套**：`SKILLS` 定义 → `trySkill` 的 switch → `onRemoteSkill` 的远程表现。锁定类技能（秘刃/回旋踢）无目标时不进入冷却。AI 技能在 `botCastSkill` 里补分支并在 `BOT_SKILL_POOL` 注册。
- **钱塘怒涛**已缩小（宽 22、持续 2.4s、速度 13、起浪距离 14），别改回 46。
- **AI**：单人最多 4 个（首个立即加入，其余约 0.7s 间隔）；名字从 `BOT_NAME_POOL` 随机不重复；每 bot 2 个随机技能。**AI 之间也会互相攻击**：`pickBotTarget` 在玩家与其它 AI 间加权选目标，弹丸/近战/技能/爆炸/浪潮/疏枝都通过 `botHitBot` 互伤，`botKo(bot,{byPlayer:false,attacker})` 不计入玩家击杀；新增 AI 攻击/伤害代码时必须同时考虑玩家与其它 AI 两类目标（注意 `p.ownerId` 与 `w.bot`）。
- **移动速度**：玩家基础 7（升级「踏水」每级 +10%），冲刺 15/16，土行 22，AI 6.3/5.5；已刻意放慢。
- **HUD**：纯文字 + `-webkit-text-stroke` + `text-shadow`，无背景/边框/圆角；排行榜 `left:14px; top:82px`；主题 CSS 类只需 `theme-christmas`。
- `node server.js` 需要先停掉占用的 3032 端口进程；无头测试结束记得 kill Chrome 与 server。
- 无头环境用 SwiftShader 软件渲染，帧率极低；不要用实时按键位移判断速度，改用代码/步进验证。

## 验证清单

- [ ] 提取内联脚本 `node --check` 通过，`server.js` 通过。
- [ ] 加载页从 3% → 100% 后消失，无 console error / 未捕获异常。
- [ ] `window.__SPLAT__.state.theme === "christmas"`，`xmasScene.visible === true`，`mapState.GRID === 100`。
- [ ] 改动的机制用 `__SPLAT__` 钩子断言数值（伤害、冷却、位移、计数、阻挡等）。
- [ ] 视觉改动截图确认（`Page.captureScreenshot`）。
- [ ] 结束时无残留 `node server.js` / `remote-debugging-port=9333` 进程。
