# KeyPool（号池）工程约定

本项目是 DS Bot / DeepSeek Harness 插件 `dsh-llm-key-pool` 的源码与文档所在地。
负责人：KeyPool·号池工程（直接向用户汇报）。

## 先读什么

- 当前状态与结论：`docs/status.md`
- 项目说明：`README.md`
- 插件自身说明：`README.md`（插件原版，随源码）与 `INSTALL.md`

## 硬规则

1. **文件只落在 `H:\AAAAAAAAAAAAAAAAA` 下。** 本项目在 `H:\AAAAAAAAAAAAAAAAA\DS工作区\projects\keypool`；
   临时文件只放 `H:\AAAAAAAAAAAAAAAAA\DS工作区\.tmp\`（用完即删，不要在工作区根下另建目录，园丁会巡检）；
   日志放 `H:\AAAAAAAAAAAAAAAAA\.build\keypool\`（需要时自建）。
2. **不读写 DS Bot 的 secrets、凭证库、host 状态文件**；`H:\AAAAAAAAAAAAAAAAA\DSWork\llm-key-pool.json` 是号池状态，
   排障可读，改动走插件自己的接口或界面，不手改。
3. **不碰 Sumiline 和其他 Bot 的工作区。**
4. **安装 / 升级插件走 `plugin_manager`（需要用户授权）**；改代码后要重启 DS Bot 才生效，重启时机由用户定。
5. **本仓库带 GitHub 远端 `origin`（github.com/Alexfoohao/dsh-llm-key-pool）。** 只做本地 commit / tag；
   push、发版、删远端内容必须先问用户。
6. 不删 `H:\Apps\Deepseek\Work\dsh-plugins\llm-key-pool` 与 `H:\Apps\Deepseek\plugins\llm-key-pool`
   这两份旧存档，除非用户明确同意。

## 常用

```powershell
# 全量离线自测（不需要启动 DSH；node 24 直接跑即可）
cd H:\AAAAAAAAAAAAAAAAA\DS工作区\projects\keypool
node test.mjs          # 宿主侧
node test-client.mjs   # 客户端
node test-040.mjs
node test-updater.mjs
```

## 已知坑

- DS Bot 设置页主页面 CSP 只放行同源请求，直接 `fetch http://127.0.0.1:4111` 会被拦。0.7.0 起
  `client.js` 在 DS Bot 里用 iframe 内嵌本地面板绕过（判据 `window.dsBotApp`），DSH 原生界面仍走 React 区块。
  **以后升级上游版本时这条修补必须一起带上**（本地修补版用 `+sumiline.N` 后缀标记，更新器会拒绝自动覆盖）。
- 管理页端口 4111 写死在默认配置里，多个实例（新版 DS Bot / 旧版 DeepSeek Harness）同时开会抢端口。
- 上游 `client.js` / `index.js` 历史上带 UTF-8 BOM，`package.json` 也曾经带 BOM 导致严格 JSON 解析失败；发布前检查 BOM。
