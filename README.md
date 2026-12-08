# DFG 焦点守护

> 一个 Manifest V3 浏览器扩展：让页面**始终认为**标签页可见、窗口有焦点、仍在全屏、鼠标没离开、控制台没打开。
> 用来在“监考/考试类页面”旁边正常使用别的工具，而不触发它的切屏、失焦、退出全屏告警。

- 纯前端、无后台、**不联网**，权限只有 `storage` 和 `tabs`
- 默认**不对任何站点生效**，按站点单独开关
- 13 个模块可单独开关，两层自测（Node 单测 + 真实浏览器自测页）

---

## 目录

- [它拦的是什么](#它拦的是什么)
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
| `document.visibilityState` | `'visible'` |
| `document.addEventListener('visibilitychange')` | 注册被丢弃，永远不会触发 |
| `document.onvisibilitychange = fn` | 赋值成功，但永远不会被调用 |
| `window.addEventListener('blur')` / `window.onblur` | 同上，切窗口不报警 |
| `document.hasFocus()` | `true` |
| `document.fullscreenElement` | 恒非空（永远“还在全屏”） |
| `document.exitFullscreen()` | 无效果，且不改变上面的状态 |
| `document.addEventListener('fullscreenchange')` | 事件照常派发，但那一刻 `fullscreenElement` 恒非空 → 页面只会读成“进入全屏” |
| `element.requestFullscreen()` | 只做标记（默认不进真全屏），并补一个合成 `fullscreenchange` 让页面把状态置为“已全屏” |
| `document` 级 `mouseleave` / `mouseout` | 不派发（元素级保留，下拉菜单正常） |
| `outerWidth - innerWidth > 160`（控制台特征） | 差值恒为 8 / 86 |
| `console.log(obj)` + getter 陷阱 | 武装时 `console.*` 是空操作 |
| `beforeunload` / `unload` / `pagehide` | 不派发，不弹“确定离开” |
| `contextmenu` / `copy` / `paste` 的 `preventDefault()` | 无效，右键与复制恢复 |
| F12 / Ctrl+Shift+I / Ctrl+U 的 `preventDefault()` | 无效 |
| `document` **捕获阶段**监听 `keydown`（F5/F11/F12/Ctrl+R/Ctrl+W） | 这类注册被丢弃 |
| `fn.toString()` 反篡改检查 | 返回 `function x() { [native code] }` |
| `requestAnimationFrame` 间隔突变（“画面卡顿”） | 真隐藏时改由 Worker 16ms 心跳驱动 |

> 全屏这条是特意设计的。真实监考页普遍用 `fullscreenchange` + `fullscreenElement` 来决定 `isFullscreen`，并且要求“已全屏”才允许作答；把事件整个拦掉会让它永久卡在“请进入全屏”。所以这里**放行事件、让状态永远是“已进入”**：既解开闸门，又永远看不到“退出全屏”。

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
- Chrome 137 起官方移除了 `--load-extension`，新版本请用方式 A

---

## 使用

1. 打开目标站点，点一次工具栏图标（Chrome 会就此授予该标签的访问权限）
2. 在弹窗里打开 **本站启用**（总开关 `开关` 需要是打开的）
3. **刷新页面**——从第二次加载起，页面第一个字节执行时就已经武装完毕
4. 之后切标签、切窗口、Alt+Tab 都不会触发告警；如果页面要求“进入全屏”，点它的按钮即可（不会真的占满屏幕）

弹窗里还有 13 个模块开关，默认全开。个别页面如果出现输入框失焦、下拉菜单异常，优先关掉 **窗口焦点**。

想验证当前页面是否真的被接管，在该页控制台执行：

```js
__DFG_HOOK__.state()
// { armed: true, cfg: {...}, blocked: { visibilitychange: 1, blur: 1, ... } }
```

`blocked` 里出现的条目，就是被这个页面注册、但被扩展吃掉的监听。

---

## 工作原理

三层，全部在 `document_start`、页面自己的脚本之前完成：

1. **主世界 API 覆盖**（`src/hook.js`，`world: "MAIN"`）
   用 `Object.defineProperty` 覆盖 `Document.prototype` / `Window.prototype` / `Element.prototype` 上的访问器与方法，伪造可见性、焦点、全屏、窗口尺寸；同时把 `Function.prototype.toString` 伪装成 native，避免“函数被改过”的检查。
2. **事件注册拦截**
   覆盖 `EventTarget.prototype.addEventListener/removeEventListener`，按类型 + 目标 + 捕获标志决定是否丢弃注册；`on*` 属性（`window.onblur` 之类）用 setter 改成“只存不装”，页面看起来赋值成功了，其实永远不会被调用。
3. **默认行为解除**
   覆盖 `Event.prototype.preventDefault`，对 `contextmenu`/`copy`/`paste`/`selectstart` 和 F12 等按键直接失效，让页面无法禁用右键与复制。

站点是否启用由隔离世界（`src/agent.js`）从 `chrome.storage` 读取后下发；判断结果同时写进同源 `sessionStorage`，主世界在 `document_start` 同步读取，从而做到零时差武装。

---

## 自测

```bash
npm test          # Node 假 DOM 单测，22 项断言
npm run check     # 三个入口文件的语法检查
```

真实浏览器自测页（13 项，覆盖和真实监考页同一套手法）：

```bash
npm run serve     # python -m http.server 8123，服务当前目录
# 浏览器打开 http://127.0.0.1:8123/tests/detector.html
# 并在弹窗里把 127.0.0.1:8123 也打开
```

页面应显示 `13/13`；此时切到别的标签、别的窗口再回来，各项计数必须仍然是 0。

用 CDP 驱动的端到端测试（需要本机装 Chrome）：

```bash
node tools/make-test-ext.js . .dfg-test-ext 127.0.0.1:8123
node tools/e2e.js --ext=.dfg-test-ext --url=http://127.0.0.1:8123/detector.html
```

---

## 已知边界

- **服务端判断**：答题节奏、心跳时间戳、IP/UA 变化这类，DOM 层碰不到
- **媒体流**：摄像头、麦克风、屏幕共享、人脸识别
- **原生客户端**：只能在浏览器页面里生效，Electron/客户端不行
- **跨域 iframe**：扩展对任意 http/https 站点都能注入，但需要你在那个域名上也打开开关
- **真实指纹**：故意做时序测量（`debugger` 前后 `performance.now()` 差值）的页面无法完全掩盖
- **`file://` 页面**：需要在扩展详情里额外打开“允许访问文件网址”

---

## 目录结构

```
manifest.json          MV3 清单
src/hook.js            主世界：全部补丁（核心）
src/agent.js           隔离世界：读 storage → 通知 hook
ui/popup.html|css|js   弹窗：总开关、站点开关、13 个模块开关
icons/                 16/32/48/128 图标
tests/detector.html    13 项浏览器自测页
tools/hook-smoke.js    Node 假 DOM 单测
tools/e2e.js           CDP 端到端测试（真实 Chrome）
tools/make-test-ext.js 生成“已启用某站点”的测试副本
tools/pem-id.js        从 PEM 私钥算扩展 ID（打包 CRX 时用）
```

---

## 开发

```bash
npm run check     # 语法
npm test          # 单测
npm run serve     # 起本地自测服务器
```

改完 `src/` 里的文件后，在 `chrome://extensions` 里点一次该扩展的 **重新加载** 即可（`--load-extension` 方式则重启浏览器）。

提交前请确保 `npm run check` 和 `npm test` 都通过，详见 [CONTRIBUTING.md](CONTRIBUTING.md)。

---

## 许可

[MIT](LICENSE)。仅用于你有权限操作的环境（自己的设备、自己的页面、或获授权的测试/演练）。
