# 让号池出现在 DS Bot「扩展 → 插件 → 社区插件」里

## 这块列表从哪来

DS Bot 桌面版（0.5.0-alpha.3）设置 → 扩展 → 插件 的「社区插件」不是读本机插件目录，而是读
**DS Bot 官方收录仓库**的一份索引：

- 地址：`https://raw.githubusercontent.com/Fei-Craft/ds-bot-plugins/main/registry.json`（写死在 DS Bot 里，可用环境变量 `DS_BOT_PLUGIN_REGISTRY` 覆盖）
- 仓库：https://github.com/Fei-Craft/ds-bot-plugins ，索引由 `manifests/*.json` 经 `npm run build` 生成
- 原来收录 12 个插件，没有 `dsh-llm-key-pool`，所以号池只出现在「已安装」里，不出现在「社区插件」里

DS Bot 读到的每条 dsh 插件，安装规格必须是**固定版本**：npm 包（`包名@版本`）或固定到 40 位 commit 的 Git 地址
（`github:owner/repo#<40位sha>` / `git+https://…#<40位sha>`）。号池没有发到 npm（`npm view dsh-llm-key-pool` 404），
所以用 GitHub 固定 commit 的写法。这是官方收录仓库这一份；号池自己的发版站（mymota.pro/dsh）照旧，不受影响。

## 已提 PR（2026-12-30，用户选了「只走官方 PR」）

- Fork：https://github.com/Alexfoohao/ds-bot-plugins （fork 的 main 与上游 main `1c03459` 一致）
- 分支：`add-dsh-llm-key-pool`，提交 `31a101fff765e5688828e412ed1c8429b4cda52e`（Add dsh-llm-key-pool manifest）
- PR：**https://github.com/Fei-Craft/ds-bot-plugins/pull/23** （Add dsh-llm-key-pool manifest）
  - 改动 2 个文件、+60 行：新增 `manifests/dsh-llm-key-pool.json`，重新生成 `registry.json`（多 1 条）
  - 状态 open、可合并（mergeable=true）；GitHub Actions 的「Validate Plugin Registry」显示 action_required（首次贡献者的工作流需仓库方批准才会跑），等维护者点批准或合并
- 合并之后：DS Bot 的「社区插件」在下次拉取官方目录时出现「号池（多池 / 自动切换）」，点「安装」即按
  `github:Alexfoohao/dsh-llm-key-pool#8f5485e652ec3962322b5ddaf5adf7bc5940f89e` 拉 0.7.0（和发版站 tgz 同一份代码）
- 以后每发一版：更新 `manifests/dsh-llm-key-pool.json` 的 `version` 与 `install.spec` 的 commit，重新 build 再提 PR（或等维护者同意后由发版岗同步）

## 审核反馈与 0.7.1（2026-12-31）

PR #23 收到 4 条反馈：Fei2411 的 P1（删了另两个插件 featured）是误报；klarkxy 要求中文描述精简到 40–80 字、不写回环地址、补「内置更新检查」并同步 registry.json；
Gemini App 提了两个需要维护者拍板的问题（自带 updater 从 mymota.pro 下载新包、默认监听 4111 端口）；Margo approved。

用户 12-31 决定：**4111 端口直接取消、取消从 mymota.pro 下载新包（后续走官方更新）、其他按反馈改、先不回帖等消息**。据此做了 0.7.1：

- 管理接口改挂宿主 Web 服务同源路由 `/llm-key-pool`，不再开 4111 端口；界面不再嵌 iframe。
- 删除 `updater.js`、更新条、`/api/update*` 与更新相关配置，不再自带下载更新。
- 清单描述（中英）按反馈重写：去掉 4111 地址与「内置更新检查」，中英信息对齐；中文 72 字。
- 根目录 `registry.json` 已同步为 0.7.1 的新描述；`install.spec` 的 40 位提交号要等 0.7.1 本地提交后填。
- PR #23 分支的 `manifests/dsh-llm-key-pool.json` 与 `registry.json` 尚未更新（等用户发话后再推）。

## 本机验证记录（2026-12-30）

- 用官方仓库的 `scripts/build-registry.mjs` 在临时 clone 里加了这份 manifest：`npm run build` 通过（13 个插件）、
  `npm run validate` 通过、`node --test scripts/build-registry.test.mjs` 6/6 通过
- 生成的 `registry.json` 差异只有新增这一条（+30 行）

## 附：自建收录源（这次没做，留着备用）

DS Bot 的「添加插件」页底部「插件收录仓库」可以加自建 HTTPS 索引；本仓库根目录的 `registry.json` 就是只含号池一条的索引
（`schemaVersion: 1`）。要用时把它放到公开 HTTPS 地址（例如 push 到 GitHub 后用 raw 地址），在 DS Bot 里填名称+地址添加来源即可。
本机已装号池的会留在「已安装」，不会重复出现在「社区插件」。

## 清单内容（与 PR 里的 manifests/dsh-llm-key-pool.json 一致）

- id `dsh:dsh-llm-key-pool`，name「Key Pool」，中文名「号池（多池 / 自动切换）」，category `tools`，kind `dsh`，version 0.7.0
- install.packageName `dsh-llm-key-pool`，install.spec `github:Alexfoohao/dsh-llm-key-pool#8f5485e652ec3962322b5ddaf5adf7bc5940f89e`
- homepage https://mymota.pro/dsh/llm-key-pool.html ，repository https://github.com/Alexfoohao/dsh-llm-key-pool
