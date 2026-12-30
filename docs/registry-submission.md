# 让号池出现在 DS Bot「扩展 → 插件 → 社区插件」里

## 这块列表从哪来

DS Bot 桌面版（0.5.0-alpha.3）设置 → 扩展 → 插件 的「社区插件」不是读本机插件目录，而是读
**DS Bot 官方收录仓库**的一份索引：

- 地址：`https://raw.githubusercontent.com/Fei-Craft/ds-bot-plugins/main/registry.json`（写死在 DS Bot 里，可用环境变量 `DS_BOT_PLUGIN_REGISTRY` 覆盖）
- 仓库：https://github.com/Fei-Craft/ds-bot-plugins ，索引由 `manifests/*.json` 经 `npm run build` 生成
- 当前收录 12 个插件，没有 `dsh-llm-key-pool`，所以号池只出现在「已安装」里，不出现在「社区插件」里

DS Bot 读到的每条 dsh 插件，安装规格必须是**固定版本**：npm 包（`包名@版本`）或固定到 40 位 commit 的 Git 地址
（`github:owner/repo#<40位sha>` / `git+https://…#<40位sha>`）。号池没有发到 npm（`npm view dsh-llm-key-pool` 404），
所以用 GitHub 固定 commit 的写法。

## 两条路

### A. 提交到官方收录仓库（进所有人的「社区插件」）

1. Fork `Fei-Craft/ds-bot-plugins`
2. 新增 `manifests/dsh-llm-key-pool.json`，内容见本仓库 `registry.json` 里 `plugins[0]`（同一份清单）
3. 在 fork 里 `npm run build`（重新生成 registry.json）并 `npm run validate`（本机已跑通：13 条清单通过、脚本自带 6 项测试通过）
4. 提 PR 给 `Fei-Craft/ds-bot-plugins`，等对方合并
5. 合并后 DS Bot 的「社区插件」在下次拉取目录时出现「号池（多池 / 自动切换）」，点「安装」即可

注意：DS Bot 的安装流程会按索引里的 `install.spec` 从 GitHub 拉这个 commit（`8f5485e` = 0.7.0），
和发布页的 tgz 是同一份代码；以后每发一版要同步更新 manifest 的 `version` 与 `spec` 的 commit。

### B. 自建收录源（不用等官方，马上能显示）

DS Bot 的「添加插件」页底部有「插件收录仓库」：填一个名称 + 一个 HTTPS 的 `registry.json` 地址，点「添加来源」，
这个源里的插件就会出现在「社区插件」列表（并带来源名）。

本仓库根目录的 `registry.json` 就是给这个用的（`schemaVersion: 1`，只含号池一条，指向 0.7.0 的 commit）。
放到公开可访问的 HTTPS 地址即可，例如：

- `https://raw.githubusercontent.com/Alexfoohao/dsh-llm-key-pool/main/registry.json`（需把该文件 push 到 GitHub 仓库）
- 或放到 `https://mymota.pro/dsh/registry.json`（需发版岗上传到下载站）

然后在 DS Bot：设置 → 扩展 → 插件 → 「添加插件」→ 拉到底「插件收录仓库」→ 名称填「号池」、地址填上面的 URL → 「添加来源」。
如果本机已经装了号池，它会留在「已安装」里，不会重复出现在「社区插件」；没装过号池的机器/配置才会在「社区插件」看到「安装」按钮。

## 本机验证记录（2026-12-30）

- 用官方仓库的 `scripts/build-registry.mjs` 在临时 clone 里加了这份 manifest：`npm run build` 通过（13 个插件）、
  `npm run validate` 通过、`node --test scripts/build-registry.test.mjs` 6/6 通过
- 生成的 `registry.json` 差异只有新增这一条
- 临时 clone 已删除，未向任何外部仓库提交
