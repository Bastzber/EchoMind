# -*- coding: utf-8 -*-
"""健康检查 / 运行时能力 / 模型状态（从 backend/main.py 搬出来，行为不变）。"""

from fastapi import APIRouter

import config
from core.embedder import is_embedder_loaded
from models import schemas

router = APIRouter()

@router.get("/api/v1/health", response_model=schemas.HealthResponse)
def health_check():
    """
    健康检查接口

    返回服务状态、版本号和当前设备信息
    """
    from core.audio_service import get_audio_service

    audio_runtime = get_audio_service().runtime_status()
    audio_decoder_available = bool(audio_runtime["available"])
    return schemas.HealthResponse(
        status="healthy" if audio_decoder_available else "degraded",
        version=config.APP_VERSION,
        device=config.get_device(),
        model_loaded=is_embedder_loaded(),
        audio_decoder_available=audio_decoder_available,
    )


@router.get(
    "/api/v1/runtime/capabilities",
    response_model=schemas.RuntimeCapabilitiesResponse,
)
async def get_runtime_capabilities():
    """Report required and optional frozen-runtime capabilities.

    The response is safe to show in a startup diagnostic: it never includes
    local paths, environment variables, exception messages, or credentials.
    """
    from core.audio_service import get_audio_service

    audio_runtime = get_audio_service().runtime_status()
    return schemas.RuntimeCapabilitiesResponse(
        status="ready" if audio_runtime["available"] else "degraded",
        version=config.APP_VERSION,
        audio_decoder=schemas.AudioDecoderCapability(**audio_runtime),
        semantic_search=schemas.SemanticSearchCapability(
            available=is_embedder_loaded()
        ),
        supported_audio_extensions=sorted(config.AUDIO_FORMAT_CAPABILITIES),
    )


@router.get("/api/v1/model/status")
async def get_model_status():
    """
    获取 AI 模型加载状态

    返回模型是否已预加载到内存，以及加载进度
    """
    from core.model_preloader import get_preloader
    preloader = get_preloader()
    # Polling this endpoint is also the recovery signal after the desktop app
    # installs/replaces a previously missing local model package. Unchanged
    # corrupt packages are not retried on every poll.
    preloader.retry_if_source_changed()

    return {
        "status": "success",
        "model_status": preloader.get_status(),
        "embedder_available": preloader.get_embedder() is not None
    }
