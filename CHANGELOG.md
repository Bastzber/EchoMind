# Changelog / 更新日志

> 说明：本项目沿用 SoundBot 的变更记录格式（[Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)），
> 版本号遵循[语义化版本](https://semver.org/lang/zh-CN/)。测试版编号 V<n> 对应 `0.3.0-beta.<n>`。

## [0.4.0-beta.24] - 2026-12-04 (Prerelease / 预发布)

### Changed / 变更

- **整包升级到 V24**：版本号 `0.3.0-beta.23` → `0.4.0-beta.24`，构建号改为 `V24`；数据目录、库结构、更新链路都不变，V23 的更新包仍可原地升级 / Whole package bumped to V24 (`0.3.0-beta.23` → `0.4.0-beta.24`, build stamp `V24`) with the same data directory, schema and update chain
- **更新器内置到程序本体**：替换动作改由「自身 exe + `ELECTRON_RUN_AS_NODE`」的第二个进程执行，代码经命令行内联传入，不再生成 `.cmd`/`.vbs`、不经过代码页，中文安装路径下也不会静默失败；更新完成后弹出「立即重启 / 稍后重启」，不再自行退出 / The updater now runs inside the app binary itself (a second instance in Node mode with inline code), so no `.cmd`/`.vbs` round trips through a code page; it asks before restarting
- **修复路径统一为一个入口**：数据体检、工具栏同步、重复文件面板、命令面板打开的是同一个流程（扫描范围选择 → 扫描进度 → 确认修正），并支持按 sha256 的内容匹配，改名后的文件能自动接回 / All four repair entries now open one flow: pick scan scope, watch progress, confirm — with sha256 content matching so renamed files reconnect automatically

### Fixed / 修复

- **损坏文件「清完又出现」**：清理前重探时，文件能读、只有波形生成失败的条目被退回队列，索引再失败又回到列表。现在按原因分流：文件缺失与解码失败删记录，仅波形失败标记 `waveform_gave_up` 并移出损坏列表 / Broken-file cleanup no longer loops: missing or undecodable files have their records removed, while files that merely fail waveform generation are marked `waveform_gave_up` and leave the list
- **源文件改动后列表自动更新**：主进程监视库目录并上报变化，缺失的路径标为「文件缺失」，同批次内「消失 + 同大小新出现」判定为改名/移动并直接改记录路径 / The library folders are watched, so deleting or renaming files outside the app updates the list within seconds; a delete plus an equally sized new file in the same batch is treated as a rename
- **更新时误报后端崩溃**：释放 `app.asar` 占用时的 taskkill 没有标记「主动停止」，退出码 1 被记成崩溃；现在两条路径都会抑制 / Killing the backend while replacing `app.asar` no longer records a false crash report
- **修复扫描的范围真实生效**：默认只扫当前库根，其它库默认不勾选；扫描时显示「正在扫描第 N 个目录」；拉取范围不再从盘符根开始 / The repair scan now honours the chosen scope (library root by default), shows which directory it is scanning, and no longer starts from a drive root

## [Unreleased]

### Fixed / 修复

- **环境音的「远近/强弱」真正立起来了**：播放链改成 WebAudio `audio → 低通(距离) → 增益(强弱+距离) → 输出`，距离把截止频率从 **10.4 kHz 压到 1.2 kHz**（远＝闷，这才是听觉上的「远」），强弱把细节层增益拉开 2.5 倍；拿不到 AudioContext 时仍退回纯音量控制。**顺带修掉一个致命 bug**：`ambient.js` 里我新加的 `let stemsCtx` 与 `app-core.js` 同名，两个 classic script 共用全局词法作用域 → `SyntaxError: Identifier 'stemsCtx' has already been declared`，整个 `app-core.js` 不执行（`recipeState`/`renderRecipeList` 全无），表现是「拖动完全没反应」。已改名为 `stemsAudioCtx` / `stemsMixBus`，并扫了全部 73 个渲染文件确认无其它跨文件重名。另外雨天嗡声：低频搁架改成**配方级**（只风与火加），雨天/窗边听雨补 90 Hz 高通、夜晚 70、溪流 60，雨点层 `-14→-6 dB` 且 `prob 0.4→1.0`，雷声 `-8→-16 dB` —— 雨天底声 `<60Hz` 占比 **20.5% → 8.6%**，雨点频段 14.3%→19.8% / 8.9%→13.4% / The XY pad now shapes tone as well as level (WebAudio low-pass driven by distance), plus a fatal duplicate-global bug that silently stopped app-core.js from running, and the rain hum/quiet-drops rebalance
- **全部 34 条配方的四角标签按引擎真实语义重写**。引擎里 `x` 是远近（0 近 / 1 远）、`y` 是轻重（0 轻 / 1 重），面板左→右 = 近→远、上→下 = 轻→重，所以四角顺序必须是 **[左上 近·轻] [右上 远·轻] [左下 近·重] [右下 远·重]**。之前的标签是 [远·轻, 远·重, 近·轻, 近·重]，**上下轴反了**（拖到左上角写着「远处」实际引擎给的是近身）。现在全部改成 4 条一组、按真实顺序，并按素材各自命名强度轴（微风/强风、细雨/暴雨、轻步/重步、慢驶/疾驶、轻擦/用力、轻敲/重敲、轻碎/爆碎…）；`door_wood` 原来没有 labels，补上 / All 34 recipes' corner labels rewritten to match the engine's real axis order (near/far horizontally, light/heavy vertically)
- **采样拟音的图标补齐**（车辆 / 衣物摩擦 / 日常拟音 / 碰撞与转场 之前全是圆圈兜底）：`RECIPE_ICONS` 从 8 条扩到 **36 条**、`RECIPE_CAT_ICONS` 从 3 条扩到 **7 条** —— 轿车/湿路/摩托、布料/尼龙/皮革、键盘/鼠标/相机/倒水、踩冰/玻璃破碎/玻璃轻碰/呼啸、六种地面脚步，以及 10 条环境音各自的图标。实测逐类逐条检查：7 个分类 + 每条配方都渲染出真实路径（`ok(Np/Mc)`），**没有一个再落到 circle 兜底** / Filled in the missing recipe and category icons so nothing falls back to a plain circle
- **触控板四角标签改从配方的 `labels` 字段读**：之前的标签是写死在 HTML 里的「远处 · 轻步 / 重步…」，所有配方共用一套字。现在新增 `padCornerLabels()`：后端给 4 条就按「左上/右上/左下/右下」直接用；只给 2 条（像 Dayu 那种 `[强度 X 轴, 距离 Y 轴]`）就按轴拼成四角。实测环境音显示「远处 · 微风 / 远处 · 强风 / 近处 · 微风 / 近处 · 强风」，脚步是「近身 · 轻步 / 近身 · 重步 / 远处 · 轻步 / 远处 · 重步」，敲木门是「近身 · 轻柔 …」 / Pad corner labels now come from each recipe's `labels` instead of one hard-coded set
- **采样拟音：声音配方改成折叠下拉，标题不再被触控板压住**：① 标题/层信息从「绝对定位浮在顶部」改回正常文档流（`shrink-0`），触控板在剩余空间居中，层数多也不会叠字 —— 实测标题底 319px、触控板顶 396px，**无重叠**；② 「声音配方」变成一行可点开的下拉（`▸ 声音配方 4 层`），默认收起，展开后限高 150px 滚动；选中配方时自动收起并更新层数 / The layer list is now a collapsible dropdown and the recipe title sits in normal flow so the pad cannot overlap it
- **采样拟音：左侧配方改成两级分类**（对齐用户要的 V1 版式）+ **弹窗收小** + **触控板绝对居中** + **输出全部改成立体声**：① 左栏先列 7 个大类（环境音 10 / 脚步 6 / 门与开关 4 / 车辆 3 / 衣物摩擦 3 / 日常拟音 4 / 碰撞与转场 4），点进去看该类配方，顶部「‹ 全部分类」返回，并记住上次的分类；② 弹窗 `1080px → 880px`、`max-h 86vh → 82vh`，左栏 208→192px、右栏 288→248px；③ 进度条标题浮到顶部、触控板在整列里正中（实测 dx=0 dy=0，之前偏下 22px）；④ `to_wav_bytes()` 默认输出立体声 —— 新增 `to_stereo()`（右声道 9 ms Haas 延迟 + 12% 交叉混合），实测 L/R 相关度 0.13~0.26（不是双单声道，但单声道折叠也不塌）/ Recipe panel now has two-level category navigation, a smaller dialog with a perfectly centred pad, and all rendered audio is stereo
- **删掉两条旧脚步配方**（`footstep_wood` / `footstep_concrete`）：它们是从通用库按关键词随机抽样的，实测带机械底噪，而且和新增的 `step_wood` / `step_concrete`（参考素材包）重名重复。现在「脚步」只剩木板 / 林地 / 沙地 / 水泥 / 碎石 / 冰面 6 条，全部走专用素材包。配方总数 36 → **34** / Removed the two legacy footstep recipes that pulled random library samples and had mechanical noise
- **采样拟音补齐 6 个分类 / 23 条配方**（全部指向参考那套 sound-design 素材包）：**脚步**6（木板 9 个样本 / 林地 4 / 沙地 6 / 水泥 24 / 碎石 24 / 冰面 1）、**车辆**3（轿车 / 湿路 / 摩托驶过）、**衣物摩擦**3（布料 6 / 尼龙 5 / 皮革 3）、**门与开关**3（敲木门 / 门开合 / 门铃）、**日常拟音**4（键盘 / 鼠标 / 相机 / 倒水）、**碰撞与转场**4（踩冰 / 玻璃破碎 / 玻璃轻碰 / 呼啸）。引擎按模式给长度：脚步与单击 1 s 内、衣物摩擦 2.4 s、车辆整条 9 s 内并加「远→近→远」包络（`peak_at` 随距离移动）。现在共 **36 条配方 / 7 个分类** / Completed the recipe set with 23 presets across the six remaining categories (steps, vehicles, cloth, doors, daily foley, impacts), all bound to Dayu's sound-design pack
- **采样拟音的「保存」加「另存到文件夹」**（用户反馈：存进音效库要等波形/索引建好才能试听，不方便）：行内「保存」按钮和顶部紫色「保存到音效库」都改成两选一菜单 —— 「保存到音效库」（入库后等索引）与「另存到文件夹…」（选目录，直接复制成 `<名字>.wav`，立刻能用）。后端 `/api/v1/audio/stems/save` 增加可选 `rename` 映射，复制时按给的名字落盘（原来只会用临时文件名 `recipe_xxxx.wav`）/ Recipe saves now offer 「另存到文件夹」 alongside 「保存到音效库」; the stems-save endpoint accepts an optional rename map
- **采样拟音「保存到音效库」后试听没声音**（实测保存下来的文件只有 **5.3% 非零、前 3 秒全静音**）：根因在 `render_ambience_performance()` —— 它只按「录制时产生的拖动事件」渲染几段 0.8~8 秒的片段，其余时间留空。用户点一下开始录制、中途不拖，就整段几乎没声。修法：**环境音（env）改成铺满整段连续床**，XY 按轨迹插值（无轨迹就用中心），片段之间 0.2 秒等功率交叉淡化并按权重归一化；拟音（step）保持原来按事件拼片的逻辑。修复后同样「只点一下录 23 秒」→ 非零占比 **99.9%**、RMS −32.6 dBFS、每秒都有内容 / Fixed recipe saves being nearly silent: env-mode sessions now render a continuous bed across the whole duration instead of only around drag events
- **「我创建的音效」按反馈收敛成最简单一版**：① 顺序改成「标签管理 → 操作记录 → **我创建的音效** → 损坏文件」；② 抽屉里三个分类**去掉展开箭头和最近几条**，就是三个按钮，点谁右侧主列表只显示谁 / Simplified the created-sounds drawer: nav order fixed and the three categories are plain filter buttons with no expandable recent list
- **新增「我创建的音效」入口**（左侧「整理」组，损坏文件下面）：把 **声音克隆 / AI 造音 / 采样拟音** 三类产出单独聚出来，不再混在 6.5 万条库里。抽屉里三行分类带计数、可展开看最近 3 条，点分类把右侧主列表筛成该来源。实现：① `files.source` 落来源标记 —— `/api/v1/sfx/save` 收 `origin`（`ai_sfx` / `recipe`），声音克隆入库前后各打一次 `voice_clone`；② 新增 `GET /api/v1/created-sounds`（三类计数 + 各自最近几条）与 `/{source}`（该类全量）；③ `assets/renderer/created-sounds.js` 负责抽屉渲染与筛选，`o-nav.js` 加导航行与角标 / New 「My created sounds」 entry grouping voice-clone / AI-generated / recipe output by `files.source`, with a three-category drawer and source-filtered list
- **「创造音效」导出原来是噪声合成，不是真实素材**（用户拿参考同一条对比才发现）：`render_ambience()` 只要配方带 `synth` 就直接走 `noise_ambience.synth_ambience()`，于是**导出/保存**走的是噪声，只有长按演奏 `/stems` 走素材。实测频谱重心 **2823 Hz vs 参考 667 Hz**、包络动态 **2.8 dB vs 19 dB**、电平 **−20 vs −34 dBFS**。修法：① 有素材层就走素材床（synth 仅在完全没有素材层时兜底）② 床层补 250 Hz / 150 Hz 两级低频搁架 ③ 加 0.12~0.45 Hz 阵风 LFO（动态 2.8→13.8 dB）④ 出口电平归一到 −34 dBFS。现在逐段频段差 ≤2 dB，重心 617 Hz / 动态 13.8 dB / 电平 −34.0 dBFS，与参考同条基本对齐 / Exports were rendering synthesized noise instead of the real samples; the ambience path now uses the sample bed with matched EQ, gust LFO and level
- **环境音整体音量 -6 dB（一半）**：`stemsGain()` 的总增益从 `×1.45` 收到 `×0.72`。上一轮为了让连续床不被浮起而抬了 8 dB，实测偏响一档。现在拖到中心 base 0.29 / gust 0.18 / strong 0.16 / accent 0.08，四角最大 base 0.43 —— 依旧全程有底噪，只是整体降了一档 / Ambience monitoring gain halved (−6 dB)
- **配方直接接参考的 sound-design 素材包**：素材包就在本机 `%APPDATA%\DayuSoundLibrary\resource-packs\sound-design-<hash>\`（**135 个 wav，48 kHz 立体声，9~50 秒**），文件名与他们的配方表一一对应（`wind-soft` / `wind-gust` / `wind-storm` / `city-traffic` / `rain-1..3` / `concrete-1..24` …）。`_RECIPE_FILES` 全部改指这里，环境音从 8 条补到 **10 条**（新增 室内人群 `cafe-*`、窗边听雨 `windowrain-*`），与参考的分类完全对齐。另外每层加了 **±6 音分微失谐**，避免同一份素材在多层出现时完全相关、叠出规律的嗡鸣 / Recipes now bind Dayu's own sound-design sample pack found on disk (135 wav, 9–50 s), with the env set expanded to their full ten
- **环境音的嗡嗡声**：两条一起治 —— ① 新增 `_highpass()`（频域一阶高通，同时去直流），成床后底声切 **70 Hz**、细节层切 **120 Hz**（细节层本来就不该有低频，四层低频叠起来会互相拍频）；② 换掉「风与气流」底声层那几条本来就叫「深沉低频风声震动 / 低频轰鸣」的素材，改成 `风1 (fcp3).wav`(86 s) + `微风.wav`(70 s)。实测底声层 60 Hz 以下能量占比 **22.9% → 1.2%** / Killed the low-frequency hum: added a high-pass (70 Hz beds / 120 Hz detail layers) and replaced the sub-heavy wind base recordings
- **环境音「断断续续」的真正原因修掉了**（两条叠加）：① 音轨池用的是 `Layer.audio`，那是被 `_onset_trim` 裁到 **1~2 秒**的试听片段 —— 拿它做环床等于把一秒多的碎片反复循环；现在改为 `_decode_for_stems()` **完整解码**（取中段，最多 12 秒，带缓存）。② 只有 `base` 层走连续床，`gust/strong/accent` 还是「随机撒事件」，中间有 4~13 秒静音 → 听感就是时有时无；现在**素材中位时长 ≥ 8 秒的层一律做连续床**（实测四层 `maxSilence` 全为 0）。③ 混音权重也重配了（base 角色 0.16→0.62、总增益 ×0.55→×1.45），底噪在任何位置都不会消失 / Fixed the real cause of choppy ambience: layers were looping 1–2 s trimmed previews, and detail layers were sparse random events — now every layer is a continuous bed from full-length decodes, with rebalanced mix gains
- **配方改成「固定专用素材」模式**（照参考的 designPreset 思路）：新增 `_RECIPE_FILES` 表 —— 8 条环境音配方、每条 2~4 层、每层点名 **3 个 40~90 秒的真实长录音**（从库里按关键词 + 时长 + 目录质量筛出来一次性定死）。`build_from_library()` 增加 `fixed_files` 参数：该层有点名素材时**不走关键词随机池**，只按 XY 轴插值音量与交叉淡化，所以同一个配方每次听都是同一个声音，不再「每次纹理都在飘」。实测各配方 pool 稳定为 2~3 条，`/stems` 每次 `source: samples`、生成 30 秒 × 4 轨耗时 1.5~2.4 秒 / Recipes now bind fixed, long, hand-picked recordings per layer instead of a random keyword pool, so each preset always sounds the same
- **环境音换成「环形叠合」合成，连续性问题从结构上解决**：新增 `_ring_bed()` / `_ring_events()` —— 样本按 600 ms 等功率交叉淡化**环绕**叠进一个环（模运算写入），权重包络再做 40 ms 环形平滑后归一化，所以电平恒定、循环点不是「接缝」。实测 base 轨接缝从 0.126 降到 **0.053**，其余层大多为 **0**。同时新增三个环境音配方：**城市环境 / 夜晚虫鸣 / 溪流瀑布**（环境音从 5 条变 8 条，跟参考软件的分类对齐）/ Ambience beds are now built with circular overlap-add (ring) synthesis, which removes the loop seam structurally; three new ambience recipes added (city, night insects, stream)
- **透视皮肤：弹窗里不再是一块块深色补丁**。之前给「浮层内所有圆角元素」刷了 `rgba(32,36,47,.55)` 的暗底，弹窗里每块圆角都叠一层，整个窗口就变成深浅不一的黑色拼块（用户截图里采样拟音就是这样）。改成极淡白 `rgba(255,255,255,.035)` + 作用域内 `--bg-secondary/--bg-tertiary` = 4.5%/7.5% 白，浮层本体透明度从 .76 降到 **.64**（菜单 .66），仍靠 `blur(24px)` 保证可读 / Dialog interiors no longer get painted with dark patches; inner surfaces are a faint white wash and dialogs sit at .64 alpha with blur
- **透视皮肤：所有浮层统一玻璃**（不只右键菜单）。设置弹窗、设置/文件下拉、皮肤选择器、采样拟音、帮助气泡（`#helpTip`）、各种脚本动态拼出来的窗口，全部统一成 `rgba(21,24,32,.76)` + `blur(24px) saturate(160%)` + 1px 白描边 + 投影。命中方式不靠 id 穷举：`[class*="shadow-"][class*="fixed"]` / `[class*="shadow-"][class*="absolute"]` / `.dropdown-menu` / `#helpTip` + 几个已知弹窗 id，所以 `createElement` 拼的窗口也一起生效；浮层内 `--bg-secondary/--bg-tertiary` 同步成半透明表面色兜底 / Every floating surface in the see-through skins now shares one glass recipe — dialogs, dropdowns, skin picker, help tooltip and dynamically created windows
- **透视皮肤的弹窗/右键菜单改回玻璃**（用户反馈刷成近黑跟透明皮肤不搭）：半透明 + 背景模糊，靠 `backdrop-filter` 糊掉背后内容保证可读 —— 弹窗卡片 `rgba(20,23,31,.82)` + `blur(26px) saturate(150%)`，右键菜单 `rgba(22,25,34,.72)` + `blur(22px) saturate(160%)` + 1px 白描边 + 文字投影；作用域内 `--bg-secondary/--bg-tertiary` 同步为 .72~.86 半透明，根上仍是 `transparent`（主界面照旧透）/ Dialogs and context menus in the see-through skins are translucent glass again instead of solid black
- **搜索结果按匹配百分比排序**：结果列表不再被「最近导入 / 文件名」那套列表排序器重排（它按 id 字符串比，把 93%、72%、84%、58% 打成一锅粥）/ Search results are no longer reordered by id, which scrambled the match percentages
- 排序下拉切换时用最近一次渲染的数据源重画，不再拿搜索框文本重画（原来在搜索结果页换排序会掉回整库）/ Changing the sort now re-renders the current data source instead of falling back to the whole library
- 「最近导入」排序其实一直是乱序：`sortSounds` 拿 `id` 比大小，而 `id` 是 file_uuid（UUID 字符串），比出来等于随机。现在按 `createdAt` 排，后端 `get_files_cursor_page` 补回 `created_at` 字段 / "Recently imported" sorting never worked (it compared UUID strings); it now uses the real `created_at`, which the files cursor endpoint now returns

### Added / 新增

- **选中效果重做**（用户反馈「看不出选了哪条」）：点行 = 勾选，白块打勾、行高亮、批量操作三者对齐；选中行 = 左侧 3px 强调色竖条 + 微蓝背景；未勾的白块从纯白方改成深灰空心，勾上是强调色实心 + 白勾；勾 ≥2 条时列表顶部浮出「已选 N 条 · 清空」（sticky + height:0，不占布局）；表头全选框只勾「当前列表」并支持半选横杠；卡片视图加内描边 + 角标；Esc 清空；换搜索 / 文件夹 / 收藏夹 / 找相似时自动清空勾选 / Selection visuals rebuilt: clicking a row now checks it (row, checkbox and batch actions finally agree), selected rows get a 3px accent bar plus a light tint, the default white checkbox became a dark outline that fills with the accent colour when checked, a floating “N selected · clear” pill appears at two or more, the header select-all now scopes to the visible list with an indeterminate state, cards got an inset ring and badge, Esc clears, and switching data source clears stale selections

- **列表底部那条一直在闪的横线**：内容比容器宽 1px（选中行被测到比容器宽 8px）时冒出一条横向滚动条，鼠标蹭过去就反复重绘；线右端那颗白点是滚动条交角 `::-webkit-scrollbar-corner`（默认白色）。现在 `#soundList` 只纵向滚（`overflow-x: hidden`），行加 `box-sizing/max-width` 兜住溢出，交角改透明 / A 1px horizontal overflow was producing a horizontal scrollbar that repainted under the cursor, with the white `::-webkit-scrollbar-corner` at its end; the list now scrolls vertically only and the corner is transparent
- **勾选多条后按空格会把最后一条取消勾选**：空格的「输入框保护」把 checkbox 当成打字框直接 return，没 `preventDefault`，浏览器就用原生空格把焦点那个复选框切换掉了，还带一圈橙色焦点框。现在只对真正的文本框让路，空格一律被接管；焦点框换成低调的强调色描边 / Space no longer cancels the last checked item: the input guard treated a checkbox as a text field and returned without preventDefault, so the browser toggled the focused checkbox; now only real text inputs are exempt, and the default focus ring was replaced
- 空格播放目标对准「勾选的那批」：勾选里没有当前这条时，空格播选中的第一条，不再去播一条没选中的 / Space now plays the first of the checked items when the current sound is not part of the selection
- **点一下列表就闪一下**：`loadAndPlaySound` 播完、`ended`、`stopPlayback` 三处都在整表重绘（200 行 + 全部迷你波形），点一次闪一次。改成只调 `updatePlayButtonState()` 逐行更新播放态，DOM 不再被推倒重建 / The list used to fully re-render (200 rows plus every mini waveform) on every play, end and stop, which made each click flash; those three paths now only update the affected rows
- 顺带修：`updateSelectionState()` 还在给「正在播」那行加/删 `.selected`，跟新的勾选状态互相打脸（会出现没勾选却带蓝条的幽灵行）。现在它只重画迷你波形，播放态归 `.playing` 管 / `updateSelectionState()` no longer toggles the selection class, which used to paint a blue bar on rows that were not actually selected
- 历史操作记录的撤销窗口也统一成 **10 秒**（原来 30 秒），确认卡里的两处文案同步 / The activity log's undo window is now 10s too
- **修：透视皮肤下弹窗/右键菜单看不清**（采样拟音、设置、标签面板等）。根因：透视款为了让主界面透出桌面，把 `--bg-secondary/--bg-tertiary` 设成了 `transparent`，而**弹窗和右键菜单也吃这两个变量**，于是整块面板变透明、跟背后的列表叠在一起。修法：在浮层作用域内把表面色改回实色 —— 不管弹窗是写死的还是 `createElement` 动态拼的，用 `[class*="fixed inset-0"]` / `[class*="shadow-xl"][class*="fixed"]` 命中，作用域内 `--bg-secondary: rgba(17,19,25,.97)`、`--bg-tertiary: rgba(24,26,34,.97)`，根上的变量仍是 `transparent`（主界面照旧透）。另外波形画布改读专用变量 `--waveform-bg`（`skins.py` 白名单已加），皮肤想要「波形区透出桌面」不再需要牺牲 `--bg-secondary` / Fixed the see-through skins leaving dialogs and context menus unreadable: surface colours are restored inside overlay scopes while the app chrome stays translucent
- **环境音改成用真实录音（不再是噪声合成）**：新增 `core/sound_recipe.build_recipe_stems()` —— 把配方层从库里挑好的真实素材（风声/雨声/浪声…）按 80 ms 等功率交叉淡化拼成 4 条 **45 秒可无缝循环**的音轨，`/api/v1/recipes/{id}/stems` 的优先级改成 **用户自备素材 > 配方真实素材 > 噪声合成**（以前只有「噪声合成」，所以听感是一片沙沙）。顺带：缺素材的层借用底声并压低（不再给一条静音轨）、按 RMS 统一电平后按层 `gain_db` 拉层次、尾部叠回开头消除循环点的咔哒。实测 5 个环境音分类 `source: "samples"`、4 轨、电平 base 0.10–0.17 / peak ≤ 0.93、接缝误差 ≤ 0.02（远小于段内步进）、首按耗时 0.4–2.6 秒 / Ambience recipes now render from real library recordings (4 seamlessly looping 45 s stems) instead of procedural noise
- **修：环境音分类（采样拟音 → 环境音 5 条）点了不出声、也停不下来、拖触控板不改音量**。根因在 `startStems()`：它先置 `recipeState.ambiencePlaying = true`，接着调 `stopStems()` 换配置，而 `stopStems()` 会把 `ambiencePlaying` 清成 `false` 并把「停止环境音」按钮藏起来 —— 等 4 条音轨加载完，状态再也没被置回 `true`。后果：① `updateStems()` 第一行 `if (!recipeState.ambiencePlaying) return;` → **按住拖动音量不变** ② 停止入口消失，只能关窗口。修法：`stopStems()` 之后立刻把 `ambiencePlaying` 和停止按钮补回来，加载失败时再回滚；顺带加 `stemsLoading` 防连点重复合成 / Fixed ambience recipes: `stopStems()` cleared the playing flag and hid the stop button, so dragging no longer changed volume and the ambience could not be stopped
- **新手引导第 ⑥ 步文案定稿**：删掉「想存成文件就点导出」这句（裁剪流程里本来就没有导出按钮），改成「**按住选区拖到剪辑软件**；拖出去的同时这一小段已经存进顶栏『音频裁切临时文件』那个文件夹」。代码核对：`#dragHandle` 拖拽前先调 `/api/export/clip` 生成文件（`pendingDragPath`），再 `electronAPI.startDrag` → 主进程 `webContents.startDrag` —— 也就是说**拖拽本身就是导出**，文件落在临时区 / The clip step now states that dragging the selection IS the export; there is no separate export button to click
- **新手引导文案修正**（用户指出的两处硬错误）：① 第 1 步写「点右下角跳过」，实际「跳过」在**右上角** ② 第 ⑥ 步把裁剪说成「拖选→点导出」，实际**拖选后按住选区那块高亮可以直接拖进剪辑软件**（代码里 `#dragHandle`（`draggable=true`）→ `electronAPI.startDrag` → 主进程 `webContents.startDrag`），要存成文件才需要点导出。教程 `docs/新手教程` 的「⑤ 裁」同步改成两步说法 / Fixed two wrong instructions in the onboarding copy (skip button is top-right; a clip can be dragged straight into an editor instead of exporting first)
- **新手引导（软件内强制弹窗指引）**：新增 `assets/renderer/onboarding.js` —— 首次启动自动跑一遍 **9 步**：欢迎 → 库/整理导航 → 搜索框 → 列表（单击就播）→ 详情面板 → 顶栏工具 → 波形裁剪 → 工具抽屉 → 设置/皮肤。整屏压暗 + 目标元素挖洞高亮 + 旁边气泡（1/9 进度、上一步/下一步/跳过），点背景和 Esc **不会**关（只能跳过或走完）。走完写 `localStorage['echomind.onboarding']='onboarding-2026-11'`，以后不再骚扰；想重看：**设置 → 关于与更新 → 再看一次新手引导**（永远显示），或控制台 `window.startOnboarding()` / `window.closeOnboarding()`。第 ⑦ 步会先自动展开工具抽屉再指（`before` 钩子）；目标元素不可见时自动退化成居中卡片，不卡流程 / In-app 9-step onboarding tour with spotlight highlighting, forced on first launch, replayable from Settings
- **新手教程**：新增 `docs/新手教程.html`（单文件、内嵌三张实拍截图、1 MB，可直接发给新用户）和 `docs/新手教程.md`（同内容文本版）+ `docs/新手教程_图片/`。覆盖：这是什么 / 安装（解压即用、别单拎 exe）/ 第一次打开为什么慢 / 导入文件夹与三个资源包 / 最常用的五件事 / 进阶功能速查表 / 数据在哪与换机器 / 10 条 FAQ / 快捷键表 / A beginner's guide (single-file HTML with screenshots, plus Markdown) covers install through daily use and FAQ
- **拖动窗口卡顿修掉了**（三条一起来）：① DWM 背景模糊从 `ACCENT_ENABLE_ACRYLICBLURBEHIND`(4) 换成更便宜的 `ACCENT_ENABLE_BLURBEHIND`(3)，要亚克力仍可用 `ECHOMIND_ACRYLIC_MODE=acrylic` 切回 ② 窗口 `move`/`resize` 期间主进程给渲染层发 `window-moving`，渲染层给 `body` 加 `.emo-moving` → 全站 `backdrop-filter: none !important` + 暂停动画，停手 180ms 再恢复（实测 `blur(26px) saturate(1.7)` → `none` → 恢复） ③ 亚克力 tint 保持 25% 深色 / Drag lag fixed: cheaper DWM blur mode plus suspending backdrop-filter while the window is being moved or resized
- **桌面背景真模糊了（DWM 亚克力）**：`main.js` 新增 `applyWindowsAcrylicBlur()` —— 用 `SetWindowCompositionAttribute` + `ACCENT_ENABLE_ACRYLICBLURBEHIND` 让 Windows 自己把窗口后面的桌面糊掉。**零原生依赖**：借 `powershell` 的 `Add-Type` 现场编译一小段 C# 去调 Win32（Node 里调不了）。着色用 `0x400A0A0A`（深色 + 25%），可用环境变量 `ECHOMIND_ACRYLIC_TINT` 覆盖；失败只记日志、不影响功能。因为 Electron 的 `backdrop-filter` 只糊页面内容、糊不到窗口后面的桌面，Win10 又没有 Win11 的 `backgroundMaterial`，所以走这条路 / Real desktop blur behind the window via DWM acrylic through a PowerShell-compiled Win32 shim, no native npm dependency
- **透视款：波形画布和「工具」栏也彻底透**。`drawMainWaveform` 是拿 `--bg-secondary` 当画布底色的，V4 之前给它 `rgba(255,255,255,.02)`，画出来仍是层灰；现在两款透视皮肤的 `--bg-secondary` / `--bg-tertiary` 直接设成 `transparent`，画布像素 alpha 实测为 **0**，桌面壁纸从波形区透出来。顺带 `#mainWaveform` 的 CSS 底色也强制透明 / The waveform canvas takes its background from --bg-secondary, so the see-through skins now set that variable to transparent (verified: canvas pixel alpha is 0)
- **透视款继续打通：波形区 / 顶栏按钮 / 进度槽 / 输入框 / 下拉 / 详情按钮全部改成半透明**。之前这些还是纯黑底块（`#waveformPanel` `#141414`、`.menu-btn` `#1a1a1a`、`#progressContainer` `#262626`），一块块把桌面挡住。现在统一换成「极淡白玻璃」（5~14% 白），整窗只剩 body 一层纱 / Extended the see-through skins to every control: waveform panel, header buttons, progress track, inputs and selects are now faint translucent white instead of solid dark
- **修：透视款只有列表能透，侧栏/顶栏/详情栏是黑的**。原因是我给每块面板单独加了半透明底色，叠在 body 的纱上就变成接近不透明；现在改成**整窗只有一层纱**（铺在 `body`），所有面板 `background: transparent`，靠 1px 描边 + 2~6% 白 + 文字投影分层 → 顶栏、左栏、工具栏、列表、详情栏、播放条**透出来的桌面亮度一致** / Fixed see-through skins: a single veil on body instead of stacked per-panel backgrounds, so the whole window is uniformly translucent
- **修：毛玻璃皮肤下顶栏下拉菜单被详情面板盖住**。根因是 `backdrop-filter` 让 `header` 变成**独立层叠上下文**，里面的下拉菜单（`z-50`）只有「相对顶栏」的层级，而顶栏自己 `z-index:auto` → 排在主区域前面，菜单就被后画的详情栏压住了。给顶栏/工具栏/播放条补上 `position: relative; z-index` 之后恢复正常 / Fixed header dropdowns being painted under the detail panel: backdrop-filter turns the header into its own stacking context, so the header needs its own z-index
- **修：毛玻璃皮肤下弹窗被「挡住」**（其实不是层级问题，是弹窗背景太透 `.74`，背后详情面板的字透上来）。四款皮肤统一兜底：设置 / 皮肤选择 / 确认卡 / 下拉菜单背景提到 `rgba(14,16,22,.97)`，玻璃只留边缘质感；`skins/README.md` 记了这条坑 / Fixed frosted skins making modals look covered: modal backgrounds raised to .97 opacity
- **四款半透明毛玻璃皮肤**（`skins/`，装到 `%APPDATA%\EchoMind\skins\` 即可在设置里切换）：
  - `aurora-cool` 流光 · 冷 —— 紫/青/薄荷光斑缓慢漂移，玻璃面板透出流光
  - `aurora-warm` 流光 · 暖 —— 琥珀/玫红/落日金，同一结构换暖色
  - `clear-veil` 透视 · 轻纱 —— 桌面壁纸能透出来，文字带投影
  - `clear-smoke` 透视 · 烟灰 —— 压暗一档，仍透桌面但可读性优先
  实现要点：流光画在 `html`（`background-attachment: fixed`）+ `body` 压深色纱 + 面板 `backdrop-filter: blur()`；
  透视款靠窗口本身 `transparent: true` 露桌面。Win10 没有系统 Mica/Acrylic，所以「连桌面一起糊」做不到 / Four frosted-glass skins shipped as skin packages (no rebuild needed)
- **结构护栏 `scripts/check_structure.py`（5 秒、只读）**：① pyflakes 全 backend 无 undefined ② 路由清单比对基线（少一条即失败）③ `_d.call/_d.attr` 目标必须在 main 上存在 ④ 渲染层绑定的元素 id 必须真的存在 ⑤ 渲染层不许再有裸 `confirm`/`alert`/`window.prompt`。`--update` 重建基线 / New structure guard script: pyflakes, route baseline, _deps bridge targets, renderer element ids, native-dialog leftovers
- **护栏第一次跑就抓到 3 类真问题（全修）**：
  1. `/api/v1/projects/{id}/imports` 调用即 500 —— 第 5 批把 `import_selected_files` 搬去 `scan_import.py` 时，`projects.py` 里的桥还指向 main（那里已经没有这个函数了）。这就是「路由数没少、但一调就炸」的类型，路由数检查根本看不见
  2. 另外 6 个僵尸桥 shim：`get_all_projects` / `delete_db_file` / `folder_stats` / `create_project` / `get_user_folders` / `get_imported_folder_mappings` —— 全都被同文件里后面定义的真函数覆盖，纯废代码，删掉
  3. 两处漏网原生弹窗：`playback-speed.js:376` 的 `alert('播放失败')` 改成通知；`voice-clone.js:597` 的 `window.prompt` 改成 `appPrompt`（Electron 里 prompt 直接抛错）
- **运行时状态收进 `core/runtime_state.py`**：`shutting_down` / `projects_deleting` / `hash_task_running` / `index_progress` / 每个工程的索引锁 / 自动索引任务注册表 / 连续失败计数，以前散在 `main.py` 顶部，路由模块只能靠 `_d.attr(...)` 隔墙借；现在 main 和 `api/routers/*` 统一 import。可变对象（set/dict）用引用共享，`shutting_down` 这类 bool 一律写 `runtime_state.shutting_down = ...`。路由里那批 `_d.attr(...)` 全部清掉，桥只剩「借函数」 / Shared runtime state now lives in core/runtime_state.py so routers stop reaching through the _deps bridge for mutable globals
- **`backend/main.py` 拆分第 5 批（收尾，4537 → 4358 行，累计 6151 → 4358，-1793）**：新增 `system.py`（`/health`、`/runtime/capabilities`、`/model/status`）和 `scan_import.py`（`/scan`、`/scan-only`、`/import/async`、`/import/files`）。这一批只搬**薄接口层**：真正的导入流水线（`_start_folder_import`、`_scan_and_import_task`、`_import_selected_files_task`…）仍在 main.py，接口层通过 `_deps` 桥调用，避免一次挪 1000 多行索引流水线 / main.py split final batch: thin scan/import endpoints and system endpoints moved out; the import pipeline itself stays in main and is reached through the _deps bridge
- **`backend/main.py` 拆分第 4 批（4808 → 4537 行，累计 6151 → 4537）**：新增 `index_hash.py`（`/index/hash` GET·POST + `_run_hash_backfill`/`_backfill_content_hashes`，两个被 `db.py`/`knowledge.py` 桥取所以 main 再导出）、`embed.py`（4 个 BGE-M3 接口）、`files_query.py`（`/files`、`/files/by-ids`，把原来挂在 main 里的 `_TAG_QUERY_CACHE` 一起带走） / main.py split batch 4: hash, embed and file-listing routes moved out
- **`backend/main.py` 拆分第 3 批（5215 → 4808 行，累计 6151 → 4808）**：新增 `api/routers/waveform.py`（7 个接口：`/api/waveform`、`/waveforms/batch`、`/export/clip`、`/temp/{path}`、`/audio/fade`、`/export/clip_with_fade`、`/clip/verify`，含 `_waveform_payload`、`_render_audio_edit`）。`_waveform_payload` 被 `files.py` 通过 `_deps` 桥按名字回 main 取，所以 main 里再导出一份；`_run_audio_work`、`_schedule_project_reconcile`、`validate_path` 用桥/等价实现顶住 / main.py split batch 3: waveform, clip, fade and temp-file endpoints moved out
- **`backend/main.py` 拆分第 2 批（6151 → 5215 行）**：新增 4 个路由模块 —— `skins.py`(3) / `transcode.py`(2) / `metadata.py`(2) / `storage.py`(4：temp-dir、disk-space、temp-clips stats·clear)；`_detect_library_root` / `_relative_to_root` 搬进 metadata.py 后**在 main.py 里再导出一份**，因为 `tags.py`/`descriptions.py` 是通过 `_deps` 桥按名字回 main 取的 / main.py split batch 2: four more router modules
  - 拆的过程里 pyflakes 抓到 4 个真会 500 的漏网：`voice.py` 缺 `get_ws_manager`、`_import_selected_files_task` 未定义（save-to-library 会炸）、`transcode.py` 缺 `asyncio`、`metadata.py` 缺 `SoundBotAPIError`+`asyncio`。现在 `api/routers/` 全目录 `undefined name` 归零
  - 处理方式：main 里的异步任务用 `_deps` 桥 + 一个 `_run_main_async` 薄包装（`background_tasks.add_task` 要 awaitable）
  - 验收：每批 `py_compile` + `import main` 后 app 路由恒 **202 条**、目标路径逐个命中；重建后端 + 重启后实打实调了 skins/transcode/scan-broken/metadata-preview/config-temp-dir/disk-space/temp-clips，坏参数也是干净的 4xx（不再 500）
- **`backend/main.py` 开始拆分（6151 → 5684 行）**：新增 `api/routers/voice.py`，把 `tts/status` + 9 个 `voice/*` 接口（含 5 个请求模型、3 个路径 helper）从 6000 行的 main.py 里搬出去；main.py 只留 `include_router`。验收：AST 比对路由清单 **改前 50 / 改后 50，lost [] added []**；`import main` 后 app 路由 202 条、voice/tts 15 条齐全；重建 PyInstaller 后端 + 重启后 `tts/status`、`voice/profiles`、`omnivoice/status` 均正常 / main.py split started: voice + tts endpoints moved into api/routers/voice.py with route-parity verification
- **标签接口从 291 秒压到 100 毫秒**（`core/tag_layers.py`）：`GET /api/v1/tags` 原来是 `tags LEFT JOIN file_tags` 再 `GROUP BY`，5,144 个标签每个都要扫一遍 38 万行的 file_tags，而且跑在事件循环里 —— 实测 **291,775 ms**，期间整个后端没反应（日志连续 `[Loop] 事件循环卡顿 3.0s`）。改成先在 file_tags 上按 `tag_id` 聚合一次再小表 join，实测 **51 ms**（约 6000 倍）；另补 `idx_file_tags_tagid(tag_id, project_id)` 索引（388k 行建一次 0.58 秒）。线上接口实测 261 ms（含首次建索引）→ 稳态 **99~103 ms**
- **后端数据目录可被环境变量覆盖（测试用）**：`main.js` 以前把 `SOUNDBOT_USER_DATA_DIR` 硬写成 `%APPDATA%\EchoMind`，README 里却写着测试/便携诊断可以用这个变量覆盖；顺手改成 `process.env.SOUNDBOT_USER_DATA_DIR || getUserDataDir()` —— 不设置时行为完全不变 / main.js now honours an explicit SOUNDBOT_USER_DATA_DIR override so the app can be pointed at a copied database for destructive testing
- **清空历史操作记录：措辞 + 打消误会**：菜单项从「清空全部历史使用记录…」改成「清空全部**历史操作记录**…」；确认卡补上影响条 —— **音效文件：一个都不删，磁盘上的源文件不动** / 音效库：音效、标签、描述、收藏全都还在 / 30 秒内可撤销。清空的实际行为一直只是把 localStorage 里那份清单写空，不碰任何音频文件 / Clearing the activity log now spells out that no audio files are touched
- **「历史操作记录」措辞 + 铺满高度**：面板标题从「历史使用记录」改成 **历史操作记录**（跟「最近使用」区分开）；列表不再只露一小块（原来写死 `max-h-32`），现在一直铺到播放条上方 —— 15 条能全看到，条数多到放不下才出滑杆 / Renamed to “history of actions” and the list now fills the sidebar down to the player bar, scrolling only when it overflows
- **左栏补上「操作记录」（整理组）**：历史面板靠 `showDrawer('history')` 拉开，但那个函数从来没人用 'history' 调过 → 面板永远 `display:none`，「历史使用记录」15 条数据记着却看不见。现在「整理」组多一项 **操作记录（带条数徽标）**，点一下把面板拉出来并自动展开列表，再点收起；面板里那块已废弃的「历史播放记录」删掉（播放记录这条线由「最近使用」接管） / Left sidebar gains an “activity log” entry that finally opens the usage-history panel that was unreachable
- **「清空最近使用」入口改到导航项右键**（按 grill 定下的 7 条）：删掉工具条那个按钮；在顶部导航的「最近使用」上右键弹出一项菜单「清空最近使用（N 条）」（0 条时灰掉并写「0 条」）；点它仍走确认卡 + 30 秒底部撤销；清完**留在最近使用视图**显示空态「还没有播放记录：播放过的音效会出现在这里」 / The clear action moved to a right-click menu on the Recent nav item; clearing now stays in that view and shows an empty state
  - 撤销提示停留时间 30 秒 → **10 秒**（确认卡文案同步改成「10 秒内还能撤销」）
  - 踩到的坑：渲染空列表时必须把**同一个数组引用**交给 `renderSoundList`，否则它判定成「换数据源」会把这个模式重置掉（当时表现是清完跳回整库、显示「未检索到结果」）
- **「最近使用」终于有清空入口了**：它读的就是「历史播放记录」，而清空入口原来只在左栏历史面板的右键菜单里 —— 那个面板默认是收起的抽屉，等于没有。现在进入「最近使用」后工具条会出现「清空最近使用」按钮，点它走确认卡（带条数）+ 30 秒撤销，清完自动回到整库列表 / The recent-used view now has its own “clear” button (confirm + 30s undo)
- 顺手修：清「使用记录」时撤销条找不到面板块（块名是 `usage`，代码按 `use` 找）
- **两套音色库合并成一套**：原来既有常用条里的「音色库」独立弹窗（`voice-library.js`），又有「声音克隆」面板里的音色列表，两套管同一批数据。现在只留声音克隆面板这一套：
  - 行内新增「⋯」菜单，把原来弹窗里的 **改名 / 改文稿** 搬过来（云端音色只有改名）
  - 删掉 `voice-library.js` 文件、常用条入口、以及只测它的那个测试脚本
  - 坑：`voice-library.js` 里还藏着顶栏「声音克隆」按钮的绑定 `bindVoiceClone`，删文件时一起没了 → 启动时 `ReferenceError: bindVoiceClone is not defined`，整条初始化链断掉、主列表一直空白。已把它挪进 `voice-clone.js` / Merging the two voice libraries; the deleted file secretly held `bindVoiceClone`, which broke startup until it was moved
  - 顺带修：补文稿那个黄点以前用 `window.prompt`（Electron 里不存在，点了直接抛错），现在走 `appPrompt`
  - 加了启动兜底：列表如果还是空的，5 秒一次自动重试最多 4 次
- **声音克隆面板里那个「删除」以前是点一下直接删**（`voice-clone.js:362`，连确认都没有 —— 我之前只改了音色库弹窗，漏了这里）：现在同样走影响卡 + 二次确认，删的正好是「使用中」那条时会回到「当前没选音色」 / Deleting a voice from the voice-clone panel now asks twice, matching the voice-library dialog
- 顺手补：右键「从「X」移出 N 个音效」也加了确认（只改归类、可再放回）
- **剩下的一批「一句话确认」全部换成 V2 影响卡 + 危险项二次确认**（清单 #28/#29/#30/#32/#34/#35/#36）：
  - `appConfirm` 新增 `impact`（会被成三行：**会影响 / 磁盘文件 / 能恢复吗**，危险那行标红）
  - 删除生成文件 / 移动文件夹 / 删除文件夹 / 安装更新 / 重启提示 → 影响卡
  - 删除音色、删除皮肤 → 影响卡 + `appConfirmTwice` 二次确认（「再确认一次：删除「X」？」）
  - 至此全工程 `confirm(` 归零（只剩注释）
- **工程管理整套 UI 删掉**（清单 #24 连根拔）：新建工程弹窗、打开工程弹窗、删除工程确认、`showNewProjectModal` / `hideNewProjectModal` / `showOpenProjectModal` / `hideOpenProjectModal` / `loadProjectList` / `deleteProject` / `createNewProject` / `selectProjectTempDir` 全部移除；文件菜单只留「导入音频文件 / 导入文件夹」；`switchProject` / `loadCurrentProject` 保留（启动仍要读默认工程） / The entire project-management UI is gone; only the default project remains
- 「输出」选择器（顶栏那个文件夹按钮）：去掉悬停长描述（只留完整路径的 title），菜单里加 **「记住这个选择」勾选**（默认勾上；不勾则下次启动回到默认临时区，免得上一台剪辑工程的目录一直跟着走） / The output picker lost its long tooltip and gained a “remember this choice” checkbox in its menu
- **历史记录清空**（清单 #23，用户选的 V2+V1+V3）：以前在列表里**右键任意一行**就直接弹「清空整个列表」，太容易误触。现在右键先出菜单（删除这一条 / 复制文件路径 / 在文件夹里显示 / 清空全部…N 条），清空走自绘确认卡（带条数、说清只清列表不动库），清完 30 秒内列表里出现绿色「已清空 N 条 · 撤销」条 / Right-clicking a history row now opens a menu; clearing asks for confirmation and can be undone for 30 seconds
- **「输出（裁剪文件存哪）」选择器从列表工具条挪到顶栏**，挨在「声音克隆」右边；窄窗口只留图标 / The clip-output picker moved to the top bar next to the voice-clone button
- **重复检测那 13 个确认框**（清单 #10–#22，用户选的 V1+V3+V4）：全部换成新组件 `assets/renderer/duplicates-confirm.js` 的 `dupCard()` —— 组内（V1）带**「保留 / 删除」徽标**的文件清单 + 琥珀条（回收站可找回、备份不受影响），批量（V3）带三个数字（组 / 副本 / 预计释放），最后一道（V4）同样带统计只问一句「回收站清空就真没了」。`duplicates.js` 里 `confirm(` 已清零 / Every duplicate-cleanup confirmation now uses one card: per-group file lists with keep/delete badges, batch stats, and a statistics-carrying final confirmation
  - 顺手把「还原最近一次备份」也换成紧凑卡
- **损坏文件的两条确认框**（清单 #8/#9，用户选的 V1+V2）：
  - #8 单条移除：一个 `confirm()` 塞两种模式（只删记录 / 连源文件），用户得从文案里分辨。现在是同一张卡把两条路摆出来 —— 原因 + 体积写在正文，「移除记录」是主按钮、「删源文件」是红描边，问号里讲清两者区别 / Single-record removal now shows both modes side by side instead of two different native confirms
  - #9 一键清理：`confirm()` 把三条规则挤成一段字。现在是清单卡 —— 逐条列出「文件名 · 原因」（36 条可滚），琥珀条写明「会先重新检测，读得出来的不清」，脚注说「清理过的会被记住」
  - 原因文字截短（`decode_error:unknown｜0.0s｜0Hz｜0ch` 这种尾巴不再塞进列表）
- **目录和磁盘对不上**（清单 #6/#7，用户选的 V3+V2）：原来 `syncLibraryFolders()` 里一个裸 `confirm()`，目录名靠换行拼进正文、最多 5 条，点确定就直接扫盘改库。新增 `assets/renderer/folder-sync-dialog.js` 的三步流程 —— ① 勾选要修的目录（每行带「N 个文件」，可勾掉）② 「预演」`dry_run` 只读扫一遍，显示「受影响 / 能修回 / 找不到」③ 确认后才真写库，完成后提示修好多少、剩多少 / Folder drift repair now goes select → preview (read-only) → apply, instead of a native confirm that started rewriting paths immediately
  - 后端 `repair-paths` 新增 `only_prefixes` 参数：勾选的目录只修那些目录下的记录（不勾＝全部）
  - 顺带修：重复打开这个对话框会叠两个（同一个 id 只能删掉第一个）→ 现在按 class 清干净
  - 预演结果是「能修回 0 个」时不再是死胡同：文案说清「这些文件确实找不到，不是改名也不是搬走」，并给出下一步「先留着 / 返回改勾选 / 去损坏文件处理」（后一个直接打开损坏文件面板） / When nothing is repairable the dialog now explains why and hands off to the broken-files view instead of dead-ending
- **选了个写不进去的目录**（清单 #5，用户选的 V2 诊断卡）：原来两处裸 `confirm()`（macOS 专用的「需要完全磁盘访问权限」），Windows 上更常见的情况只有一句红 toast。新增 `showDirUnwritableDialog()`：说明原因 + 等宽字体显示那个路径 + 三条带编号的出路 + 「设置没有改动，你现在能用的目录还在」，按钮按平台换（Windows：打开文件夹 / 选别的文件夹；macOS：打开系统设置 / 选别的文件夹）。`appConfirm` 顺带支持 `path`（路径块）和 `steps`（编号步骤） / Directory-write failures now open a diagnosis card with the offending path and three numbered ways out, with platform-specific actions
- `appConfirm` 两处小修：显式传 `icon` 时不再被「危险=垃圾桶」覆盖；按钮加 `white-space: nowrap`（「选别的文件夹 ↵」不再被挤成两行）
- **裁剪输出位置 + 清理裁剪临时文件**（清单 #4，用户选的 V1+V2）：
  - 工具条新增「输出：…」选择器（`assets/renderer/trim-output.js`）：显示当前目录名、悬停给完整路径和「里面 N 个片段 · X MB」，菜单四条 —— 用软件临时区（默认）/ 选一个文件夹… / 打开这个目录；目录复用后端已有的 set-temp-dir，切完立刻生效、下次打开还记着
  - 清理临时文件的 `confirm()` 换成自绘卡，先说清「共 N 个文件 · X MB」「不是原文件，也不是拷进剪辑工程的那份」，按钮 打开目录 / 清理 N 个
  - 后端新增 `GET /api/v1/temp-clips/stats`，并且**清理只删软件自己生成的 `clip_*.wav`** —— 以前是把临时目录整个清空，用户一旦把输出指到剪辑工程，自己的素材会被一起删掉
  - 文案里再没有「工程无法检索到相关裁切音频」这种过时说法（现在只有一个默认工程）
- 重建索引弹窗的「取消」按钮点了没反应（我漏了事件绑定，只有 Esc 和点遮罩能关）—— 补上了 / The rebuild dialog's Cancel button had no click handler; now wired
- **重建索引**（清单 #3，用户选的 V2+V3）：系统 `confirm()` 换成新组件 `assets/renderer/index-rebuild.js` —— 先弹**范围选择卡**（波形 / 音频向量 / 文本向量分开勾，各显示已建条数、失败数、覆盖说明，底部按勾选实时算「预计约 X 小时」，按钮跟着变「重建 N 项」），点开始后**同一张卡就地变成进度面板**（百分比 + 进度条 + 当前项 + 已处理/总数 + 剩余时间 + 分项「已完成 / 进行中 / 等待」+ 取消重建 / 放到后台）。`runProjectIndexAction` 加了 `hooks.onJob/onProgress/onDone`；取消走 `DELETE /api/v1/jobs/{id}` / Rebuild-index now opens a scope picker and turns into a live progress panel in place
- **修复路径的确认框**（清单 #2）：系统 `confirm()` 换成了 `appConfirm` 紧凑卡（wrench 图标 + 「修正 N 条路径？」+ 缺失/可修复/找不到的说明 + 琥珀提示条标出「有多个候选、这次跳过」+ 问号讲清只改数据库路径、匹配规则是文件名相同 + 大小相同）。`appConfirm` 的紧凑卡现在也会渲染 `warn` / `note` / [Repair-paths confirmation uses the in-app card, with an amber note for ambiguous candidates; the compact card now renders `warn` and `note` too]
- **修复路径会把整个后端卡死几分钟**：`/db/library/repair-paths` 在事件循环里同步 `os.walk` 整盘，日志里全是「事件循环卡顿 3.0s」，期间所有请求都超时。现在扫描挪进线程池 + `os.walk` 加 `onerror` + 只认音频后缀（整盘 8.6 万音频，实测 3.4 分钟扫完，界面全程可用）/ The repair-paths disk scan ran synchronously on the event loop and froze every request for minutes; it now runs in a threadpool, tolerates per-directory errors, and only stats audio files（清单里 #1，用户选的 V1 配置卡）：系统 `confirm()` 把四行长文案挤在白框里。现在是自绘配置卡 —— layers 图标 + 「AI 分轨 · N 首」+ 文件清单 + 一行说明（人声/鼓/贝斯/其他四条轨、结果先放临时区）+ 问号里放临时区/试听保存/模型内置/耗时，按钮「取消 · 开始分轨 N 首」 / AI stem separation now uses the in-app config card with the file list and a “?” bubble instead of the native confirm
- **`prompt()` 在 Electron 里根本不支持，5 个入口一直是坏的**：合并标签（侧栏/标签管理）、音色改名、修正样音文稿、清空全部数据 —— 点了直接抛 `Error: prompt() is not supported.`，弹一个红色「脚本错误」。新增 `appPrompt()`（自绘输入框：单行校验、`expect` 一字不差确认、`Esc` 取消、`Enter` 确认、错误红字、问号说明、危险红色主按钮），这 5 处全换掉；顺带把「清理缓存」的 `confirm` 也换成自绘弹窗 / `window.prompt()` does not exist in Electron, so five features (merge tags, rename voice, fix transcript, wipe-all) were throwing "prompt() is not supported". A new `appPrompt()` replaces them
- **去人声的确认框**（用户选的 V2 配置卡）：原来是个系统 `confirm()`，只说「对 1 首…做去人声」，不告诉你哪几首、哪几首会被跳过，点完就是一个可能跑几分钟的阻塞请求。现在用 `appConfirm` 的宽卡片：中性头部（mic-off 图标 + 「去人声 · 3 首」）+ 文件清单（单声道那条标灰划掉并注明「跳过」）+ 琥珀提示条说明哪个文件会跳过 + 输出格式/临时区那段说明收进「?」气泡。`appConfirm` 同时支持了 `icon` / `warn` / `list` 里的 `{ label, muted }` / 普通（非危险）清单卡片 / `help` / "Vocal removal confirmation now uses the in-app card: neutral header with mic-off icon, file list with skipped mono entries struck through, an amber note about what gets skipped, and the output-format explanation folded into a “?” bubble
- **工具条上那些按钮点一次只弹提示、动作不执行**：全局「?」提示的点击监听匹配的是 `[data-help]`，而常用功能条上的按钮（待归类审阅、重复检测、效果器…）全都带着 `data-help` 做悬停说明 —— 捕获阶段把点击 `stopPropagation()` 吞掉，于是第一次点只是把提示钉住，按钮自己的动作永远不跑。现在只有真正的 `.help-dot` 问号可以点击钉住，其它带 `data-help` 的可交互元素点击照常执行、提示只悬停显示 / Buttons that carry a `data-help` attribute for hover help (every quick-action chip) had their clicks swallowed by the global tooltip handler: the first click pinned the tooltip and the action never ran. Only actual `.help-dot` bubbles pin on click now
- **点「待归类审阅」主列表没切成待归类**：两件事叠在一起 —— ① 渲染完没把列表滚回顶部，保留着上一个列表的滚动位置，切过去看到的是中段、很容易当成没生效；② 滚动到底时那条「整库分页」逻辑还在跑，把库里的文件追加进了待归类列表（实测 1000 → 1581 条，最后一条变成库里某个 mp3）。现在待归类是一个独立模式（`window.__unclassifiedMode`）：渲染后 `scrollTop = 0`，到底不再拉整库分页；换回整库列表时自动退出该模式并同样回到顶部 / "Review unclassified" appeared to do nothing: the list kept its old scroll position, and scrolling to the bottom made the library pagination append real library files into the unclassified list. It is now its own mode: it scrolls to top on load, never pages in library files, and leaving the mode resets both
- **设置页那张表的动作按钮本是裸文字**：`.om-btn` 这个 class 在样式表里根本没定义（Tailwind preflight 又把按钮默认外观清掉了），「开始生成 / 补齐 / 导出 / 增量 / 导入」全是无边框纯文字。现在补成 V1 小号描边按钮（26px、7px 圆角、1px 边框、图标 + 文字，主操作蓝实心、`:disabled` 灰态），按下时改文字也不会再把图标冲掉 / The maintenance table's action buttons had no style at all (`.om-btn` was undefined); they now use the compact outlined button style with icons, a primary variant and a disabled state, and their running-state labels no longer wipe the icon
- 删除音效的确认弹窗加了「?」帮助气泡（跟界面上其它问号同一套：悬停显示、点击钉住），说明「仅移除记录」和「删除 N 个文件」的区别 —— 前者文件还在硬盘上、能重新导入，后者进回收站、清空就真没了，末尾一句「拿不准就选仅移除记录」 / The delete dialog now carries a “?” help bubble (same hover/pin behaviour as everywhere else) explaining remove-record versus delete-files
- **系统 confirm() 换成了自绘确认弹窗**（用户选定的 V1 / V2）：原生对话框是 Electron 弹的 Windows 白底窗口，样式一行都改不了。新增 `appConfirm()`：V1 = 紧凑确认卡（图标 + 标题 + 说明，按钮居中带 Esc / ↵ 提示），V2 = 危险操作卡（红色头部 + 可滚动文件清单 + 备注，按钮居中）；Esc 取消、Enter 走默认按钮（危险操作不发火）、点遮罩取消。已替换 7 处：删除音效（两路都能选，可从「删源文件」降级为「仅移除记录」）、删除/合并标签、批量删标签、撤销自动补全、修复路径 / Native confirm() replaced by an in-app dialog: `appConfirm()` with a compact card (V1) and a danger card with a scrollable file list (V2); Esc cancels, Enter hits the default button (never fires a destructive one), clicking the scrim cancels. Seven call sites converted
- **滚动条重做**：8px 实心灰块改成 8px 圆角半透明（`rgba(255,255,255,.16)`，悬停 `.3`）＋透明轨道，弹窗里的清单再用 6px 一档 / Scrollbars restyled to a slim translucent thumb with a transparent track：详情面板、标签、说明文字都能拖出一段蓝色选区，桌面软件看着很廉价。现在整个界面默认 `user-select: none`，只有输入类控件（input / textarea / select / contenteditable）和 AI 聊天消息（`.chat-message`）还能选 / Dragging across UI text used to paint a browser-style blue selection over the detail panel and labels; the whole shell is now non-selectable, with form controls and chat messages still selectable
- **按空格会弹出一圈橙白焦点框**（视图切换按钮、收藏星标这些最明显）：点完按钮焦点留在按钮上，一按空格浏览器把按钮标成 `:focus-visible`，Windows 默认焦点框是橙色。现在鼠标点按钮/链接不再抢焦点，空格时顺手挪走焦点；全局焦点样式统一成低调的强调色描边（Tab 键盘操作仍看得到），整应用再没有橙色框 / Pressing Space no longer flashes an orange focus ring on the last clicked button: mouse clicks on buttons and links no longer take focus, Space moves stray focus away, and the global focus style is the subtle accent ring (still visible when tabbing)
- **Shift / Ctrl 加选会顺手把播放切到那条**：加选完就开播最后点到的那条，正在听的那条被打断。现在 `Shift`（整段选）和 `Ctrl/Cmd`（切换一条）只改选中、不碰播放；只有普通单击才「选中 + 播放」。之后按空格播的是选中的第一条 / Shift and Ctrl clicks used to switch playback to the item you just extended to; they are now selection-only, and plain click still selects plus plays. Space keeps playing the first of the checked items
- **列表里多选、切到卡片视图后蓝框全没了**：卡片只在勾选框上带了勾选状态，`.selected` 类没在渲染时补上（列表行是在模板里拼的，卡片漏了），而切视图会整块重绘。现在卡片渲染时按 `selectedSounds` 直接带 `.selected`，渲染完统一走 `refreshSelectionUI()`（行 / 卡片 / 表头全选 / 计数条一起对齐）/ Selections made in list view no longer vanish when switching to card view: cards now get their `.selected` class at render time, and every re-render finishes with `refreshSelectionUI()` so rows, cards, the header select-all and the count pill all agree
- 播放态不再画跳动脉冲柱子：列表只留左侧绿色竖条、卡片只留绿色描边（用户要求「只要把边框变绿就行」）/ The playing state no longer draws pulsing bars: list rows keep only the green left bar and cards only the green ring
- **多选后按空格播的是最后点的那条**：空格改为固定播「选中的第一条」，而且「第一条」按屏幕上看到的列表顺序算（以前按 `soundData` 的导入顺序取，搜索/排序之后和眼睛看到的顺序对不上）/ Space now always plays the first of the checked items, ordered by the visible list rather than by import order
- **「已选 N 条」在卡片视图里占掉了一格卡片**：它本来是塞在 `#soundList` 里的第一个子节点（列表视图下粘顶很合适），而卡片视图 `#soundList` 是 `display:grid`，于是它成了一格。现在挪到搜索工具条里（搜索框右边），两个视图共用一套逻辑，不再挤占网格；窗口窄于 1000px 时只显示数字 / The “N selected” pill used to live inside the scroll container and occupied a grid cell in card view; it now sits in the search toolbar, shared by both views, and collapses to just the number below 1000px wide
- **卡片视图里正在播的卡片没有任何提示**：补上绿描边（播放压过选中的蓝色）+ 卡片头部 4 根绿色小柱。顺带发现 `.playing-indicator` 从来只有动画、没有尺寸和颜色，一直是隐形的，现在补全了（列表行里也会看到那撮小柱）/ The playing card had no indicator at all: it now gets a green ring (playing wins over the blue selection ring) plus four small green bars in the card header. The bars had animation rules but no size or colour, so they had always been invisible; that is fixed for list rows too
- **卡片视图的勾选角标压住文件名**：左上角那个画出来的角标正好盖在标题上，改成卡片头部的真勾选框（在文件名前面，内联排版，不遮任何字），单击切换、Shift 整段；卡片本身只保留内描边 / The card view's corner check badge covered the filename; cards now carry a real inline checkbox before the title, with click-to-toggle and shift-range
- **Shift 连选后文字后面一层蓝底**：浏览器把 Shift+点当成「扩展 DOM 选区」，卡片/行里的文字被拉成选区。现在列表和卡片 `user-select: none`，按下时还会清一次残留选区 / Shift+click used to extend the browser's text selection, painting a blue highlight over card text; the list and cards are now non-selectable and stale selections are cleared on mousedown
- **勾选框支持按住左键往下拖批量选择**：按住的框没勾 → 这一拖全是「选中」；按住的框已勾 → 这一拖全是「取消」。拖到列表上下边缘会自动滚；Shift+点仍然是从上次位置整段选。顺手修了单击白块会被随后那次 click 打回「没选中」的竞态（读到了过期的 `checkbox.checked`）/ The checkbox column now supports click-and-drag range selection (drag from an unchecked box selects, from a checked box deselects), with edge auto-scroll; Shift+click still selects a range, and a race that could undo a single checkbox click is fixed
- 正在播放的那一行竖条改成**绿色**（`#22c55e`，绿底微光），选中但没在播的仍是蓝色竖条；播放/暂停即时切换，勾选状态看白块不受影响 / The currently playing row now gets a green bar instead of blue, switching live on play/pause; selected-but-paused rows stay blue
- 列表快捷键：**F2 重命名 / Ctrl+C 复制文件 / Del 只移除记录 / Shift+Del 连源文件一起删**（两条删除路径都还弹确认框）；输入框聚焦、弹窗或右键菜单开着时不抢键，没选中目标时提示「先在列表里点一条音效」。右键菜单对应条目右侧也补上了这四组键 / List shortcuts: F2 rename, Ctrl+C copy file, Del remove record, Shift+Del delete source to recycle bin; both deletes still confirm, and the keys stay quiet while typing or with a dialog/menu open

- 右键菜单新增 **「添加到我的标签…」**：列出左侧「我的标签」里已有的分类（场景单选 / 属性多选），勾一个就给选中的音效挂上；只加不删，原有的标签都留着，换场景会替换旧场景 / New context-menu entry **Add to My Tags**: lists the tags already in the left sidebar (scene = single, attr = multi) and attaches them to the selected sounds without dropping existing ones

### Changed / 变更

- 右键菜单按原型的 V1 版重排（用户选定）：290px 宽、按「查找 / 标签 / 文件 / 重新分析 / 移除」分组并带小标题；行高 30px、hover 圆角高亮；长括号标签砍成「重新分析 · 描述」这种短标签，原来的说明挪到右侧灰字（只重算文本向量 / 不动描述和标签 / 磁盘文件保留 / 进回收站）；移除组整体转红；窗口矮时菜单自己滚，不再顶出屏幕 / Context menu rebuilt to the chosen V1 layout: grouped section titles, 30px rows with rounded hover, long parenthetical labels split into a short label plus a muted hint on the right, removal actions coloured red, and the panel scrolls instead of overflowing short windows

- 随包的 `EchoMind-描述包.json` / `EchoMind-标签包.json` 重新从库里导了一遍：65,149 条描述（18.0 MB）、65,149 条标签（17.3 MB，词表 5,141 项），旧包分别是 64,781 / 64,983 / 3,993 / Re-exported both bundled packs from the live library: 65,149 descriptions and 65,149 tag entries, vocabulary grew to 5,141 terms
- `GET /api/v1/files/{uuid}/user-tags` 现在连 `ids` 一起回；`PATCH /api/v1/tags/{id}` 支持改 `origin`。顺带修掉一个副作用：写标签时传 `names` 会把那些标签的来源一律改成 user（左栏立刻多出一堆 AI 标签），前端改成传 `tag_ids` 就不会 / user-tags now returns tag ids too, PATCH accepts origin, and writing tags by id no longer promotes AI tags into the sidebar
- 右键「复制文件」一直没有图标：lucide 里没有 `file-copy` 这个名字，换了 `clipboard-copy`（这个动作本来就是把文件丢进剪贴板）。顺手把渲染层用到的 36 个图标名全扫了一遍，只有这一个不存在，其余 35 个都在 / "Copy file" had no icon because lucide has no file-copy; it now uses clipboard-copy, which matches the action. All 36 icon names used in the renderer were checked and only that one was invalid
- 打包不再把 `config/forbidden-terms.json` 塞进 app.asar（禁词表自指，会让 `check_package_terms.py` 必挂）/ The forbidden-terms list is no longer packed into app.asar, which made the pre-release scan trip on itself
- 索引/波形失败的文件在列表和卡片上标红「无法索引」（悬停说明是音频向量 / 文本向量 / 波形哪一环失败），不用再对着没波形的行猜是不是自己搜错了 / Files whose source cannot be decoded now show a red “Unable to index” badge in list and card views, with a tooltip naming the failed stage
- 排序下拉的默认项从「最近导入」改成「匹配度」（新增项，排第一）：搜索结果按匹配百分比从高到低，整库列表保持后端下发的导入顺序；导入时间 / 文件名 / 时长 / 体积仍可手动切换 / The sort dropdown now defaults to a new Relevance (match percentage) entry, with import time, filename, duration and size still available
- `assets/renderer/context-menu.js` 按功能拆成 5 个文件（菜单本体 / 转码 / 标签 / 文件操作 / 批量重命名），行数 1,317 → 307+135+237+97+558，全局语义不变，`index.html` 里补了 4 个 `script defer` 标签 / Split context-menu.js into five per-feature modules (menu core, transcode, tags, file ops, batch rename); all symbols stay global, four extra script tags added

## [0.3.0-beta.23] - 2026-11-30 (Prerelease / 预发布)

> 测试版 V23。这一轮把采样拟音从「能出声」做到「能交付」：素材换成专业拟音包、引擎重写、远近强弱真正可听，另加我创建的音效入口、新手引导、四套毛玻璃皮肤。

### Added / 新增

- 采样拟音补齐 **34 条配方 / 7 个分类**（环境音 10、脚步 6、车辆 3、衣物摩擦 3、门与开关 4、日常拟音 4、碰撞与转场 4），全部绑定专业拟音素材包，不再从通用库里随机抽样 / Sampling Foley now ships 34 recipes across 7 categories, all bound to a dedicated sound-design pack instead of random library samples
- 「我创建的音效」入口：声音克隆 / AI 造音 / 采样拟音三类产物按来源聚合，点分类只看那一类 / New "Created by me" drawer groups voice-clone, AI sound and Foley output by source
- 安装包内置 OmniVoice 声音克隆权重（3.1 GB）与本地 TTS 引擎 Breeze（3.6 GB）：首次使用克隆不再联网下载，断网也能用 / The installer now carries the OmniVoice cloning weights and the local Breeze engine, so cloning works offline on first use
- 采样拟音保存新增「另存到文件夹」：直接复制成 <名字>.wav，不用等索引就能试听 / Recipe saves can now write straight to a chosen folder as a named WAV, usable without waiting for indexing
- 新手引导：装完第一次启动强制弹窗，9 步带高亮的实操指引，右上角可跳过，设置里能重看 / First-run guided tour with nine highlighted steps, skippable and replayable from settings
- 四套毛玻璃皮肤（V3 冷色 / 暖色，V4 轻纱 / 薄烟）：列表、工具栏、播放器、弹层全部透视，桌面图标透出时做模糊 / Four frosted-glass skins with transparent panels across list, toolbar, player and popups plus desktop blur

### Changed / 变更

- 采样拟音左栏改成两级分类：先列大类（带条数），点进看该类配方，顶部「‹ 全部分类」返回，并记住上次的分类 / Recipe panel now uses two-level navigation with per-category counts and a remembered selection
- 触控板四角标签改从配方的 labels 读取，并按引擎真实轴向重写全部 34 条（原来上下轴是反的） / Pad corner labels come from each recipe and all 34 were rewritten to match the real axis order, which was previously inverted
- 「声音配方」层列表改成可折叠下拉，标题与层数不再被触控板压住 / The layer list is now a collapsible dropdown so the recipe title is never overlapped
- 远近与强弱改成 WebAudio 低通 + 增益两级处理：拖到远处高频从 10.4 kHz 压到 1.2 kHz，强弱把细节层增益拉开 2.5 倍 / Distance and intensity now drive a WebAudio low-pass plus gain, so far really sounds distant and intensity changes layer balance
- 采样拟音输出统一为立体声（9 ms Haas 展开）并归一化到 −34 dBFS / Foley output is stereo with a Haas spread and normalized to −34 dBFS
- 配方与分类图标补齐到 36 + 7 个，每个分类、每条配方都有自己的图形 / Every category and recipe now draws its own icon instead of a generic fallback

### Fixed / 修复

- 环境音「一截一截」且带强嗡嗡声：改用长素材完整解码 + 环形叠合无缝循环，低频搁架改为按配方生效，雨天另加 90 Hz 高通并抬高雨点层 / Ambience stuttered and hummed: layers now decode in full and loop seamlessly, the low shelf is per recipe, and rain gets a 90 Hz high-pass with louder droplets
- 触控板拖动完全无反应：渲染脚本里同名全局变量导致 app-core.js 整份不执行，改掉名字并加了跨文件重名扫描 / Dragging the pad did nothing because a duplicate global stopped app-core.js from running; renamed and added a cross-file duplicate scan
- 顶部菜单被详情面板遮住：header 建立独立层叠上下文，工具栏与播放条补 z-index / Header dropdowns were covered by the detail panel, fixed with explicit stacking contexts
- 拖动窗口像卡住：Windows 上降级到 AccentState 3，并在移动期间暂停 backdrop-filter / Window dragging felt laggy, fixed by falling back to AccentState 3 and suspending backdrop-filter while moving

## [0.3.0-beta.22-r03] - 2026-11-27 (Prerelease / 预发布)

> 测试版 V22-r03。这一轮只做界面与可用性：设置、造音、详情、标签显示全面收拾一遍。

### Changed / 变更

- AI 设置改左导航布局；「LLM 模型 / Embedding 模型」换成中文用途名「对话模型（写描述、打标签）」「声音理解模型（决定按感觉搜得准不准）」 / Settings use a left nav; model tabs renamed to plain Chinese purpose labels
- 「创造音效」「拟音工坊」改名「AI 造音」「采样拟音」，各带一句用途副标题，避免看起来重复 / Renamed the two sound-creation entries to make their difference obvious
- 解释性文案统一收进「?」气泡（悬停显示、点击固定），界面上只留可点的东西 / Explanatory copy moved into hover-and-pin help bubbles
- 音效详情拆成「概览 / 标签与描述 / 效果器」三页；描述与标签合并成唯一编辑处，保存按钮带改动计数、支持撤销 / Detail panel split into three tabs with a single edit surface and counted save button
- 创造音效窗口固定 1080×700 居中，不再铺满；子分类改正方形图标块，参数由滑杆改成档位按钮 / Sound creation dialog is now a centered 1080×700 window with square category tiles and stepped parameters
- 列表标签列改成单行：显示前 3 个 + 「+N」，不再出现被切一半的第二行 / Tag column renders on one line with a "+N" overflow marker

### Added / 新增

- 新接口 `POST /api/v1/descriptions/batch-tags`、`GET /api/v1/descriptions/tags-status`：补齐缺系统标签的文件，并按真实缺口决按钮状态 / New endpoints to backfill missing system tags
- 「待归类审阅」现在把待归类文件铺进主列表（最多 1000 条），可播可右键归类；原试听小窗保留为「试听归类」 / Unclassified files now load into the main list
- 批量生成描述时顺带补系统标签（描述写完若标签为空就生成 4~8 个） / Description batch also fills in system tags

- 去掉音色库右上角重复的「长文本转语音」按钮（已并进声音克隆的标签页） / Removed the duplicate long-form TTS button from the voice library header
- 音色库「引擎」标签显示实际引擎：Breeze 在跑就显示 breeze，不再固定显示 volc / Voice library engine label now reflects the engine actually in use
- 长文本转语音并进「声音克隆」：顶部两个标签页（短音频 / 长音频），共用同一个音色库 / Long-form TTS folded into the Voice Clone dialog as a second tab, sharing one voice library
- 新增「长文本转语音」：粘贴整章文字后台生成，进度可查，可中途停止，输出文件夹和文件名自己选 / Long-form text to speech: paste a chapter, watch progress, stop midway, choose output folder and filename
- **右键「找相似」**：主列表右键菜单最上面，按「标签 / 描述 / 音频向量」混合找相似——同类段（词命中 + IDF）排在前面，听感段（CLAP 余弦 ≥ 0.55）接在后面，总数 100；结果顶部有「与 X 相似 · 返回全部」横幅 / **Find similar** in the list context menu: hybrid ranking of tag/description term hits (IDF-weighted, first) and CLAP audio neighbours (cosine ≥ 0.55, after), capped at 100, with a banner to return to the full list.
### Fixed / 修复

- 调 OmniVoice 权重下载接口必抛 `NameError`（`db_manager` 未定义） / OmniVoice download endpoint raised NameError
- 「模型就绪」胶囊点不开：顶栏是拖动区，胶囊和阈值弹窗没标 no-drag / Model status pill swallowed clicks in the drag region
- 效果器页被改空：渲染函数只认 `#effectPanel` 里的 `.effect-body`，骨架被拆掉了 / Effect tab rendered blank
- 音频协议补上 HTTP Range 支持，波形与播放头不再错位、拖动定位失效 / Audio protocol now supports HTTP Range

## [0.3.0-beta.22] - 2026-11-25 (Prerelease / 预发布)

> 测试版 V22。声音克隆从「要另开一个软件」变成装完就能用；主界面按原型重排。

### Added / 新增

- 内置 OmniVoice 引擎（k2-fsa OmniVoice，Qwen3 底座 + Higgs 音频分词器），不再依赖 VoiceStudio 应用；首次使用自动下载约 3.1 GB 权重，推理跑在独立子进程 / Built-in OmniVoice engine; no VoiceStudio app required, ~3.1 GB weights fetched on first use, inference isolated in a worker process
- 新接口 `GET /api/v1/files/by-ids`：按 id 批量取元数据，供「最近使用」回放播放历史 / New `/api/v1/files/by-ids` batch metadata endpoint

### Changed / 变更

- 合成引擎下拉框真正生效：选哪个引擎就用哪个模型念，不再被音色档案自带的 provider 绑住 / The engine dropdown is now authoritative for synthesis
- 声音克隆面板重排成「左音色库 + 右工作区」，按钮改主次网格，窄窗不再竖排 / Voice Clone dialog re-laid out: library on the left, workspace on the right
- 音色列表每行可**试听样音**；缺文稿的音色用黄点提示，点黄点补文稿 / Each voice row can preview its reference sample; missing reference text shows a warning dot
- 生成完**不再自动播放**；试听按钮改成播放/暂停切换 / No autoplay after synthesis; preview button toggles play/pause
- 主界面：工具条收进「工具 ▾」抽屉（Ctrl+T）；顶部六个入口统一成带边框的中性按钮并靠左排 / Tool strip collapsed into a drawer (Ctrl+T); header entries unified and left-aligned
- 左栏换成「库 / 整理」分组导航，文件夹树、标签、历史按需展开；「最近使用」直接把播放历史列进主列表 / Left rail becomes a grouped nav; folder tree, tags and history open on demand
- 列表补「标签」列、恢复显示一句话描述，行高更紧凑 / Tag column added, AI description restored, denser rows
- 无边框窗口 + 四角 14px 倒角（Win10 也可用），顶栏自绘最小化/最大化/关闭；启动页重做，品牌标记换成应用图标 / Frameless window with 14 px rounded corners on Win10; redesigned splash using the app icon
- 删除长音频面板，短音频本身就能念四分半的长文本 / Removed the long-form panel: the short panel already handles 4.5-minute text

### Fixed / 修复

- 「克隆了但都是一个声音」：Breeze/OmniVoice 缺样音文稿时不再静默退回默认声音，改成明确报错 + 一键补文稿 / Cloning no longer silently falls back to the default voice when the reference transcript is missing
- 克隆结果存不下来：导出和保存到音效库都被路径校验拒绝 / Clone output could not be saved: export and save-to-library were rejected by the path guard
- 打包漏了 `accelerate` 的 dist-info，导致 CLAP/BGE 模型加载失败、界面显示「模型错误」 / The `accelerate` dist-info is no longer filtered out of the bundle: CLAP/BGE failed to load without it
- 模型胶囊只有问号能点：顶栏拖拽区吞掉点击，现在整块可点，弹窗里能看到当前阈值效果并可恢复默认 / The model pill is clickable everywhere; the popup shows what the current threshold means and can reset to 0.15
- 损坏文件面板的 ✕ 点不动、历史条目点不动（找不到就按 id 回查，再不行按路径播） / Broken-file panel close button and history entries are now clickable
- 点「收藏」显示全部音效 / The Favorites entry opens favorites instead of the full list

---

## [Unreleased]

_（暂无）_


## [0.3.0-beta.21] - 2026-11-11 (Prerelease / 预发布)

> 测试版 V21。这一版不添功能，专治「库太胖」和「索引太黏」。

### Changed / 变更

- 数据库瘦身：波形峰值原来按 float32 完整十进制存（单点 17 位有效数字、占整库 79%），改成 3 位小数 + 紧凑 JSON 后库从 3.32 GB 降到 1.05 GB，点数与渲染不变 / Waveform peaks are stored at 3 decimals with compact JSON: the database shrank from 3.32 GB to 1.05 GB with identical point counts and rendering
- 索引遇到坏文件直接跳过：解码失败标记终态 decode_failed，自动对账不再反复重试，改之前 32 个解不开的文件每轮白等 632 秒 / Decode failures are now terminal: 32 unreadable files used to burn 632 s per reconcile round while healthy files take 0.26 s each
- 索引改成停手后再跑：改标签、写描述、改名不再每次排一个约 14 秒的任务，停止操作 6 秒后合并成一个，有任务在跑会自动补一轮 / User edits are debounced: saving tags, descriptions and renames merges into one job 6 s after you stop editing instead of one ~14-second job per save
- 自动续跑加退避：一轮里一条都没成功就等 20/40 秒再试，连续 3 轮无进展就停，不再每 3 秒自转 / Automatic reconcile backs off after a round with zero progress instead of re-scheduling every 3 seconds
- 毒文件名单清理：清掉 20 条误封条目（那些文件其实有正常向量），名单从 84 条收敛到 30 条 / Pruned 20 false positives from the poison file list

### Fixed / 修复

- 程序图标恢复：Electron 升级时主程序是改名来的，带的是 Electron 默认原子图标，文件属性也写着 Electron / GitHub, Inc.，现改用 build/icon.ico 重新注入并补齐产品名与版权 / Restored the application icon and product metadata lost when the Electron shell was replaced by hand
- 索引加阶段计时日志：日志里一行「[索引] 阶段耗时 …」就能看出每次索引的时间花在哪一段 / Added stage-level timing logs so a slow index run can be attributed without guessing

## [0.3.0-beta.20] - 2026-11-05

> 测试版 V20。安全加固一轮（审计报告 14 条全部处理）+ Electron 从 28 升到 45，
> 顺带把长音频的语速和停顿做了后处理。/ Beta 20 is a security pass plus an Electron jump
> from 28 to 45, with long-form TTS pacing fixed after generation.

### Security / 安全

- 后端加一次性令牌：所有 /api/v1/* 都要 X-EchoMind-Token，外部页面拿不到数据 / One-shot API token on every /api/v1/* endpoint
- 更新包加 Ed25519 签名：公钥硬编码在应用里，被改过的包装不进去 / Update packages are now Ed25519-signed and verified before apply
- 音效生成的 API Key 并入 DPAPI 通道，不再明文落盘 / Audio-generation API key moved into the same DPAPI store as the LLM keys
- IPC 四个文件入口加素材库边界：写文件、重命名、送回收站只认库内路径 / Four IPC file entry points now enforce library-root boundaries
- 后端五个写接口补路径边界（复制、合并重复、删损坏文件、导出特效、解码诊断） / Five backend write endpoints gained library-root path guards
- 主窗口补导航与新窗口拦截，CSP 去掉 script-src 的 unsafe-inline 并补齐 object-src/base-uri/frame-src / Main window navigation guards; CSP tightened
- escapeHtml 补转义单双引号，并从 ai-chat.js 前移到 utils.js / escapeHtml now escapes quotes and moved to utils.js

### Added / 新增

- 长音频后处理：压掉过长停顿再整体提速，音高不变 / Long-form TTS post-processing compresses long pauses and speeds playback up without changing pitch
- 音色库试听加了「暂停试听」按钮，关闭面板一定停声 / Voice preview gained a pause button; closing the panel always stops playback
- 检查更新显示构建号（构建 r33），能确认本地装的到底是哪一版 / Update check now shows the build stamp

### Changed / 变更

- Electron 28.3.3 升到 45.2.2；音频协议从 registerFileProtocol 迁到 protocol.handle / Electron upgraded from 28.3.3 to 45.2.2; audio protocol migrated to protocol.handle
- 音效库的样音文稿输入框改多行，长句子能看全 / Reference transcript input is now multi-line
- 保存位置允许直接粘贴路径，选文件夹失灵时还有退路 / Output folder can be typed directly
- 窗口尺寸写盘加 400ms 防抖，拖动时不再每次都落盘 / Window bounds writes debounced to 400 ms
- 复制文件优先走 Electron 原生剪贴板，不再每次起 powershell / File copy uses the native clipboard first
- 57 个前端脚本改成 defer 加载，首屏不再被串行解析堵住 / 57 renderer scripts now load with defer

### Performance / 性能

- app.asar 30.7 MB 缩到 11.7 MB（去掉重复的描述包） / app.asar shrunk from 30.7 MB to 11.7 MB
- locales 只保留中英文，36 MB 降到 2 MB / locales trimmed to Chinese and English
- 增量包删除清单加白名单，不再误删用户的描述包/标签包/知识包和 Breeze / Update remove-list whitelist stops deleting user packs and Breeze

## [0.3.0-beta.19] - 2026-11-04

> 测试版 V14。可用性清账：导入 6.5 万条压到 1 分钟内、保存标签 10 秒 → 0.5 秒、 / 
> 两套标签合成一个入口、后端主文件拆成 21 个模块（10,147 → 5,330 行）。 / Beta 14 is a usability pass: importing 65k files down to under a minute, saving tags from 10s to 0.5s, unified tag entry, and the backend main file split into 21 modules.

### Changed / 变更

- 两套标签合并成一个入口：一个弹窗选预设词或输入自定义，用户不用区分两套 / Tags merged into one entry: a single dialog for preset words and custom labels, users no longer need to know there are two stores
- 后端主文件拆分：129 个接口搬进 21 个模块（10,147 → 5,330 行） / Backend main file split: 129 endpoints moved into 21 modules (10,147 → 5,330 lines)
- 时长显示改 `HH:MM:SS`，主列表、播放器、波形坐标统一 / Duration display switched to `HH:MM:SS` across list, player and waveform ruler
- 导入完成后提示「请导入知识包」，不再提示「索引还没建完」 / Import completion now suggests importing the knowledge pack instead of warning about unfinished indexing
- AI 生成音效改落 `%APPDATA%\EchoMind\generated\YYYYMMDD\`，历史支持重命名 / 定位 / 删除 / Generated audio now lands in a stable directory; history supports rename, reveal in folder and delete

### Performance / 性能

- 导入写库改批量事务 + 单线程 executor：6.5 万条十几分钟 → 1 分钟内 / Import writes batched into transactions on a single-thread executor: 65k files from 15+ minutes to under a minute
- 保存标签时清搜索缓存改后台执行：10 秒 → 0.5 秒 / Search-cache invalidation moved to the background: saving tags from 10s to 0.5s
- 左侧标签树改轻量刷新，只拉 `/api/v1/tags`（0ms） / Tag tree refresh now only queries `/api/v1/tags` (0ms) instead of the 2.2s full-library aggregation
- AI 生成音效响度标准化到 -16 LUFS、峰值 ≤ -1 dBTP（实测增益 +5.2 / +7.5 dB） / Generated audio normalized to -16 LUFS with peak below -1 dBTP (measured gain +5.2 / +7.5 dB)

### Fixed / 修复

- 长文本生成超过 45 秒后内容对不上：Breeze 默认按 600 字切分（约 120 秒一整段），改成 150 字（约 30 秒），服务端逐段生成且每段沿用第一段的音色 / Long-form synthesis drifted past 45s: Breeze split at 600 chars by default (~120s a pass); lowered to 150 chars (~30s), each piece conditioned on the first to keep the voice stable
- 中文音色名注册 Breeze 报 400：voice id 只接受 ASCII 字母数字短横下划线 / CJK voice names failed to register: the voice id only accepts ASCII letters, digits, dash and underscore
- 重新读取目录报 canonicalize_path 未定义 / Library rescan failed with canonicalize_path undefined
- 设置里新增本地数据面板：查看占用、清理缓存、清除全部数据 / Settings gained a Local Data panel: usage, cache clear, full reset
- 一句话描述保存失败：`canonical_path` 未命中时按 `file_uuid` 兜底写入 / One-line description save failure: falls back to `file_uuid` when `canonical_path` misses
- 系统标签与右键加标签保存失败：`_projects_deleting` 漏了调用括号 / Tag save failure: a missing call parenthesis on `_projects_deleting`
- 重新读取目录扫到父目录：`list_library_roots` 改为按盘符求公共前缀 / Library rescan no longer walks the parent folder: roots are computed per drive via common prefix
- 拖拽导出 `handlePlaybackEnded is not defined` / Drag-export crashed with `handlePlaybackEnded is not defined`
- 更新器静默挂起：`.finish-update.cmd` 生成后从未被执行 / Updater no longer silently defers: the finish-update script is now actually executed
- 知识包：四级匹配、向量按 `file_uuid` 去重、文本向量维度校验不再误判整包拒收 / Knowledge pack: four-level matching, vector dedupe by `file_uuid`, and dimension checks no longer reject whole packs
- 扫描跳过系统目录（回收站 / System Volume Information / 缓存 / 点开头目录） / Scanning skips system folders (recycle bin, System Volume Information, caches, dot-directories)

### Fixed / 修复

- **长 ID3 配乐 MP3 编不出音频向量**：`melworker._main()` 把 `_process_one()` 返回的 `(features, reason)` 当成 features 传给 `_forward_one()`，内部 `AttributeError` 被吞掉，worker 对任何文件都返回 None；修复后实测 `audio_vector` ready 64,873 / failed 1 → ready 64,874 / failed 0 / **Long-ID3 tracks had no audio vector**: the mel worker passed the `(features, reason)` tuple straight to `_forward_one()`, whose swallowed `AttributeError` made every encode return None; the live library went from 64,873 ready / 1 failed to 64,874 ready / 0 failed.
- **失败原因写不出来**：artifact 的 `error_message` 现在带 worker 回报的具体原因（`blacklisted` / `decode_timeout` / `forward_none` / `processor_error`），不再只有一句「批量编码未产出向量（原因: unknown）」 / **Failure reasons are now recorded**: artifact `error_message` carries the worker-reported cause (`blacklisted`, `decode_timeout`, `forward_none`, `processor_error`) instead of a bare unknown.
- **`compute_mel_batch()` 误判**：特征提取超过 3 秒的正常文件会被写成 `error`，现在只记诊断并继续 forward / **Slow files were misreported**: files taking more than 3 s in feature extraction were written as `error`; they are now only logged and still encoded.
- **全新安装的文件列表会报错**：全新数据库在表还不存在时就尝试补列，异常被吞掉，导致缺 `is_favorite` / `sha256` / `source`，文件列表接口直接抛 `no such column`；现在建表后立即补列，已用全新库实测通过 / **Fresh installs had a broken file list**: the column top-up ran before the tables existed and its exception was swallowed, leaving `is_favorite`, `sha256` and `source` missing; it now runs right after table creation and a brand-new database passes.
- **导入知识包/描述包在手写描述面前会一条都写不进去**：`metadata_pack.apply()` 里的闭包写 `skipped += 1` 少了 `nonlocal`  ，只要库里有一条非 `[auto]` 的描述就抛 `UnboundLocalError`，异常被吞成一条 warning，整批 `continue`，界面显示「应用 0 条」  / **Pack imports silently applied nothing**: a missing `nonlocal` in `metadata_pack.apply()` raised `UnboundLocalError`  whenever the library already had a hand-written description, and the swallowed exception made the whole batch write nothing.

### Changed / 变更

- **毒文件名单保持「漏封」**：单文件编码超时不再写名单（原来的三列格式读取端从来不认，实际从未生效），只记一条 warning；名单只由二分定位失败两次的文件写入 / **Timeouts no longer poison-list a file**: the old three-column write was never honoured by the reader and is removed; only files that fail twice during bisection are recorded, so one timeout can no longer lock a good file out for three days.
- **工件计数只看仍然存在的文件**：`get_artifact_counts` 改为 `JOIN files`，无主工件不再让界面永远显示「待索引 N」 / **Artifact counts ignore orphan rows**: `get_artifact_counts` now joins `files`, so rows whose file was deleted no longer keep a phantom pending counter alive.

### Removed / 清理

- **24 行孤儿工件已清理**（音频 pending 6 / ready 2、文本 pending 8、波形 pending 1 / ready 7），删除前把整行写进 `%APPDATA%\EchoMind\db\orphan-artifacts-*.json` / **24 orphan artifact rows removed** (audio pending 6 / ready 2, text pending 8, waveform pending 1 / ready 7); every row was journalled to `orphan-artifacts-*.json` before deletion.
- **新增 `scripts/prune_orphan_artifacts.py`**：默认 dry-run，`--apply` 才删除，删前自动落 JSON 备份 / **New maintenance script** `scripts/prune_orphan_artifacts.py` is dry-run by default and journals every row before `--apply` deletes it.

### Docs / 文档

- **新增根因记录** `docs/长ID3音频向量-根因与修复-20261031.md`：证据链、改动清单、复现脚本 / **New root-cause record** `docs/长ID3音频向量-根因与修复-20261031.md` documents the evidence chain, the change list and the reproduction scripts.

## [0.3.0-beta.12] - 2026-10-29

> 测试版 V12。这一版做的是「助理能看见、能听见」：顶栏的小精灵换成了一个会呼吸、会眨眼、会跟着说话的少女形象，声音换成少女音，长回复也改成了边合成边播。 / Beta 12 gives the assistant a face and a voice: the top-bar mascot becomes an animated少女, her voice moves to a girl timbre, and long replies are synthesised sentence by sentence.

### Added / 新增

- **助理形象**：顶栏「声音克隆」右侧换成 WebGL 网格形象（回声少女），会眨眼、呼吸、头发随头部摆动；点它仍然打开助理面板 / **Assistant avatar**: the mascot beside the top-bar controls is now a WebGL mesh character that blinks, breathes and sways her hair; clicking it still opens the assistant panel
- **说话对口型**：播报时按音量驱动嘴部网格 / **Lip sync**: the mouth mesh follows playback loudness
- **少女音**：本地 Breeze TTS 增加了音色指令，助理播报的基频从 190 Hz 提到 238 Hz / **Girl voice**: a voice-style instruction on local Breeze TTS raises the assistant's median pitch from 190 Hz to 238 Hz
- **实时语音**：长回复按句切分、流水线合成，第一句出声从 7–9 秒降到约 1.1 秒；新回复会打断上一条 / **Realtime speech**: replies are split into sentences and synthesised as a pipeline, cutting time-to-first-audio from 7–9 s to about 1.1 s; a newer reply cancels the previous one

### Changed / 变更

- 助理名字从「大肥鱼」统一为「回声」，面板标题、欢迎语、提示、设置项都改 / **Renamed**: the assistant is called 回声 everywhere (panel title, welcome text, tooltips, settings)
- 助理人设写明了语音能力，不再自称「没有语音输出能力」 / **Persona**: the system prompt now states the assistant does speak when the voice toggle is on

### Fixed / 修复

- 播报口型钩子挂在不存在的全局对象上，从未生效 / The lip-sync hook was attached to a global that never existed in the renderer
- 语音开关默认关闭，助理从不出声 / The voice toggle defaulted to off, so the assistant never spoke

## [0.3.0-beta.11] - 2026-10-25

- （该版本的条目在整理时缺失，改动见 git 历史与 `docs/` 下的实施记录
  / entries for this version are missing; see git history and `docs/`)