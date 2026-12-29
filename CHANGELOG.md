# 更新日志

## 1.4.7

按外部评审意见补一批可落地的不足，并把仍在的边界写清楚。

### 修复 / 加固

- **窗口坐标不再等假全屏才归零**：`screenX / screenY / screenLeft / screenTop` 改为只要本页武装就报 0
  （此前只有 `requestFullscreen()` 之后才归零，副屏用户在进全屏前读窗口偏移会暴露在第二块屏）。
  未武装时仍是原生值。`availWidth/Height/Left/Top` 仍只在假全屏后对齐主屏。
- **文档一致性自动化**：`tools/config-sync.js` 新增「文档一致性」一节，校验
  README 的模块数（17）、位图位宽（17）、弹窗版本示例（v1.4.7）、install 文档版本、README.en 的
  模块数与位宽 —— 以前这些数字靠手改，1.4.6 时还漂着 16 位 / 15 项 agent / v1.4.4。
- **文档同步**：README.md / README.en.md / CONTRIBUTING.md / docs/install-without-flag.md 的
  模块位宽（16→17）、单测数（hook 79→82、agent 15→17）、版本号全部对齐；
  安装方式 B 下补了“双击 .html / 从其它程序唤醒的 Chrome 不带参数，扩展会消失”的说明。

### 边界补充（README「已知边界」新增 / 修正）

- 多屏：`screenX/Y/Left/Top` 武装即归零（换来的代价是单屏未全屏时也报 0）；`avail*` 仍只跟假全屏走；
  `screen.width` 是当前屏；Firefox 可能没有 `isExtended`/`availLeft`。
- 键盘覆盖是白名单：只吞 F5/F11/F12、Ctrl+R/W、Ctrl+Shift+I/J/C/K、Alt+←/→；Ctrl+C/V/X/A 等仍送达页面，
  `clipboard` 模块只是解除封锁、不隐藏事件。
- `document.activeElement` 轮询未覆盖。
- 仍然无解（如实写明，不假装能修）：原型自省 / 干净 iframe 对比、marker 可枚举可伪造、
  合成事件内部槽差异、`isTrusted` getter 直调、纯 CSS `:fullscreen` 规则、服务端行为、媒体流、原生客户端、
  `debugger` 时序反调试、社区验证度低。
- 关于跨 realm `toString`：1.4.x 的补丁函数已用 Proxy 包住原生函数，干净 realm 里读回来是
  `function () { [native code] }`、**不会**泄露源码（只是少了函数名）；只有不支持 Proxy 的降级路径才会暴露源码。

### 测试

- hook 单测 79 → **82**：新增「武装但未全屏时 screenX/Y、screenLeft/Top 已归零」「未武装时窗口坐标保持原生」。
- agent 17、popup 10 不变；Chrome / Firefox 真机与产物校验见本次提交说明。

## 1.4.6

弹窗排版修复：功能开关不再被裁掉。

- **问题**：Chrome 弹窗最高 600px，而 1.4.4 起弹窗是普通文档流、17 个模块每个 48px 带说明，
  整页高 1229px——超出部分直接被裁掉，只能看到 7 个开关，还要横向滚动（固定 336px 宽 + 纵向滚动条挤占）。
- **改法**：弹窗宽度 336 → 360px，固定 600px 高、纵向 flex：头部、站点卡、页脚固定，
  功能开关改成**两列紧凑矩阵**（17 项一屏全部可见，无需滚动）；模块说明改为
  悬停/聚焦时在「功能开关」右侧显示，完整说明仍在 `title` 提示里。
- 顺手整理站点卡：`file:// 自动` 开关加上文字标签不再靠脚注解释；开关圆点在 small 尺寸下不再溢出。
- `ui/popup.js` 的 `buildGrid()` 相应简化（只渲染名称 + 开关 + 提示事件），DOM id 全部保留，
  `popup-smoke` / `firefox-test` 的 17 行断言不变。
- 实测（360×600 视口）：文档高 = 600 无滚动条，17/17 行完整可见；悬停第一行
  `#desc-tip` 显示对应说明，移出恢复「悬停查看说明」。

## 1.4.5

修 1.4.4 清理逻辑的一个误删。

- **页面自己用 `__vs` / `__dfh` 存数据会被删掉**：1.4.4 的 `cleanupMarkers` 对这两个键名
  无条件删除（`LEGACY_KEYS.indexOf(k) >= 0 || ...` 短路掉了值校验），于是在**未启用**的站点上，
  每次加载都会把页面本来存在 `__vs` / `__dfh` 里的数据清空。真机实测：塞入
  `__vs=page-owned-value`、`__dfh=12`，刷新后两者都消失。
- 现在只删“值确实是 marker”的键：`decodeMarker(v)` 认得出（明文 8–17 位 / `dg` v2 / `dg` v3），
  或者值等于 1.1 时代写下的 `on` / `off`。页面自有数据不再受影响。
- `tools/agent-smoke.js` 15 → **17 项**，补两条回归：页面自有 `__vs`/`__dfh` 保留、`on`/`off` 遗留仍清理。

## 1.4.4

这一版修 1.4.0–1.4.3 的 marker 清理漏洞，并把 1.4.3 的通配符/多屏边界补上。

### 修复

- **stale / 外来 marker 不再能永久让已启用站点失效**：1.4.3 的 agent 只清
  `sessionStorage`、只认旧明文，localStorage 里另一个 key 的 0 marker 会一直排在前面，
  hook 每次都在 `document_start` 读到它直接返回。
  1.4.4 起 agent 每次 `apply` 扫描 local + session：
  - 已启用：保留当前 `mkey`，删掉其他 `k<8hex>` / `__vs` / `__dfh` marker；
  - 未启用：全删（含当前 `mkey`）；
  - 非 marker 形状的页面数据不动。
  - marker 识别统一为 hook 的 `decodeMarker`（v3 `dg` / v2 `dg` / legacy 8–17 位），
    `findMarker()` 和 `dfg:status.markerArmed` 也改用解码结果，不再只看 `charAt(0)==='1'`。
  - 配置热更新改用“解码后的配置是否真的变化”判断，v2→v3 / legacy→v3 同配置不会多发一次 `dv:s`。
  - 旧安装残留的第一次加载仍可能错过 `document_start`（hook 已返回），但 agent 会清掉旧 key；
    刷新一次后正常武装，不再永久失效。
- **hook 的 marker 键名过滤**：只认 `k<8hex>` 与 `__vs`/`__dfh`，页面随便写一个 `stalekey` 不再能影响武装；
  agent 清理也只动这些键，避免把页面自己的 17 位数据当 marker 误删。
- **通配符基础域名可编辑**：1.4.3 的 SLD 启发式会把 `foo.github.io` 猜成 `*.github.io`、
  `foo.gob.mx` 猜成 `*.gob.mx`，一键“含所有子域”会覆盖不相关站点。弹窗新增基础域名输入框，
  默认值仍是 SLD 猜测，但可以改成 `foo.github.io`；`siteOn`/`render` 也会识别用户已经存下的自定义通配键。
  精确站点项为 `false` 仍然优先关闭。
- **`screen.isExtended` 不再依赖 fullscreen 模块**：武装时恒为 false；此前关掉「全屏状态」模块会把副屏暴露出来。
- **多屏剩余边界写进 README**：`avail*`/`screenLeft` 只在假全屏后改；`screen.width` 是当前屏；
  Firefox 可能没有 `isExtended`/`availLeft`。
- **marker 编码的说明纠正**：`dg` 是固定 XOR + 校验，源码公开，页面可以解码或枚举 2^17；
  它只降低可读性，不是机密性。README/更新日志不再把它写成“页面读不出配置”。

### 测试 / 工程

- `tools/agent-smoke.js`：新增 15 项 agent 单测（stale/legacy/session 清理、非 marker 数据保留、
  v2→v3、配置变化只发一次 `dv:s`、v3 status、通配符命中/精确 false/端口/`badexample.com`）。
- `tools/hook-smoke.js` 从 73 扩到 **79 项**（非 marker 键名、`k<8hex>`、8 位旧明文、
  `isExtended` 与 fullscreen 解耦、`fsEvent=false` 不补发事件）。
- `tools/config-sync.js` 新增 `MARKER_KEY_RE` 与 legacy 8–17 位一致性校验。
- `tools/popup-smoke.js`：新增 10 项弹窗单测（默认 SLD、自定义基础域名、写入 sites、精确站点优先级、刷新当前标签）。
- `npm test` 现在跑 hook 79 + agent 15 + popup 10；`npm run check` 覆盖两个新测试文件。
- Chrome 127 / Firefox 161 真机 17/17；对抗场景：旧 stale 0 第一次加载清理、第二次刷新武装；
  正常已启用页 F5 仍被吞；精确 false 压过通配；`badexample.com` 不误伤。

## 1.4.3

针对头歌（Educoder）那类考试客户端补三块能力。

### 新增

- **通配符站点（`*.example.com`）**：很多考试平台的实训/答题内容是**子域 iframe**（如
  `code.educoder.net`）。此前只启用主域，iframe 里根本没武装，页面在 iframe 里读
  `document.hidden` 得到的是真实值。现在弹窗多一个「含所有子域」开关，写进 `sites` 的
  `*.educoder.net` 会同时覆盖主域与所有子域；精确项为 `false` 时仍视为“明确关闭”，
  不会被子域规则重新打开。
- **多屏/屏幕参数伪装**：`screen.isExtended` 在武装时压成 `false`；假全屏时
  `screen.availWidth/availHeight/availLeft/availTop` 对齐主屏、`window.screenLeft/screenTop`
  归零。这几项是“你是不是在另一块屏幕上看答案”最省事的判定。
- **合成全屏事件可关（`fsEvent`）**：假全屏后会补发一个 `fullscreenchange`，个别页面（例如
  `document.addEventListener(fullscreenchange, backExercise)` 的考试客户端）可能据此跳转。
  弹窗里关掉这一项就不再补发；`fullscreenElement` 仍然恒非空，不影响“已进入全屏”的判断。

### 兼容

- marker 升到 **v3**（17 个模块位，`dg` + 12 位 hex）；v2（16 位）与更早的明文格式继续认，
  新增的 `fsEvent` 在旧值里取默认 `true`，升级后第一次加载不会掉武装。

### 验证

- 单测 68 → **73 项**（通配符不涉及；新增 v2 兼容、isExtended、screenLeft、avail* 断言）
- Chrome 127 真机 17/17；Firefox 161 真机全过；产物校验通过
- 真机专项：`sites={'*.localhost': true}` 在 `sub.localhost` 上武装成功；`fsEvent=false` 时点
  「请求全屏」页面侧 `fullscreenchange ×0` 且 `fullscreenElement` 非空；`screenLeft` 由 10 变 0、
  `availWidth===width`、`isExtended=false`

## 1.4.2

把已启用站点留在页面上的那条 marker 从“可读位串”改成不透明值。

- **值不再泄露配置**：原来是 `11111111111011010`——武装位 + 16 个模块开关，一眼能数出开了几个模块。
  现在写成 `dg` + 10 位 hex（字节 XOR 固定表 + 校验位），页面扫到也只能看到一个来路不明的串。
  解码器在 hook 侧，只有它知道怎么还原。
- **首帧精度不变**：仍然是 document_start 同步读取，配置依旧精确，没有退成“先默认值再异步纠正”。
- **升级不中断**：旧格式（`1` + 16 位）继续认，装过 1.4.1 的机器第一次加载不会掉武装；
  agent 会在同一次加载里把旧值改写成新格式。
- **校验位**：值被改动或损坏时解码直接失败（不武装），不会出现“半个配置”。
- `tools/config-sync.js` 新增 marker 格式一致性校验（MAGIC / 版本 / XOR 表必须两边一致），
  这类“写进去读不出来”的错位以前只能靠真机测才发现。
- 单测 64 → **68 项**：v2 形状、开关变化改变值、篡改不武装、旧格式兼容。

仍然存在的边界：`Object.keys(localStorage)` / `localStorage[key]` 依旧能看到**这个键存在**，
只是看不到内容了。要彻底不留痕只能退回纯异步下发，首帧会裸奔。

## 1.4.1

修 1.4.0 收窄 `hotkeys` 名单时漏掉的一类按键。

- **`Ctrl+Shift+I/J/C/K`、`Alt+←/→` 会漏给页面**：1.4.0 把 `hotkeys` 缩到只吞
  F5/F11/F12/Ctrl+R/Ctrl+W，但这几个组合键正是监考页常用来记 `shortcut_blocked` 的
  （本仓库验证用的考试站就监听 `ctrl+shift+i/j/c` 与 `alt+arrowleft/arrowright`）。
  实测 1.4.0：`Ctrl+Shift+I`、`Ctrl+Shift+J`、`Alt+←` 都能被页面侧的文档捕获监听收到；
  补回过滤后同样方式实测，五个组合键页面一个都收不到。
- 影响面：只影响“已武装站点 + 文档捕获阶段 + 真实事件”，普通按键与页面自派发事件不受影响。

## 1.4.0

这一版的主题是**“未启用站点零痕迹 + 配置通道不再广播”**，同时修掉一批可被页面稳定探测的指纹。

### 安全 / 隐蔽性

- **hook 只在已武装站点安装补丁**：启动时同步读取同源 `localStorage` 的 marker，marker 的武装位不是 1 就直接返回。
  未启用站点不会看到任何被替换的 DOM 方法/访问器，`hasOwnProperty('prototype')`、干净 iframe 对比、
  `console.log` 形状这类检测都失效。
- **配置不再通过 DOM 事件广播**：agent 只写 marker；`dv:s` 仅在“本 frame 的 hook 启动时已武装且配置真的变化”时
  （弹窗改模块 / 关闭站点）派发。删除了 `dv:r` 回复和 `dv:ping` 通道，页面无法用固定事件名探测扩展或自武装。
- **marker 改为 `localStorage`**：同源标签共享，新标签页第一次加载也能零时差武装；旧版
  `sessionStorage` marker 自动清理。`getItem` / `setItem` / `key()` / `length` 对该键隐身；
  `Object.keys` / `storage[key]` 仍可读到完整值（已知边界，README 已如实写明）。
- **子帧不再覆盖父页面 marker**：`about:blank` / `blob:` / `srcdoc` 等继承来源的 frame 不再按“未启用”
  写 0 marker，避免一个 blob iframe 就把整个站点的武装状态关掉。
- **Chrome 增加 `match_origin_as_fallback`**：同源 `blob:` / `data:` frame 也会被注入，页面不能再靠
  `iframe.contentDocument.hidden` 或跨 realm 的 `Function.prototype.toString` 读取真实状态/源码。
  Firefox 不支持该键，构建时自动移除。
- **替换函数改用 Proxy 包住原生函数**：没有 `prototype`、不可 `new`、跨 realm 的 `toString` 只返回
  `[native code]`，不再泄露 hook 源码；Proxy 不可用时回退到 getter 生成的无 prototype 函数。
- **`isTrusted` 的 `getOwnPropertyDescriptor` 不再抛 TypeError**：GPD trap 原样转发；页面仍可通过
  `descriptor.get.call(e)` 读到 `false`，已写进已知边界。
- **重复 `addEventListener` 去重**：同一 `(type, listener, capture)` 只注册一次，`removeEventListener` 一次即可摘掉；
  `once` 触发后映射会清理。
- **`hotkeys` 收窄到文档承诺的键**：只吞 F5 / F11 / F12 / Ctrl+R / Ctrl+W 的真实文档捕获事件，
  普通按键照常送达，避免打坏依赖 document 捕获的应用。
- **`window.blur()` 真正失效**（此前只有文档声明）；`resume` 生命周期事件也纳入过滤。
- **`document.hasFocus()` 由 `visibility` 或 `focusEvents` 任一开启即保持 true**，避免两个模块独立开关时自相矛盾。
- **全屏 / 指针锁事件改为异步派发**（贴近原生）；`preventDefault` / `returnValue` 只对真实事件生效，
  页面自派发的合成 F12/右键事件仍可正常阻止；`exitFullscreen()` 只在真的进入过假全屏后才拦截。
- **rAF 后台保活修复**：队列清空后 `stop` 的 ticker 会在下次 rAF 时重新 `start`；Worker 失败（CSP）
  会终止并回退原生 rAF，不再永久丢失回调。

### 工程

- `tools/config-sync.js` 新增 `agent.KEYS` 位图打包顺序校验（此前只校验 `DEFAULT_CFG`，顺序被改会静默错位）。
- 新增 `tools/chrome-path.js`：自动解析 Program Files / Program Files (x86) / `LOCALAPPDATA` 下的 Chrome；
  `install-test` 的临时 profile 改用系统临时目录，不再在仓库同级留下 `.chrome-install-profile-*`。
- `package.json` 的 Node engines 改为 `>=22`（CDP 工具使用全局 `WebSocket`）；`npm run check` 覆盖全部 tools。
- 弹窗：站点/总开关/文件页面开关变化后，等 agent 写完 marker 再自动刷新当前页；`file://` 页面不再显示
  “当前页面不支持”。

### 测试

- `npm test` 从 49 项扩到 **64 项**：新增 Proxy 函数形状、重复 listener、`isTrusted` GPD、hotkeys 过滤、
  `window.blur`、无 marker 不自武装、已武装页热更新、named property 边界等断言。
- `tests/detector.html` 扩到 **17 项**：新增“同一 listener 注册两次只触发一次”“isTrusted 的 GPD 不抛”。
- Chrome 127 + Firefox 161 真机均 17/17；`install-test` 的冻结、真实按键、假全屏链路通过；
  Firefox Marionette 首次加载写 marker、刷新后 17/17、切标签、弹窗读写全部通过。

## 1.3.1

侧载（sideload）扩展不会自动更新，这一版把"怎么知道有新版本、怎么升"补上。

- **弹窗显示版本号**：底部一行 `v1.3.1`，旁边是「检查更新」链接，点开直接到 Releases 页
  （只是链接，不发任何网络请求）
- **`tools/update.ps1`**：Windows 一键更新脚本。对比本机已装版本与 GitHub 最新 Release，
  有新版就下载 chrome zip、替换扩展目录、保留 `.bak` 备份，最后提示去 `chrome://extensions` 点刷新；
  加 `-CheckOnly` 只检查不安装，`-Dest` 可指定别的安装目录
- README 新增「如何知道有新版本 / 如何升级」一节，列了三条渠道

## 1.3.0

这一版加上 Firefox 支持，并修掉三处实测发现的问题。`src/` 仍是同一份，浏览器差异只在 manifest。

### 修复

- **首次加载时 marker 键对页面可见**：新标签第一次加载时，marker 由 agent 在 hook 启动之后写入，
  启动扫描看不到它，页面于是能枚举到一个 `k<8hex>` 的可疑键（既没被 `hideMarker()` 隐藏，
  也躲不过 `key()` / `length` 遍历）。现在收到配置后会重新认领该键再隐藏。
  实测：新标签首次加载后页面枚举 `sessionStorage` 结果为空。
- **配置通道读不到负载时会误武装**：Firefox 里 `detail` 读取失败（权限拒绝 / `cloneInto` 失败）时，
  原逻辑会落到 `applyConfig(null, null)`，内部按 `cfg.arming` 直接置为武装，
  等于给用户没启用的站点开启保护。现在只有真正读到负载才应用。
- **火狐测试漏了假全屏**：`firefox-test.js` 之前只跑页面自测项，假全屏两项恒为“未请求，跳过”。
  已补上点击请求 / 退出全屏、`:fullscreen` 一致性、退出后仍视为全屏三项断言。

### Firefox 支持

- 同一份 `src/` 可直接构建成 Firefox 扩展（`npm run build:firefox`），
  并用 `npm run test:firefox` 走 Marionette 真机验证（不需要 geckodriver）。
- **Firefox manifest**：移除 `minimum_chrome_version`；加 `browser_specific_settings.gecko`
  （id / `strict_min_version: "128.0"` / `data_collection_permissions` 声明）、`host_permissions`、
  `action.default_icon`。`content_scripts` 的 `world: "MAIN"` 原样保留。
- **跨 world 配置通道修复（Firefox）**：content script 派发的 `CustomEvent.detail` 属于扩展
  compartment，页面（MAIN world）读 `detail.s` 会抛 `Permission denied to access property "s"`，
  导致刷新后的异步配置下发失效。agent 现在先用 `cloneInto` 把 detail 克隆进页面 realm；
  Chrome 没有 `cloneInto`，行为不变。
- **真机验证**：Firefox 161 headless + Marionette，扩展临时安装 → 写入站点开关 → 自测页
  **15/15**；首次加载（只靠 CustomEvent 异步下发）同样 15/15；切到新标签页再切回后，
  页面侧的 `visibilitychange` / `blur` 计数仍为 0；弹窗渲染 16 个开关、
  `chrome.storage` / `chrome.tabs` 回调可用、开关改动能写回 storage；假全屏链路通过。
- **打包**：`tools/build-chrome.js`（默认只打运行时文件，`--with-dev=1` 才带 tests/tools）与
  `tools/build-firefox.js`（生成目录 + xpi），两者共用内置最小 ZIP 写入器；
  Firefox 产物通过 `web-ext lint`（0 error）。

### 已知限制

- `about:debugging` 的临时载入在 Firefox 重启后失效；长期使用需要签名 xpi，
  或 Developer Edition + `xpinstall.signatures.required = false`。
- 隐私窗口需要用户在 `about:addons` → 权限里自行允许，否则隐身窗口内不注入。
- `strict_min_version: 128` 搭配 `data_collection_permissions` 会产生 2 条 web-ext warning
  （该字段 Firefox 140 才引入）；要消掉就 `--min-firefox=140.0` 重新构建。


## 1.2.2

修复远程终端“连接状态为绿色、终端区域却完全空白”的兼容性问题。

- **前台恢复原生计时语义**：`workerTimers` 不再把可见页面的 `setTimeout` / `setInterval` /
  `requestIdleCallback` 转给 Worker；只有原生 `document.hidden === true` 时才尝试后台保活。
  React、xterm 与 WebSocket 的前台渲染时序因此保持不变。
- **CSP 异步拒绝回退**：部分站点的 CSP 会让 `new Worker(blob:)` 先返回对象、随后再触发
  `error`。现在捕获 `error` / `messageerror`，终止失效 Worker，并把仍在等待的一次性及循环任务
  转回原生计时器；迟到的旧 Worker 消息不会重复执行。
- **回归测试**：假 DOM 新增前台原生计时与 Worker 故障回退断言；真实 Chrome 使用原始考试前端 +
  本地模拟双 SSH/WebSocket 终端复测，默认配置下两个终端均显示连接信息与 Shell 输出。

## 1.2.1

- 增加 UTF-8 编码检查与 Chrome 扩展安装测试的版本兼容回退。

## 1.2.0

这一版的主题是**“让页面看不出自己被接管”**。1.1.0 的功能是对的，但痕迹太多：只要页面按常规写法
做几次自检，就能确定自己处在一个被改过的环境里。

### 关键缺陷修复（功能）

- **`document.onfullscreenchange` 属性写法完全收不到事件**：1.1.0 把 `on*` 处理器一律改成“只存不装”，
  于是一年内最常见的写法（`document.onfullscreenchange = fn`）拿不到合成事件，页面永远卡在
  “请进入全屏”。现在属性处理器与 `addEventListener` 走同一套过滤逻辑。
- **`document.body.onmouseout` / `documentElement.onmouseleave` 不在接管范围内**，页面用元素级
  `on*` 就能拿到真实的“鼠标离开”。现在这四个鼠标属性通过 `HTMLElement.prototype` 接管，元素在
  `document_start` 还不存在也没关系。
- **`requestPointerLock()` 返回值类型**：假锁定时返回 `Promise`，与 Chrome 111+ 一致，不再让
  `.then()` 抛 TypeError。
- **未启用站点的原生语义**：`window.onbeforeunload` 一类属性在“扩展已装但本站没开”时会把赋值
  原样交还浏览器，离开确认弹窗不会消失。
- **`window.blur()`** 在武装时不再真的抢走焦点。

### 可探测性加固

- **不再丢弃监听器，改为“只有真实事件被吞”**：页面 `dispatchEvent` 的合成事件全部照常送达。
  “注册监听 → 自己派发一次 → 看计数器”这种探针再也测不出异常（这正是 1.1.0 最大的破绽）。
- **合成事件的 `isTrusted` 能读到 `true`**：Chrome/Firefox 里 `isTrusted` 是 `[LegacyUnforgeable]`，
  改 `Event.prototype` 没用；交给页面处理器时换一层 `Proxy`，`instanceof` / `type` / `target` 全都正常。
- **原生性逐项对齐**：访问器与方法的 `name`、`length`、`toString()` 与浏览器原生值一致
  （`function get hidden() { [native code] }`、`addEventListener.length === 2`）。
- **`__DFG_HOOK__` 默认不存在**：并入新的 `exposeApi` 模块，默认关闭；也不再往 `documentElement`
  写 `data-dfg` 属性。
- **配置通道改名 + 随机化**：静态名只在首次加载用一次；之后用每个安装随机生成的 token 通道。
- **同步 marker 变成“随机名字 + 隐藏读取”**：`sessionStorage` 里的键名每次安装随机生成（`k` + 8 位
  随机 hex），hook 靠值的形状认领；`getItem` / `setItem` / `key()` / `length` 对这个键全部隐身。
  历史版本遗留的 `__dfh` / `__vs` 会被自动清理。
- **假全屏自洽**：`innerWidth/innerHeight`、`outerWidth/outerHeight`、`screenX/screenY`、
  `Element.matches(':fullscreen')`、`Document.querySelector(':fullscreen')`、
  `webkitIsFullScreen` 全部跟着切到“已全屏”。
- 删掉了 `oncontextmenu` / `oncopy` 等一批“ghost 化”补丁 —— `preventDefault` 已经失效，
  多改一个属性就多一处指纹。

### 新增模块

- `workerTimers` 改为**默认开启**（后台标签页被节流到 1s/60s 本身就是“你没在看”的证据），
  并顺带接管 `requestIdleCallback`。
- 新增 `pointerLock`：`pointerLockElement` 恒非空，`exitPointerLock()` 无效。

### 测试

- `npm test` 从 22 项扩到 **44 项**，新增“合成事件必须送达 / 真实事件必须被吞 / getter 原生性 /
  body 级 onmouseout / `:fullscreen` 一致性 / marker 隐身 / 默认无全局”。
- 新增 `npm run check` 里的 `tools/config-sync.js`：校验 hook / agent / popup 三处模块表
  的键名、顺序、默认值、版本号，防止位图配置错位（这次就抓到了 `hud` 与 `pointerLock` 顺序不一致）。
- 新增 `tools/probe.js`（真机探针）与 `tests/probe.html`（20 项取证页）：用 CDP 把 hook 注入
  真实 Chrome 的 `document_start`，输出“页面能看到什么”，可与 `--nohook=1` 的原生基线逐项对比。
- 新增 `tools/install-test.js`（**真安装**验证）：用 CDP `Extensions.loadUnpacked` 把扩展装进一次性
  profile，走完“弹窗写开关 → 打开自测页 → 刷新 → 点页面自己的全屏按钮 → 冻结 → 真实按键”全流程，
  无需 `--load-extension`（Chrome 137+ 已移除该参数）。实测 15/15、假全屏自洽、真实按键被吞。
- 弹窗修复：在 `chrome-extension://` 等非网页环境下不再把扩展 ID 当“本站”显示。
- `tests/detector.html` 扩到 **15 项**，其中第 9 项就是“自派发探针”。

## 1.1.0

首个公开发布版本，相比内部试用版的变化：

### 行为修正

- **全屏改为“放行事件 + 状态永远是已进入”**：此前直接丢弃 `fullscreenchange` 注册，会让依赖
  `document.fullscreenElement` 决定 `isFullscreen` 的页面永久卡在“请进入全屏”。现在事件照常派发，
  但处理器读到的 `fullscreenElement` 恒非空，页面只会进入“已全屏”分支；`requestFullscreen()` 时补发
  一个合成 `fullscreenchange`，让页面立刻解锁。
- **新增 `hotkeys` 模块**：丢弃页面在 `document` 捕获阶段注册的 `keydown`，避免 F5/F11/F12/Ctrl+R/Ctrl+W
  被记成“拦截快捷键”一类违规事件。元素级（终端输入框）的按键监听不受影响。

### 工程

- 目录拆分为 `src/`、`ui/`、`tests/`、`tools/`
- 移除硬编码的目标站点，改为按站点开关（`chrome.storage`），默认不启用任何站点
- 新增 `npm run check`、`npm test`（22 项断言）、`tools/e2e.js`（CDP 真机测试）
- 自测页扩展到 13 项，新增“全屏事件只会被读成进入”“document 捕获阶段按键被拦”两项
- 新增 MIT 许可、CI 工作流

## 1.0.0

- 主世界补丁层：可见性、焦点、全屏、鼠标离开、控制台、离开拦截、右键复制、快捷键
- 隔离世界配置下发 + `sessionStorage` 零时差武装
- 12 个模块开关、弹窗 UI、自测页
