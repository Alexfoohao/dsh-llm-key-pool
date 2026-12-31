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
node test.mjs          # 宿主侧（含同源管理接口）
node test-client.mjs   # 客户端
node test-040.mjs
```

## 已知坑

- 0.7.1 起管理接口挂在宿主自己的 Web 服务上（同源前缀 `/llm-key-pool`，经 `ctx.inject(['webServer', 'connection'])`
  注册，先用宿主的 `connection.requestRejection` 做登录 / 同源校验），不再另开 4111 端口，也不再嵌 iframe。
  `client.js` 与 `panel.html` 都走同源前缀；实心按钮字色用宿主的 `--dsw-alias-label-on-color` token。
- 自更新（`updater.js`、更新条、`/api/update*`、`autoUpdateCheck` 等配置）已在 0.7.1 删除；升级走 DS Bot / DSH 的官方插件通道。
  不要再把更新器加回来（官方收录仓库审核明确不允许插件自更新）。
- 测试用 `mountPlugin(..., { web: true })` 起一个假宿主 Web 服务（前缀路由 + 假 connection 鉴权）来测管理接口；
  测试里的 `ctx.effect` 同时支持 generator 与直接返回 disposer 两种写法。
- 上游 `client.js` / `index.js` 历史上带 UTF-8 BOM，`package.json` 也曾经带 BOM 导致严格 JSON 解析失败；发布前检查 BOM。
