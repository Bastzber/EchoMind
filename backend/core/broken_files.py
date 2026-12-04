# -*- coding: utf-8 -*-
"""损坏文件的自愈：重新探测 + 把误判的工件退回 pending。

背景（docs/待办清单 F1/F2）：有一批正常 MP3（大 ID3、CBR）PyAV 读不出元数据，
被判成「损坏文件」；面板上的「一键清理」会把记录移出库并写进 excluded_files，
等于让有效音频从库里消失。这里给一条「先重探、能读就留下」的路：

- `probe_ok()`：只做探测，不写库；
- `heal()`：探测成功后把这个文件失败的工件退回 pending，等索引重跑。

注意：`probe()` 内部已经有 MP3 帧头兜底（core/mp3_meta.py），所以「能读」
的判断和导入时用的是同一条路径，不会出现「导入能进、这里说坏」的分裂。
"""

import logging
from datetime import datetime
from typing import Any, Dict

logger = logging.getLogger(__name__)


def probe_ok(path: str) -> Dict[str, Any]:
    """只探测，不写库。返回 {ok, duration, sample_rate, channels, format} 或 {ok: False, error}。

    注意：光靠 probe 会误判。实测两个坏 MP3（帧数据损坏）ffprobe 能从文件里
    扫到零星 FF Ex 字节对，报出 mp3float / 2.69 秒，于是「一键清理」把它们判成
    「其实能读」→ 退回 pending → 索引再解码又失败 → 又回到损坏列表，死循环。
    所以探测通过之后还要真解一小段音频，解不出来才算坏。
    """
    from core.audio_service import get_audio_service

    service = get_audio_service()
    try:
        info = service.probe(path)
    except Exception as exc:
        return {"ok": False, "error": str(exc)[:200]}
    duration = float(getattr(info, "duration", 0.0) or 0.0)
    if duration <= 0:
        return {"ok": False, "error": "时长读不出来"}
    # 真解一小段：能读头部但帧数据损坏的文件会在这里露馅。
    # decode() 没有「只解 N 秒」的参数，坏文件在第一帧就抛，所以代价就是一次打开。
    try:
        decoded = service.decode(path)
        samples = getattr(decoded, "samples", None)
        if samples is None or int(getattr(samples, "size", 0)) <= 0:
            return {"ok": False, "error": "解码不出音频数据（帧损坏）"}
    except Exception as exc:
        return {"ok": False, "error": "解码失败: " + str(exc)[:160]}

    return {
        "ok": True,
        "duration": round(duration, 3),
        "sample_rate": int(getattr(info, "sample_rate", 0) or 0),
        "channels": int(getattr(info, "channels", 0) or 0),
        "format": str(getattr(info, "format", "") or ""),
    }


def heal(db_manager: Any, project_id: str, path: str) -> Dict[str, Any]:
    """重新探测；读得出来就把失败的工件退回 pending（不删文件、不删记录）。

    审计 L01：以前只要 probe 通过就一律退回 pending，于是「文件能读、但波形生成
    反复失败」的那批会永远循环：清理 → 重置 → 索引再失败 → 又回到损坏列表，
    用户点了三次「一键清理」，重启后还是 12 个。
    现在分两种：
      · 文件不存在 → 直接判坏（ok=False），由清理逻辑删记录；
      · 文件能读、只有 waveform 失败 → 不再退回 pending，把 waveform 标成
        failed + waveform_gave_up，从此移出「损坏文件」列表（播放不受影响，
        想重建可以用「补波形」）。
    """
    from core.database import canonicalize_path

    import os as _os

    if not path or not _os.path.isfile(path):
        return {"ok": False, "error": "文件不存在", "missing": True, "healed": 0}

    result = probe_ok(path)
    result["healed"] = 0
    if not result.get("ok"):
        return result
    try:
        canonical = canonicalize_path(path)
        with db_manager.get_cursor() as cursor:
            row = cursor.execute(
                "SELECT file_uuid FROM files WHERE canonical_path=? AND project_id=?",
                (canonical, str(project_id)),
            ).fetchone()
            if row:
                file_uuid = str(row["file_uuid"])
                result["file_uuid"] = file_uuid
                now = datetime.now().isoformat()
                failed_kinds = [
                    str(item[0]) for item in cursor.execute(
                        "SELECT kind FROM file_artifacts "
                        "WHERE project_id=? AND file_uuid=? AND state='failed'",
                        (str(project_id), file_uuid),
                    ).fetchall()
                ]
                # 只有波形失败（音频本身能读）：标记放弃重试，移出损坏列表，不再退回 pending
                if failed_kinds and all(k == "waveform" for k in failed_kinds):
                    cursor.execute(
                        "UPDATE file_artifacts SET state='failed', error_code='waveform_gave_up', "
                        "error_message='文件能正常播放，波形生成放弃重试', updated_at=? "
                        "WHERE project_id=? AND file_uuid=? AND kind='waveform'",
                        (now, str(project_id), file_uuid),
                    )
                    result["suppressed"] = True
                    result["healed"] = 0
                    result["reason"] = "文件能读，波形放弃重试"
                    return result
                result["healed"] = cursor.execute(
                    "UPDATE file_artifacts "
                    "SET state='pending', error_code=NULL, error_message=NULL, updated_at=? "
                    "WHERE project_id=? AND file_uuid=? AND state='failed'",
                    (now, str(project_id), file_uuid),
                ).rowcount
    except Exception as exc:
        logger.warning("[Broken] 重置工件失败 %s: %s", path, exc)
        result["heal_error"] = str(exc)[:200]
    return result
