# KeyPool 现状（2026-12-31 · 0.7.1 审核反馈改动）

## 结论一句话

按官方收录仓库 PR #23 的审核反馈，**0.7.1 代码改动已完成、本地自测全绿、尚未提交/未推送**：
取消独立 4111 端口（管理接口改挂宿主自己的 Web 服务同源路由 \`/llm-key-pool\`）、取消自带下载更新（删 \`updater.js\` / 更新条 / \`/api/update*\` / 更新相关配置），
界面改走同源接口；PR 回帖与清单更新等用户发话。

- 自测：\`test.mjs\` 585 / \`test-client.mjs\` 261 / \`test-040.mjs\` 30，全部 0 失败（\`test-updater.mjs\` 随 updater.js 删除）。
- 版本号：\`package.json\` 0.7.1（尚未 commit / tag / push）。

## 版本地图

| 位置 | 版本 | 说明 |
|---|---|---|
| \`H:\\AAAAAAAAAAAAAAAAA\\DS工作区\\projects\\keypool\` | **0.7.1**（工作区改动，未提交） | 本次审核反馈改动 |
| DS Bot profile 已安装位 | 0.7.0（已发布版） | 仍是 0.7.0，等用户同意后装 0.7.1 |
| 远端 / GitHub Release / 发版站 | 0.7.0 | 未动；等用户消息 |
| 官方收录 PR #23 | open、未合并 | 清单描述与 install.spec 待改（等用户消息） |

## 0.7.1 改了什么

- **取消 4111 端口 → 同源路由**：\`index.js\` 不再 \`createServer\`/\`listen(4111)\`，改为
  \`ctx.inject(['webServer', 'connection'], ...)\` 在宿主 Web 服务上注册前缀路由 \`/llm-key-pool\`（\`ROUTE_PREFIX\`），
  先用宿主 \`connection.requestRejection(req)\` 做登录/同源校验（401/403），再进 \`handlePanelRequest\`；\`webCtx.effect\` 撤销。
  没有 connection 服务时不挂路由（宁可界面报错也不开裸接口）。浏览器打开宿主地址下 \`/llm-key-pool/\` 仍有同源备用页（\`panel.html\`）。
- **界面同源**：\`client.js\` 的 \`API\` 常量改为 \`'/llm-key-pool'\`，请求走 \`fetch(API + path)\`；\`panel.html\` 加 \`API_BASE = '/llm-key-pool'\`。
  删掉 \`window.dsBotApp\` 的 iframe 内嵌（\`FrameSection\`）与相关 \`onInk\`/\`solidStyle\`/主题读取（\`hostAppearance\`/\`HOST_THEMES\` 一并从 \`index.js\` 删除），
  DS Bot 与 DSH 都直接渲染 React 区块；实心按钮字色改用宿主 \`--dsw-alias-label-on-color\` token；状态接口不再返回 \`panelPort\` / \`theme\`。
- **删除自更新**：删 \`updater.js\`、\`probe-updater.mjs\`、\`test-updater.mjs\`、\`/api/update*\` 接口、更新条 UI、\`package.json\` 的 \`./updater\` 导出与 files 项；
  删配置 \`panelPort\` / \`panelEnabled\` / \`autoUpdateCheck\` / \`updateIndexUrl\` / \`updateAllowHosts\` / \`updateCheckIntervalMs\`（旧配置里写了会被忽略）。
- **文档/清单**：README / INSTALL / AGENTS / \`cordis.patch.yml\` / \`locale/*.json\` 已同步去 4111 与自更新；根目录 \`registry.json\` 描述已改，
  版本与 \`install.spec\` 待新提交后填。
- **测试**：\`test.mjs\` 用 \`mountPlugin(..., { web: true })\` 起假宿主 Web 服务（前缀路由 + 假 connection 鉴权）测管理接口、401/403、卸载撤路由、\`/api/update*\` 404；
  \`test-client.mjs\` 的 fetch 桩改匹配同源前缀，solidStyle/onInk 断言改为检查宿主 token 与「不再读宿主主题文件」。

## 待办（等用户消息）

1. 本地 commit（0.7.1）。
2. 用户点头后：推 main + tag \`v0.7.1\`、发版（发版岗）、更新 PR #23 清单（中英描述对齐、去掉 4111 与内置更新检查、\`install.spec\` 指新提交、同步 registry.json）并回帖。
3. 是否把 0.7.1 装到本机 DS Bot（走 plugin_manager，需用户授权 + 重启）。

## 0.7.0 及以前（历史）

- 0.7.0 已发布：tag \`v0.7.0\` → \`8f5485e652ec3962322b5ddaf5adf7bc5940f89e\`；PR #23 提交 \`31a101f\`。
- 0.7.0 内容：对外声明（上下文窗口 / 图文）、默认调度统一按优先级、DS Bot 设置页 iframe 内嵌面板、防自动覆盖保护、0.6.9–0.6.11 修复。详见 \`docs/release-0.7.0.md\`。
- 线上声明：\`pool\` 池 \`declaredContextWindow: 1000000\`、\`declaredInputs: ['text','image']\`（0.7.0 时已落盘，0.7.1 不动）。
