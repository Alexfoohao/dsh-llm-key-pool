// DSH Web 客户端部分：把「号池」管理区插到「设置 → 模型」页的服务商列表下方。
//
// 为什么走这个插槽：DSH 的模型设置页给外部插件留了 settings.models.footer
// （列表插槽，渲染在服务商行与「添加模型提供商」之后），这是官方支持的入口，
// 不需要改 DSH 源码，也不需要构建步骤（React 从页面模块表里 require）。
//
// 外观一律走宿主的语义 token（--dsw-alias-*），后面挂 ds-bot 自己的 --bt-*
// 做第二层兜底，最后才是硬编码值。这样在 DS Bot 自绘设置页、DSH 原生设置页、
// 以及一个 token 都没有的极简壳里都不会出现「白字白底」。
//
// 数据从本机管理接口 http://127.0.0.1:4111 读写（那个服务由 index.js 起），
// 两边是同一套操作，所以页面上做的事和独立面板完全等价。
window.__ModuleLoader__.load({
  id: 'dsh-llm-key-pool',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const API = 'http://127.0.0.1:4111'

    // 整套样式只写一次。写法照抄 ds-bot：第一层 DSH token，第二层 --bt-*，
    // 第三层才是字面量。局部变量收在 .klp 上，后面的规则一律引用局部变量。
    const CSS = `
.klp{
  --klp-ink:var(--dsw-alias-label-primary,var(--bt-ink,#141414));
  --klp-ink2:var(--dsw-alias-label-secondary,var(--bt-ink-2,rgba(120,120,120,.92)));
  --klp-ink3:var(--dsw-alias-label-tertiary,var(--bt-ink-3,rgba(120,120,120,.7)));
  --klp-on:var(--dsw-alias-label-on-color,var(--bt-main,#fff));
  --klp-line:var(--dsw-alias-border-l2,var(--bt-line-2,rgba(128,128,128,.24)));
  --klp-line-weak:var(--dsw-alias-border-l1,var(--bt-line-weak,rgba(128,128,128,.12)));
  --klp-card:var(--dsw-alias-settings-card-fill,var(--bt-card,rgba(127,127,127,.05)));
  --klp-stroke:var(--dsw-alias-settings-card-stroke,var(--bt-glass-rim,rgba(128,128,128,.18)));
  --klp-hover:var(--dsw-alias-interactive-bg-hover,var(--bt-hover,rgba(127,127,127,.12)));
  --klp-active:var(--dsw-alias-interactive-bg-active,var(--bt-active,rgba(127,127,127,.18)));
  --klp-accent:var(--dsw-alias-state-business-primary,var(--bt-accent,#4d6bfe));
  --klp-ok:var(--dsw-alias-state-success-primary,var(--bt-green,#22c55e));
  --klp-warn:var(--dsw-alias-state-warn-primary,var(--bt-warn,#f59e0b));
  --klp-bad:var(--dsw-alias-state-error-primary,var(--bt-danger,#ec1313));
  /* 这三组是「状态文字」专用的色，按当前底色深浅自动调亮/调暗保证看得清。
     原色当文字用时，浅色模式下绿只有 2.28:1、橙 2.15:1，等于看不清。 */
  --klp-ok-text:var(--klp-ok);
  --klp-warn-text:var(--klp-warn);
  --klp-bad-text:var(--klp-bad);
  --klp-tag:var(--bt-tag-bg,rgba(127,127,127,.10));
  --klp-tag-ink:var(--bt-tag-ink,var(--klp-ink2));
  /* 实心按钮自己算：底色取主题强调色，文字取该底色上的高对比色。
     以前底色借用"墨色"token，深色模式下那是浅色，配白字就成了白底白字。 */
  --klp-solid-fill:var(--klp-accent);
  --klp-solid-fill-hover:color-mix(in srgb,var(--klp-accent) 84%,var(--klp-ink));
  --klp-solid-ink:#fff;
  --klp-bad-ink:#fff;
  --klp-font:var(--bt-font,var(--dsw-font-family,-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif));
  --klp-mono:var(--bt-mono,var(--dsh-font-family-code-default,ui-monospace,Menlo,Consolas,"PingFang SC",monospace));
  --klp-r1:var(--dsw-radius-xs,4px);
  --klp-r2:var(--dsw-radius-sm,8px);
  --klp-r3:var(--dsw-radius-md,12px);
  --klp-r4:var(--dsw-radius-xl,16px);
  --klp-shadow:var(--bt-card-shadow,var(--dsw-elevation-panel,0 1px 2px rgba(0,0,0,.04)));
  display:flex;flex-direction:column;gap:12px;
  font-family:var(--klp-font);font-size:13px;line-height:20px;color:var(--klp-ink);
  -webkit-font-smoothing:antialiased
}
.klp *,.klp *::before,.klp *::after{box-sizing:border-box}
.klp-head{display:flex;flex-direction:column;gap:4px;min-width:0}
.klp-title{margin:0;font-size:18px;line-height:26px;font-weight:600;letter-spacing:-.01em;color:var(--klp-ink)}
.klp-sub{margin:0;font-size:13px;line-height:20px;color:var(--klp-ink3)}
.klp-band{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
.klp-grow{flex:1;min-width:0}
.klp-chip{display:inline-flex;align-items:center;gap:5px;height:24px;padding:0 9px;border-radius:999px;background:var(--klp-tag);color:var(--klp-tag-ink);font-size:12px;line-height:18px;white-space:nowrap;max-width:100%}
.klp-chip.klp-code{font-family:var(--klp-mono);font-size:11.5px;letter-spacing:0}
.klp-chip.klp-ok{color:var(--klp-ok-text)}
.klp-chip.klp-warn{color:var(--klp-warn-text)}
.klp-chip.klp-bad{color:var(--klp-bad-text)}
.klp-dot{flex:none;width:6px;height:6px;border-radius:50%;background:currentColor}
.klp-btn{flex:none;display:inline-flex;align-items:center;justify-content:center;height:26px;padding:0 10px;border:1px solid var(--klp-line);border-radius:999px;background:transparent;color:var(--klp-ink2);font-family:inherit;font-size:12px;line-height:1;white-space:nowrap;cursor:pointer;transition:background-color .12s ease,color .12s ease,border-color .12s ease,opacity .12s ease}
.klp-btn:hover:not(:disabled){background:var(--klp-hover);color:var(--klp-ink)}
.klp-btn:active:not(:disabled){background:var(--klp-active)}
.klp-btn:focus-visible{outline:2px solid var(--klp-accent);outline-offset:1px}
.klp-btn:disabled{opacity:.4;cursor:not-allowed}
.klp-btn.klp-icon{width:26px;padding:0}
.klp-btn.klp-solid{background:var(--klp-solid-fill);color:var(--klp-solid-ink);border-color:transparent;font-weight:500}
.klp-btn.klp-solid:hover:not(:disabled){background:var(--klp-solid-fill-hover);color:var(--klp-solid-ink)}
.klp-btn.klp-danger:hover:not(:disabled){color:var(--klp-bad);border-color:var(--klp-bad);background:transparent}
.klp-btn.klp-solid.klp-danger{background:var(--klp-bad);color:var(--klp-bad-ink);border-color:transparent}
.klp-btn.klp-solid.klp-danger:hover:not(:disabled){background:var(--klp-bad);color:var(--klp-bad-ink);opacity:.88}
.klp-note{margin:0;font-size:12.5px;line-height:18px;color:var(--klp-ink3)}
.klp-err{margin:0;font-size:12.5px;line-height:18px;color:var(--klp-bad-text)}
.klp-card{border:.5px solid var(--klp-stroke);border-radius:var(--klp-r4);background:var(--klp-card);box-shadow:var(--klp-shadow);overflow:hidden}
/* 卡片头分两块，别混在一个 flex-wrap 里：
   上面一行只放身份（名称、状态、路由、模型、思考档），下面一行左状态右操作。
   以前全塞在一层，换行后摘要独占一行贴左、按钮组独占一行贴右，
   中间留下一大片对角空白，看着像布局塌了。 */
.klp-card-head{display:flex;flex-direction:column;gap:8px;padding:12px 14px;min-width:0}
.klp-card-head.klp-has-body{border-bottom:.5px solid var(--klp-line-weak)}
.klp-card-id{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
/* 状态与操作同一行的两端：左边这个池现在什么状况，右边能对它做什么。 */
.klp-card-bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
.klp-card-sum{flex:1 1 auto;font-size:12px;line-height:18px;color:var(--klp-ink3);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}
.klp-head-acts{display:flex;align-items:center;gap:6px;flex-wrap:nowrap;flex:none;margin-left:auto}
/* 「⋯」展开后的次要动作：占一行自己排，不开浮层 —— 卡片是 overflow:hidden，
   浮层会被裁掉半截，展开成实体行反而更稳。 */
.klp-head-more{flex:1 0 100%;display:flex;align-items:center;gap:6px;flex-wrap:wrap;justify-content:flex-end;padding-top:6px;margin-top:2px;border-top:.5px solid var(--klp-line-weak)}
/* 池级汇总带：一行看完"这个池今天烧了多少、命中多少、稳不稳"。收起状态也显示。 */
.klp-summary{display:flex;align-items:center;gap:14px;flex-wrap:wrap;padding:9px 14px;font-size:12.5px;line-height:18px;color:var(--klp-ink3);min-width:0}
.klp-card-head:not(.klp-has-body)+.klp-summary{border-top:.5px solid var(--klp-line-weak)}
.klp-sum-item{display:inline-flex;align-items:baseline;gap:5px;white-space:nowrap}
.klp-sum-key{color:var(--klp-ink-cap);font-size:11.5px}
.klp-sum-val{color:var(--klp-ink);font-variant-numeric:tabular-nums}
.klp-sum-val.klp-dim{color:var(--klp-ink3)}
.klp-spark{display:block;flex:none}
.klp-spark rect{fill:var(--klp-accent);opacity:.55}
.klp-spark rect.klp-hot{opacity:1}
.klp-causes{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap}
.klp-cause{display:inline-flex;align-items:baseline;gap:3px;font-size:11.5px;color:var(--klp-ink3)}
.klp-cause b{font-weight:500;color:var(--klp-ink2);font-variant-numeric:tabular-nums}
.klp-cause-sep{color:var(--klp-ink-cap);font-size:11.5px;margin:0 2px}
.klp-name{flex:none;height:26px;min-width:110px;max-width:240px;padding:0 8px;border:1px solid transparent;border-radius:var(--klp-r2);background:transparent;color:var(--klp-ink);font-family:inherit;font-size:14px;font-weight:600;outline:none;transition:background-color .12s ease,border-color .12s ease}
.klp-name:hover{border-color:var(--klp-line)}
.klp-name:focus{border-color:var(--klp-accent);box-shadow:0 0 0 2px color-mix(in srgb,var(--klp-accent) 22%,transparent)}
.klp-scroll{overflow-x:auto;-webkit-overflow-scrolling:touch}
.klp-table{width:100%;min-width:600px;border-collapse:collapse;font-size:12.5px;table-layout:fixed}
/* 列宽用 class 而不是行内 style：窄屏媒体查询才能覆盖它。 */
.klp-col-rank{width:26px}
.klp-col-who{width:34%}
.klp-col-ops{width:186px}
.klp-th{text-align:left;font-weight:500;color:var(--klp-ink3);font-size:11.5px;letter-spacing:.02em;padding:7px 10px;border-bottom:.5px solid var(--klp-line-weak);white-space:nowrap}
.klp-th-ops{text-align:right}
.klp-td{padding:8px 10px;border-bottom:.5px solid var(--klp-line-weak);vertical-align:top}
.klp-rank{padding-top:11px}
.klp-ops{display:flex;flex-direction:column;align-items:flex-end;gap:6px}
.klp-table tbody tr:last-child .klp-td{border-bottom:0}
.klp-table tbody tr:hover{background:var(--klp-hover)}
/* 拖动排序：整行 / 整张卡按住就能拖。落点在目标上半区=插到它前面，下半区=插到它后面。 */
.klp-table tbody tr{cursor:grab}
.klp-table tbody tr.klp-dragging{opacity:.4}
.klp-table tbody tr.klp-drop-before .klp-td{box-shadow:inset 0 2px 0 var(--klp-accent)}
.klp-table tbody tr.klp-drop-after .klp-td{box-shadow:inset 0 -2px 0 var(--klp-accent)}
/* 整行可用键盘聚焦（Alt+↑/↓ 换位），聚焦时给一圈可见的框，否则看不见自己在哪。 */
.klp-table tbody tr:focus-visible{outline:2px solid var(--klp-accent);outline-offset:-2px}
.klp-card{cursor:grab}
.klp-card:focus-visible{outline:2px solid var(--klp-accent);outline-offset:2px}
.klp-card.klp-dragging{opacity:.5}
.klp-card.klp-drop-before{box-shadow:inset 0 3px 0 var(--klp-accent)}
.klp-card.klp-drop-after{box-shadow:inset 0 -3px 0 var(--klp-accent)}
/* 成员卡片：左右自动铺满、窄屏自动单列。每张卡自上而下是「谁 → 状态 → 操作」。 */
.klp-members{display:grid;grid-template-columns:repeat(auto-fill,minmax(330px,1fr));gap:10px;padding:2px 0}
.klp-member{display:flex;flex-direction:column;gap:6px;padding:10px 12px;border:.5px solid var(--klp-line-weak);border-radius:var(--klp-r2);background:var(--klp-card);cursor:grab;min-width:0}
.klp-member:hover{background:var(--klp-hover)}
.klp-member.klp-dragging{opacity:.4}
.klp-member.klp-drop-before{box-shadow:inset 3px 0 0 var(--klp-accent)}
.klp-member.klp-drop-after{box-shadow:inset -3px 0 0 var(--klp-accent)}
.klp-member:focus-visible{outline:2px solid var(--klp-accent);outline-offset:-2px}
.klp-member-head{display:flex;align-items:center;gap:8px;min-width:0}
/* 优先级徽章：既是显示也是入口（下拉）。数字全卡片只出现这一次。 */
.klp-priority{flex:none;width:26px;height:26px;border-radius:999px;border:none;padding:0;text-align:center;text-align-last:center;font:600 12px/1 var(--klp-mono);font-variant-numeric:tabular-nums;cursor:pointer;outline:none;appearance:none;-webkit-appearance:none}
.klp-priority.pr-1{background:var(--klp-accent);color:#fff}
.klp-priority.pr-2{background:var(--klp-accent);color:#fff;opacity:.55}
.klp-priority.pr-n{background:var(--klp-chip);color:var(--klp-ink3)}
.klp-priority:focus-visible{outline:2px solid var(--klp-accent);outline-offset:2px}
.klp-member-name{flex:1;min-width:0;font-size:13px;line-height:19px}
.klp-member-ops{display:none}
/* 会员编辑条单独一行：它不在已隐藏的操作区里，展开时才出现。 */
.klp-member-until{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.klp-member-until:empty{display:none}
.klp-member-menu{position:fixed;z-index:50;min-width:190px;padding:6px;border:1px solid var(--klp-line);border-radius:10px;background:var(--klp-card);box-shadow:0 10px 28px color-mix(in srgb,var(--klp-ink) 22%,transparent)}
.klp-member-menu-title{padding:6px 8px;color:var(--klp-ink3);font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.klp-member-menu .klp-acts{display:flex;flex-wrap:wrap;gap:5px;padding:4px 2px 2px}
.klp-member-menu .klp-row{display:flex;align-items:center;gap:6px;padding:4px 2px}
.klp-member-menu .klp-input,.klp-member-menu select{max-width:150px}
.klp-mono{font-family:var(--klp-mono);font-size:11.5px;line-height:16px;color:var(--klp-ink3);word-break:break-word}
.klp-cell{font-size:13px;line-height:19px;color:var(--klp-ink);word-break:break-word;overflow-wrap:anywhere}
/* 长内容截断成两行，鼠标悬停看全文；不靠拉宽表格换可读性。 */
.klp-clip{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;word-break:break-word;overflow-wrap:anywhere}
.klp-clip-1{-webkit-line-clamp:1}
.klp-status{font-size:12.5px;line-height:18px}
.klp-tone-ok{color:var(--klp-ok-text)}
.klp-tone-warn{color:var(--klp-warn-text)}
.klp-tone-bad{color:var(--klp-bad-text)}
.klp-tone-dim{color:var(--klp-ink3)}
.klp-tone-accent{color:var(--klp-accent)}
.klp-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
.klp-foot{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:10px 14px;border-top:.5px solid var(--klp-line-weak);min-width:0}
.klp-select{flex:none;height:26px;padding:0 6px;border:1px solid var(--klp-line);border-radius:var(--klp-r2);background:var(--klp-card);color:var(--klp-ink);font-family:inherit;font-size:12px;max-width:180px;outline:none;cursor:pointer}
.klp-select:focus-visible{border-color:var(--klp-accent)}
.klp-input{flex:none;height:26px;padding:0 8px;border:1px solid var(--klp-line);border-radius:var(--klp-r2);background:var(--klp-card);color:var(--klp-ink);font-family:var(--klp-mono);font-size:12px;outline:none;min-width:0}
.klp-input:focus-visible{border-color:var(--klp-accent)}
.klp-shell{display:flex;flex-direction:column;gap:12px;padding-left:12px;border-left:2px solid var(--klp-line-weak);min-width:0}
.klp-shell-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.klp-shell-title{font-size:13px;line-height:19px;font-weight:600;color:var(--klp-ink)}
.klp-empty{padding:28px 14px;text-align:center;color:var(--klp-ink3);font-size:13px;line-height:20px}
.klp-acts{display:flex;align-items:center;gap:4px;justify-content:flex-end;flex-wrap:nowrap}
/* 会员到期：一个原生日期框，宽度只够放 yyyy-mm-dd。空着 = 没登记，界面就不显示倒计时。 */
.klp-until{flex:none;height:26px;padding:0 4px;border:1px solid var(--klp-line);border-radius:var(--klp-r2);background:var(--klp-card);color:var(--klp-ink);font-family:var(--klp-mono);font-size:11.5px;outline:none;min-width:0;width:118px}
.klp-until:focus-visible{border-color:var(--klp-accent)}
.klp-until.klp-until-soon{border-color:var(--klp-warn-text);color:var(--klp-warn-text)}
.klp-until.klp-until-over{border-color:var(--klp-bad-text);color:var(--klp-bad-text)}
.klp-until-wrap{display:flex;align-items:center;gap:4px;flex:none;min-width:0}
.klp-until-tag{flex:none;font-size:11.5px;line-height:16px;white-space:nowrap}
/* 收起态就是一颗文字按钮，和「检测/停用」同一行，不额外占高度。 */
.klp-until-btn{flex:none;height:26px;padding:0 6px;border:1px solid var(--klp-line);border-radius:var(--klp-r2);background:transparent;color:var(--klp-ink3);font-family:inherit;font-size:11.5px;line-height:1;cursor:pointer;white-space:nowrap;outline:none}
.klp-until-btn:hover{background:var(--klp-hover);color:var(--klp-ink)}
.klp-until-btn:focus-visible{border-color:var(--klp-accent)}
.klp-until-x{flex:none;width:22px;height:22px;padding:0;border:none;border-radius:var(--klp-r2);background:transparent;color:var(--klp-ink3);font-size:13px;line-height:1;cursor:pointer}
.klp-until-x:hover{background:var(--klp-hover);color:var(--klp-ink)}
/* 周期下拉与「存」，和日期框同一行，高度对齐。 */
.klp-until-sel{flex:none;height:26px;padding:0 4px;border:1px solid var(--klp-line);border-radius:var(--klp-r2);background:var(--klp-input,transparent);color:var(--klp-ink);font-family:inherit;font-size:11.5px;line-height:1;cursor:pointer;outline:none}
.klp-until-sel:focus-visible{border-color:var(--klp-accent)}
.klp-until-ok{flex:none;height:26px;padding:0 8px;border:1px solid var(--klp-accent);border-radius:var(--klp-r2);background:var(--klp-accent);color:#fff;font-family:inherit;font-size:11.5px;line-height:1;cursor:pointer;white-space:nowrap}
.klp-until-ok:disabled{opacity:.45;cursor:default}
.klp-scrim{position:fixed;inset:0;z-index:80;display:flex;align-items:center;justify-content:center;padding:20px;background:rgba(0,0,0,.35)}
.klp-modal{width:min(420px,100%);max-height:calc(100vh - 40px);overflow:auto;display:flex;flex-direction:column;gap:12px;padding:16px;border:.5px solid var(--klp-stroke);border-radius:var(--klp-r4);background:var(--dsw-alias-bg-layer-1,var(--bt-card,#fff));box-shadow:var(--klp-shadow);font-family:var(--klp-font);color:var(--klp-ink)}
.klp-modal-title{margin:0;font-size:15px;line-height:22px;font-weight:600;color:var(--klp-ink)}
.klp-modal-body{margin:0;font-size:13px;line-height:20px;color:var(--klp-ink2)}
.klp-modal-actions{display:flex;align-items:center;justify-content:flex-end;gap:8px;flex-wrap:wrap}
/* 更新条：一行说清"现在跑的是哪版 / 有没有新版 / 要不要重启"。
   配色全部沿用上面那套主题变量，不另立颜色。 */
.klp-up{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:9px 14px;border:.5px solid var(--klp-stroke);border-radius:var(--klp-r3);background:var(--klp-card);box-shadow:var(--klp-shadow);min-width:0}
.klp-up-ink{font-size:12.5px;line-height:18px;color:var(--klp-ink2);min-width:0;overflow-wrap:anywhere}
.klp-up-ink b{font-weight:600;color:var(--klp-ink)}
.klp-up-ver{font-family:var(--klp-mono);font-size:11.5px;letter-spacing:0}
.klp-up-acts{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-left:auto}
/* 设置页里给的宽度常常只有 600～700：这时不能让横向滚动把操作列推到看不见。
   做法是让操作列那几个按钮自己在原地变窄（少一点内边距、字号小半档），
   一排五颗仍然放得下，不改结构、也不折成好几行。 */
@media (max-width:780px){
  .klp-table{min-width:0}
  .klp-col-who{width:30%}
  .klp-col-ops{width:172px}
  .klp-ops .klp-btn{padding:0 7px;font-size:11.5px}
  .klp-ops .klp-btn.klp-icon{width:24px;padding:0}
  .klp-acts{gap:3px}
}
@media (max-width:560px){
  .klp-title{font-size:16px;line-height:24px}
  .klp-card-head{padding:10px 12px;gap:6px}
  .klp-foot{padding:10px 12px}
  .klp-name{max-width:150px}
  .klp-th,.klp-td{padding:7px 8px}
  /* 再窄就不硬挤：表格保底宽度 + 横向滚动，比把按钮折成三行更好读。 */
  .klp-table{min-width:560px}
  .klp-col-ops{width:186px}
  .klp-ops .klp-btn{padding:0 10px;font-size:12px}
  .klp-ops .klp-btn.klp-icon{width:26px;padding:0}
  .klp-acts{gap:4px}
}
`

    function btn(label, onClick, opts) {
      const o = opts || {}
      const className = ['klp-btn']
      if (o.icon === true) className.push('klp-icon')
      if (o.solid === true) className.push('klp-solid')
      if (o.danger === true) className.push('klp-danger')
      const props = {
        type: 'button',
        className: className.join(' '),
        title: o.title,
        disabled: o.disabled === true,
        onClick: o.disabled === true ? undefined : onClick,
      }
      if (o.expanded !== undefined) props['aria-expanded'] = o.expanded
      return h('button', props, label)
    }

    // 算一个底色上该用黑字还是白字：拿实际要用的两个字色各算一次对比度，取高的。
    // 注意不能用纯黑算——真正会用的是 #141414，和纯黑差一点，边界色上结论会翻。
    function onInk(hex) {
      const lum = value => {
        const m = /^#?([0-9a-f]{6})$/i.exec(value || '')
        if (!m) return null
        const n = parseInt(m[1], 16)
        const ch = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4 }
        return 0.2126 * ch((n >> 16) & 255) + 0.7152 * ch((n >> 8) & 255) + 0.0722 * ch(n & 255)
      }
      const bg = lum(hex)
      if (bg === null) return '#ffffff'
      const ratio = ink => {
        const l = lum(ink)
        return (Math.max(bg, l) + 0.05) / (Math.min(bg, l) + 0.05)
      }
      return ratio('#ffffff') >= ratio('#141414') ? '#ffffff' : '#141414'
    }

    // 把颜色往目标色混一点，用来调亮/调暗状态色。
    function shift(hex, toward, weight) {
      const parse = value => {
        const m = /^#?([0-9a-f]{6})$/i.exec(value || '')
        return m === null ? null : [parseInt(m[1].slice(0, 2), 16), parseInt(m[1].slice(2, 4), 16), parseInt(m[1].slice(4, 6), 16)]
      }
      const a = parse(hex)
      const b = parse(toward)
      if (a === null || b === null) return hex
      const c = a.map((v, i) => Math.round(v * weight + b[i] * (1 - weight)))
      return `#${c.map(v => v.toString(16).padStart(2, '0')).join('')}`
    }

    // 让一个状态色在当前底色上够看得清：不够就一格一格往对比色靠，最多挪 60%。
    // 绿和白卡只有 2.28:1、橙 2.15:1，直接用等于看不清；深色下原色本来就够，不动。
    function readable(hex, dark) {
      const parse = value => {
        const m = /^#?([0-9a-f]{6})$/i.exec(value || '')
        return m === null ? null : parseInt(m[1], 16)
      }
      const bgN = parse(dark ? '#0b0b0b' : '#ffffff')
      const hexN = parse(hex)
      if (bgN === null || hexN === null) return hex
      const lumOf = n => {
        const ch = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4 }
        return 0.2126 * ch((n >> 16) & 255) + 0.7152 * ch((n >> 8) & 255) + 0.0722 * ch(n & 255)
      }
      const against = (a, b) => {
        const la = lumOf(a)
        const lb = lumOf(b)
        return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
      }
      const toward = dark ? '#f2f2f2' : '#0d0d0d'
      let best = hex
      let bestRatio = against(hexN, bgN)
      for (const weight of [0.9, 0.8, 0.7, 0.6, 0.5, 0.4]) {
        const candidate = shift(hex, toward, weight)
        const n = parse(candidate)
        if (n === null) break
        const ratio = against(n, bgN)
        if (ratio > bestRatio) { best = candidate; bestRatio = ratio }
        if (ratio >= 4.5) return candidate
      }
      return best
    }

    // 从 /api/state 的 theme 里取当前生效的强调色，给实心按钮和状态文字算一套颜色。
    function solidStyle(theme, schemeTick) {
      const t = theme
      // schemeTick 变一次就重算一次：系统深浅色切换要立刻反映到颜色上。
      void schemeTick
      if (!t || t.known !== true || !t.light || !t.dark) return undefined
      const isDark = t.mode === 'dark' ||
        (t.mode !== 'light' && typeof window !== 'undefined' &&
          window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches)
      const palette = isDark ? t.dark : t.light
      const out = {
        // 状态文字不管主题给不给 accent 都要调，所以先把这一组铺上。
        '--klp-ok-text': readable('#22c55e', isDark),
        '--klp-warn-text': readable('#f59e0b', isDark),
        '--klp-bad-text': readable(isDark ? '#f25a5a' : '#ec1313', isDark),
        '--klp-bad-ink': onInk('#ec1313'),
      }
      const accent = palette && palette.accent
      if (typeof accent === 'string' && /^#[0-9a-f]{6}$/i.test(accent)) {
        // 强调色要同时覆盖 --klp-accent：优先级徽章、聚焦框、拖动落点都吃它。
        // 以前只铺给了实心按钮，于是设置页的徽章是 DS Bot 的固定业务色（多半是蓝），
        // 而独立面板读的是主题 accent（比如这套自建主题的绿）—— 两边颜色对不上。
        out['--klp-accent'] = accent
        out['--klp-solid-fill'] = accent
        out['--klp-solid-fill-hover'] = `color-mix(in srgb, ${accent} 84%, ${isDark ? '#ffffff' : '#000000'})`
        out['--klp-solid-ink'] = onInk(accent)
      }
      return out
    }

    function sel(value, options, onChange, width, label) {
      return h('select', {
        className: 'klp-select',
        value,
        'aria-label': label,
        onChange: event => onChange(event.target.value),
        style: width === undefined ? undefined : { maxWidth: width },
      }, options.map(item => h('option', { key: item.value, value: item.value }, item.label)))
    }

    // 把网络层的英文错误翻成中文；后端自己返回的中文 error 原样保留，不二次包装。
    function friendlyError(error, status) {
      const raw = error && error.message ? error.message : String(error)
      const low = raw.toLowerCase()
      if (low.includes('failed to fetch') || low.includes('networkerror') ||
          low.includes('load failed') || low.includes('network request failed')) {
        return '连不上号池服务（127.0.0.1:4111），插件可能已停用或端口被改'
      }
      if (low.includes('the operation was aborted') || low.includes('aborted')) {
        return '请求超时，号池服务没有及时响应'
      }
      if (typeof status === 'number') {
        const map = {
          400: '提交的内容有问题，服务端没接受',
          403: '这个页面无权访问号池服务',
          404: '号池服务里没有这个接口',
          409: '号池状态和刚才看到的不一致，刷新后再试',
          500: '号池服务内部出错',
          502: '号池服务网关出错',
          503: '号池服务暂时不可用',
        }
        if (map[status]) return `${map[status]}（HTTP ${status}）`
        if (status >= 500) return `号池服务出错（HTTP ${status}）`
        if (status >= 400) return `请求被拒绝（HTTP ${status}）`
      }
      // 含中文的（后端业务错误）直接用；纯英文的兜底加个中文前缀。
      return /[一-龥]/.test(raw) ? raw : `操作失败：${raw}`
    }

    async function request(path, body) {
      let res
      try {
        res = await fetch(`${API}${path}`, body === undefined ? {} : {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })
      } catch (failure) {
        throw new Error(friendlyError(failure))
      }
      const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }))
      if (!data.ok) {
        // 后端给了中文业务错误就保留；只给了 HTTP 状态码才翻译。
        const hasChinese = typeof data.error === 'string' && /[一-龥]/.test(data.error)
        throw new Error(hasChinese ? data.error : friendlyError(new Error(data.error || `HTTP ${res.status}`), res.status))
      }
      return data
    }

    /**
     * 冷却剩余时间：按天 / 小时 / 分三档写，能省的字全省。
     * 7 天整 → 「7 天」；5 小时 23 分 → 「5 小时 23 分」；40 分 → 「40 分」；
     * 不到 1 分才写秒（这时候秒在跳，写秒才有意义）。
     */
    function fmtLeft(seconds) {
      if (seconds === undefined || seconds === null) return ''
      const total = Math.max(0, Math.floor(seconds))
      const days = Math.floor(total / 86400)
      const hours = Math.floor((total % 86400) / 3600)
      const minutes = Math.floor((total % 3600) / 60)
      if (days > 0) return hours > 0 ? `${days} 天 ${hours} 小时` : `${days} 天`
      if (hours > 0) return minutes > 0 ? `${hours} 小时 ${minutes} 分` : `${hours} 小时`
      if (minutes > 0) return `${minutes} 分`
      return `${total} 秒`
    }

    /**
     * 一个成员的用量摘要。正文只留三样：消耗 token、缓存命中率、首字延迟；
     * 入/出明细和吐字速度放进悬停提示 —— 窄屏下状态列只有一百多像素，正文塞满了
     * 会折行压到操作按钮上。全都没有就返回空串，宁可这行空着，也不写一串 0 骗人。
     */
    function usageFigures(member) {
      const usage = member.usage
      if (usage === undefined || usage === null) return null
      const num = value => (typeof value === 'number' && Number.isFinite(value) ? value : 0)
      const input = num(usage.input)
      const cacheRead = num(usage.cacheRead)
      const cacheWrite = num(usage.cacheWrite)
      const output = num(usage.output)
      const promptTokens = input + cacheRead + cacheWrite
      const decodeMs = num(usage.decodeMs)
      const decodeTokens = num(usage.decodeTokens)
      return {
        promptTokens,
        output,
        total: promptTokens + output,
        // 缓存命中率 = 命中缓存的输入 / 全部输入。
        rate: promptTokens > 0 ? cacheRead / promptTokens * 100 : 0,
        firstChunkMs: num(usage.firstChunkMs),
        speed: decodeMs > 0 && decodeTokens > 0 ? decodeTokens / (decodeMs / 1000) : 0,
      }
    }

    /** 四舍五入到一位小数：0.4% 不能被抹成 0%，看着像没命中。 */
    const roundPct = value => (value >= 10 ? Math.round(value) : Math.round(value * 10) / 10)

    /** 正文：消耗多少 token · 缓存命中率 · 首字延迟。 */
    function usageText(member) {
      const figures = usageFigures(member)
      if (figures === null) return ''
      const parts = []
      if (figures.total > 0) parts.push(`消耗 ${fmtTokens(figures.total)}`)
      if (figures.promptTokens > 0) parts.push(`缓存 ${roundPct(figures.rate)}%`)
      if (figures.firstChunkMs > 0) parts.push(`首字 ${(figures.firstChunkMs / 1000).toFixed(1)}s`)
      return parts.join(' · ')
    }

    /** 悬停明细：输入/输出分开写（光看总数分不出是上下文长还是回答长）、吐字速度。 */
    function usageDetail(member) {
      const figures = usageFigures(member)
      if (figures === null) return ''
      const parts = []
      if (figures.total > 0) parts.push(`入 ${fmtTokens(figures.promptTokens)} / 出 ${fmtTokens(figures.output)}`)
      if (figures.speed > 0) parts.push(`${roundPct(figures.speed)} tok/s`)
      return parts.join(' · ')
    }

    /** 1048576 → 1M；8192 → 8K。 */
    function fmtTokens(value) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return ''
      if (value >= 1048576) return `${Math.round(value / 104857.6) / 10}M`.replace('.0M', 'M')
      if (value >= 1024) return `${Math.round(value / 102.4) / 10}K`.replace('.0K', 'K')
      return String(value)
    }

    /**
     * 对外窗口的显示：按人填的习惯用十进制（1000000 → 1M、200000 → 200K），
     * 不用 fmtTokens 的 1024 进制 —— 否则人填 1M 会被显示成「976.6K」，像是填错了。
     * 成员自己报的容量（例如 1048576）在这里也显示成 1M，两边口径一致。
     */
    function fmtWindow(value) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return ''
      if (value >= 1000000) return `${Math.round(value / 100000) / 10}M`.replace('.0M', 'M')
      if (value >= 1000) return `${Math.round(value / 100) / 10}K`.replace('.0K', 'K')
      return String(value)
    }

    /**
     * 把人在「对外上下文窗口」里填的字翻成正整数 token 数：
     *   空 → 0（＝不声明，按成员能力自动推导）
     *   "1000000" / "1,000,000" / "1M" / "1m" / "1000K" / "100万" → 数字
     * 看不懂 → undefined（界面当场提示，不提交）。设计师不用自己数零。
     */
    function parseWindowText(text) {
      const raw = String(text ?? '').trim().replace(/[,，_\s]/g, '').toLowerCase()
      if (raw === '') return 0
      const m = /^(\d+(?:\.\d+)?)(k|m|万|亿)?$/.exec(raw)
      if (m === null) return undefined
      const unit = { '': 1, k: 1000, m: 1000000, '万': 10000, '亿': 100000000 }[m[2] ?? '']
      const value = Math.round(Number(m[1]) * unit)
      if (!Number.isFinite(value) || value <= 0) return undefined
      return value
    }

    /**
     * 卡片头上的「对外窗口 · 图文」小标：把池对外宣告的东西摆到明面上。
     * 以前只写在成员悬停里（成员报多少），现在池自己也可以声明，所以池头要有自己的一行。
     */
    function publicChip(pool) {
      const pub = pool.publicInfo ?? {}
      const window = typeof pub.contextWindow === 'number' && pub.contextWindow > 0
        ? pub.contextWindow
        : (typeof pool.declaredContextWindow === 'number' && pool.declaredContextWindow > 0 ? pool.declaredContextWindow : undefined)
      const inputs = Array.isArray(pub.inputModalities)
        ? pub.inputModalities
        : (Array.isArray(pool.declaredInputs) ? pool.declaredInputs : [])
      const image = inputs.includes('image')
      if (window === undefined && !image) return null
      const label = window === undefined
        ? '对外 支持图片'
        : `对外 ${fmtWindow(window)}${image ? ' · 图文' : ''}`
      const clamped = pub.clamped === true && typeof pub.requested === 'number' && pub.requested !== window
      return h('span', {
        className: 'klp-chip',
        title: `${pub.source === 'declared' ? '这个池人工声明了对外能力（声明优先）' : '没声明，按成员能力推导出来的对外能力'}`
          + `${clamped ? `；声明的是 ${fmtWindow(pub.requested)}，被成员真实窗口夹到了 ${fmtWindow(window)}` : ''}。`
          + '展开卡片，在底部「对外声明」里改。',
      }, label)
    }

    /** 一份统计（成员或池级）折算成界面要的几样数；全空返回 null。 */
    function figures(usage) {
      if (usage === undefined || usage === null) return null
      const num = value => (typeof value === 'number' && Number.isFinite(value) ? value : 0)
      const input = num(usage.input)
      const cacheRead = num(usage.cacheRead)
      const cacheWrite = num(usage.cacheWrite)
      const output = num(usage.output)
      const promptTokens = input + cacheRead + cacheWrite
      const ok = num(usage.ok)
      const fail = num(usage.fail)
      return {
        promptTokens,
        output,
        total: promptTokens + output,
        rate: promptTokens > 0 ? cacheRead / promptTokens * 100 : 0,
        ok,
        fail,
        requests: num(usage.requests),
        successRate: ok + fail > 0 ? ok / (ok + fail) * 100 : 0,
      }
    }

    /**
     * 24 小时直方：一根根细柱，高度按 token 量归一化。
     * 没有数据的钟点保留 1px 底线，"这条线今天什么时候在干活"就看得出来。
     */
    function sparkline(series) {
      if (!Array.isArray(series) || series.length === 0) return null
      const width = 96
      const height = 20
      const barWidth = width / series.length
      const peak = Math.max.apply(null, series.map(point => point.in + point.out).concat([1]))
      const rects = series.map((point, index) => {
        const total = point.in + point.out
        const ratio = total / peak
        const barHeight = total === 0 ? 1 : Math.max(2, Math.round(ratio * height))
        return h('rect', {
          key: `b${index}`,
          x: index * barWidth + 0.5,
          y: height - barHeight,
          width: Math.max(1, barWidth - 1),
          height: barHeight,
          rx: 1,
          className: ratio > 0.6 ? 'klp-hot' : undefined,
        })
      })
      return h('svg', {
        className: 'klp-spark',
        width,
        height,
        viewBox: `0 0 ${width} ${height}`,
        role: 'img',
        'aria-label': '最近 24 小时的 token 用量',
      }, h('title', null, `最近 24 小时：峰值 ${fmtTokens(peak)} token/小时`), rects)
    }

    /**
     * 池级汇总带。收起状态也显示 —— 收起时更需要这一行：不用展开就知道
     * 这个池今天烧了多少、缓存命不命、稳不稳、失败都败在哪。
     */
    function summaryBand(pool) {
      const usage = figures(pool.usage)
      const today = figures(pool.today)
      const causes = pool.causes === undefined ? [] : Object.entries(pool.causes)
      const nodes = []

      if (today !== null && today.total > 0) {
        nodes.push(h('span', { key: 'today', className: 'klp-sum-item' },
          h('span', { className: 'klp-sum-key' }, '今日'),
          h('span', { className: 'klp-sum-val' }, fmtTokens(today.total))))
      }
      if (usage !== null && usage.total > 0) {
        nodes.push(h('span', {
          key: 'total',
          className: 'klp-sum-item',
          title: '从装上这个版本起累计；入与出都算在内',
        },
        h('span', { className: 'klp-sum-key' }, '累计'),
        h('span', { className: 'klp-sum-val klp-dim' }, fmtTokens(usage.total))))
      }
      if (usage !== null && usage.promptTokens > 0) {
        nodes.push(h('span', {
          key: 'cache',
          className: 'klp-sum-item',
          title: '缓存命中率 = 命中缓存的输入 / 全部输入。越高越省钱',
        },
        h('span', { className: 'klp-sum-key' }, '缓存'),
        h('span', { className: 'klp-sum-val' }, `${roundPct(usage.rate)}%`)))
      }
      if (usage !== null && usage.ok + usage.fail > 0) {
        const rate = usage.successRate
        nodes.push(h('span', {
          key: 'ok',
          className: 'klp-sum-item',
          title: `累计 ${usage.ok} 次成功 / ${usage.fail} 次失败`,
        },
        h('span', { className: 'klp-sum-key' }, '成功'),
        h('span', { className: `klp-sum-val${rate >= 90 ? '' : ' klp-tone-bad'}` }, `${roundPct(rate)}%`)))
      }
      if (causes.length > 0) {
        // 只列前两类：额度类和中转类通常占绝大多数，列全反而看不清。
        const items = []
        causes.slice(0, 2).forEach(([kind, count], order) => {
          if (order > 0) items.push(h('span', { key: 'sep', className: 'klp-cause-sep' }, '·'))
          items.push(h('span', { key: `c-${kind}`, className: 'klp-cause' },
            `${REASONS[kind] || kind} `,
            h('b', null, String(count))))
        })
        nodes.push(h('span', { key: 'causes', className: 'klp-cause' },
          h('span', { className: 'klp-sum-key' }, '失败'), items))
      }
      if (nodes.length === 0) return null
      return h('div', { className: 'klp-summary' }, nodes)
    }

    /**
     * 拖动排序的通用零件。原生 HTML5 拖拽，不引第三方库。
     * 每次拖动只记一个全局的"正在拖谁"（dragState），落点按鼠标在目标的上半/下半
     * 决定插到前面还是后面，松手时调一次 move-to 接口 —— 比连点上/下移稳，
     * 中途刷新或者一次跨好几位都不会错位。
     */
    let dragState = null

    function dragSide(event, node, axis) {
      const rect = node.getBoundingClientRect()
      // 成员是横向铺的卡片，落点按左右半边算；池卡片是纵向堆的，按上下半边算。
      if (axis === 'x') return event.clientX < rect.left + rect.width / 2 ? 'before' : 'after'
      return event.clientY < rect.top + rect.height / 2 ? 'before' : 'after'
    }

    /** 「把 keys 里的 from 挪到 to 前/后」→ 目标序号（已按抽走 from 之后的顺序算）。 */
    function indexAfterMove(keys, from, to, side) {
      const rest = keys.filter(key => key !== from)
      const at = rest.indexOf(to)
      if (at < 0) return -1
      return side === 'before' ? at : at + 1
    }

    /**
     * 生成可拖节点的 props。kind 区分「拖成员」和「拖号池」，跨种类不接；
     * skip 是"从这里面起手不算拖我自己"的选择器（池卡里套着成员表）。
     * mark 由调用方给（React state），用来画落点那条线。
     */
    function dragProps(options) {
      const key = String(options.key)
      return {
        draggable: true,
        onDragStart: (event) => {
          if (event.target.closest('input,select,button,a,textarea')) {
            event.preventDefault()
            return
          }
          if (options.skip !== undefined && event.target.closest(options.skip)) {
            event.preventDefault()
            return
          }
          event.stopPropagation()
          dragState = { kind: options.kind, key }
          options.onDragging(true)
          if (event.dataTransfer) {
            event.dataTransfer.effectAllowed = 'move'
            // Firefox 不写一次数据就不会真的开始拖。
            try { event.dataTransfer.setData('text/plain', key) } catch {}
          }
        },
        onDragEnd: () => {
          options.onDragging(false)
          options.onMark(null)
          dragState = null
        },
        onDragOver: (event) => {
          if (dragState === null || dragState.kind !== options.kind || dragState.key === key) return
          event.preventDefault()
          event.stopPropagation()
          if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
          const side = dragSide(event, event.currentTarget, options.axis)
          if (options.mark !== side) options.onMark(side)
        },
        onDragLeave: (event) => {
          if (event.currentTarget.contains(event.relatedTarget)) return
          options.onMark(null)
        },
        onDrop: async (event) => {
          if (dragState === null || dragState.kind !== options.kind || dragState.key === key) return
          event.preventDefault()
          event.stopPropagation()
          const from = dragState.key
          const side = dragSide(event, event.currentTarget, options.axis)
          options.onMark(null)
          dragState = null
          try {
            await options.onDrop(from, key, side)
          } catch (error) {
            options.onError?.(error.message)
          }
        },
      }
    }

    /** 一个成员的容量摘要：上下文 / 最大输出 / 输入类型；读不到就返回空串。 */    function capacityText(member) {
      const capacity = member.capacity
      if (capacity === undefined) return ''
      if (capacity.unknown === true) return '容量：读不到'
      const parts = []
      const context = fmtTokens(capacity.contextWindow)
      const output = fmtTokens(capacity.maxTokens)
      if (context !== '') parts.push(`上下文 ${context}`)
      if (output !== '') parts.push(`输出 ${output}`)
      if (Array.isArray(capacity.input) && capacity.input.length > 0) {
        parts.push(capacity.input.map(item => (item === 'image' ? '图片' : item === 'text' ? '文本' : item)).join('/'))
      }
      return parts.length === 0 ? '容量：未声明' : parts.join(' · ')
    }

    /**
     * 把冷却原因翻成一句人话。上游给的是裸状态码 + JSON 报错体，
     * 直接摆进表格谁都读不懂；认得的翻中文，认不得的原样留原始码。
     */
    const REASONS = {
      quota: '额度用尽',
      ratelimit: '触发限流',
      auth: '鉴权失败',
      network: '连不上',
      timeout: '超时',
      server: '上游报错',
      transient: '临时故障',
      model: '模型不可用',
      unknown: '原因未明',
    }
    /** 一句人话的原因；认不得的退回原始码，再认不得就空串。 */
    function reasonText(member) {
      const kind = typeof member.lastKind === 'string' ? member.lastKind.toLowerCase().replace(/[^a-z]/g, '') : ''
      const code = member.lastCode === undefined || member.lastCode === null ? '' : String(member.lastCode)
      const label = REASONS[kind]
      if (label !== undefined) return label
      if (code !== '' && code !== 'undefined') return code
      return kind
    }

    /**
     * 「检测」这一行要给用户看什么。
     *
     * 检测回答两件事：这个号现在通不通、它的思考强度到底开没开。第二件是最容易被
     * 误解的 —— 以前检测根本不发档位，所以「检测通过」被当成「推理开了」。现在结论里
     * 带 reasoning 三态，必须原样说出来：
     *   observed        → 发了某档，上游也确实回了思考内容（推理真的在跑）
     *   silent          → 档位发出去了，但一点思考内容都没回（收下档位却没按思考跑）
     *   not-applicable  → 这个服务商不声明档位，检测不涉及推理
     */
    function probeLine(member) {
      const probe = member.probe
      if (probe === undefined || probe === null) return null
      if (probe.status === 'running') return { tone: 'dim', text: '检测中…', title: '正在真发一句最小请求' }
      if (probe.status === 'ok') {
        const ms = typeof probe.elapsedMs === 'number' ? `${probe.elapsedMs} ms` : ''
        const effort = typeof probe.effort === 'string' ? probe.effort : ''
        if (probe.reasoning === 'observed') {
          return {
            tone: 'ok',
            text: `检测通过 ${ms} · 推理已开${effort === '' ? '' : `（${effort}）`}`,
            title: `发了思考档位 ${effort}，上游确实回了思考内容（${probe.reasoningChars ?? '?'} 字），推理真的在跑${probe.sample ? `\n回显：${probe.sample}` : ''}`,
          }
        }
        if (probe.reasoning === 'silent') {
          return {
            tone: 'warn',
            text: `检测通过 ${ms} · 推理未生效${effort === '' ? '' : `（${effort}）`}`,
            title: `档位 ${effort} 已经发出去、上游也接下了，但整轮没有回一点思考内容：这个号可能没真按思考模式跑，或者该模型这一档在服务端被降级了。连通性本身是好的（能回字＝额度还在）。`,
          }
        }
        return {
          tone: 'ok',
          text: `检测通过 ${ms} · 不涉及推理`,
          title: '这个服务商没声明思考档位，所以没有档位可发；它照常参与轮转，走自己的默认思考强度。',
        }
      }
      if (probe.status === 'fail') {
        const reason = probe.kind === 'quota' ? '额度用尽'
          : probe.kind === 'auth' ? '密钥无效'
            : probe.kind === 'rate' ? '限流'
              : probe.kind === 'model' ? '模型不可用'
                : (typeof probe.code === 'string' && probe.code !== '' ? probe.code : '检测失败')
        return {
          tone: 'bad',
          text: `检测失败 · ${reason}${typeof probe.effort === 'string' ? `（试的是 ${probe.effort}）` : ''}`,
          title: typeof probe.message === 'string' ? probe.message : '',
        }
      }
      return null
    }

    /**
     * 输入框草稿：只在「后台值真的变了」时才同步回输入框。
     * 10 秒一次自动刷新会把 state 整个换掉，如果照着新值无条件 setDraft，
     * 正在打字的人会被打回上一个字。用 lastValue 记住上次见到的后台值，
     * 同一个值就不再覆盖草稿；人自己改过（dirty）时更不碰。
     */
    function useDraft(value) {
      const [draft, setDraft] = React.useState(value)
      const seen = React.useRef(value)
      const dirty = React.useRef(false)
      React.useEffect(() => {
        if (seen.current === value) return
        seen.current = value
        // 后台值变了（别处改的、或者自己刚提交成功）：这时候才回填。
        if (dirty.current !== true) setDraft(value)
        else dirty.current = false
      }, [value])
      const update = next => { dirty.current = true; setDraft(next) }
      const reset = () => { dirty.current = false; setDraft(seen.current) }
      return [draft, update, reset]
    }

    /** 池名输入框：独立持有草稿，回车/失焦才提交。 */
    function NameInput(props) {
      const [draft, update, reset] = useDraft(props.value)
      return h('input', {
        className: 'klp-name',
        type: 'text',
        value: draft,
        title: '点一下就能改名，回车保存、Esc 放弃',
        onChange: event => update(event.target.value),
        onBlur: () => {
          const next = draft.trim()
          if (next === '' || next === props.value) { reset(); return }
          props.onSave(next)
        },
        onKeyDown: (event) => {
          if (event.key === 'Enter') event.currentTarget.blur()
          if (event.key === 'Escape') { reset(); event.currentTarget.blur() }
        },
      })
    }

    /** 添加成员：服务商 → 模型。 */
    function AddMember(props) {
      const providers = props.candidates || []
      const [provider, setProvider] = React.useState('')
      const [model, setModel] = React.useState('')
      const [manual, setManual] = React.useState('')
      const models = (() => {
        const hit = providers.find(item => item.route === provider)
        return hit === undefined ? [] : hit.models
      })()
      React.useEffect(() => { setModel('') }, [provider])

      const providerOptions = [{ value: '', label: '选服务商…' }]
        .concat(providers.map(item => ({
          value: item.route,
          label: item.name !== undefined && item.name !== item.route ? `${item.name}（${item.route}）` : item.route,
        })))
      const modelOptions = [{ value: '', label: models.length === 0 ? '（手动填模型名）' : '选模型…' }]
        .concat(models.map(item => ({ value: item.id, label: item.id })))

      return h('div', { className: 'klp-row', style: { marginTop: 2 } },
        h('span', { className: 'klp-note' }, '加成员：'),
        sel(provider, providerOptions, setProvider, 170, '选服务商'),
        sel(model, modelOptions, setModel, 170, '选模型'),
        model === '' && models.length === 0
          ? h('input', {
            className: 'klp-input',
            placeholder: '模型名',
            'aria-label': '模型名',
            value: manual,
            onChange: event => setManual(event.target.value),
            style: { width: 150 },
          })
          : null,
        btn('添加', () => props.onAdd({ provider, model: model || manual.trim() }), {
          disabled: provider === '' || (model === '' && manual.trim() === ''),
        }),
      )
    }

    /** 对外模型编号：收起时只显示，展开后可改。 */
    function ModelEditor(props) {
      const [draft, update, reset] = useDraft(props.value)
      return h('span', { className: 'klp-row' },
        h('span', { className: 'klp-note' }, '对外模型：'),
        h('input', {
          className: 'klp-input',
          'aria-label': '对外模型编号',
          title: '池对外只暴露这一个模型编号；改了它，原来指向旧号的会话要重新选一次',
          value: draft,
          onChange: event => update(event.target.value),
          onKeyDown: (event) => {
            if (event.key === 'Enter') props.onSave(draft.trim())
            if (event.key === 'Escape') { reset(); event.currentTarget.blur() }
          },
        }),
        btn('保存', () => props.onSave(draft.trim()), { disabled: draft.trim() === props.value || draft.trim() === '' }),
      )
    }

    /**
     * 对外声明：这个池对外报多大的上下文窗口、收不收图片。
     *
     * 为什么不跟着成员自动走就完了：成员报多少、有没有报，各家不一样；转卖线的元数据
     * 常常写小了或者干脆没写。池的主人知道自己买的是 1M、也知道自己会不会发图，所以
     * 让人能明确声明一次。声明优先（包括优先于配置里的全局 contextWindowCap），但窗口
     * 仍然会被成员真实最小窗口夹住 —— 界面会如实说「被夹到了多少」，不假装能跑。
     */
    function DeclarationEditor(props) {
      const pool = props.pool
      const pub = pool.publicInfo ?? {}
      const shown = typeof pool.declaredContextWindow === 'number' && pool.declaredContextWindow > 0
        ? pool.declaredContextWindow
        : (typeof pub.contextWindow === 'number' && pub.contextWindow > 0 ? pub.contextWindow : undefined)
      const [draft, update, reset] = useDraft(shown === undefined ? '' : String(shown))
      const [imageOn, setImageOn] = React.useState(
        Array.isArray(pool.declaredInputs)
          ? pool.declaredInputs.includes('image')
          : Array.isArray(pub.inputModalities) && pub.inputModalities.includes('image'),
      )
      const [bad, setBad] = React.useState(false)

      const submit = () => {
        const parsed = parseWindowText(draft)
        if (parsed === undefined) { setBad(true); return }
        setBad(false)
        const body = { contextWindow: parsed, inputs: imageOn ? ['text', 'image'] : ['text'] }
        props.onApply(body)
      }

      const effective = typeof pub.contextWindow === 'number' && pub.contextWindow > 0 ? pub.contextWindow : undefined
      const declared = typeof pool.declaredContextWindow === 'number' && pool.declaredContextWindow > 0 ? pool.declaredContextWindow : undefined
      const clamped = pub.clamped === true && declared !== undefined && effective !== undefined && effective < declared

      return h('span', { className: 'klp-row' },
        h('span', { className: 'klp-note' }, '对外声明：'),
        h('input', {
          className: 'klp-input',
          'aria-label': '对外上下文窗口',
          title: '这个池对外宣告的上下文窗口（token）。可以填 1000000、1M 或 100万；留空 = 不声明，按成员自己的容量自动算。声明优先于配置里的全局封顶，但不会超过成员真实的最小窗口',
          placeholder: '如 1M',
          style: { width: 98 },
          value: draft,
          onChange: event => { setBad(false); update(event.target.value) },
          onKeyDown: (event) => {
            if (event.key === 'Enter') submit()
            if (event.key === 'Escape') { reset(); setBad(false); event.currentTarget.blur() }
          },
        }),
        sel(imageOn ? 'on' : 'off', [{ value: 'off', label: '只收文字' }, { value: 'on', label: '也收图片' }], (value) => { setImageOn(value === 'on') }, 120, '对外图片支持'),
        btn('应用声明', submit, {
          title: '把这里的窗口和图文选项写进号池，立刻对模型选择器生效',
        }),
        bad
          ? h('span', { className: 'klp-chip klp-bad' }, '窗口要填正整数，比如 1000000 或 1M')
          : null,
        clamped
          ? h('span', {
            className: 'klp-chip klp-warn',
            title: '你声明的是 ' + String(declared) + '，但池里有成员真实能跑的窗口更小（' + String(effective) + '），所以对外只能报小的那个。可以调小声明，或把那个小窗口的成员换掉',
          }, `实际对外 ${fmtWindow(effective)}（被夹小）`)
          : null,
      )
    }

    function PoolCard(props) {
      const pool = props.pool
      // 默认收起：只留一行概要，点箭头才展开成员表。
      const [open, setOpen] = React.useState(false)
      // 本地点了检测、还没等下一次 state 刷新回来的成员 label，用来即时显示“检测中”。
      const [probing, setProbing] = React.useState({})
      // 同上，给「刷新额度」用：它是真发请求，一次可能好几秒，按钮必须当场变。
      const [refreshing, setRefreshing] = React.useState({})
      // 拖动状态：dragging 是正在拖的那一个（成员 label 或 'card'），
      // rowMark / cardMark 是落点提示（哪个、落它前面还是后面）。
      const [dragging, setDragging] = React.useState(null)
      const [rowMark, setRowMark] = React.useState({ key: null, side: null })
      const [cardMark, setCardMark] = React.useState(null)
      // 卡片头「⋯」展开状态。次要动作收在里面，默认不占版面。
      const [menu, setMenu] = React.useState(false)
      // 会员到期：收起态只有一行字，点开才出「开始日 + 周期」。
      // 为什么不让人直接填到期日：买的时候手上只有"哪天开始、买了多久"这两个事实，
      // 到期日是要人自己心算的东西，算错一天就照着假数字做决定。
      // 为什么点开不是立刻出日期框发请求：日期框有年月日三段，点月份箭头时值还没拼完，
      // 那时发出去就是一个空值/半截值，后端只能报错。所以点开先填，按「保存」才提交。
      const [untilOpen, setUntilOpen] = React.useState({})
      const [untilDraft, setUntilDraft] = React.useState({})
      const [memberMenu, setMemberMenu] = React.useState(null)
      React.useEffect(() => {
        if (memberMenu === null) return undefined
        const close = () => setMemberMenu(null)
        document.addEventListener('mousedown', close)
        document.addEventListener('scroll', close, true)
        return () => { document.removeEventListener('mousedown', close); document.removeEventListener('scroll', close, true) }
      }, [memberMenu])
      const probeOne = (label) => props.run(async () => {
        setProbing(prev => Object.assign({}, prev, { [label]: true }))
        try {
          await request('/api/member/probe', { route: pool.route, label, force: true })
        } finally {
          setProbing(prev => {
            const next = Object.assign({}, prev)
            delete next[label]
            return next
          })
        }
      })
      // 刷新额度：充值之后让插件重新认一次。请求自己会做「先验证再解封」，
      // 这里负责把按钮变成「刷新中」，并把结果原样告诉用户 —— 点了没反应最糟。
      const refreshQuotaOne = (label) => props.run(async () => {
        setRefreshing(prev => Object.assign({}, prev, { [label]: true }))
        try {
          const data = await request('/api/refresh-quota', { route: pool.route, labels: [label] })
          const row = (data?.result?.results ?? []).find(item => item.label === label)
          const target = pool.members.find(item => item.label === label)
          const name = key => (target !== undefined && typeof target.providerName === 'string' && target.providerName !== ''
            ? target.providerName
            : key)
          const shown = name(label)
          if (row === undefined) {
            await props.ask({ kind: 'alert', title: '刷新额度', body: '请求完成了，但没有拿到这个成员的结果。' })
          } else if (row.status === 'ok') {
            await props.ask({
              kind: 'alert',
              title: '额度已恢复',
              body: `${shown} 探通了，额度冷却已解除，它已经回到轮转里。`,
            })
          } else {
            await props.ask({
              kind: 'alert',
              title: '额度还没恢复',
              body: [
                `${shown} 这次没探通，冷却保留（没有盲清）。`,
                '',
                typeof row.message === 'string' && row.message !== '' ? row.message : '',
              ].filter(text => text !== '').join('\n'),
            })
          }
        } finally {
          setRefreshing(prev => {
            const next = Object.assign({}, prev)
            delete next[label]
            return next
          })
        }
      })
      const total = pool.members.length
      const ready = pool.readyCount === undefined ? pool.members.filter(member => member.ready).length : pool.readyCount
      const cooling = pool.coolingCount ?? 0
      const dead = pool.deadCount ?? 0
      // 半开：冷却到期但此前被撞回来过。它们随时能派，只是先让着别人 —— 概要里
      // 单独列出来，否则用户看到"3 成员 · 1 可用"会以为另外两个都在硬冷却。
      const halfOpenCount = pool.members.filter(member => member.halfOpen === true).length
      const save = (name) => props.run(() => request('/api/pool/rename', { route: pool.route, name }))

      const summary = [`${total} 成员`, `${ready} 可用`]
      if (cooling > 0) summary.push(`${cooling} 冷却`)
      if (halfOpenCount > 0) summary.push(`${halfOpenCount} 待观察`)
      if (dead > 0) summary.push(`${dead} 已删除`)
      if (cooling > 0 && pool.nextRecoverySeconds) summary.push(`最近 ${fmtLeft(pool.nextRecoverySeconds)}后恢复`)

      const head = h('div', { className: `klp-card-head${open ? ' klp-has-body' : ''}` },
        // 第一行：这是哪个池。只放身份，不掺操作。
        h('div', { className: 'klp-card-id' },
          btn(open ? '▾' : '▸', () => setOpen(!open), {
            title: open ? '收起' : '展开成员',
            icon: true,
            expanded: open,
          }),
          h(NameInput, { value: pool.displayName, onSave: save }),
          h('span', { className: `klp-chip${pool.registered ? ' klp-ok' : ' klp-warn'}` },
            h('span', { className: 'klp-dot' }),
            pool.registered ? '在模型选择器里' : '未挂上'),
          // 模型号和池名常常一模一样（默认就是拿模型号当名字），两个都摆出来
          // 就是同一个词出现两遍。不一样时才单独标出来。
          pool.model !== pool.displayName
            ? h('span', {
              className: 'klp-chip klp-code',
              title: '池对外只暴露这一个模型编号；前端不用换',
            }, pool.model)
            : null,
          pool.reasoning !== undefined && Array.isArray(pool.reasoning.efforts) && pool.reasoning.efforts.length > 0
            ? h('span', {
              className: 'klp-chip',
              title: '池对外宣告的思考档位（所有可用成员的并集）；会话里选了档位，只派给声明支持该档的成员，没声明档位的成员用默认档参与、不被打回',
            }, `思考 ${pool.reasoning.efforts.map(item => item.id).join('/')}`)
            : null,
          publicChip(pool),
        ),
        // 第二行：左边一行小字说现状，右边一排按钮说能做什么。两端对齐，
        // 不再是「摘要独占一行贴左、按钮独占一行贴右」中间留一片空白。
        h('div', { className: 'klp-card-bar' },
          h('span', {
            className: `klp-card-sum${dead > 0 ? ' klp-tone-bad' : ''}`,
            title: `路由 ${pool.route}`,
          }, summary.join(' · ')),
          h('div', { className: 'klp-head-acts' },
        // 常用三颗常驻，其余收进「⋯」：720px 宽的面板里七颗按钮必然折行，
        // 一折行摘要就被挤走，条上留出一整块空白。
        btn('复制', () => props.run(() => request('/api/pool/create', { from: pool.route })), {
          title: '复制这个号池的全部成员和顺序，得到一个完全独立的新池',
        }),
        // 调度方式：默认按优先级（成员行上的序号就是尝试顺序）。切成轮流分流后，
        // 每个请求换一条线，成员上原来的权重配比重新生效。
        btn(pool.rotation ? '调度：轮流分流' : '调度：按优先级', () => props.run(() => (
          request('/api/pool/rotation', { route: pool.route, rotation: !pool.rotation })
        )), {
          title: pool.rotation
            ? '当前每条线轮流当头、按权重分份额。点一下改成「按优先级」：永远先试 1 号，用不了才往后'
            : '当前永远先试 1 号，冷却或失败才往后。点一下改成「轮流分流」：每个请求换一条线，按权重分份额',
        }),
        btn('⋯', () => setMenu(!menu), {
          icon: true,
          title: '更多：冷却记账、上移下移、清冷却、删除',
          expanded: menu,
        }),
          ),
        ),
        // 收起时不渲染，展开时占一整行排在下面；永远在树里的只有上面三颗。
        menu
          ? h('div', { className: 'klp-head-more' },
        btn(pool.shareCooldown ? '冷却：共享' : '冷却：独立', () => props.run(() => (
          request('/api/pool/share', { route: pool.route, shareCooldown: !pool.shareCooldown })
        )), { title: '独立 = 冷却只记在这个池；共享 = 与同样开了共享的池共用一份账' }),
        btn('上移', () => props.run(() => request('/api/pool/move', { route: pool.route, dir: -1 })), {
          disabled: props.index === 0, title: '整体上移',
        }),
        btn('下移', () => props.run(() => request('/api/pool/move', { route: pool.route, dir: 1 })), {
          disabled: props.index === props.total - 1, title: '整体下移',
        }),
        btn('清冷却', () => props.run(() => request('/api/reset', { route: pool.route })), {
          title: '把这个池里所有成员立刻放回调度',
        }),
        btn('删除', async () => {
          const yes = await props.ask({
            kind: 'confirm',
            title: '删除号池',
            body: `删除号池「${pool.displayName}」？用它当模型的地方会选不到它。`,
            confirmLabel: '删除',
            danger: true,
          })
          if (yes === true) props.run(() => request('/api/pool/delete', { route: pool.route }))
        }, { disabled: props.total <= 1, danger: true, title: props.total <= 1 ? '至少要留一个号池' : '删掉这个号池' }),
          )
          : null,
      )

      // 拖整张卡 = 挪整个号池。从成员表里起手的不算（那是拖成员）。
      // 放在收起/展开分支之前算：两种形态都得能拖。
      const cardDrag = dragProps({
        kind: `pool:${pool.shell ?? pool.route}`,
        key: pool.route,
        skip: 'table',
        mark: cardMark,
        onMark: setCardMark,
        onDragging: (on) => setDragging(on ? 'card' : null),
        onDrop: async (from, to, side) => {
          const toIndex = indexAfterMove(props.routeOrder || [], from, to, side)
          if (toIndex < 0) return
          await props.run(() => request('/api/pool/move-to', { route: from, to: toIndex }))
        },
      })
      const cardClass = [
        'klp-card',
        dragging === 'card' ? 'klp-dragging' : '',
        cardMark === null ? '' : `klp-drop-${cardMark}`,
      ].filter(name => name !== '').join(' ')
      // 键盘换位：Alt+↑/↓ 挪整张卡，和拖动落到同一个接口。
      const cardKeys = {
        tabIndex: 0,
        'aria-label': `${pool.displayName || pool.route}，第 ${props.index + 1} 个号池，Alt 加上下箭头可调整顺序`,
        onKeyDown: (event) => {
          if (event.altKey !== true || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return
          const dir = event.key === 'ArrowUp' ? -1 : 1
          const target = props.index + dir
          if (target < 0 || target >= (props.total || 0)) return
          event.preventDefault()
          props.run(() => request('/api/pool/move', { route: pool.route, dir }))
        },
      }

      if (!open) {
        // 收起时把失效成员直接写出来，否则用户永远不知道池子里还挂着已删除的服务商。
        const foldedBand = summaryBand(pool)
        return h('div', Object.assign({ className: cardClass }, cardDrag, cardKeys), head,
          foldedBand,
          dead > 0
            ? h('div', { className: 'klp-foot', style: { borderTop: 0, paddingTop: 0 } },
              h('p', { className: 'klp-err' },
                `${dead} 个成员指向已经被删掉的服务商，轮转时不会用它们。展开后可一键清理。`))
            : null,
        )
      }

      // 会员编辑条：卡片上和右键菜单里都要用，所以必须是卡片作用域的函数，按成员现算。
      // 它原来定义在成员 map 的回调里，菜单在外面直接引用 untilCell —— 右键一开就抛
      // ReferenceError: untilCell is not defined，React 把整棵设置页卸载掉，表现就是
      // 「右键导致黑屏」。两处各自调用一次，React 元素实例也各是各的，不复用。
      const untilControlFor = (member) => {
        // 会员：登记「从哪天开始 + 买了多久」，到期日是插件算出来的。
        // 为什么不让插件自动查：号池插件按设计不读密钥（密钥由 DSH 自己按
        // apiKeyEnv 解析），而 DSH 的 listProviders() 只给 {id,name}，拿不到
        // 每家上游的 baseURL；各家会员接口也没有统一形状。与其猜，不如填一次。
        // 空着 = 没登记 → 不显示倒计时，不占版面。
        const daysLeft = typeof member.memberDaysLeft === 'number' ? member.memberDaysLeft : null
        const untilDate = typeof member.memberUntilDate === 'string' ? member.memberUntilDate : ''
        const fromDate = typeof member.memberFromDate === 'string' ? member.memberFromDate : ''
        const periodNow = typeof member.memberPeriod === 'string' ? member.memberPeriod : 'month'
        // 只有真的快到期才值得占版面；>7 天就安静放着。
        const untilTone = daysLeft === null
          ? ''
          : daysLeft < 0 ? ' klp-until-over' : daysLeft <= 7 ? ' klp-until-soon' : ''
        const periodText = periodNow === 'year' ? '一年' : '一个月'
        const untilHint = daysLeft === null
          ? '登记这个号的会员开始日和周期，卡片会算还剩几天。空着等于不登记。'
          : daysLeft < 0
            ? `会员已过期 ${Math.abs(daysLeft)} 天（${untilDate} 到期，${fromDate} 起 · ${periodText}）。点开可改。`
            : daysLeft === 0
              ? `会员今天（${untilDate}）到期（${fromDate} 起 · ${periodText}）。`
              : `会员还剩 ${daysLeft} 天（${untilDate} 到期，${fromDate} 起 · ${periodText}）。`
        const open = untilOpen[member.label] === true
        // 收起态：只有一行字，不占按钮行。快到期/已过期才染色。
        if (!open) {
          return h('button', {
            className: `klp-until-btn${untilTone === ' klp-until-over' ? ' klp-tone-bad' : untilTone === ' klp-until-soon' ? ' klp-tone-warn' : ''}`,
            title: `${untilHint}\n点一下改`,
            onClick: () => {
              setUntilDraft(prev => Object.assign({}, prev, {
                [member.label]: { from: fromDate, period: periodNow },
              }))
              setUntilOpen(prev => Object.assign({}, prev, { [member.label]: true }))
            },
          }, daysLeft === null
            ? '＋ 会员'
            : daysLeft < 0
              ? `会员已过期 ${Math.abs(daysLeft)} 天`
              : daysLeft === 0
                ? '会员今天到期'
                : `会员剩 ${daysLeft} 天`)
        }
        // 展开态：开始日 + 周期 + 保存。**不边填边发** —— 日期框有年月日三段，
        // 点月份箭头那一刻值还没拼完，发出去只能报错。填完按「保存」才提交。
        const draft = untilDraft[member.label] ?? { from: fromDate, period: periodNow }
        const setDraft = patch => setUntilDraft(prev => Object.assign({}, prev, {
          [member.label]: Object.assign({}, draft, patch),
        }))
        const commit = () => {
          if (draft.from.trim() === '') return
          props.run(() => request('/api/member/until', {
            route: pool.route,
            label: member.label,
            memberFromDate: draft.from.trim(),
            memberPeriod: draft.period,
          })).then(() => {
            setUntilOpen(prev => Object.assign({}, prev, { [member.label]: false }))
            setUntilDraft(prev => {
              const next = Object.assign({}, prev)
              delete next[member.label]
              return next
            })
          })
        }
        return h('div', { className: 'klp-until-wrap' },
          h('input', {
            type: 'date',
            className: `klp-until${untilTone}`,
            value: draft.from,
            title: '会员是从哪天开始的',
            'aria-label': `${member.label} 的会员开始日`,
            onChange: event => setDraft({ from: event.target.value }),
            onKeyDown: event => { if (event.key === 'Enter') commit() },
          }),
          h('select', {
            className: 'klp-until-sel',
            value: draft.period,
            title: '买了多久',
            'aria-label': `${member.label} 的会员周期`,
            onChange: event => setDraft({ period: event.target.value }),
          },
            h('option', { value: 'month' }, '一个月'),
            h('option', { value: 'year' }, '一年'),
          ),
          h('button', {
            className: 'klp-until-ok',
            title: '保存',
            disabled: draft.from.trim() === '',
            onClick: commit,
          }, '存'),
          h('button', {
            className: 'klp-until-x',
            title: '收起',
            onClick: () => setUntilOpen(prev => Object.assign({}, prev, { [member.label]: false })),
          }, '×'),
        )
      }

      const rows = pool.members.map((member, index) => {
        const status = member.available === false
          ? h('span', { className: 'klp-status klp-tone-bad' }, '服务商已删除')
          : member.enabled === false
            ? h('span', { className: 'klp-status klp-tone-dim' }, '已停用')
            : member.cooling
              ? h('span', {
                className: 'klp-status klp-tone-warn',
                title: member.lastMessage === undefined
                  ? undefined
                  : `上游原文：${String(member.lastMessage).slice(0, 400)}`,
              }, `冷却 ${fmtLeft(member.coolingSecondsLeft)}${reasonText(member) === '' ? '' : ` · ${reasonText(member)}`}`)
              // 半开：冷却刚到期，但这条线此前被撞回来过。它随时能被派，只是池里还有
              // 别的可用成员时先让着别人，免得一解封就又挨一次 429。如实显示，不然
              // 用户会误以为「已经好了」。
              : member.halfOpen
                ? h('span', {
                  className: 'klp-status klp-tone-warn',
                  title: '冷却已到期，但它上次解封时又失败过。池里还有别的可用成员时先不派它，只剩它时才放行；连续失败越多次，续冷时间按 2 的幂拉长（最多 6 小时）。想立刻放回轮转就点卡片头的「清冷却」。',
                }, `待观察${typeof member.probeFails === 'number' && member.probeFails > 0 ? ` · 已试 ${member.probeFails} 次` : ''}`)
                : h('span', { className: 'klp-status klp-tone-ok' }, '可用')

        // 统计只留用户真正会看的三样：冷却（已在状态那一行）、消耗 token、
        // 延迟与缓存率。入出明细、吐字速度和成功/失败次数都塞进悬停提示。
        const usage = usageText(member)
        // 成败次数以成员上的 okCount / failCount 为准（那是逐次累加的），
        // usage 里的 ok/fail 是同一份数据的另一条路径，缺了也不影响这一行。
        const okCount = typeof member.okCount === 'number' ? member.okCount : 0
        const failCount = typeof member.failCount === 'number' ? member.failCount : 0
        const successText = okCount + failCount === 0
          ? ''
          : `成功率 ${roundPct(okCount / (okCount + failCount) * 100)}%（${okCount} 次成功 / ${failCount} 次失败）`
        const usageTip = [usageDetail(member), successText]
          .filter(text => text !== '').join('\n')

        // 上一次「检测」的结论（含推理三态）。没有就整行不出现。
        const probeInfo = probeLine(member)

        // 这个成员声明了哪些思考档位；没声明就显示 —，别给一个选了会失败的框。
        const efforts = Array.isArray(member.reasoningEfforts) ? member.reasoningEfforts : []
        const effortCell = efforts.length === 0
          ? h('span', {
            className: 'klp-mono',
            title: '这个服务商没声明思考档位：它照常参与轮转，但会话里选了档位也不会把档位字段发给它，走它自己的默认思考强度（不会被上游以"不支持该档位"打回）',
          }, '—')
          : sel(
            member.reasoningEffort ?? '',
            [{ value: '', label: '跟随' }].concat(efforts.map(id => ({ value: id, label: id }))),
            value => props.run(() => request('/api/member/reasoning', {
              route: pool.route, label: member.label, reasoningEffort: value,
            })),
            92,
            `${member.label} 的思考档位`,
          )

        // 优先级：1 最优先。它不单独存字段，就是成员在池里的位置 —— 改数字等于
        // 把这一行挪到对应位置，和拖动排序落到同一件事上，界面怎么排调度就怎么试。
        // 只在顶部出现一次（做成可点的圆形徽章），底部不再重复一遍数字。
        const currentPriority = index + 1
        const priorityChoices = pool.members.map((_, position) => ({
          value: String(position + 1),
          label: `${position + 1}`,
        }))
        // 颜色只用来突出「谁排在最前面」：1 号实心强调色，2-3 号淡一档，其余中性。
        const priorityTone = currentPriority === 1 ? 'pr-1' : currentPriority <= 3 ? 'pr-2' : 'pr-n'
        const priorityCell = h('select', {
          className: `klp-priority ${priorityTone}`,
          value: String(currentPriority),
          'aria-label': `${member.label} 的优先级`,
          title: `优先级 ${currentPriority}：1 最优先，数字越小越先派给它；前面用不了才轮到后面的`,
          onChange: event => props.run(() => request('/api/member/priority', {
            route: pool.route, label: member.label, priority: Number(event.target.value),
          })),
        }, priorityChoices.map(item => h('option', { key: item.value, value: item.value }, item.label)))

        // 拖这一行 = 拖这个成员；只在同一个池内部换位。键盘用户用 Alt+↑/↓ 走同一个接口。
        const rowDrag = dragProps({
          kind: `member:${pool.route}`,
          key: member.label,
          mark: rowMark.key === member.label ? rowMark.side : null,
          onMark: (side) => setRowMark(side === null ? { key: null, side: null } : { key: member.label, side }),
          onDragging: (on) => setDragging(on ? member.label : null),
          onDrop: async (from, to, side) => {
            const toIndex = indexAfterMove(pool.members.map(item => item.label), from, to, side)
            if (toIndex < 0) return
            await props.run(() => request('/api/member/move-to', {
              route: pool.route, label: from, to: toIndex,
            }))
          },
        })
        // 键盘换位：Alt+↑/↓ 把这一行整体挪一位，和拖动落到同一个接口。
        const rowKeys = {
          tabIndex: 0,
          'aria-label': `${member.label}，第 ${index + 1} 位，Alt 加上下箭头可调整顺序`,
          onKeyDown: (event) => {
            if (event.altKey !== true || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return
            const dir = event.key === 'ArrowUp' ? -1 : 1
            const target = index + dir
            if (target < 0 || target >= pool.members.length) return
            event.preventDefault()
            props.run(() => request('/api/member/move', { route: pool.route, label: member.label, dir }))
          },
        }
        const rowClass = [
          'klp-member',
          dragging === member.label ? 'klp-dragging' : '',
          rowMark.key === member.label && rowMark.side !== null ? `klp-drop-${rowMark.side}` : '',
        ].filter(name => name !== '').join(' ')

        // 一张卡 = 一个服务商。刻意做减法：默认只留「谁 / 能不能用 / 消耗多少」三样，
        // 服务商全名、模型号、上下文容量、成败次数、上游原文全部进悬停 —— 这些平时
        // 不用看，摊在卡片上只会把「哪个能用」这件事淹掉。
        const showProbe = probeInfo !== null && (probeInfo.tone === 'warn' || probeInfo.tone === 'bad')
        // 卡片标题用服务商真名（Opendesign-LILI），不是内部路由 id（open-design-lili）。
        // 用户认的是自己在服务商列表里取的那个名字，两处对不上他就会问
        // 「为什么号池显示的名字和我的服务商不一样」。路由 id 退到悬停里当排查线索。
        const memberTitle = typeof member.providerName === 'string' && member.providerName !== ''
          ? member.providerName
          : member.label
        return h('div', Object.assign({
          key: member.label,
          className: rowClass || undefined,
          onContextMenu: (event) => {
            event.preventDefault()
            setMemberMenu({ label: member.label, x: event.clientX, y: event.clientY })
          },
        }, rowDrag, rowKeys),
          h('div', { className: 'klp-member-head' },
            priorityCell,
            h('div', {
              className: 'klp-cell klp-clip klp-member-name',
              title: [
                memberTitle,
                `服务商 ${member.provider}`,
                member.providerName !== member.label ? `成员键 ${member.label}` : '',
                `${member.provider} / ${member.model}`,
                capacityText(member),
                // 上次「检测」的结论（含推理三态）留在这里的悬停里：操作按钮已经收进
                // 右键菜单，结论不能跟着一起消失 —— 它是判断这个号好不好用的依据。
                probeInfo === null ? '' : probeInfo.text,
              ].filter(text => text !== '').join('\n'),
            }, memberTitle),
            status,
          ),
          usage === ''
            ? null
            : h('div', {
              className: 'klp-mono klp-clip',
              title: [usageTip, capacityText(member)].filter(text => text !== '').join('\n'),
            }, usage),
          // 检测只有在「不对劲」时才冒出来占一行：推理没生效、或探不通。通过的结论
          // 留在按钮的悬停里，不占版面。
          showProbe
            ? h('div', {
              className: `klp-mono klp-clip klp-clip-1 klp-tone-${probeInfo.tone}`,
              title: probeInfo.title,
            }, probeInfo.text)
            : null,
          // 会员编辑条不能留在 .klp-member-ops 里：那个容器整体隐藏了，展开的日期框
          // 会跟着一起看不见。收起态也不占卡面 —— 入口在右键菜单里，这里只在展开时出现。
          untilOpen[member.label] === true
            ? h('div', { className: 'klp-member-until' }, untilControlFor(member))
            : null,
          h('div', { className: 'klp-member-ops' }, effortCell,
            h('div', { className: 'klp-acts' },
              btn(probing[member.label] ? '检测中' : '检测', () => probeOne(member.label), { disabled: probing[member.label] === true }),
              btn(refreshing[member.label] ? '刷新中' : '刷新额度', () => refreshQuotaOne(member.label), { disabled: refreshing[member.label] === true }),
              btn(member.enabled === false ? '启用' : '停用', () => props.run(() => request('/api/member/toggle', { route: pool.route, label: member.label, enabled: member.enabled === false }))),
              btn('移除', () => props.run(() => request('/api/member/remove', { route: pool.route, label: member.label })), { disabled: pool.members.length <= 1, danger: true }),
            ),
          ),
        )
      })

      // 成员不再用表格：每个服务商一张卡片，左右自动铺满、窄屏自动单列。
      const memberGrid = h('div', { className: 'klp-members' }, rows)
      const menuMember = memberMenu === null ? null : pool.members.find(item => item.label === memberMenu.label)
      const memberPopup = menuMember === undefined || memberMenu === null ? null : (() => {
        const efforts = Array.isArray(menuMember.reasoningEfforts) ? menuMember.reasoningEfforts : []
        const menuTitle = menuMember.providerName || menuMember.label
        return h('div', {
          className: 'klp-member-menu',
          style: { left: `${Math.max(8, Math.min(memberMenu.x, window.innerWidth - 215))}px`, top: `${Math.max(8, Math.min(memberMenu.y, window.innerHeight - 190))}px` },
          onMouseDown: event => event.stopPropagation(),
          onContextMenu: event => event.preventDefault(),
        },
          h('div', { className: 'klp-member-menu-title', title: `${menuTitle}\n${menuMember.provider} / ${menuMember.model}` }, menuTitle),
          efforts.length === 0 ? null : sel(menuMember.reasoningEffort ?? '', [{ value: '', label: '跟随' }].concat(efforts.map(id => ({ value: id, label: id }))), value => { setMemberMenu(null); props.run(() => request('/api/member/reasoning', { route: pool.route, label: menuMember.label, reasoningEffort: value })) }, 150, `${menuMember.label} 的思考档位`),
          h('div', { className: 'klp-row' }, h('span', { className: 'klp-note' }, '会员'), untilControlFor(menuMember)),
          h('div', { className: 'klp-acts' },
            btn(probing[menuMember.label] ? '检测中' : '检测', () => { setMemberMenu(null); probeOne(menuMember.label) }, { disabled: probing[menuMember.label] === true }),
            btn(refreshing[menuMember.label] ? '刷新中' : '刷新额度', () => { setMemberMenu(null); refreshQuotaOne(menuMember.label) }, { disabled: refreshing[menuMember.label] === true }),
            btn(menuMember.enabled === false ? '启用' : '停用', () => { setMemberMenu(null); props.run(() => request('/api/member/toggle', { route: pool.route, label: menuMember.label, enabled: menuMember.enabled === false })) }),
            btn('移除', () => { setMemberMenu(null); props.run(() => request('/api/member/remove', { route: pool.route, label: menuMember.label })) }, { disabled: pool.members.length <= 1, danger: true }),
          ),
        )
      })()

      return h('div', Object.assign({ className: cardClass }, cardDrag, cardKeys),
        head,
        summaryBand(pool),
        memberGrid,
        memberPopup,
        h('div', { className: 'klp-foot' },
          h(AddMember, {
            candidates: props.candidates,
            onAdd: (member) => {
              if (member.provider === '' || member.model === '') return
              props.run(() => request('/api/member/add', { route: pool.route, provider: member.provider, model: member.model }))
            },
          }),
          h('span', { className: 'klp-grow' }),
          h(ModelEditor, {
            value: pool.model,
            onSave: (model) => props.run(() => request('/api/pool/model', { route: pool.route, model })),
          }),
          h(DeclarationEditor, {
            pool,
            onApply: (body) => props.run(() => request('/api/pool/declare', { route: pool.route, ...body })),
          }),
          dead > 0
            ? btn(`清理 ${dead} 个失效成员`, () => props.run(() => request('/api/pool/prune', { route: pool.route })), {
              danger: true, title: '把指向已被删除的服务商的成员一次清出去',
            })
            : null,
        ),
      )
    }

    function PoolSection() {
      const [state, setState] = React.useState(null)
      const [candidates, setCandidates] = React.useState([])
      const [error, setError] = React.useState(null)
      // 自更新状态：磁盘版本、内存版本、有没有新版、装完要不要重启。
      const [update, setUpdate] = React.useState(null)
      // 更新相关的瞬时状态：正在查 / 正在装 / 刚才那步的结果。
      const [updateBusy, setUpdateBusy] = React.useState(null)
      const [updateNotice, setUpdateNotice] = React.useState(null)
      // 系统深浅色切换时界面要立刻跟着变，不能等下次刷新。
      // 用一个自增值当开关，主题还是 mode:system 时读它。
      const [schemeTick, bumpScheme] = React.useState(0)

      React.useEffect(() => {
        if (typeof window === 'undefined' || !window.matchMedia) return undefined
        const media = window.matchMedia('(prefers-color-scheme: dark)')
        if (typeof media.addEventListener !== 'function') return undefined
        const onChange = () => { bumpScheme(n => n + 1) }
        media.addEventListener('change', onChange)
        return () => { media.removeEventListener('change', onChange) }
      }, [])
      // 自绘对话框，替掉原生 confirm/prompt：原生弹窗在 DS Bot 的窗口里会跑到
      // 渲染层之外，样式、深色模式和键盘行为都不受宿主控制。
      const [dialog, setDialog] = React.useState(null)
      // 打开对话框的那个元素，关掉后焦点还给它。
      const opener = React.useRef(null)

      const ask = React.useCallback((spec) => new Promise((resolve) => {
        // 记住是谁打开的：关掉之后焦点要还给它，键盘用户才不丢位置。
        if (typeof document !== 'undefined') {
          opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
        }
        setDialog({ spec, resolve, value: spec.value })
      }), [])

      const answer = (value) => {
        const current = dialog
        setDialog(null)
        if (current !== null) current.resolve(value)
      }

      React.useEffect(() => {
        if (dialog === null) return undefined
        if (typeof document === 'undefined') return undefined
        const onKey = (event) => {
          if (event.key === 'Escape') {
            setDialog(null)
            dialog.resolve(null)
          }
        }
        document.addEventListener('keydown', onKey)
        return () => { document.removeEventListener('keydown', onKey) }
      })

      // 弹窗关掉之后把焦点还给打开它的那个按钮。
      React.useEffect(() => {
        if (dialog !== null) return
        const target = opener.current
        if (target === null || target === undefined) return
        opener.current = null
        if (typeof target.focus !== 'function') return
        // 等这一帧画完再还，否则元素可能已经被 React 换掉。
        const timer = setTimeout(() => { try { target.focus() } catch {} }, 0)
        return () => clearTimeout(timer)
      }, [dialog])

      const refresh = React.useCallback(async () => {
        try {
          const [next, list, version] = await Promise.all([
            request('/api/state'),
            request('/api/candidates').catch(() => ({ providers: [] })),
            // 更新信息拿不到不该拖垮整页：号池本身还能用。
            request('/api/update').catch(() => null),
          ])
          setState(next)
          setCandidates(list.providers || [])
          if (version !== null && version !== undefined) setUpdate(version.update ?? null)
          setError(null)
        } catch (failure) {
          setError(failure.message)
        }
      }, [])

      React.useEffect(() => {
        refresh()
        const timer = setInterval(() => { refresh() }, 10000)
        return () => clearInterval(timer)
      }, [refresh])

      const run = React.useCallback(async (operation) => {
        try {
          await operation()
          await refresh()
        } catch (failure) {
          setError(failure.message)
        }
      }, [refresh])

      const pools = state === null ? [] : state.pools
      // 按壳子归组显示：同一个壳子下的池排在一起，不并列成一行一个池。
      // 这只影响排版 —— 每条池在后台仍然是自己的 provider 路由。
      const shells = []
      const shellIndex = new Map()
      for (const pool of pools) {
        const key = pool.shell ?? pool.route
        if (!shellIndex.has(key)) {
          const shell = { key, title: pool.shellTitle ?? key, pools: [] }
          shellIndex.set(key, shell)
          shells.push(shell)
        }
        shellIndex.get(key).pools.push(pool)
      }

      // 整体状态带：全池合计。让用户一眼看完整台机器还剩多少号能用。
      const totals = pools.reduce((acc, pool) => {
        const ready = pool.readyCount === undefined ? pool.members.filter(member => member.ready).length : pool.readyCount
        acc.ready += ready
        acc.members += pool.members.length
        acc.cooling += pool.coolingCount ?? 0
        acc.dead += pool.deadCount ?? 0
        const next = pool.nextRecoverySeconds
        if (typeof next === 'number' && next > 0) {
          acc.recovery = acc.recovery === null ? next : Math.min(acc.recovery, next)
        }
        return acc
      }, { ready: 0, members: 0, cooling: 0, dead: 0, recovery: null })

      const createPool = async () => {
        const name = await ask({
          kind: 'prompt',
          title: '新建号池',
          body: '新号池叫什么？（比如「个人用」「工作用」）',
          value: `号池 ${pools.length + 1}`,
          confirmLabel: '创建',
        })
        if (name === null) return
        const source = pools[0]
        if (source !== undefined) {
          // 有池就照抄第一个池的成员和顺序，进来再改。
          run(() => request('/api/pool/create', { name: String(name).trim() || undefined, from: source.route }))
          return
        }
        // 一个池都没有（刚装好）：拿第一个可用服务商的第一个模型起个头，成员进页面再加。
        const seed = (candidates || []).find(item => (item.models || []).length > 0)
        if (seed === undefined) {
          setError('这台机器上还没有可用的服务商，先去「模型」页配一个，再回来建号池。')
          return
        }
        run(() => request('/api/pool/create', {
          name: String(name).trim() || undefined,
          members: [{ provider: seed.route, model: seed.models[0].id }],
        }))
      }

      const band = h('div', { className: 'klp-band' },
        h('span', { className: 'klp-chip' },
          h('span', { className: 'klp-dot' }),
          `${pools.length} 个号池`),
        state === null
          ? null
          : h('span', { className: `klp-chip${totals.ready > 0 ? ' klp-ok' : ' klp-bad'}` },
            `${totals.ready}/${totals.members} 个号可用`),
        state !== null && totals.cooling > 0
          ? h('span', { className: 'klp-chip klp-warn' }, `${totals.cooling} 个在冷却`)
          : null,
        state !== null && totals.dead > 0
          ? h('span', { className: 'klp-chip klp-bad' }, `${totals.dead} 个失效`)
          : null,
        state !== null && totals.recovery !== null
          ? h('span', { className: 'klp-chip' }, `最早 ${fmtLeft(totals.recovery)}后恢复`)
          : null,
        h('span', { className: 'klp-grow' }),
        btn('新建号池', createPool, { solid: true, disabled: state === null }),
        btn('刷新', () => { run(async () => {}) }),
      )

      const style = h('style', { key: 'klp-style' }, CSS)

      // 更新条。原则：默认完全不出现，只有真有事（有新版 / 装完待重启）才露出来。
      const checkNow = async () => {
        setUpdateBusy('check')
        setUpdateNotice(null)
        try {
          const answer = await request('/api/update/check', {})
          setUpdate(answer.update ?? null)
          const result = answer.result ?? {}
          if (result.ok === true && result.newer === true) {
            setUpdateNotice({ tone: 'info', text: `有新版本 ${result.latestVersion}` })
          } else {
            setUpdateNotice(null)
          }
        } catch (_failure) {
          setUpdateNotice(null)
        } finally {
          setUpdateBusy(null)
        }
      }

      const installLatest = async () => {
        const target = update?.lastCheck?.latestVersion
        const confirmed = await ask({
          kind: 'confirm',
          title: '更新号池插件',
          body: target === undefined
            ? '下载并安装最新版？装完要重启 DS Bot 才生效。'
            : `下载并安装 ${target}？装完要重启 DS Bot 才生效，当前号池配置和冷却记录不会丢。`,
          confirmLabel: '开始更新',
        })
        if (confirmed === null) return
        setUpdateBusy('install')
        setUpdateNotice(null)
        try {
          const answer = await request('/api/update/apply', target === undefined ? {} : { version: target })
          setUpdate(answer.update ?? null)
          const result = answer.result ?? {}
          setUpdateNotice({
            tone: 'ok',
            text: result.version === undefined
              ? '更新完成，重启 DS Bot 后生效'
              : `已装好 ${result.version}，重启 DS Bot 后生效`,
          })
        } catch (failure) {
          setUpdateNotice({ tone: 'bad', text: failure.message })
        } finally {
          setUpdateBusy(null)
        }
      }

      const updateBar = (() => {
        if (update === null) return null
        const running = update.runningVersion
        const installed = update.installedVersion
        const check = update.lastCheck
        const newer = check !== undefined && check !== null && check.ok === true && check.newer === true
        const pending = update.pendingRestart === true
        // 更新通知条只在有新版、更新后待重启，或刚才操作有结果时显示。
        // 平时收起来，避免每次打开设置都占一行。
        if (!newer && !pending && updateNotice === null) return null
        const versionText = installed !== undefined && installed !== running
          ? `${installed}（正在跑 ${running}）`
          : `${running ?? installed ?? '未知'}`
        return h('div', { className: 'klp-up' },
          h('span', { className: 'klp-up-ink' },
            '号池插件 ',
            h('b', { className: 'klp-up-ver' }, versionText),
            pending ? ' · 已装好新版，重启 DS Bot 后生效' : ''),
          updateNotice === null
            ? null
            : h('span', {
              className: `klp-chip ${updateNotice.tone === 'bad' ? 'klp-bad' : updateNotice.tone === 'ok' ? 'klp-ok' : 'klp-warn'}`,
            }, updateNotice.text),
          newer && updateNotice === null
            ? h('span', { className: 'klp-chip klp-warn' }, `新版 ${check.latestVersion}`)
            : null,
          h('span', { className: 'klp-up-acts' },
            btn(updateBusy === 'check' ? '检查中…' : '检查更新', checkNow, {
              disabled: updateBusy !== null || update.busy === true,
            }),
            newer || pending
              ? btn(updateBusy === 'install' ? '安装中…' : (pending ? '重新安装' : '一键更新'), installLatest, {
                solid: true,
                disabled: updateBusy !== null || update.busy === true,
              })
              : null,
          ),
        )
      })()

      const dialogNode = dialog === null ? null : h('div', {
        className: 'klp-scrim',
        role: 'presentation',
        onClick: () => answer(null),
      },
        h('div', {
          className: 'klp-modal',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': dialog.spec.title,
          onClick: (event) => event.stopPropagation(),
        },
          h('h4', { className: 'klp-modal-title' }, dialog.spec.title),
          h('p', { className: 'klp-modal-body' }, dialog.spec.body),
          dialog.spec.kind === 'prompt'
            ? h('input', {
              className: 'klp-input',
              'aria-label': dialog.spec.title,
              defaultValue: dialog.spec.value,
              autoFocus: true,
              onChange: (event) => { dialog.value = event.target.value },
              onKeyDown: (event) => {
                if (event.key === 'Enter') answer(dialog.value ?? dialog.spec.value)
              },
            })
            : null,
          h('div', { className: 'klp-modal-actions' },
            // alert 只有一个「知道了」：它是通知，不是选择，多给一个「取消」会
            // 让人以为这两颗按钮做的事不一样。
            dialog.spec.kind === 'alert'
              ? btn(dialog.spec.confirmLabel || '知道了', () => answer(true), { solid: true })
              : [
                btn('取消', () => answer(null)),
                btn(dialog.spec.confirmLabel || '确定', () => answer(
                  dialog.spec.kind === 'prompt' ? (dialog.value ?? dialog.spec.value) : true,
                ), { solid: true, danger: dialog.spec.danger === true }),
              ],
          ),
        ),
      )

      const head = h('div', { className: 'klp-head' },
        h('h3', { className: 'klp-title' }, '号池（自动切换）'),
        h('p', { className: 'klp-sub' },
          state === null ? '读取中…' : `${pools.length} 个号池 · 已挂上 ${(state.registered || []).length} 条路由`),
      )

      // schemeTick 只用来让系统深浅色切换时重算一遍样式。
      const themeStyle = solidStyle(state === null ? null : state.theme, schemeTick)

      if (error !== null) {
        return h('div', { className: 'klp', style: themeStyle }, style, head, band,
          h('p', { className: 'klp-err' }, `连不上号池服务（127.0.0.1:4111）：${error}`),
          h('p', { className: 'klp-note' }, 'DSH 里那条 llm-key-pool 插件如果被禁用，或者端口被改过，这里就读不到。'),
          dialogNode,
        )
      }

      return h('div', { className: 'klp', style: themeStyle },
        style,
        head,
        band,
        updateBar,
        h('p', { className: 'klp-note' },
          '每个号池在模型选择器里是一条独立线路：成员、顺序、冷却各记各的。点「复制」得到一个新池，再改名即可。'),
        pools.length === 0 && state !== null
          ? h('div', { className: 'klp-card' },
            h('div', { className: 'klp-empty' },
              h('p', { style: { margin: '0 0 4px', color: 'var(--klp-ink)', fontSize: 14, fontWeight: 600 } }, '还没有号池'),
              h('p', { style: { margin: '0 0 10px' } },
                candidates.length === 0
                  ? '先在 DS Bot 里配好至少一个模型服务商（设置 → 模型），号池才能往里加成员。'
                  : '一个号池就是一条独立线路，里面可以放好几个服务商，一个额度用尽自动换下一个。'),
              candidates.length === 0
                ? null
                : btn('新建第一个号池', createPool, { solid: true }),
            ))
          : null,
        shells.map((shell) => {
          const body = shell.pools.map(pool => h(PoolCard, {
            key: pool.route,
            pool,
            index: pools.indexOf(pool),
            total: pools.length,
            routeOrder: pools.map(item => item.route),
            candidates,
            run,
            ask,
          }))
          // 一个壳子里只有一个池时不画壳子标题，保持简洁。
          if (shell.pools.length === 1) return body[0]
          return h('div', { key: `shell-${shell.key}`, className: 'klp-shell' },
            h('div', { className: 'klp-shell-head' },
              h('span', { className: 'klp-shell-title' }, shell.title),
              h('span', { className: 'klp-chip' }, `${shell.pools.length} 个小池`),
              h('span', { className: 'klp-note' }, '后台仍是各自独立的线路'),
            ),
            body,
          )
        }),
        state !== null && (state.blocked || []).length > 0
          ? h('p', { className: 'klp-err' }, '这些号池挂不上去：' + state.blocked.map(item => `${item.route} — ${item.why}`).join('；'))
          : null,
        dialogNode,
      )
    }

    // 本地修补（+sumiline 后缀就是它的记号）：DS Bot 主页面的 CSP 只允许
    // connect-src 'self' blob:，原版 React 区块在 DS Bot 里直接 fetch
    // http://127.0.0.1:4111 会被浏览器拦掉（页面显示"连不上号池服务"）。
    // CSP 允许 frame-src http://127.0.0.1:*，所以宿在 DS Bot 里时改嵌独立面板页。
    // 判据是 DS Bot 注入的 window.dsBotApp：DSH 原生界面没有它，继续走原版 React 区块。
    // 注意：自动更新会整包覆盖 client.js，这个修补会丢 —— runUpdateInstall 里有防覆盖保护。
    const FrameSection = () => h('div', {
      className: 'klp',
      style: { padding: '0 0 10px' },
    }, h('iframe', {
      title: '号池管理',
      src: 'http://127.0.0.1:4111/',
      style: { width: '100%', height: 'min(80vh, 860px)', minHeight: '560px', border: '0', borderRadius: '12px', background: '#111' },
    }))
    const Section = window.dsBotApp !== undefined ? FrameSection : PoolSection

    return {
      inject: ['slots'],
      apply(ctx) {
        // ① 官方位置：DSH 自己的「模型」页最底部（服务商列表之后）。
        //    在 DSH 原生界面里这块能显示；DS Bot 自绘设置页时不会转发这个子槽。
        ctx.slots.inject('settings.models.footer', () => ctx.slots.register({
          name: 'settings.models.footer',
          id: 'llm-key-pool',
          order: 20,
        }, Section))
        // ② 兜底位置：单独注册一段设置分区「号池」。
        //    DS Bot 的设置外壳只转发它自己列表里的子槽，把 DSH 的「模型」整段换成了自绘页，
        //    所以 footer 那个座位在 DS Bot 窗口里永远空着。分段注册走的是 settings.section
        //    这个顶层列表槽，两边都认，因此在 DS Bot 里也能看到入口。
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'llm-key-pool',
          order: 25,
          label: () => '号池',
        }, Section))
      },
    }
  },
})
