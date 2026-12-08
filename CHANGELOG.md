# 更新日志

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
