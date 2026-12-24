# KeyPool 现状（2026-12-24）

## 结论一句话

最新版是 **0.6.11**，在 `H:\AAAAAAAAAAAAAAAAA\DS工作区\projects\keypool`（本目录，带完整 git 历史）。
四套自测全绿：`test.mjs` 512 / `test-client.mjs` 262 / `test-040.mjs` 30 / `test-updater.mjs` 90，0 失败。
DS Bot 里现在跑的还是 **0.6.8+sumiline.1**（6 天前那版 + 两个本地补丁）。

## 版本地图

| 位置 | 版本 | 说明 |
|---|---|---|
| `H:\AAAAAAAAAAAAAAAAA\DS工作区\projects\keypool` | **0.6.11（工作区）** | 本次落版的项目目录，自源码仓库完整复制（含 `.git`）；HEAD 提交仍是 `c80a12f` 0.6.8，0.6.9~0.6.11 的改动原先一直没提交 |
| `H:\Apps\Deepseek\Work\dsh-plugins\llm-key-pool` | 0.6.11（工作区） | 原开发位，保留未动 |
| `H:\Apps\Deepseek\Work\dsh-llm-key-pool-0.3.0` | 0.3.0 | 11-30 的中间存档 |
| `H:\Apps\Deepseek\plugins\llm-key-pool` | 0.2.0 | 用户指出的最旧安装位（11-29），无 git |
| DS Bot profile 安装位 | 0.6.8+sumiline.1 | 大肥鱼的本地修补版 |

## 0.6.9 ~ 0.6.11 改了什么（原本都未提交）

- **0.6.9**：全池耗尽时补两个结构化信号 `status: 503`、`providerRetryAfterMs`；`code` 仍为 `QUOTA`。
- **0.6.10**：
  - 一个成员都没试就被取消（abort）时，回 `ABORTED` + `kind: 'aborted'`，不再误报 `QUOTA 503` 让上层反复重试。
  - 删掉收尾文案里那句不实的「其余没有匹配 model 的成员」。
- **0.6.11**：修 DSH 0.3 下「还有活线却报没有可用成员」。根因：DSH 会把池宣告的 `defaultEffort` 填进请求，
  旧逻辑把并集里的 `off` 当池默认，但只有豆包类成员支持 `off`，它一冷却就把请求筛空。
  修法：`off` 与默认档必须全员（所有声明了档位的启用成员）支持才宣告，否则不宣告默认，各成员走自己默认。

## 本机安装版（0.6.8+sumiline.1）相对上游 0.6.8 的本地修补

1. `client.js`：新增 `FrameSection`，把设置页的号池区块从「React 直接 fetch 4111」改成
   `<iframe src="http://127.0.0.1:4111/">`。原因：DS Bot 主页面 CSP 只放行 `frame-src http://127.0.0.1:*`，
   不放行 `connect-src` 到 4111。**上游 0.6.11 的 `client.js` 没有这个 iframe 修补** —— 直接升级会让设置页里的号池面板被 CSP 拦掉。
2. `index.js`：仅删掉文件头 UTF-8 BOM，逻辑与上游 0.6.8 一致。
3. `package.json`：版本号 `0.6.8+sumiline.1`。

## 本次已做（2026-12-24）

- 仓库从 `H:\Apps\Deepseek\Work\dsh-plugins\llm-key-pool` 完整复制到本目录（含 `.git`、`.gitattributes`、`.gitignore`）。
- 在新目录里把 0.6.9~0.6.11 的改动做了一次**本地提交**：`473941c release: key pool 0.6.11 (0.6.9 + 0.6.10 + 0.6.11)`；随后 `8a60937` 提交了 `AGENTS.md` 与 `docs/status.md`。**未 push、未打 tag、未发版。**
- 原开发位 `H:\Apps\Deepseek\Work\dsh-plugins\llm-key-pool` 保留原样（仍是未提交工作区），没有改名或加远端。

## 待用户决定

- 是否把 0.6.11（含 iframe 修补）装进 DS Bot —— 需要重启宿主，需要授权。
- 是否打 `v0.6.11` tag / push 到 GitHub / 发版。
- 4111 端口冲突（新版 DS Bot 与旧版 DeepSeek Harness 同开）怎么处理。

