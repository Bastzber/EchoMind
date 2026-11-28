/* history-menu.js —— 历史记录：右键菜单 / 清空（确认卡）/ 撤销
 *
 * 以前右键任意一行就直接弹「清空整个列表」，很容易误触。
 * 现在右键先出菜单：删除这一条 / 复制路径 / 在文件夹里显示 / 清空全部…
 * 清空走自绘确认卡，清完 10 秒内还能撤销。
 */
(function () {
    "use strict";

    var undoState = { play: null, use: null };

    function kindLabel(kind) {
        return kind === "play" ? "历史播放记录" : "历史操作记录";
    }

    function closeMenu() {
        var el = document.getElementById("historyRowMenu");
        if (el) el.remove();
    }

    function notify(text, type) {
        if (typeof showNotification === "function") showNotification(text, type || "info");
    }

    function openHistoryRowMenu(event, kind, entry) {
        closeMenu();
        var list = readHistory(kind);

        var menu = document.createElement("div");
        menu.id = "historyRowMenu";
        menu.className = "fixed z-[400] rounded-lg border shadow-xl py-1 w-56";
        menu.style.background = "var(--bg-secondary)";
        menu.style.borderColor = "var(--border-color)";

        function addItem(text, hint, onClick, danger) {
            var row = document.createElement("button");
            row.type = "button";
            row.className = "w-full flex items-center gap-2 px-3 py-2 text-left text-xs hover:bg-white/5";
            if (danger) row.style.color = "#f87171";
            var label = document.createElement("span");
            label.className = "flex-1 min-w-0 truncate";
            label.textContent = text;
            row.appendChild(label);
            if (hint) {
                var hintEl = document.createElement("span");
                hintEl.className = "opacity-50 text-[10.5px]";
                hintEl.textContent = hint;
                row.appendChild(hintEl);
            }
            row.addEventListener("click", function (e) {
                e.stopPropagation();
                closeMenu();
                onClick();
            });
            menu.appendChild(row);
        }

        addItem("删除这一条", "仅这条", function () {
            var next = readHistory(kind).filter(function (it) { return it.path !== entry.path; });
            writeHistory(kind, next);
            renderHistoryPanels();
            notify("已删除这条历史记录（不影响磁盘文件）", "info");
        });

        addItem("复制文件路径", "", function () {
            try {
                navigator.clipboard.writeText(entry.path || "");
                notify("路径已复制", "success");
            } catch (e) {
                notify("复制失败", "error");
            }
        });

        addItem("在文件夹里显示", "", function () {
            window.electronAPI?.fileImport?.revealInExplorer?.(entry.path);
        });

        addItem("清空全部" + kindLabel(kind) + "…", list.length + " 条", function () {
            clearHistoryKind(kind);
        }, true);

        document.body.appendChild(menu);
        var rect = menu.getBoundingClientRect();
        var left = Math.min(event.clientX, window.innerWidth - rect.width - 8);
        var top = Math.min(event.clientY, window.innerHeight - rect.height - 8);
        menu.style.left = Math.max(8, left) + "px";
        menu.style.top = Math.max(8, top) + "px";

        setTimeout(function () {
            function onDocClick(e) {
                if (!menu.contains(e.target)) {
                    closeMenu();
                    document.removeEventListener("click", onDocClick);
                }
            }
            document.addEventListener("click", onDocClick);
        }, 50);
    }

    async function clearHistoryKind(kind) {
        var list = readHistory(kind);
        if (!list.length) {
            notify(kindLabel(kind) + "是空的", "info");
            return;
        }
        var pick = await appConfirm({
            title: "清空全部" + kindLabel(kind) + "（" + list.length + " 条）？",
            icon: "history",
            danger: true,
            body: "清的是这份操作清单，不是音效。",
            impact: [
                { label: "会影响", value: "这份清单归零，左栏这一列表变空" },
                { label: "音效文件", value: "一个都不删，磁盘上的源文件不动" },
                { label: "音效库", value: "库里的音效、标签、描述、收藏全都还在" },
                { label: "能恢复吗", value: "10 秒内可撤销；之后再操作一次会重新记上来" },
            ],
            note: "清空只影响“谁在什么时候动过什么”的记录，不会删音效本身；10 秒内还能撤销。",
            buttons: [{ id: "clear", label: "清空 " + list.length + " 条", kind: "danger" }],
        });
        if (pick === "cancel") return;

        undoState[kind] = { list: list, at: Date.now() };
        writeHistory(kind, []);
        renderHistoryPanels();
        showUndoBar(kind, list.length);
        setTimeout(function () {
            if (undoState[kind] && Date.now() - undoState[kind].at >= 9000) {
                undoState[kind] = null;
                var bar = document.getElementById("historyUndoBar-" + kind);
                if (bar) bar.remove();
            }
        }, 10000);
    }

    function showUndoBar(kind, count) {
        var old = document.getElementById("historyUndoBar-" + kind);
        if (old) old.remove();
        // 面板里的块名是 usage，传进来的 kind 是 use —— 这里做个映射
        var blockKind = kind === "use" ? "usage" : kind;
        var block = document.querySelector('.history-block[data-kind="' + blockKind + '"]');
        if (!block) return;

        var bar = document.createElement("div");
        bar.id = "historyUndoBar-" + kind;
        bar.className = "mt-1 flex items-center gap-2 px-1.5 py-1 rounded text-[11px]";
        bar.style.background = "rgba(74,222,128,.10)";
        bar.style.border = "1px solid rgba(74,222,128,.28)";
        bar.style.color = "#4ade80";

        var text = document.createElement("span");
        text.className = "flex-1";
        text.textContent = "已清空 " + count + " 条";
        bar.appendChild(text);

        var undo = document.createElement("button");
        undo.type = "button";
        undo.className = "px-2 py-0.5 rounded";
        undo.style.border = "1px solid rgba(74,222,128,.45)";
        undo.textContent = "撤销";
        undo.addEventListener("click", function (e) {
            e.stopPropagation();
            var snapshot = undoState[kind];
            if (!snapshot) { bar.remove(); return; }
            writeHistory(kind, snapshot.list);
            undoState[kind] = null;
            bar.remove();
            renderHistoryPanels();
            notify("已恢复 " + snapshot.list.length + " 条记录", "success");
        });
        bar.appendChild(undo);
        block.appendChild(bar);
    }

    document.addEventListener("scroll", closeMenu, true);
    window.addEventListener("resize", closeMenu);

    window.openHistoryRowMenu = openHistoryRowMenu;
    window.clearHistoryKind = clearHistoryKind;
})();
