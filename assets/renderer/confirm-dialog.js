/* confirm-dialog.js —— 自绘确认弹窗，替掉系统 confirm()
 *
 * 系统 confirm() 是 Electron 弹的 Windows 原生对话框，样式一点改不了，
 * 跟深色界面完全不搭（白底、系统按钮、橙色焦点框）。
 *
 * 用法（返回被点按钮的 id；取消/关闭返回 'cancel'）：
 *   const pick = await appConfirm({
 *       title: '从软件中移除 3 条记录？',
 *       body: '磁盘上的文件会保留，只是从库里移除记录。',
 *       list: ['a.mp3', 'b.mp3', 'c.mp3'],     // 可选，> 5 条会自动滚动
 *       danger: false,                          // true = 红色头部 + 危险按钮
 *       buttons: [
 *           { id: 'records', label: '仅移除记录', kind: 'primary', default: true },
 *           { id: 'source', label: '删除 3 个文件', kind: 'danger' }
 *       ]
 *   });
 *   if (pick === 'cancel') return;
 *
 * kind: 'primary'（蓝实心）/ 'danger'（红实心）/ 'ghost-danger'（红描边）/ 省略（普通）
 * 键盘：Esc = 取消；Enter = default 按钮（没有 default 时：危险弹窗不发火）
 */
(function () {
    'use strict';

    var CANCEL_HINT = 'Esc';

    function svgIcon(danger, iconName) {
        // 方形图标底座 + lucide 图标（跟列表里的图标同一套）
        const name = iconName || (danger ? 'trash-2' : 'info');
        return '<div class="ac-ico' + (danger ? ' is-danger' : ' is-info') + '">'
            + '<i data-lucide="' + name + '" class="w-4 h-4"></i></div>';
    }

    function buttonHtml(btn, isDefault) {
        var kind = btn.kind ? ' is-' + btn.kind : '';
        var hint = btn.id === 'cancel' ? CANCEL_HINT : (isDefault ? '↵' : '');
        // disabled：按钮存在但不可点（例如「没有可删除的源文件」），要能看出来不能点
        var disabled = btn.disabled ? ' disabled' : '';
        var style = btn.disabled ? ' style="opacity:.45;cursor:not-allowed"' : '';
        return '<button type="button" class="ac-btn' + kind + '"' + disabled + style + ' data-ac-id="' + btn.id + '">'
            + '<span>' + (btn.label || btn.id) + '</span>'
            + (hint ? '<span class="ac-kbd">' + hint + '</span>' : '')
            + '</button>';
    }

    window.appConfirm = function appConfirm(options) {
        var opts = options || {};
        var buttons = (opts.buttons && opts.buttons.length)
            ? opts.buttons.slice()
            : [{ id: 'ok', label: opts.okLabel || '确定', kind: opts.danger ? 'danger' : 'primary', default: true }];
        if (!buttons.some(function (b) { return b.id === 'cancel'; })) {
            buttons.unshift({ id: 'cancel', label: opts.cancelLabel || '取消' });
        }
        // 默认按钮：显式标了 default 的优先；危险弹窗里没标就干脆不认回车
        var defaultBtn = buttons.filter(function (b) { return b.default && b.id !== 'cancel'; })[0] || null;

        var list = Array.isArray(opts.list) ? opts.list.filter(Boolean) : [];
        var MAX_ROWS = 60;
        var shown = list.slice(0, MAX_ROWS);
        var extraCount = list.length - shown.length;
        // 条目可以是字符串，也可以是 { label, muted }（muted 用来标「会被跳过」这种）
        var labelOf = function (item) {
            if (item && typeof item === 'object') return String(item.label || '');
            return String(item);
        };
        var mutedOf = function (item) {
            return !!(item && typeof item === 'object' && item.muted);
        };

        var helpDot = opts.help
            ? '<span class="help-dot ac-help" data-help="' + opts.help + '">?</span>'
            : '';

        // 影响条：这些确认最缺的就是「到底动了什么、能不能反悔」
        var impact = Array.isArray(opts.impact) ? opts.impact.filter(Boolean) : [];
        var impactHtml = impact.length
            ? '<div class="ac-impact">' + impact.map(function (row) {
                return '<div><b>' + (row.label || '') + '：</b>'
                    + '<span' + (row.danger ? ' class="ac-impact-bad"' : '') + '>' + (row.value || '') + '</span></div>';
            }).join('') + '</div>'
            : '';

        var panel;
        if (list.length) {
            // 宽卡片：头部（危险=红 / 普通=中性）+ 清单 [+ 提示条] [+ 脚注]
            var headClass = opts.danger ? 'ac-head' : 'ac-head is-info';
            var headIcon = opts.danger ? 'alert-triangle' : (opts.icon || 'info');
            panel = '<div class="' + headClass + '">'
                + '<i data-lucide="' + headIcon + '" class="w-4 h-4"></i>'
                + '<span>' + (opts.title || '确认') + '</span>'
                + helpDot + '</div>'
                + '<div class="ac-body">'
                + (opts.body ? '<div class="ac-lead">' + opts.body + '</div>' : '')
                + '<div class="ac-list">'
                + shown.map(function (item) {
                    var muted = mutedOf(item);
                    return '<div class="ac-li' + (muted ? ' is-muted' : '') + '"><span class="ac-dot"></span>'
                        + '<span class="ac-name">' + labelOf(item) + '</span></div>';
                }).join('')
                + (extraCount > 0 ? '<div class="ac-li ac-more">…另有 ' + extraCount + ' 条</div>' : '')
                + '</div>'
                + (opts.path ? '<div class="ac-path">' + opts.path + '</div>' : '')
                + impactHtml
                + (Array.isArray(opts.steps) && opts.steps.length
                    ? '<div class="ac-steps">' + opts.steps.map(function (step, index) {
                        return '<div class="ac-step"><span class="ac-step-n">' + (index + 1) + '</span><span>' + step + '</span></div>';
                    }).join('') + '</div>'
                    : '')
                + (opts.warn ? '<div class="ac-warn"><i data-lucide="alert-triangle" class="w-3.5 h-3.5"></i><span>' + opts.warn + '</span></div>' : '')
                + (opts.note ? '<div class="ac-note">' + opts.note + '</div>' : '')
                + '</div>';
        } else {
            // V1：图标 + 标题 + 说明 [+ 提示条] [+ 脚注]
            panel = '<div class="ac-row">' + svgIcon(!!opts.danger, opts.icon)
                + '<div class="ac-copy">'
                + '<div class="ac-title">' + (opts.title || '确认') + helpDot + '</div>'
                + (opts.body ? '<div class="ac-body-text">' + opts.body + '</div>' : '')
                + '</div></div>'
                + (opts.path ? '<div class="ac-path">' + opts.path + '</div>' : '')
                + impactHtml
                + (Array.isArray(opts.steps) && opts.steps.length
                    ? '<div class="ac-steps">' + opts.steps.map(function (step, index) {
                        return '<div class="ac-step"><span class="ac-step-n">' + (index + 1) + '</span><span>' + step + '</span></div>';
                    }).join('') + '</div>'
                    : '')
                + (opts.warn ? '<div class="ac-warn"><i data-lucide="alert-triangle" class="w-3.5 h-3.5"></i><span>' + opts.warn + '</span></div>' : '')
                + (opts.note ? '<div class="ac-note">' + opts.note + '</div>' : '');
        }

        var html = '<div id="appConfirmOverlay" class="ac-overlay">'
            + '<div class="ac-panel' + (list.length ? ' is-wide' : '') + '" role="dialog" aria-modal="true">'
            + panel
            + '<div class="ac-acts">' + buttons.map(function (b) { return buttonHtml(b, b === defaultBtn); }).join('') + '</div>'
            + '</div></div>';

        // 同一时间只留一个
        var old = document.getElementById('appConfirmOverlay');
        if (old) old.remove();

        var holder = document.createElement('div');
        holder.innerHTML = html;
        var overlay = holder.firstElementChild;
        document.body.appendChild(overlay);
        if (typeof lucide !== 'undefined' && lucide.createIcons) lucide.createIcons();

        return new Promise(function (resolve) {
            var done = false;
            function finish(id) {
                if (done) return;
                done = true;
                document.removeEventListener('keydown', onKey, true);
                overlay.remove();
                resolve(id);
            }
            function onKey(event) {
                if (event.key === 'Escape') {
                    event.preventDefault();
                    event.stopPropagation();
                    finish('cancel');
                } else if (event.key === 'Enter' && defaultBtn) {
                    event.preventDefault();
                    event.stopPropagation();
                    finish(defaultBtn.id);
                }
            }
            overlay.querySelectorAll('.ac-btn').forEach(function (btn) {
                btn.addEventListener('click', function (event) {
                    event.stopPropagation();
                    finish(btn.dataset.acId);
                });
            });
            // 点遮罩 = 取消（点面板本身不算）
            overlay.addEventListener('mousedown', function (event) {
                if (event.target === overlay) finish('cancel');
            });
            document.addEventListener('keydown', onKey, true);
        });
    };

    /* ------------------------------------------------------------------
     * appPrompt —— 自绘的输入框
     * Electron 没有实现 window.prompt()，调用会直接抛
     *   "Error: prompt() is not supported."
     * 所以合并标签、重命名音色这些入口在 Electron 里其实一直是坏的。
     *
     * 用法（返回输入的字符串；取消返回 null）：
     *   const name = await appPrompt({
     *       title: '把「紧张」合并到哪个标签？',
     *       label: '目标标签名',
     *       value: '紧张',
     *       placeholder: '输入或新建一个标签名',
     *       validate: (v) => (v ? null : '先输入目标标签名'),
     *       expect: 'DELETE',        // 必须一字不差才放行（危险操作用）
     *       kind: 'danger',          // 主按钮红色
     *   });
     * ------------------------------------------------------------------ */
    /* 危险操作走两道：第一道说清影响，第二道再问一次「真的？」。
     * 只给「做一次要花时间」的东西用（音色、皮肤）。 */
    window.appConfirmTwice = async function appConfirmTwice(first, second) {
        var pick = await window.appConfirm(first);
        if (pick === 'cancel') return 'cancel';
        var again = await window.appConfirm(Object.assign({ tone: 'danger' }, second, {
            buttons: [{ id: 'cancel', label: second.cancelLabel || '保留' },
                      { id: 'ok', label: second.okLabel || '真的删除', kind: 'danger' }],
        }));
        return again === 'ok' ? 'ok' : 'cancel';
    };

    window.appPrompt = function appPrompt(options) {
        var opts = options || {};
        var label = opts.label ? '<div class="ac-field-label">' + opts.label + '</div>' : '';
        var helpDot = opts.help
            ? '<span class="help-dot ac-help" data-help="' + opts.help + '">?</span>'
            : '';
        var html = '<div id="appConfirmOverlay" class="ac-overlay">'
            + '<div class="ac-panel" role="dialog" aria-modal="true">'
            + '<div class="ac-row">' + svgIcon(!!opts.danger)
            + '<div class="ac-copy">'
            + '<div class="ac-title">' + (opts.title || '请输入') + helpDot + '</div>'
            + (opts.body ? '<div class="ac-body-text">' + opts.body + '</div>' : '')
            + '</div></div>'
            + label
            + '<input id="appPromptInput" class="ac-input" type="text" autocomplete="off" spellcheck="false"'
            + ' value="' + String(opts.value || '').replace(/"/g, '&quot;') + '"'
            + ' placeholder="' + String(opts.placeholder || '').replace(/"/g, '&quot;') + '">'
            + '<div id="appPromptErr" class="ac-err"></div>'
            + '<div class="ac-acts">'
            + '<button type="button" class="ac-btn" data-ac-act="cancel"><span>取消</span><span class="ac-kbd">Esc</span></button>'
            + '<button type="button" class="ac-btn ' + (opts.danger ? 'is-danger' : 'is-primary') + '" data-ac-act="ok">'
            + '<span>' + (opts.confirmLabel || '确定') + '</span><span class="ac-kbd">↵</span></button>'
            + '</div></div></div>';

        var old = document.getElementById('appConfirmOverlay');
        if (old) old.remove();
        var holder = document.createElement('div');
        holder.innerHTML = html;
        var overlay = holder.firstElementChild;
        document.body.appendChild(overlay);
        if (typeof lucide !== 'undefined' && lucide.createIcons) lucide.createIcons();

        var input = overlay.querySelector('#appPromptInput');
        var errBox = overlay.querySelector('#appPromptErr');
        if (input) { input.focus(); input.select(); }

        return new Promise(function (resolve) {
            var done = false;
            function finish(value) {
                if (done) return;
                done = true;
                document.removeEventListener('keydown', onKey, true);
                overlay.remove();
                resolve(value);
            }
            function submit() {
                var raw = input ? input.value : '';
                var value = String(raw).trim();
                if (opts.expect && value !== opts.expect) {
                    if (errBox) errBox.textContent = '请输入 ' + opts.expect + ' 才能继续（一字不差）';
                    if (input) input.focus();
                    return;
                }
                if (!opts.expect && !value && opts.required !== false) {
                    if (errBox) errBox.textContent = '不能为空';
                    if (input) input.focus();
                    return;
                }
                if (typeof opts.validate === 'function') {
                    var msg = opts.validate(value);
                    if (msg) {
                        if (errBox) errBox.textContent = msg;
                        if (input) input.focus();
                        return;
                    }
                }
                finish(value);
            }
            function onKey(event) {
                if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); finish(null); }
                else if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); submit(); }
            }
            overlay.querySelectorAll('.ac-btn').forEach(function (btn) {
                btn.addEventListener('click', function (event) {
                    event.stopPropagation();
                    if (btn.dataset.acAct === 'cancel') finish(null); else submit();
                });
            });
            overlay.addEventListener('mousedown', function (event) {
                if (event.target === overlay) finish(null);
            });
            document.addEventListener('keydown', onKey, true);
        });
    };
})();
