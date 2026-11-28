# -*- coding: utf-8 -*-
"""存储相关：临时裁剪目录 / 磁盘空间 / 临时片段清理（从 backend/main.py 搬出来）。"""

import os
import json
import shutil
from pathlib import Path

from fastapi import APIRouter, HTTPException

import config
from models import schemas
from utils.logger import logger

router = APIRouter()


def validate_path(path: str, allow_absolute: bool = True) -> bool:
    """路径合法性检查（和 main.py 里的同名函数同义，这里独立一份避免循环依赖）。"""
    from core.path_guard import validate_path as _vp

    return _vp(path, allow_absolute=allow_absolute)

@router.get("/api/v1/config/temp-dir", response_model=schemas.TempDirResponse)
async def get_temp_dir():
    """
    获取当前临时文件存放目录
    """
    return schemas.TempDirResponse(
        temp_dir=config.get_temp_clip_dir(),
        default_dir=config.DEFAULT_TEMP_CLIP_DIR
    )


@router.post("/api/v1/config/temp-dir", response_model=schemas.TempDirResponse)
async def set_temp_dir(request: schemas.TempDirRequest):
    """
    设置临时文件存放目录
    
    - **temp_dir**: 新的临时文件目录路径
    """
    import json
    
    new_dir = request.temp_dir
    
    # 验证路径安全性，防止路径遍历攻击
    if not validate_path(new_dir):
        raise HTTPException(status_code=400, detail="路径包含非法字符")
    
    # 验证路径是否存在
    if not os.path.exists(new_dir):
        raise HTTPException(status_code=400, detail="指定的目录不存在")
    
    if not os.path.isdir(new_dir):
        raise HTTPException(status_code=400, detail="指定的路径不是目录")
    
    # 保存到用户数据目录；config.get_temp_clip_dir() 也从这里读取
    config_path = config.get_user_data_dir() / "user_config.json"
    
    try:
        # 确保配置目录存在
        config_path.parent.mkdir(parents=True, exist_ok=True)
        
        # 读取现有配置或创建新配置
        if config_path.exists():
            with config_path.open('r', encoding='utf-8') as f:
                current_config = json.load(f)
        else:
            current_config = {}
        
        # 更新临时文件目录
        current_config['tempClipDir'] = new_dir
        
        # 保存配置
        with config_path.open('w', encoding='utf-8') as f:
            json.dump(current_config, f, ensure_ascii=False, indent=2)

        config.TEMP_CLIP_DIR = config.get_temp_clip_dir()
        
        logger.info(f"临时文件目录已更新: {new_dir}")
        
        return schemas.TempDirResponse(
            temp_dir=new_dir,
            default_dir=config.DEFAULT_TEMP_CLIP_DIR,
            message="临时文件目录设置成功"
        )
        
    except Exception as e:
        logger.error(f"设置临时文件目录失败: {e}")
        raise HTTPException(status_code=500, detail=f"设置失败: {str(e)}")


@router.get("/api/v1/disk-space")
async def get_disk_space():
    """
    获取临时文件目录所在磁盘的空间信息
    """
    try:
        import shutil
        temp_dir = config.get_temp_clip_dir()
        
        # 获取磁盘使用情况
        usage = shutil.disk_usage(temp_dir)
        
        return {
            "success": True,
            "path": temp_dir,
            "total_bytes": usage.total,
            "used_bytes": usage.used,
            "free_bytes": usage.free
        }
    except Exception as e:
        logger.error(f"获取磁盘空间失败: {e}")
        raise HTTPException(status_code=500, detail=f"获取磁盘空间失败: {str(e)}")


def _is_clip_temp_file(name: str) -> bool:
    """裁切临时文件只认我们自己生成的 clip_<时间戳>_<随机>.wav。
    用户如果把临时目录指到剪辑工程里，那里面还有他自己的素材，绝对不能一起删。"""
    lower = name.lower()
    if not lower.startswith("clip_"):
        return False
    return lower.endswith(".wav") or lower.endswith(".mp3")


def _iter_clip_temp_files(temp_dir):
    if not os.path.isdir(temp_dir):
        return
    for dirpath, _dirnames, filenames in os.walk(temp_dir):
        for name in filenames:
            if not _is_clip_temp_file(name):
                continue
            full = os.path.join(dirpath, name)
            try:
                yield full, os.path.getsize(full)
            except OSError:
                continue


@router.get("/api/v1/temp-clips/stats")
async def temp_clips_stats():
    """临时裁切文件有多少、占多大 —— 清理前先告诉用户，别盲删。"""
    try:
        temp_dir = config.get_temp_clip_dir()
        count = 0
        total_bytes = 0
        for _full, size in _iter_clip_temp_files(temp_dir):
            count += 1
            total_bytes += size
        return {
            "success": True,
            "temp_dir": temp_dir,
            "count": count,
            "bytes": total_bytes,
        }
    except Exception as e:
        logger.error(f"统计临时文件失败: {e}")
        return {"success": False, "temp_dir": "", "count": 0, "bytes": 0, "detail": str(e)}


@router.post("/api/v1/temp-clips/clear")
async def clear_temp_clips():
    """
    清理所有临时裁切文件
    """
    try:
        temp_dir = config.get_temp_clip_dir()
        
        if not os.path.exists(temp_dir):
            return {
                "success": True,
                "deleted_count": 0,
                "freed_space": 0,
                "message": "临时文件目录不存在"
            }
        
        deleted_count = 0
        freed_space = 0
        
        # 只删我们自己生成的 clip_*.wav。
        # 临时目录可能被用户指到剪辑工程里，那儿的其它文件一概不碰。
        for full, file_size in list(_iter_clip_temp_files(temp_dir)):
            try:
                os.remove(full)
                deleted_count += 1
                freed_space += file_size
            except Exception as e:
                logger.warning(f"删除文件失败 {full}: {e}")
        
        logger.info(f"清理临时文件完成: 删除 {deleted_count} 项, 释放 {freed_space} 字节")
        
        return {
            "success": True,
            "deleted_count": deleted_count,
            "freed_space": freed_space,
            "message": f"已清理 {deleted_count} 个文件，释放 {freed_space / (1024*1024):.2f} MB"
        }
    except Exception as e:
        logger.error(f"清理临时文件失败: {e}")
        raise HTTPException(status_code=500, detail=f"清理失败: {str(e)}")


# ==================== 工程管理 API ====================

# 注意：/api/v1/projects/recent 必须在 /api/v1/projects/{project_id} 之前定义
# 否则 FastAPI 会将 "recent" 匹配为 project_id 参数


# ==================== 工程文件和文件夹管理 ====================

# ==================== 用户自定义文件夹 API ====================

# ==================== AI Chat API ====================

