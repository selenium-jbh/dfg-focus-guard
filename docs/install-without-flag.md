# 无启动参数安装（Chrome 137 及以后）

Chrome 137 起官方移除了 `--load-extension`，快捷方式里的参数会被忽略。这时改用「加载已解压的扩展程序」。

本机已经**把开发者模式打开了**（`Preferences` 里 `developer_mode: true`，重启后仍保持），所以到时候只剩三步：

1. 地址栏打开 `chrome://extensions`
2. 点 **加载已解压的扩展程序**
3. 选中扩展目录 → 点 **选择文件夹**

本机的扩展目录（示例，换成你自己的路径）：

```
<你的扩展目录>            # 例如 Chrome 弹窗里“来源”显示的路径
```

装好后在列表里应看到 **DFG 焦点守护 1.4.0**，且开关是开的。之后打开目标站点 → 点插件图标 → 打开「本站启用」→ 刷新页面即可。

---

## 为什么这一步没法自动做

试过并验证过以下四条路，结论如下，避免以后重复踩：

| 方式 | 结果 |
|---|---|
| `--load-extension` 启动参数 | 有效，但**每次启动都得带**；Chrome 137+ 直接移除 |
| CDP `Extensions.loadUnpacked` | Chrome 128+ 才存在；**安装不跨重启**（等价于临时装载），本机 Chrome 127 连这个域都没有 |
| 注册表外部安装（`HKCU\Software\Google\Chrome\Extensions`）+ 自签 CRX | 能装进列表，但被 Chrome 标记为「未列在 Chrome 应用商店」并**强制停用**，实测无法启用 |
| 自动化点「加载已解压」的原生文件选择器 | 该对话框是 Windows shell 对话框，不接受注入的键盘/`WM_CHAR`/`UIAutomation`；只能用真实鼠标点选目录 |

> Edge（Chromium 158）可以用 CDP 免参数装载，但同样是**会话级**，重启后扩展不在列表里，所以没有作为长期方案。

---

## 验证清单

- [ ] `chrome://extensions` 里能看到「DFG 焦点守护」，版本 1.4.0，开关为开
- [ ] 打开目标站点 → 插件图标 → 「本站启用」为开
- [ ] 刷新页面后 `document.hidden === false`、`document.visibilityState === 'visible'`
- [ ] 切到别的标签再切回，页面没有弹出任何告警
- [ ] （可选）插件图标 → 打开「调试接口」→ 控制台 `__DFG_HOOK__.state()`，`armed: true`
