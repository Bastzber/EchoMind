# -*- coding: utf-8 -*-
"""皮肤 / 主题包接口（从 backend/main.py 搬出来，行为不变）。"""

import asyncio

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from core.errors import SoundBotAPIError
from utils.logger import logger

router = APIRouter()

class SkinImportRequest(BaseModel):
    path: str


@router.get("/api/v1/skins")
async def list_skins_endpoint():
    """列出内置 + 用户导入的皮肤。"""
    from core.skins import list_skins

    items = await asyncio.to_thread(list_skins)
    return {"success": True, "skins": items, "total": len(items)}


@router.post("/api/v1/skins/import")
async def import_skin_endpoint(payload: SkinImportRequest):
    """把用户选的皮肤文件夹复制到 skins 目录。"""
    from core.skins import import_skin

    try:
        skin = await asyncio.to_thread(import_skin, payload.path)
        return {"success": True, "skin": skin}
    except ValueError as exc:
        raise SoundBotAPIError("invalid_skin", str(exc), status_code=400)
    except Exception as exc:
        logger.error("导入皮肤失败: %s", exc)
        raise HTTPException(status_code=500, detail=str(exc))


@router.delete("/api/v1/skins/{skin_id}")
async def delete_skin_endpoint(skin_id: str):
    from core.skins import delete_skin

    try:
        removed = await asyncio.to_thread(delete_skin, skin_id)
        if not removed:
            raise SoundBotAPIError("skin_not_found", "皮肤不存在", status_code=404)
        return {"success": True}
    except ValueError as exc:
        raise SoundBotAPIError("builtin_skin", str(exc), status_code=400)
