# 参与开发

## 环境

- Node.js ≥ 18（只用于跑测试，扩展本身不需要构建）
- Chrome / Edge ≥ 111（`content_scripts[].world: "MAIN"` 需要 111+）
- Firefox ≥ 128（同样为了 `content_scripts.world: "MAIN"`；`npm run test:firefox` 只用本机 Firefox +
  Marionette，不需要 geckodriver）
- 脚本输出是 UTF-8。**Windows PowerShell 5.1 / cmd 默认按 GBK 解码**，中文会显示成乱码（文件本身没问题）。先执行一次：

  ```powershell
  [Console]::OutputEncoding = [Text.Encoding]::UTF8
  ```

  或者直接用 PowerShell 7 / Windows Terminal。

- `tools/install-test.js` 会自动选安装方式：Chrome 128+ 用 CDP `Extensions.loadUnpacked`，Chrome ≤127 回退到 `--load-extension` 启动参数。

## 目录职责

| 路径 | 职责 |
|---|---|
| `src/hook.js` | 主世界补丁层。**页面脚本执行之前**跑，所有伪造与拦截都在这里 |
| `src/agent.js` | 隔离世界。读 `chrome.storage`，判断本站是否启用，下发给 hook |
| `ui/popup.*` | 弹窗 UI 与存储读写 |
| `tests/detector.html` | 浏览器自测页，17 项检查和真实监考页同一套手法 |
| `tools/*` | 测试与打包辅助脚本，不进扩展产物 |

## 代码约定

- `src/hook.js` 跑在页面主世界，主体保持 **ES5 风格**（`var`、`function`，`Proxy` 这类非它不可的特性除外），不要引入 `let/const`、箭头函数、可选链——它面对的是未知页面，越少依赖越安全
- 每个补丁单独 `try/catch` 包裹：单个 API 覆盖失败不能让整个脚本挂掉，否则页面会退化成“完全没保护”
- 覆盖访问器/方法后统一用 `mimic()` 登记，`Function.prototype.toString` 会为它们返回 `[native code]`
- 只在确有必要时增加“拦截某类事件”：拦截越多，越可能打坏目标页面的正常 UI。新增拦截请同步补一条 `tests/detector.html` 的自测项

## 提交前

```bash
npm run check   # 语法 + 三处模块表/版本一致性
npm test        # 79 项 hook + 15 项 agent + 10 项 popup 断言
```

涉及事件拦截或全屏逻辑的改动，再跑一遍浏览器自测页：

```bash
npm run serve
# 打开 http://127.0.0.1:8123/tests/detector.html，并在弹窗里启用 127.0.0.1:8123
# 必须是 17/17，且切标签、切窗口后计数保持 0
```

## 提 PR

- 一个 PR 只做一件事
- 说明“解决了什么问题 + 怎么验证的”，附上自测页结果截图更好
- 不要提交个人信息：具体站点地址、cookie、本机绝对路径、打包出的 `.crx`/`.pem`
