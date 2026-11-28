/* duplicates-confirm.js —— 重复检测那一批确认框（清单 #10–#22）
 *
 * 以前每处都是 confirm()：一组 5 个动作各配一句长文案，批量还有「再确认一次」。
 * 这里统一成一个卡片：
 *   组内（V1）：带「保留 / 删除」标记的文件清单 + 琥珀提示 + 两个动作
 *   批量（V3）：三个数字（组数 / 副本数 / 预计释放）+ 每组一行 + 四个动作
 *   二次确认（V4）：同样的数字再来一次，只说「回收站清空就真没了」
 */
(function () {
    "use strict";

    var HELP = "移入回收站可以从回收站找回；只删库记录则磁盘文件不动。\n备份目录里的副本永远不受影响。";

    function esc(s) {
        return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    }
    function fmtBytes(n) {
        var bytes = Number(n || 0);
        if (!bytes) return "0 MB";
        if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + " KB";
        if (bytes < 1024 * 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + " MB";
        return (bytes / 1024 / 1024 / 1024).toFixed(2) + " GB";
    }
    window.dupFmtBytes = fmtBytes;

    window.dupCard = async function dupCard(opts) {
        var o = opts || {};
        var files = Array.isArray(o.files) ? o.files : [];
        var rows = Array.isArray(o.rows) ? o.rows : [];
        var stats = Array.isArray(o.stats) ? o.stats : [];
        var buttons = (Array.isArray(o.buttons) && o.buttons.length) ? o.buttons : [{ id: "ok", label: "确定", kind: "primary", default: true }];
        var help = o.help || HELP;

        document.querySelectorAll(".dc-overlay").forEach(function (el) { el.remove(); });

        // 有「保留」项的时候，其余自动标成「删除」，省得每处都手写
        var hasKeep = files.some(function (f) { return f && typeof f === "object" && f.keep; });
        var filesHtml = files.length
            ? '<div class="dc-files">' + files.map(function (f) {
                var path = typeof f === "string" ? f : f.path;
                var keep = typeof f === "object" && f.keep;
                var size = typeof f === "object" && (f.size || f.file_size) ? fmtBytes(f.size || f.file_size) : "";
                var badge = keep
                    ? '<span class="dc-badge is-keep">保留</span>'
                    : (hasKeep || (typeof f === "object" && f.del)
                        ? '<span class="dc-badge is-del">删除</span>'
                        : '<span class="dc-dot"></span>');
                return '<div class="dc-f">' + badge + '<span class="dc-path" title="' + esc(path) + '">' + esc(path) + '</span>'
                    + (size ? '<span class="dc-size">' + size + '</span>' : "") + "</div>";
            }).join("") + "</div>"
            : "";
        var rowsHtml = rows.length
            ? '<div class="dc-files">' + rows.map(function (t) {
                return '<div class="dc-f"><span class="dc-dot"></span><span class="dc-path">' + esc(t) + "</span></div>";
            }).join("") + "</div>"
            : "";
        var statsHtml = stats.length
            ? '<div class="dc-sum">' + stats.map(function (s) {
                return "<div><b>" + esc(s.value) + "</b><span>" + esc(s.label) + "</span></div>";
            }).join("") + "</div>"
            : "";

        var headClass = o.tone === "danger" ? "dc-head is-danger" : "dc-head";
        var holder = document.createElement("div");
        holder.innerHTML = '<div class="dc-overlay"><div class="dc-panel" role="dialog" aria-modal="true">'
            + '<div class="' + headClass + '"><i data-lucide="' + (o.tone === "danger" ? "alert-triangle" : "copy-check") + '" class="w-4 h-4"></i>'
            + "<span>" + esc(o.title || "确认") + "</span>"
            + '<span class="help-dot dc-help" data-help="' + help + '">?</span></div>'
            + '<div class="dc-body">' + statsHtml + filesHtml + rowsHtml
            + (o.warn ? '<div class="dc-warn"><i data-lucide="alert-triangle" class="w-3.5 h-3.5"></i><span>' + o.warn + "</span></div>" : "")
            + (o.note ? '<div class="dc-note">' + o.note + "</div>" : "")
            + "</div>"
            + '<div class="dc-acts">' + buttons.map(function (b) {
                var kind = b.kind ? " is-" + b.kind : "";
                return '<button type="button" class="ac-btn' + kind + '" data-dc="' + b.id + '"><span>' + esc(b.label) + "</span></button>";
            }).join("") + "</div>"
            + "</div></div>";

        var overlay = holder.firstElementChild;
        document.body.appendChild(overlay);
        if (typeof lucide !== "undefined" && lucide.createIcons) lucide.createIcons();

        return new Promise(function (resolve) {
            var done = false;
            function finish(id) {
                if (done) return;
                done = true;
                document.removeEventListener("keydown", onKey, true);
                overlay.remove();
                resolve(id);
            }
            function onKey(e) {
                if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); finish("cancel"); }
            }
            document.addEventListener("keydown", onKey, true);
            overlay.addEventListener("mousedown", function (e) {
                if (e.target === overlay || e.target === overlay.firstElementChild) finish("cancel");
            });
            overlay.querySelectorAll(".ac-btn").forEach(function (btn) {
                btn.addEventListener("click", function (e) {
                    e.stopPropagation();
                    finish(btn.dataset.dc);
                });
            });
        });
    };
})();
