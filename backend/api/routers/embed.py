# -*- coding: utf-8 -*-
"""中文文本向量（BGE-M3）接口（从 backend/main.py 搬出来，行为不变）。"""

import asyncio
from typing import Dict, Any

import numpy as np
from fastapi import APIRouter, HTTPException

router = APIRouter()

@router.get("/api/v1/embed/status")
async def embed_status():
    from core import zh_embedder

    return {"success": True, **zh_embedder.status()}


@router.post("/api/v1/embed/rebuild")
async def embed_rebuild(payload: Dict[str, Any] = None):
    """后台重建中文文本向量索引（可传 limit 先小规模验证）。"""
    from core import zh_text_index

    limit = (payload or {}).get("limit")
    limit = int(limit) if limit else None
    state = zh_text_index.start_async(limit=limit)
    return {"success": True, **state}


@router.get("/api/v1/embed/rebuild/status")
async def embed_rebuild_status():
    from core import zh_text_index

    return {"success": True, **zh_text_index.status()}


@router.post("/api/v1/embed/preview")
async def embed_preview(payload: Dict[str, Any]):
    """调试用：给几段文本，返回向量维度与两两相似度（验证模型可用）。"""
    from core import zh_embedder

    texts = [str(t) for t in (payload.get("texts") or [])]
    if not texts:
        raise HTTPException(status_code=422, detail="texts 不能为空")
    vectors = await asyncio.to_thread(zh_embedder.encode, texts)
    if vectors is None:
        raise HTTPException(status_code=503, detail="BGE-M3 模型未就绪")
    matrix = np.asarray(vectors, dtype=np.float32)
    sims = (matrix @ matrix.T).round(3).tolist()
    return {
        "success": True,
        "dim": int(matrix.shape[1]),
        "count": int(matrix.shape[0]),
        "similarity": sims,
    }
