# KeyPool 现状（2026-12-31 · 0.7.1 已推送，PR #23 已更新）

## 结论一句话

**0.7.1 已推送**：项目仓库 main 推到 `6489ea5`（代码提交 `faf975f`），tag `v0.7.1` 已推；官方收录 PR #23 已更新到 0.7.1（fork 分支最新提交 `f4e8f5c`）并回帖。

- 自测：`test.mjs` 585 / `test-client.mjs` 261 / `test-040.mjs` 30，全部 0 失败。
- PR #23 状态：open、4 个提交、仅改 2 个文件；`Validate Plugin Registry` 等维护者批准运行。
- 本机 DS Bot 仍是 0.7.0，未装 0.7.1（等用户决定）。

## 版本地图

| 位置 | 版本 | 说明 |
|---|---|---|
| `H:\AAAAAAAAAAAAAAAAA\DS工作区\projects\keypool` | **0.7.1**（main `6489ea5`，tag `v0.7.1`，已推） | 本次审核反馈改动 |
| DS Bot profile 已安装位 | 0.7.0（已发布版） | 仍是 0.7.0，等用户同意后装 0.7.1 |
| GitHub Release / 发版站 | 0.7.0 | 未动；发版站是否发 0.7.1 等用户决定 |
| 官方收录 PR #23 | open、未合并，已更新到 0.7.1 | fork 分支 `f4e8f5c`，等维护者批准 CI / 合并 |

## 0.7.1 改了什么

- **取消 4111 端口 → 同源路由**：`index.js` 不再 `createServer`/`listen(4111)`，改为
  `ctx.inject(['webServer', 'connection'], ...)` 在宿主 Web 服务上注册前缀路由 `/llm-key-pool`（`ROUTE_PREFIX`），
  先用宿主 `connection.requestRejection(req)` 做登录/同源校验（401/403），再进 `handlePanelRequest`；`webCtx.effect` 撤销。
  没有 connection 服务时不挂路由（宁可界面报错也不开裸接口）。浏览器打开宿主地址下 `/llm-key-pool/` 仍有同源备用页（`panel.html`）。
- **界面同源**：`client.js` 的 `API` 常量改为 `'/llm-key-pool'`，请求走 `fetch(API + path)`；`panel.html` 加 `API_BASE = '/llm-key-pool'`。
  删掉 `window.dsBotApp` 的 iframe 内嵌（`FrameSection`）与相关 `onInk`/`solidStyle`/主题读取（`hostAppearance`/`HOST_THEMES` 一并从 `index.js` 删除），
  DS Bot 与 DSH 都直接渲染 React 区块；实心按钮字色改用宿主 `--dsw-alias-label-on-color` token；状态接口不再返回 `panelPort` / `theme`。
- **删除自更新**：删 `updater.js`、`probe-updater.mjs`、`test-updater.mjs`、`/api/update*` 接口、更新条 UI、`package.json` 的 `./updater` 导出与 files 项；
  删配置 `panelPort` / `panelEnabled` / `autoUpdateCheck` / `updateIndexUrl` / `updateAllowHosts` / `updateCheckIntervalMs`（旧配置里写了会被忽略）。
- **文档/清单**：README / INSTALL / AGENTS / `cordis.patch.yml` / `locale/*.json` 已同步去 4111 与自更新；根目录 `registry.json` 已改 0.7.1 描述，
  版本 0.7.1、`install.spec` = `github:Alexfoohao/dsh-llm-key-pool#faf975f79fbb1647dbee7b35d144f9f72c702b51`。
- **测试**：`test.mjs` 用 `mountPlugin(..., { web: true })` 起假宿主 Web 服务（前缀路由 + 假 connection 鉴权）测管理接口、401/403、卸载撤路由、`/api/update*` 404；
  `test-client.mjs` 的 fetch 桩改匹配同源前缀，solidStyle/onInk 断言改为检查宿主 token 与「不再读宿主主题文件」。

## 已推 / 已做（2026-12-31）

- 项目仓库：`faf975f`（0.7.1 代码）→ `6489ea5`（根 registry.json 填提交号）；`git push origin main` 成功；tag `v0.7.1`（2cb68d7，指向 faf975f）已推。
- 官方收录 PR #23：fork 分支 `add-dsh-llm-key-pool` 新提交 `eba803ce98c97376b14dca2b0f4a74fb808cc1bf`（Update dsh-llm-key-pool manifest for 0.7.1）：
  manifest version 0.7.1、install.spec 指 `faf975f`、中英描述重写（中文 72 字 / 英文 593 字符）；`registry.json` 由 `npm run build` 重新生成。
  在 fork 当前 main（1c03459）上 `npm run build` / `npm run validate` 通过、`node --test scripts/build-registry.test.mjs` 6/6 通过。
- PR 正文已更新为 0.7.1；已在 PR 回帖（issue comment 8243482144）说明 P1 是上游 #22 的改动、描述已改、两个政策问题在 0.7.1 已消除、本地验证结果。
- 临时克隆 `DS工作区\.tmp\ds-bot-plugins` 已删除。
- 复核跟进：Margo 两轮增量复核都指出中文描述信息少于英文。第一轮（`dac3406`）补了轮流分流/设置页管理/不保存密钥；第二轮改为中英都精简成同一组事实（`f4e8f5c`）：英文 318 字符、中文 80 字（`DeepSeek Harness、DS Bot 号池：额度、周额度、限流、鉴权失败或线路失效时换线续答。多池独立冷却、优先级或按权重轮换，设置页管理，不存密钥。`），含平台名、周额度、线路失效、按权重轮换；PR 正文与回帖 8245205036 已同步；根目录 registry.json 同步。

## 待办（等用户消息）

1. 是否把 0.7.1 装到本机 DS Bot（走 plugin_manager，需用户授权 + 重启）。
2. 发版站 / GitHub Release 是否发 0.7.1（用户只说了推仓库、更新 PR；发版站未动）。
3. 等维护者批准 CI 并合并 PR #23。

## 0.7.0 及以前（历史）

- 0.7.0 已发布：tag `v0.7.0` → `8f5485e652ec3962322b5ddaf5adf7bc5940f89e`；PR #23 首个提交 `31a101f`。
- 0.7.0 内容：对外声明（上下文窗口 / 图文）、默认调度统一按优先级、DS Bot 设置页 iframe 内嵌面板、防自动覆盖保护、0.6.9–0.6.11 修复。详见 `docs/release-0.7.0.md`。
- 线上声明：`pool` 池 `declaredContextWindow: 1000000`、`declaredInputs: ['text','image']`（0.7.0 时已落盘，0.7.1 不动）。
