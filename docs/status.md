# KeyPool 现状（2026-12-25 下午 · 0.7.0 发版准备）

## 结论一句话

**对外版 0.7.0** 已就绪：代码与之前本地版 `0.7.0+sumiline.2` 完全相同，只去掉 build 元数据（`+sumiline.2`），
在 `H:\AAAAAAAAAAAAAAAAA\DS工作区\projects\keypool` 本地提交并打了 tag `v0.7.0`；**还没有 push**，等通用「发版」岗执行上传发布。
四套自测全绿：`test.mjs` 597 / `test-client.mjs` 300 / `test-040.mjs` 30 / `test-updater.mjs` 90，0 失败。
交接单：`H:\AAAAAAAAAAAAAAAAA\.build\keypool\发版交接-0.7.0.md`；发版说明：`docs/release-0.7.0.md`。

用户 2026-12-25 15:06 把「先不发布」改为**发版**，经大肥鱼转达本单（Work #W59）。

## 版本地图

| 位置 | 版本 | 说明 |
|---|---|---|
| `H:\AAAAAAAAAAAAAAAAA\DS工作区\projects\keypool` | **0.7.0**（本地 tag `v0.7.0`，未 push） | 本次对外版；源码与文档 |
| DS Bot profile 已安装位 | `0.7.0+sumiline.2`（2026-12-25 上午已装并启用） | 与 0.7.0 同一份代码（仅版本号带 build 元数据）；用户批准后运行正常，**无需重装**，更新器视两者为同版本 |
| `H:\Apps\Deepseek\Work\dsh-plugins\llm-key-pool` | 0.6.11（工作区） | 原开发位，保留未动 |
| `H:\Apps\Deepseek\Work\dsh-llm-key-pool-0.3.0` | 0.3.0 | 11-30 的中间存档 |
| `H:\Apps\Deepseek\plugins\llm-key-pool` | 0.2.0 | 用户指出的最旧安装位（11-29），无 git |
| 下载站 / GitHub 索引 | 0.6.8 | 尚未更新；由发版岗用 release.mjs 发布 0.7.0 |

## 0.7.0 改了什么（相对 0.6.8；含 0.6.9–0.6.11）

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
- **默认调度统一为按优先级**：没写 `rotation` 的池永远先试第 1 位；状态里已存 `rotation: true` 的池继续轮流分流，
  存 `false` 的继续优先级。旧版不同入口读 `rotation` 默认值时结果不一致，这次统一为 `=== true`。
- **DS Bot 设置页内嵌面板**：DS Bot 里（`window.dsBotApp` 存在时）号池设置区块改为 iframe 内嵌 `http://127.0.0.1:4111/`，
  绕过主页面 CSP 不放行 `fetch 127.0.0.1:4111` 的问题；DSH 原生界面继续用 React 区块。
- **防自动覆盖保护**：磁盘/运行中版本号带 `+` 的本地修补版拒绝自动更新覆盖（公开版 0.7.0 不带 `+`，自动更新照常）。
- **0.6.9 / 0.6.10 / 0.6.11 的修复**（此前只在本地，随 0.7.0 一起公开发布）：
  - 0.6.9：全池耗尽补 `status: 503`、`providerRetryAfterMs`（`code` 仍 `QUOTA`）。
  - 0.6.10：一个成员都没试就 abort → `ABORTED` + `kind: 'aborted'`；删掉不实的「其余没有匹配 model 的成员」。
  - 0.6.11：修 DSH 0.3 下「还有活线却报没有可用成员」（`off` 与默认档需全员支持才宣告）。
- **顺手修掉的不一致**：`llm_pool_edit` 重复的 `reasoningLabel`；`llm_pool_create` 复制时带上 `rotation` 与声明；
  顶层单池配置补回 `shell`。
- **测试**：`test.mjs` 597（+85）、`test-client.mjs` 300（+38），其余 30 / 90 未变。
- **发版准备**：`package.json` 版本改 `0.7.0` 并补 `repository`（发版脚本生成链接用）；README / AGENTS 同步。

## 线上之前「对外不是 1M」的原因（已解决）

- 真实状态里成员报的是 1,048,000，但线上 profile 的 `cordis.patch.yml` 写着 `contextWindowCap: 200000`。
  这个封顶把对外窗口压到 200K；dsh 的自动压缩按「窗口 × 比例」算，所以约 16 万 token 就压缩。
- 0.7.0 的处理：**声明优先于 cap**。2026-12-25 上午已在运行中的 DS Bot 上用 `POST /api/pool/declare`
  把 `pool` 池声明为 `declaredContextWindow: 1000000`、`declaredInputs: ['text','image']`：
  - `/api/modelinfo`：`resolved.context.contextWindow = 1000000`、`resolved.inputModalities = text,image`、
    `compaction.contextWindow = 1000000`
  - `/api/state`：`pools[0].publicInfo = {source:'declared', requested:1000000, contextWindow:1000000, inputModalities:['text','image']}`
  - `llm_pool_list`：`declaredContextWindow: 1000000`、`declaredInputs: ['text','image']`
  - `DSWork\llm-key-pool.json` 已落盘（09:57:08）
- 未改 live `cordis.patch.yml`（声明优先，无需改）；仓库自带 `cordis.patch.yml` 的注释已说明「声明优先于 cap」。
- 发版后普通新用户默认仍是 `cap=200000`（没声明时保守），要在池卡片「对外声明」里填 1M 才会报 1M。

## 安装与授权记录（2026-12-25 上午）

- 打包（本地修补版）：`npm pack --pack-destination H:\AAAAAAAAAAAAAAAAA\DSBOT\plugins\_incoming\dsh-llm-key-pool-0.7.0-sumiline.2`，
  产出 `dsh-llm-key-pool-0.7.0-sumiline.2.tgz`（183,113 字节，SHA-256 `CCB96CFC1017F678D82B252BB2E69B27A7544601A5C99EFBC54F4F66F74256BD`）。
- `plugin_manager install_bundle` 安装；`set_bundle enabled:true` 被 DS Bot 以「插件内容变了需重新批准」挡回。
- 用户在「设置 → 插件」批准后恢复启用：4111 面板、`DeepseekOGM` 路由都回来，面板为含「应用声明」的新版；
  随后完成上面的 1M · 图文声明。
- 该本地修补包与对外 0.7.0 代码一致，只有 `package.json.version` 差 build 元数据（以及 0.7.0 多一个 `repository` 字段）。

## 历史（0.6.9 ~ 0.6.11）

- **0.6.9**：全池耗尽补 `status: 503`、`providerRetryAfterMs`（`code` 仍 `QUOTA`）。
- **0.6.10**：一成员未试就 abort → `ABORTED` + `kind: 'aborted'`；删掉不实的「其余没有匹配 model 的成员」。
- **0.6.11**：修 DSH 0.3 下「还有活线却报没有可用成员」（`off` 与默认档需全员支持才宣告）。

## 未决 / 后续

- 发版岗执行：push main + `v0.7.0` tag、GitHub Release、site-content.mjs 写入 0.7.0 changelog、`release.mjs --publish`。
- 4111 端口冲突（新版 DS Bot 与旧版 DeepSeek Harness 同开）怎么处理。
- 发版后可选：把站点 features 文案「加权轮转」的措辞改成「优先级（默认）/ 轮流分流」并补「对外声明」特性，由发版岗/大肥鱼决定。
