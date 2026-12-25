# KeyPool 现状（2026-12-25 上午）

## 结论一句话

最新是 **0.7.0+sumiline.2**（本地修补版），在 `H:\AAAAAAAAAAAAAAAAA\DS工作区\projects\keypool`（本目录，带完整 git 历史）。
四套自测全绿：`test.mjs` 597 / `test-client.mjs` 300 / `test-040.mjs` 30 / `test-updater.mjs` 90，0 失败。
**2026-12-25 上午已通过 `plugin_manager` 把 0.7.0+sumiline.2 装进 DS Bot profile**，用户已在「设置 → 插件」重新批准；
插件已启用，`pool` 池已用插件接口声明 **`declaredContextWindow: 1000000` + `declaredInputs: ['text','image']`**，
`/api/modelinfo` 实测对外 `contextWindow = 1000000`、`inputModalities = text,image`、`compaction.contextWindow = 1000000`，
并已落盘到 `DSWork\llm-key-pool.json`。用户已明确：**要装、先不发布（不打 tag、不 push）、彻底按 1M 走**。

## 版本地图

| 位置 | 版本 | 说明 |
|---|---|---|
| `H:\AAAAAAAAAAAAAAAAA\DS工作区\projects\keypool` | **0.7.0+sumiline.2** | 本次落版的项目目录；本轮改动已本地提交 `39aa1bf`（不 push、未打 tag） |
| `H:\Apps\Deepseek\Work\dsh-plugins\llm-key-pool` | 0.6.11（工作区） | 原开发位，保留未动 |
| `H:\Apps\Deepseek\Work\dsh-llm-key-pool-0.3.0` | 0.3.0 | 11-30 的中间存档 |
| `H:\Apps\Deepseek\plugins\llm-key-pool` | 0.2.0 | 用户指出的最旧安装位（11-29），无 git |
| DS Bot profile 安装位 | **0.7.0+sumiline.2**（2026-12-25 上午已装并已启用） | 用户批准后恢复运行；`pool` 池声明 1M · 图文已生效 |

### 安装记录（2026-12-25 上午）

- 打包：在项目目录执行 `npm pack --pack-destination H:\AAAAAAAAAAAAAAAAA\DSBOT\plugins\_incoming\dsh-llm-key-pool-0.7.0-sumiline.2`，
  产出 `dsh-llm-key-pool-0.7.0-sumiline.2.tgz`（183,113 字节，SHA-256 `CCB96CFC1017F678D82B252BB2E69B27A7544601A5C99EFBC54F4F66F74256BD`），
  内含 12 个文件（index.js / client.js / panel.html / updater.js / cordis.patch.yml / locale ×2 / README / INSTALL / LICENSE / icon / package.json）。
- 安装：`plugin_manager install_bundle`，target=`file:H:\AAAAAAAAAAAAAAAAA\DSBOT\plugins\_incoming\dsh-llm-key-pool-0.7.0-sumiline.2\dsh-llm-key-pool-0.7.0-sumiline.2.tgz`；
  返回 `changed: true, application: applied, stage: install`，nextStep 说明需在 Settings → Plugins 里重新授权。
- 安装后 `set_bundle enabled: true` 被 DS Bot 挡回（`changed since last approval`，提示先在 Settings → Plugins 批准）；
  用户随后在「设置 → 插件」里批准，插件恢复启用，4111 面板与 `DeepseekOGM` 路由回来，面板已是新版（含「应用声明」）。
- 启用后调用 `POST /api/pool/declare`：`{"route":"pool","contextWindow":1000000,"inputs":["text","image"]}`
  → 200 `{ok:true, publicInfo:{source:'declared', requested:1000000, contextWindow:1000000, inputModalities:['text','image']}}`。
- 验证：`/api/modelinfo` → `resolved.context.contextWindow=1000000`、`resolved.inputModalities=text,image`、
  `compaction.contextWindow=1000000`；`/api/state` 的 `pools[0].publicInfo.source='declared'`；
  `llm_pool_list` 返回 `declaredContextWindow:1000000`、`declaredInputs:['text','image']`；
  `DSWork\llm-key-pool.json` 已写入 `declaredContextWindow: 1000000`（LastWriteTime 09:57:08）。
- 未打 tag、未 push（用户说「先不发布」）。`_incoming` 目录保留着打包产物（作安装来源）。

## 0.7.0+sumiline.2 改了什么（本轮）

- **新增「对外声明（上下文窗口 / 图文）」**：
  - 池卡片头小标：「对外 1M · 图文」（推导来的也显示；被夹住时显示实际值）。
  - 池卡片底部（展开后）「对外声明」：窗口输入 + 「只收文字 / 也收图片」下拉 + 「应用声明」按钮；
    `1000000` / `1M` / `100万` / `800K` 都认，留空 = 清除声明，坏值当场提示不提交。
  - 声明优先于 `contextWindowCap`；但仍被成员真实最小窗口夹住（界面写「实际对外 200K（被夹小）」）。
  - 带图请求只派给 `capacity.input` 含 `image` 的成员（容量未知的放行）；全池不能收图时以
    `UNSUPPORTED_CONTENT` 收尾，不冷却、不重试；纯文字请求照旧。
  - 接口：`POST /api/pool/declare`；工具：`llm_pool_edit` 的 `declaredContextWindow` / `declaredInputs`；
    `llm_pool_list` 返回 `declared*` 与 `publicInfo`（`source`、`clamped`、`requested`、实际 `contextWindow` / `inputModalities`）。
  - 两个界面都做了：设置页 `client.js`（`DeclarationEditor` / `publicChip` / `fmtWindow` / `parseWindowText`）与独立管理页 `panel.html`。
- **顺手修掉的不一致**：`llm_pool_edit` 重复的 `reasoningLabel`；`rotation` 默认值说明统一为「默认按优先级（false）」；
  `llm_pool_create` 复制时带上 `rotation` 与声明；顶层单池配置补回 `shell`。
- **测试**：`test.mjs` 597（+85）、`test-client.mjs` 300（+38），其余 30 / 90 未变。

## 线上之前「对外不是 1M」的原因（重要）

- 真实状态里成员报的是 1,000,000，但线上 profile 的 `cordis.patch.yml` 第 30 行写着 `contextWindowCap: 200000`。
  这个封顶把对外窗口压到 200K；dsh 的自动压缩按「窗口 × 比例」算，所以约 16 万 token 就压缩。
- 本版处理：**声明优先于 cap**。用户只要在号池卡片「对外声明」里填 1M 点「应用声明」，对外就报 1M
  （前提：成员真实窗口 ≥ 1M）。也可以顺手把 profile 里的 `contextWindowCap` 注释掉，或改大；
  那属于 live profile 配置，按技能约定不手改，需要用户授权/由用户在界面改。
- 仓库自带的 `cordis.patch.yml` 里 cap 保留 200000（给没声明的人一个保守默认），并加了注释说明「声明优先」。

## 历史（0.6.9 ~ 0.6.11）

- **0.6.9**：全池耗尽补 `status: 503`、`providerRetryAfterMs`（`code` 仍 `QUOTA`）。
- **0.6.10**：一成员未试就 abort → `ABORTED` + `kind: 'aborted'`；删掉不实的「其余没有匹配 model 的成员」。
- **0.6.11**：修 DSH 0.3 下「还有活线却报没有可用成员」（`off` 与默认档需全员支持才宣告）。

## 本机安装版（0.6.8+sumiline.1 起）的本地修补

1. `client.js`：`FrameSection` 把设置页号池区块改成 `<iframe src="http://127.0.0.1:4111/">`（主页面 CSP 不放行
   `connect-src` 到 4111，只放行 `frame-src http://127.0.0.1:*`）。上游 0.6.11 没有这个修补。
2. `index.js`：删 UTF-8 BOM 等；`+sumiline` 版本带自动更新拒绝保护（会整包覆盖、抹掉修补）。
3. `package.json`：版本号 `…+sumiline.N`。

## 用户决定（2026-12-25 上午）——三项均已落实

1. **要装进来** → `plugin_manager install_bundle` 装好 0.7.0+sumiline.2；用户在「设置 → 插件」重新批准后已启用，
   4111 面板与 `DeepseekOGM` 路由恢复（面板已是含「应用声明」的新版）。
2. **先不发布** → 不打 tag、不 push、不发版；只做本地 commit（`39aa1bf` 代码、`695a4b5`/`acfbb01` 文档及本轮更新）。
3. **彻底按 1M 走** → 已用 `POST /api/pool/declare` 把 `pool` 池声明为 `declaredContextWindow: 1000000`、
   `declaredInputs: ['text','image']`；`/api/modelinfo` 实测对外 1M、图文、压缩阈值也按 1M 算。
   声明优先于 `contextWindowCap: 200000`，**未改 live `cordis.patch.yml`**（也不需要改）。

## 仍未决

- 4111 端口冲突（新版 DS Bot 与旧版 DeepSeek Harness 同开）怎么处理。
- 打 tag / push（用户说了先不发布，等以后再提）。
