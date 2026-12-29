# DFG 焦点守护

> 一个 Manifest V3 浏览器扩展：让页面**始终认为**标签页可见、窗口有焦点、仍在全屏、鼠标没离开、控制台没打开。
> 用来在“监考/考试类页面”旁边正常使用别的工具，而不触发它的切屏、失焦、退出全屏告警。

- 纯前端、无后台、**不联网**，权限只有 `storage` 和 `tabs`
- 默认**不对任何站点生效**，按站点单独开关
- 17 个模块可单独开关，三层自测（Node 单测 82 项 hook + 17 项 agent + 10 项 popup + 真机探针 + 浏览器自测页 17 项）

---

## 目录

- [它拦的是什么](#它拦的是什么)
- [为什么看不出被改过](#为什么看不出被改过)
- [安装](#安装)
- [使用](#使用)
- [工作原理](#工作原理)
- [自测](#自测)
- [已知边界](#已知边界)
- [目录结构](#目录结构)
- [开发](#开发)
- [许可](#许可)

---

## 它拦的是什么

| 页面想做的事 | 页面实际看到的结果 |
|---|---|
| `document.hidden` | `false` |
| 同源 `blob:` / `data:` iframe 里读真实可见性 | Chrome 下同样被接管（`match_origin_as_fallback`）；Firefox 不支持该键，blob 帧仍能看到真实状态 |
| `document.visibilityState` | `'visible'` |
| `document.addEventListener('visibilitychange')` | 注册成功、合成事件也送达，但**真实的**切换事件永远不会触发 |
| `document.onvisibilitychange = fn` | 同上，属性写法一样生效 |
| `window.addEventListener('blur')` / `window.onblur` | 同上，切窗口不报警 |
| `document.hasFocus()` | `true` |
| `document.fullscreenElement` | 页面请求全屏后恒非空（永远“还在全屏”） |
| `document.exitFullscreen()` | 进入假全屏后无效果；从未请求过时保持原生（不会凭空把页面设成“已全屏”） |
| `document.addEventListener('fullscreenchange')` / `document.onfullscreenchange` | 事件照常派发，但那一刻 `fullscreenElement` 恒非空 → 页面只会读成“进入全屏”（事件改为异步派发，贴近原生） |
| `element.requestFullscreen()` | 只做标记（默认不进真全屏），并补一个合成 `fullscreenchange` 让页面把状态置为“已全屏” |
| `:fullscreen` 伪类 / `querySelector(':fullscreen')` / `innerWidth === screen.width` | 假全屏时一起“已全屏”，页面自己的判定条件不会互相矛盾 |
| `document`/`body` 级 `mouseleave` / `mouseout` / `pointerleave` | 只在指针**真的离开文档**时拦截，文档内部的移动照常派发（下拉菜单、tooltip 正常） |
| `outerWidth - innerWidth > 160`（控制台特征） | 差值恒为 8 / 86；假全屏时直接等于屏幕尺寸 |
| `console.log(obj)` + getter 陷阱 | 武装时 `console.*` 是空操作 |
| `beforeunload` / `unload` / `pagehide` | 不派发，不弹“确定离开” |
| `contextmenu` / `copy` / `paste` 的 `preventDefault()` | 无效，右键与复制恢复 |
| F12 / Ctrl+Shift+I / Ctrl+U 的 `preventDefault()` | 无效 |
| `document` **捕获阶段**监听 `keydown`（F5/F11/F12/Ctrl+R/Ctrl+W） | 只有这几个键的真实事件不送达；普通按键照常送达（合成事件一律送达） |
| `document.pointerLockElement` / `exitPointerLock()` | 页面请求后恒非空、退不出来，切窗口不丢锁 |
| `screen.isExtended` / `screen.availWidth` / `screen.availLeft` / `window.screenLeft` | 武装时 `isExtended` 为 false；假全屏时可用区域对齐当前屏、窗口偏移归零（Chrome；Firefox 部分属性缺失） |
| 假全屏后的合成 `fullscreenchange` | 默认补发；关掉「合成全屏事件」模块后不补发（`fullscreenElement` 仍非空） |
| `window.blur()` | 无效 |
| 后台标签页定时器被节流到 1s/60s | 仅在原生页面隐藏时由 Worker 接管；前台保持原生，CSP 拒绝 Worker 时自动回退 |
| 后台 `requestAnimationFrame` 停摆 | 由 Worker 16ms 心跳续跑 |
| `fn.toString()` 反篡改检查 | 返回 `function x() { [native code] }`，且 `name` / `length` 与原生一致 |
| “注册监听 → 自己 dispatchEvent 一次 → 看计数器”探针 | 合成事件**照常送达**，探针测不出异常 |
| `event.isTrusted` 检查 | 扩展自己合成的全屏/指针锁事件也读作 `true` |

> 全屏这条是特意设计的。真实监考页普遍用 `fullscreenchange` + `fullscreenElement` 来决定 `isFullscreen`，
> 并且要求“已全屏”才允许作答；把事件整个拦掉会让它永久卡在“请进入全屏”。所以这里**放行事件、
> 让状态永远是“已进入”**：既解开闸门，又永远看不到“退出全屏”。

---

## 为什么看不出被改过

1.1.0 只是“改得对”，1.2.0 才算“改得看不出来”。四处关键设计：

**1. 不丢弃监听器，只吞真实事件。**
页面注册的处理器一律照常装上去，但包一层过滤：`event.isTrusted === true` 的真实事件按模块开关吞掉，
页面自己 `dispatchEvent` 的合成事件原样送达。于是“注册后自派发看计数器”这种最常见的反篡改探针
测到的永远是正常值（1.1.0 会直接吃掉注册，探针一测一个准）。

**2. `isTrusted` 只能绕，不能改。**
在 Chrome/Firefox 里 `isTrusted` 是 `[LegacyUnforgeable]`：它是每个事件实例自己的、不可配置的属性，
改 `Event.prototype` 完全无效。所以扩展在把事件交给页面处理器时换上一层 `Proxy`，
`isTrusted` 读作 `true`，同时 `instanceof Event`、`type`、`target`、`preventDefault()` 全部正常。

**3. 原生性逐项对齐。**
被替换的 getter/method 用 `Proxy` 包住原生函数：`name`、`length`、`toString()` 都与浏览器原生值一致
（`function get hidden() { [native code] }`、`addEventListener.length === 2`），
**没有 `prototype`、不能被 `new`**；跨 realm 的 `Function.prototype.toString` 也只返回 `[native code]`，
不会把 hook 源码读出来。`isTrusted` 的 `getOwnPropertyDescriptor` 现在会原样转发，不再抛 TypeError。

**4. 不在未启用站点上留东西，武装信息只放同源 localStorage。**
没有 `window.__DFG_HOOK__`（要开 `调试接口` 模块才有）、没有 `data-dfg` 属性、没有可疑全局变量。
站点没启用时 hook 在 `document_start` 读完 marker 就直接返回：**一行补丁都不打**。

启用后，agent 把 `武装位 + 17 位模块位图` 写进同源 `localStorage` 的随机键（新标签页也能零时差武装），
hook 对这个键的 `getItem` / `setItem` / `key()` / `length` 全部隐身；但 `Object.keys()` / `storage[key]`
这类 named property 访问仍能看到它（`sessionStorage` 也一样），见[已知边界](#已知边界)。
配置只在“已武装页面且模块/站点开关真的变化”时通过 `dv:s` 做热更新；正常加载不广播。
1.4.4 起 agent 每次 `apply` 还会清掉本 origin 上未命中的 marker（旧 key、`__vs`/`__dfh`、旧安装残留），
已启用只保留当前 `mkey`，未启用时全删；非 marker 形状的页面数据不动。

---

## 安装

### 方式 A：加载已解压的扩展（推荐，长期有效）

1. 下载本仓库（`git clone` 或 Code → Download ZIP 后解压）
2. 打开 `chrome://extensions`（Edge 是 `edge://extensions`）
3. 右上角打开 **开发者模式**
4. 点 **加载已解压的扩展程序**，选择本仓库根目录（含 `manifest.json` 的那一层）
5. 建议把图标固定到工具栏，方便随时开关

### 方式 B：用启动参数加载（不需要开发者模式）

```bat
chrome.exe --load-extension="C:\path\to\dfg-focus-guard"
```

把这条命令写进 Chrome 快捷方式的“目标”里即可。注意：

- 用这种方式启动时，如果 Chrome 已经在运行，参数不会生效，要先完全退出 Chrome
- **双击 `.html` 文件、从聊天软件里点链接等唤醒的 Chrome 不带这个参数，扩展会整个消失**；遇到时完全退出 Chrome，再从带参数的快捷方式打开即可。想长期稳定请用方式 A
- Chrome 137 起官方移除了 `--load-extension`，新版本请用方式 A（步骤见 [docs/install-without-flag.md](docs/install-without-flag.md)）

### 方式 C：Firefox 128+（同一份源码，单独打包）

Firefox 版不另写一套代码：`npm run build:firefox` 用 `tools/build-firefox.js` 从同一份
`src/hook.js`、`src/agent.js`、`ui/popup.*` 生成 Firefox 专用 manifest，产物落在 `dist/`
（产物目录里另带一份 `README.firefox.md`）：

- `dist/firefox/` —— `about:debugging#/runtime/this-firefox` → **临时载入附加组件**，选中里面的 `manifest.json`
- `dist/dfg-focus-guard-firefox.xpi` —— 提交 addons.mozilla.org 做 unlisted 签名，
  或在 Developer Edition / Nightly（`xpinstall.signatures.required=false`）里直接安装

`content_scripts.world: "MAIN"` 需要 Firefox 128+，manifest 已用 `strict_min_version` 拦住更低版本。
`file://` 页面还要在 `about:addons` → 该扩展 → **权限** 里打开“访问文件网址”，再刷新页面。
真机验证见下方“自测”一节的 `firefox-test.js`。

Firefox 特有的三个注意点：

- **临时载入重启即失效**：`about:debugging` 里载入的扩展在 Firefox 关闭后消失，每次都要重新载入。
  长期用请走 xpi 签名（AMO unlisted 免费）或 Developer Edition 关掉签名校验。
- **隐私窗口**：默认不注入。需要在 `about:addons` → 该扩展 → **详情** 里勾选“在隐私窗口中运行”。
- **`strict_min_version: 128`** 搭配 `data_collection_permissions` 会让 `web-ext lint` 出 2 条 warning
  （该字段 Firefox 140 才引入），不是错误；要消掉就 `node tools/build-firefox.js --min-firefox=140.0`。

两个浏览器共用一套源码，打包也共用一套工具：

```bash
npm run build          # = build:chrome + build:firefox
npm run build:chrome   # 默认只打运行时文件；--with-dev=1 连 tests/tools 一起打
npm run build:firefox  # 生成 dist/firefox/ 与 dist/*.xpi
```

---

## 更新（侧载扩展不会自动更新）

这一点要先讲清楚：**「加载已解压的扩展程序」装进去的扩展，Chrome/Edge 永远不会自动升级**，
`--load-extension` 同理。浏览器只在扩展商店或带 `update_url` 的自托管 CRX 上才做自动更新。
所以「有新版本」这件事必须靠外部渠道知道。

### 怎么知道有新版本

| 渠道 | 做法 | 适合 |
|---|---|---|
| 弹窗版本号 | 点插件图标，底部显示 `v1.4.7`，旁边「检查更新」直接打开 Releases 页 | 想知道自己装的是哪版 |
| GitHub Watch | 仓库页 **Watch → Custom → Releases**，之后每个 Release 会发邮件 | 想被通知（推荐给同学） |
| 更新脚本 | `tools/update.ps1 -CheckOnly`，会打印「已装版本 / 最新版本」 | Windows，想一条命令查 |

### 怎么升级

**手动（所有平台）**

1. 打开 [Releases](https://github.com/selenium-jbh/dfg-focus-guard/releases)，下载最新的
   `dfg-focus-guard-chrome.zip`（Firefox 用 `.xpi`）
2. 解压，**整体覆盖**原来那个目录（`chrome://extensions` 里能看到扩展的“来源”路径）
3. 回到 `chrome://extensions`，点该扩展卡片上的 **刷新** 图标；用 `--load-extension` 启动的，重启 Chrome
4. 站点开关和模块设置保存在 `chrome.storage` 里，**不会丢**；`localStorage` 里的 marker 会在刷新后重新生成（旧版 `sessionStorage` 标记会被自动清理）

**一键（Windows）**

```powershell
# 在仓库目录里
powershell -ExecutionPolicy Bypass -File tools\update.ps1            # 检查 + 安装
powershell -ExecutionPolicy Bypass -File tools\update.ps1 -CheckOnly # 只检查
powershell -ExecutionPolicy Bypass -File tools\update.ps1 -Dest "D:\somewhere\guard-ext"  # 装在别处
```

脚本会比对 `manifest.json` 里的版本与最新 Release，下载 zip、替换目录、把旧版备份成 `<目录>.bak`，
最后提示你去点刷新。**不联网做任何上报**，只读 GitHub 的 Releases API。

### Firefox 的更新是另一套

- `about:debugging` 临时载入：Firefox 一关就没了，每次重开都要重新载入（不存在“升级”，只有“重新装”）
- 走 [AMO unlisted 签名](https://addons.mozilla.org/developers/) 的 xpi：**AMO 会做自动更新**，
  这是唯一真正“自动升级”的路径，同学装一次就不用再管


---

## 使用

1. 打开目标站点，点一次工具栏图标（Chrome 会就此授予该标签的访问权限）
2. 在弹窗里打开 **本站启用**（总开关 `开关` 需要是打开的）
3. **刷新页面**——从第二次加载起，页面第一个字节执行时就已经武装完毕
4. 之后切标签、切窗口、Alt+Tab 都不会触发告警；如果页面要求“进入全屏”，点它的按钮即可（不会真的占满屏幕）

如果目标站的答题内容在**子域 iframe** 里，打开「含所有子域」，并确认输入框里的基础域名
（默认按 SLD 猜，`educoder.net` 这类没问题；`foo.github.io` 这类公共后缀请手动改成
`foo.github.io`，否则会覆盖整个 `github.io`）。

弹窗里还有 17 个模块开关。个别页面如果出现输入框失焦、下拉菜单异常，优先关掉 **窗口焦点**；
如果页面用 `:fullscreen` 做布局（纯 CSS），关掉 **假全屏** 让它走真全屏。

想验证当前页面是否真的被接管：

- 弹窗里第二行会显示 **当前标签已被接管 / 未接管**（未注入时提示刷新）
- 或打开 `调试接口` 模块后，在该页控制台执行：

```js
__DFG_HOOK__.state()
// { armed: true, cfg: {...}, blocked: { visibilitychange: 1, blur: 1, ... } }
```

`blocked` 里出现的条目，就是被这个页面注册、但真实事件被吃掉的次数。

---

## 工作原理

三层，全部在 `document_start`、页面自己的脚本之前完成：

1. **主世界 API 覆盖**（`src/hook.js`，`world: "MAIN"`）
   用 `Object.defineProperty` 覆盖 `Document.prototype` / `Window.prototype` / `Element.prototype` /
   `HTMLElement.prototype` 上的访问器与方法，伪造可见性、焦点、全屏、窗口尺寸、指针锁；
   访问器的 `name` / `length` / `toString()` 同步伪装成 native。
2. **事件过滤（不是拦截注册）**
   覆盖 `EventTarget.prototype.addEventListener/removeEventListener`，把页面处理器包一层
   `isTrusted` 过滤后照常注册；`on*` 属性处理器用 setter 改成“存起来 + 受控派发”。
3. **默认行为解除**
   覆盖 `Event.prototype.preventDefault` / `returnValue`，对 `contextmenu`/`copy`/`paste`/
   `selectstart` 和 F12 等按键直接失效，让页面无法禁用右键与复制。

站点是否启用由隔离世界（`src/agent.js`）从 `chrome.storage` 读取后写到同源 `localStorage`
的一个随机键里（值 = `武装位 + 17 位模块位图`）。主世界在 `document_start` 同步扫描认领：
marker 的武装位为 1 才安装补丁，否则直接返回，未启用站点完全看不到 hook 的痕迹。
`localStorage` 同源标签共享，所以新标签页第一次加载也能零时差武装；首次启用站点时由 agent
先写 marker，弹窗会自动刷新一次让新页面武装。agent 每次 `apply` 还会清理旧 key / 旧格式 / 旧安装残留，
所以旧 marker 不会永久让已启用站点失效；当前文档如果已经错过 `document_start`，刷新一次即可。

---

## 自测

```bash
npm run check     # 语法检查 + 三处模块表/版本号一致性校验
npm test          # Node 假 DOM 单测：82 项 hook + 17 项 agent + 10 项 popup
```

真机探针（需要本机装 Chrome，会自己起静态服务器 + 拉起浏览器）：

```bash
npm run verify        # 注入 hook + agent，输出“页面能看到什么”（前后两份快照）
npm run verify:native # 不注入任何东西的原生基线，用来逐项对比
npm run install-test  # 真安装验证：CDP Extensions.loadUnpacked 装进临时 profile，
                      # 走“写开关 → 打开自测页 → 刷新 → 点全屏 → 冻结 → 真实按键”全流程
```

> `install-test` 用的是一次性 profile，**不会动你正在用的 Chrome**；结束后自动删除。
> 它是 Chrome 137+ 移除了 `--load-extension` 之后唯一能自动化“真安装”的路径。

真实浏览器自测页（17 项，覆盖和真实监考页同一套手法）：

```bash
npm run serve     # python -m http.server 8123
# 浏览器打开 http://127.0.0.1:8123/tests/detector.html
# 并在弹窗里把 127.0.0.1:8123 也打开
```

页面应显示 `17/17`；此时切到别的标签、别的窗口再回来，各项计数必须仍然是 0。

用 CDP 驱动的端到端测试（需要本机装 Chrome，且 Chrome < 137）：

```bash
node tools/make-test-ext.js . .dfg-test-ext 127.0.0.1:8123
node tools/e2e.js --ext=.dfg-test-ext --url=http://127.0.0.1:8123/tests/detector.html
```

Firefox 真机验证（Marionette，不需要 geckodriver；自己起服务器、一次性 profile、装扩展）：

```bash
npm run build:firefox     # 先生成 dist/firefox
npm run test:firefox      # 临时安装 → 写站点开关 → 自测页 → 刷新 → 切标签页 → 读弹窗
```

它会走完“装扩展 → 写站点开关 → 打开自测页 → 刷新 → 读 17 项 → 切标签页再切回 → 读弹窗”的全流程，
结束后自动删除临时 profile。`--ext` 也可以直接指向 xpi，顺带验证打包结构。

---

## 已知边界

- **`isTrusted` 之外的时序特征**：扩展能把 `isTrusted` 读到 `true`（通过 Proxy），但
  `event instanceof Event` 之下的**内部槽**仍然是真的合成事件；页面如果做极端自省
  （比较 `structuredClone`、跨 realm 传递事件对象）仍可能看出差别。
- **存储枚举**：`getItem` / `key()` / `length` 已对 marker 隐身，但 `Object.keys(localStorage)` /
  `Object.getOwnPropertyNames(localStorage)` / `localStorage[key]` 这类 named property 访问
  仍能看到随机键名和完整值（v3 是 `dg` + 12 位 hex，编码的是武装位 + 17 位模块位图）。
- **marker 编码不是机密性**：1.4.2 的 `dg` 只是固定 XOR + 校验，算法在开源代码里，页面可以解出配置，
  也可以直接枚举 2^17 种组合；它只降低“一眼可读”的程度，不能当作“页面不知道配置”的安全边界。
- **marker 可被页面伪造 / 旧安装残留**：1.4.4 起 agent 每次 `apply` 都会清掉本 origin 上
  `k<8hex>` / `__vs` / `__dfh` 里除当前 `mkey` 外的 marker，未启用时全删；所以旧安装/页面预埋的
  0 marker 不会永久让站点失效。但页面如果在 agent 跑完之后再写、或在 unload 时写，下一次加载仍可能
  “第一帧不武装”，刷新一次即可恢复；无法防一个持续在每轮加载里清 storage 的页面。
- **已启用站点的配置事件**：`dv:s` 只在“hook 启动时已武装且配置真的变化”时派发（弹窗改模块 / 关闭站点）。
  页面在这个站点上可以监听它；正常加载不会广播。
- **通配符站点的 SLD 启发式**：`ui/popup.js` 用一张很小的 SLD 表猜基础域名，常见域名（如
  `educoder.net`）没问题，但 `foo.github.io` 会猜成 `*.github.io`、`foo.gob.mx` 会猜成
  `*.gob.mx`，一键“含所有子域”会覆盖不相关站点。1.4.4 起弹窗多了一个可编辑的基础域名输入框，
  GitHub Pages / 多级公共后缀请手动改成 `foo.github.io` 之类；精确站点项为 `false` 时仍然优先关闭。
- **多屏伪装是部分覆盖**：`screen.isExtended` 在武装时压 false（与 fullscreen 模块无关）；
  `screenX/screenY/screenLeft/screenTop` 自 1.4.7 起**武装即归零**（不再等假全屏，副屏窗口偏移在
  进全屏前也不泄露——代价是单屏未全屏时窗口坐标也从 0~10 变成 0）；`availWidth/Height/Left/Top`
  仍只在**假全屏**后对齐主屏；`screen.width` 是当前屏而不是主屏；Firefox 可能没有
  `isExtended`/`availLeft`。
- **`fsEvent` 关闭的副作用**：页面如果靠 `fullscreenchange` 事件设置 `isFullscreen`，关掉
  “合成全屏事件”后会停在“未全屏”，即使 `fullscreenElement` 非空；这是该开关的预期取舍。
- **键盘覆盖是白名单**：`hotkeys` 只在 document 捕获阶段吞真实事件，且仅限 F5/F11/F12、Ctrl+R/W、
  Ctrl+Shift+I/J/C/K、Alt+←/→。`Ctrl+C/V/X/A` 等其余按键照常送达页面——如果监考方把“复制/粘贴”
  本身记作违规，扩展拦不住（`clipboard` 模块只是解除页面对右键/复制的封锁，不等于隐藏这些事件）。
- **`document.activeElement` 轮询不在覆盖范围**：只伪造了可见性/焦点/全屏读数，没有改焦点元素；
  页面若用 activeElement 是否落到 body 之类的方式推断失焦，可能看出差别。
- **跨 realm 的 `toString`**：被 Proxy 包住的原生函数在干净 realm 里调用会返回 `function () { [native code] }`，
  不含源码，但缺少函数名；与真正原生函数的 `function hasFocus() { [native code] }` 对比仍是一个细微特征。
- **`isTrusted` 描述符**：`Object.getOwnPropertyDescriptor(e,'isTrusted')` 不再抛错，但拿到的
  `descriptor.get.call(e)` 仍会读到 `false`（不可配置的实例访问器无法替换）。
- **原型自省**：所有补丁都在原型上，页面仍可把 `Object.getOwnPropertyNames(Window.prototype)`
  与干净 iframe 对比，看到同名但不同的函数对象。这是任何主世界注入方案的天花板。
- **`isTrusted` 事件与合成事件混用**：页面若严格区分“自己派发的”与“扩展派发的”，仍可通过
  `WeakSet` 记录自己 dispatch 过的对象来推断。
- **纯 CSS `:fullscreen` 规则**：JS 侧已经自洽，但浏览器真实的全屏状态不会变，`:fullscreen` 的
  **样式表规则**不会应用。页面若靠 CSS 拉伸布局，画面可能不是它预期的样子（功能不受影响）。
- **首次启用后的第一次加载**：marker 由 agent 在页面加载后写入；弹窗会自动刷新一次，刷新后的页面才武装。
  如果绕过弹窗直接打开一个从未记录过 marker 的新站点，第一次加载不保护，需手动刷新。
- **旧安装残留的第一次加载**：1.4.4 会在第一次加载里清掉旧 marker，但当前文档的 hook 已经错过
  document_start，所以仍需再刷新一次；第二次加载起正常武装。
- **服务端判断**：答题节奏、心跳时间戳、IP/UA 变化这类，DOM 层碰不到
- **媒体流**：摄像头、麦克风、屏幕共享、人脸识别
- **原生客户端**：只能在浏览器页面里生效，Electron/客户端不行
- **跨域 iframe**：扩展对任意 http/https 站点都能注入，但需要你在那个域名上也打开开关
- **真实指纹**：故意做时序测量（`debugger` 前后 `performance.now()` 差值）的页面无法完全掩盖
- **`file://` 页面**：需要在扩展详情里额外打开“允许访问文件网址”（弹窗里另有 `file://` 自动启用开关）。
  Firefox 在 `about:addons` → 该扩展 → **权限** 里打开“访问文件网址”，授权后需刷新页面
- **Firefox 的 `blob:` / `data:` 子帧**：Firefox 不支持 `match_origin_as_fallback`；
  Chrome 下这些帧同样被接管，Firefox 下仍可看到真实状态
- **Firefox 的 `about:blank` 子帧**：Firefox 128 起才支持 `content_scripts.world: "MAIN"`；
  更低版本不会加载（manifest 已用 `strict_min_version: "128.0"` 拦截）

---

## 目录结构

```
manifest.json          MV3 清单
src/hook.js            主世界：全部补丁（核心）
src/agent.js           隔离世界：读 storage → 写 localStorage marker（同源标签共享）
ui/popup.html|css|js   弹窗：总开关、站点开关、17 个模块开关、通配符基础域名、接管状态
icons/                 16/32/48/128 图标
tests/detector.html    17 项浏览器自测页
tests/probe.html       20 项取证页（真机探针用）
tools/hook-smoke.js    Node 假 DOM 单测（82 项）
tools/agent-smoke.js   agent 单测（17 项：marker 清理 / status / 通配符 / 误删回归）
tools/popup-smoke.js   弹窗单测（10 项：通配符基础域名 / 精确站点优先级）
tools/chrome-path.js   解析本机 Chrome 路径（Program Files / LOCALAPPDATA）
tools/config-sync.js   三处模块表 / 版本号一致性校验
tools/probe.js         CDP 真机探针（可对比原生基线）
tools/install-test.js    CDP 真安装验证（Extensions.loadUnpacked，临时 profile）
tools/e2e.js           CDP 端到端测试（真实 Chrome，< 137）
tools/make-test-ext.js 生成“已启用某站点”的测试副本
tools/build-chrome.js  打包 Chrome 版 zip（路径分隔符统一为 /）
tools/build-firefox.js 生成 Firefox 版（manifest 转换 + 复制 + xpi 打包）
tools/firefox-test.js  Firefox 真机验证（Marionette，一次性 profile）
tools/pem-id.js        从 PEM 私钥算扩展 ID（打包 CRX 时用）
```

---

## 开发

```bash
npm run check     # 语法 + 配置一致性
npm test          # 单测
npm run verify    # 真机探针
npm run serve     # 起本地自测服务器
```

改完 `src/` 里的文件后，在 `chrome://extensions` 里点一次该扩展的 **重新加载** 即可
（`--load-extension` 方式则重启浏览器）。

> 注意：`src/hook.js` 的 `KEYS`、`src/agent.js` 的 `DEFAULT_CFG`、`ui/popup.js` 的 `MODULES`
> 是同一张表的三份副本，**顺序即位序**。`npm run check` 会校验它们，别手改顺序。

提交前请确保 `npm run check` 和 `npm test` 都通过，详见 [CONTRIBUTING.md](CONTRIBUTING.md)。

---

## 许可

[MIT](LICENSE)。仅用于你有权限操作的环境（自己的设备、自己的页面、或获授权的测试/演练）。
