// host.jsx —— 在 PR 里执行的小脚本：把素材导入当前项目。
// 面板通过 evalScript('EchoMindImport("路径")') 调用。
//
// 说明：PR 的面板 API 不能把素材直接拖进时间线，所以流程是
// 「导入到项目面板」→ 用户在项目面板里拖一下。这是所有音频库插件的通行做法。

function EchoMindImport(filePath) {
    try {
        if (!app.project) {
            return 'NO_PROJECT';
        }
        var ok = app.project.importFiles([filePath], true, app.project.rootItem, false);
        return ok ? 'OK' : 'FAIL';
    } catch (e) {
        return 'ERROR:' + e.toString();
    }
}

// 插到 A1 轨、播放头位置。
// 拖拽只能落到项目面板（PR 面板 API 收不了拖放的轨道落点），这条路把「扔进轨道」补上：
// import 进项目 → 按播放头位置在第一条音频轨上 insertClip。
function EchoMindInsertA1(filePath) {
    try {
        if (!app.project) {
            return 'NO_PROJECT';
        }
        var seq = app.project.activeSequence;
        if (!seq) {
            return 'NO_SEQUENCE';
        }
        var audioTracks = seq.audioTracks;
        if (!audioTracks || !audioTracks.numTracks) {
            return 'NO_AUDIO_TRACK';
        }
        var track = audioTracks[0];
        if (!track) {
            return 'NO_AUDIO_TRACK';
        }

        if (!app.project.importFiles([filePath], true, app.project.rootItem, false)) {
            return 'FAIL';
        }

        // 刚导入的那一条：从根 bin 末尾往前找同名项
        var baseName = filePath.replace(/^.*[\\\/]/, '');
        var found = null;
        var children = app.project.rootItem.children;
        for (var i = children.numItems - 1; i >= 0; i--) {
            var child = children[i];
            if (child && child.name === baseName) { found = child; break; }
        }
        if (!found) {
            return 'NOT_FOUND';
        }

        var at = seq.getPlayerPosition().seconds;
        var ok = false;
        if (typeof track.insertClip === 'function') {
            ok = track.insertClip(found, at);
        } else if (typeof track.overwriteClip === 'function') {
            ok = track.overwriteClip(found, at);
        } else {
            return 'NO_INSERT_API';
        }
        return ok ? 'OK' : 'FAIL';
    } catch (e) {
        return 'ERROR:' + e.toString();
    }
}

function EchoMindPing() {
    try {
        return app.version ? ('PR ' + app.version) : 'PR';
    } catch (e) {
        return 'ERROR';
    }
}
