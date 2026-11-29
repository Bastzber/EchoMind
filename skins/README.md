# 皮肤包（skins/）

四款半透明毛玻璃皮肤，安装位置：`%APPDATA%\EchoMind\skins\<id>\`（`theme.json` + `theme.css`）。
软件里「设置 → 皮肤」会直接列出来，点一下就切换，不需要改代码、不需要重打包。

| 目录 | 名字 | 说明 |
|---|---|---|
| `aurora-cool` | 流光 · 冷 | 紫 / 青 / 薄荷光斑，34 秒缓慢漂移；body 压深色纱，玻璃面板透出流光 |
| `aurora-warm` | 流光 · 暖 | 琥珀 / 玫红 / 落日金，64 秒；同一套玻璃结构，暖色调 |
| `clear-veil` | 透视 · 轻纱 | 桌面/壁纸直接透出来（体感最透），文字加投影保证可读 |
| `clear-smoke` | 透视 · 烟灰 | 比轻纱压暗一档，仍能透桌面，可读性优先 |

## 技术说明

- 皮肤只允许覆盖白名单里的 CSS 变量（`--bg-*` / `--border-color` / `--text-*` / `--accent-*` …），
  复杂效果写在 `theme.css` 里；`theme.css` 会被过滤掉 `@import` / `http(s)` 的 url / `javascript:` / `<script`。
- 流光类把光斑画在 `html` 上（`background-attachment: fixed`），`body` 压一层半透明深色
  （这样既能透出流光，又不会露出一堆桌面图标）；面板用 `backdrop-filter: blur()` 玻璃化。
- 透视类把 `body` 的 alpha 调低，靠窗口本身的 `transparent: true` 露出桌面。
- Windows 10 没有系统级 Mica/Acrylic（那是 Win11 的 `backgroundMaterial`），
  所以「连桌面一起糊」做不到；想那样得在主进程里调 Win32 `SetWindowCompositionAttribute`。
- 流光动画对 `prefers-reduced-motion: reduce` 会自动静止。
## 透视款（clear-veil / clear-smoke）的做法

整窗**只有一层纱**：纱铺在 `body` 上，其余所有面板（顶栏 / 左栏 / 工具栏 / 详情栏 / 播放条 / 列表）
一律 `background: transparent`。这样才能做到「哪里都透」，而不是列表透、侧栏黑。

分层的活儿交给 `--border-color`（1px 描边）+ 极淡的 `--bg-secondary/--bg-tertiary`（2~6% 白）+ 文字投影。

> 坑：如果给面板单独加 `background: rgba(...)`，它会在 body 的纱上再叠一层，
> 结果就是「面板那块看不见桌面、列表那块看得见」——正是这次要修的样子。

## 弹窗不透明度（必须看）

毛玻璃皮肤最容易犯的错：把弹窗（设置 / 皮肤选择 / 确认卡 / 下拉菜单）也做成半透明，
结果背后详情面板的字透上来，看着像「弹窗被挡住了」。所以四款皮肤最后都有一段兜底：

```css
#settingsModal > div, #appConfirmOverlay .ac-panel, #skinOverlay > div,
#dupModal > div, .dropdown-menu … { background: rgba(14,16,22,.97) !important; }
```

写新皮肤时照抄这段，别把弹窗也做成玻璃。
