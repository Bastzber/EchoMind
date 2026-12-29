# -*- coding: utf-8 -*-
# SoundBot - AI 音效管理器
# Copyright (C) 2026 Nagisa_Huckrick (胡杨)

"""Project-scoped Chroma indexes for audio and metadata text.

Chroma itself is the source of truth for vector presence.  The historical
``indexed_files_meta.json`` sidecar is intentionally ignored: it could claim a
file was indexed after a failed Chroma write, or omit a vector that did exist.
SQLite owns the durable file/artifact state; :meth:`AudioIndexer.reconcile`
provides the hook used by the API layer to compare that state with Chroma.
"""


import hashlib
import gc
import json
import logging
import os
import re
import shutil
import threading
import time
from pathlib import Path
from typing import Any, Dict, List, Mapping, Optional, Sequence, Tuple

import chromadb
import numpy as np
from chromadb.config import Settings

import config
from core.database import canonicalize_path
from core.embedder import (
    TextEmbeddingProvider,
    get_embedder,
    get_embedder_fingerprint,
    get_clap_engine_manifest,
    get_text_embedding_provider,
    get_text_embedding_config_fingerprint,
    normalize_embedding,
)
from core.scanner import AudioScanner

logger = logging.getLogger(__name__)

AUDIO_COLLECTION_SCHEMA = 2
TEXT_COLLECTION_SCHEMA = 1
COSINE_SPACE = "cosine"
_SAFE_PROJECT_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
_WINDOWS_RESERVED_NAMES = {
    "CON", "PRN", "AUX", "NUL",
    *(f"COM{index}" for index in range(1, 10)),
    *(f"LPT{index}" for index in range(1, 10)),
}


def _index_diag(msg: str) -> None:
    """把索引失败原因写到文件：这些分支原来只 return False，查不到原因。"""
    try:
        import os as _os
        import time as _t

        base = _os.path.join(_os.environ.get('APPDATA', '.'), 'EchoMind', 'logs')
        _os.makedirs(base, exist_ok=True)
        with open(_os.path.join(base, 'index-diag.log'), 'a', encoding='utf-8') as fh:
            fh.write(f'{_t.strftime("%Y-%m-%d %H:%M:%S")} {msg}\n')
    except Exception:
        pass


def normalize_file_path(file_path: str) -> str:
    """Create a stable path key across Windows separator/case variants."""
    value = os.fspath(file_path)
    if not value:
        raise ValueError("文件路径不能为空")
    return canonicalize_path(value)


def safe_project_chroma_path(project_id: str, *, create: bool = True) -> Path:
    """Resolve a project index below the one permitted Chroma root.

    Existing legacy IDs made from letters, digits, dots, underscores and
    hyphens remain valid. Path separators, drive prefixes and ``..`` are
    rejected before any directory is created.
    """
    value = str(project_id or "").strip()
    windows_stem = value.split(".", 1)[0].upper()
    if (
        value in {"", ".", ".."}
        or value.endswith(".")
        or windows_stem in _WINDOWS_RESERVED_NAMES
        or not _SAFE_PROJECT_ID.fullmatch(value)
    ):
        raise ValueError("工程 ID 包含非法字符")

    root = (config.get_user_data_dir() / "chroma_projects").resolve(strict=False)
    candidate = (root / value).resolve(strict=False)
    try:
        candidate.relative_to(root)
    except ValueError as exc:
        raise ValueError("工程索引路径越界") from exc
    if candidate == root:
        raise ValueError("工程索引路径不能是根目录")
    if create:
        candidate.mkdir(parents=True, exist_ok=True)
    return candidate


def file_source_fingerprint(file_path: str) -> str:
    """Fast source fingerprint (identity is deliberately not content hash)."""
    stat = os.stat(file_path)
    payload = f"{stat.st_size}:{stat.st_mtime_ns}"
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def generate_file_id(file_path: str) -> str:
    """Legacy-compatible vector ID derived from the normalized path."""
    return hashlib.sha256(normalize_file_path(file_path).encode("utf-8")).hexdigest()[:32]


def _sanitize_metadata(metadata: Mapping[str, Any]) -> Dict[str, Any]:
    """Convert metadata to Chroma's scalar-only wire shape."""
    result: Dict[str, Any] = {}
    for key, value in metadata.items():
        if value is None:
            continue
        if isinstance(value, bool):
            result[str(key)] = value
        elif isinstance(value, (str, int, float)):
            result[str(key)] = value
        elif isinstance(value, (dict, list, tuple, set)):
            result[str(key)] = json.dumps(value, ensure_ascii=False, sort_keys=True)
        else:
            result[str(key)] = str(value)
    return result


def _collection_dimension(collection: Any) -> Optional[int]:
    """Read one stored vector dimension without loading an embedding model."""
    try:
        snapshot = collection.get(limit=1, include=["embeddings"])
        embeddings = snapshot.get("embeddings")
        if embeddings is None or len(embeddings) == 0:
            return None
        vector = np.asarray(embeddings[0]).reshape(-1)
        return int(vector.size) if vector.size else None
    except Exception:
        return None


def _collection_metadata(description: str, schema: int) -> Dict[str, Any]:
    return {
        "description": description,
        "hnsw:space": COSINE_SPACE,
        "soundbot_schema": int(schema),
    }


def collection_uses_cosine(collection: Any) -> bool:
    metadata = getattr(collection, "metadata", None) or {}
    return metadata.get("hnsw:space") == COSINE_SPACE


# 引擎指纹扫描的缓存。
# 每次搜索都会问「这个 collection 的向量是不是同一个模型产的」，而回答这个问题
# 要把整个 collection 的 metadata 全捞一遍（6.5 万行 = 65 次 collection.get）。
# 2026-11-04 实测：一次搜索里这个检查被问 3 遍，每遍 3 秒，全都堵在事件循环上，
# 日志里就是一条条「[Loop] 事件循环卡顿 3.xs」。
# 指纹只在重建/写入时才会变，所以按（集合名, 行数）缓存足够；写入路径都会
# 调 bump_collection_revision -> invalidate_engine_fingerprints 主动失效。
# 原来 20 秒过期：用户隔 20 秒搜一次就要重新扫 6.5 万条 metadata（音频、
# 文本两个 collection 各扫一遍，实测每次搜索多花约 3 秒）。
_FINGERPRINT_CACHE_TTL = 1800.0
# 索引器「引擎指纹」状态的刷新间隔（秒）。审计 B02：原来每次 add/query 都全表扫
# metadatas（6.5 万条约 3 秒），一天 113 次把事件循环按住。30 秒足够——
# 引擎指纹在写入时由 _record_engine_write 立即更新，不需要每次重扫。
_ENGINE_STATE_TTL = 30.0
_fingerprint_cache: Dict[tuple, tuple] = {}
_fingerprint_lock = threading.RLock()


def invalidate_engine_fingerprints(collection_name: Optional[str] = None) -> None:
    with _fingerprint_lock:
        if collection_name is None:
            _fingerprint_cache.clear()
            return
        for key in [k for k in _fingerprint_cache if k[0] == collection_name]:
            _fingerprint_cache.pop(key, None)


def remember_engine_fingerprint(collection: Any, fingerprint: str) -> None:
    """把 SQLite manifest 里已确认的引擎指纹写进进程内搜索缓存。

    搜索器构造时如果拿到 manifest 的指纹，就不必再把 6.5 万条 metadata
    逐条扫一遍（每个 collection 约 3 秒，启动时音频/文本两个各扫一次）。
    写入路径的 bump_collection_revision 仍会清缓存，manifest 随写入更新。
    """
    value = str(fingerprint or "").strip()
    name = str(getattr(collection, "name", "") or "")
    if not value or not name:
        return
    try:
        total = int(collection.count())
    except Exception:
        return
    with _fingerprint_lock:
        _fingerprint_cache[(name, total)] = (time.monotonic(), {value}, False)


def collection_engine_fingerprints(
    collection: Any, *, cached: bool = False
) -> Tuple[set[str], bool]:
    """Return every persisted engine fingerprint and whether any row lacks one.

    Pulls in bounded batches to avoid chroma's SQL variable limit on very
    large collections (>=50000 rows raise 'too many SQL variables').

    默认每次真扫（清单/自愈这类判断要的是当下事实，缓存会骗人）。
    只有搜索热路径传 cached=True —— 那里一次搜索要问三遍，每遍 3 秒，
    不缓存就把事件循环按住不动了。"""
    total = int(collection.count())
    if not cached:
        return _scan_collection_engine_fingerprints(collection, total)
    cache_key = (str(getattr(collection, "name", "") or ""), total)
    with _fingerprint_lock:
        hit = _fingerprint_cache.get(cache_key)
    if hit is not None and (time.monotonic() - hit[0]) < _FINGERPRINT_CACHE_TTL:
        return set(hit[1]), hit[2]
    result = _scan_collection_engine_fingerprints(collection, total)
    with _fingerprint_lock:
        _fingerprint_cache[cache_key] = (time.monotonic(), set(result[0]), result[1])
    return result


def _scan_collection_engine_fingerprints(collection: Any, total: int) -> Tuple[set[str], bool]:
    if total <= 0:
        return set(), False
    fingerprints: set[str] = set()
    unknown = False
    seen = 0
    batch = 1000
    offset = 0
    while offset < total:
        snapshot = collection.get(limit=batch, offset=offset, include=["metadatas"])
        metadatas = snapshot.get("metadatas") or []
        if not metadatas:
            break
        for metadata in metadatas:
            fingerprint = str((metadata or {}).get("engine_fingerprint") or "").strip()
            if fingerprint:
                fingerprints.add(fingerprint)
            else:
                unknown = True
        seen += len(metadatas)
        offset += len(metadatas)
    if seen < total:
        unknown = True
    return fingerprints, unknown


_chroma_clients: Dict[str, chromadb.PersistentClient] = {}
_clients_lock = threading.RLock()
_collection_revisions: Dict[str, int] = {}
_revision_lock = threading.RLock()


def _revision_key(persist_directory: str, collection_name: str) -> str:
    path = os.path.normcase(str(Path(persist_directory).resolve(strict=False)))
    return f"{path}\0{collection_name}"


def get_collection_revision(persist_directory: str, collection_name: str) -> int:
    with _revision_lock:
        return _collection_revisions.get(
            _revision_key(persist_directory, collection_name), 0
        )


def bump_collection_revision(persist_directory: str, collection_name: str) -> int:
    key = _revision_key(persist_directory, collection_name)
    with _revision_lock:
        _collection_revisions[key] = _collection_revisions.get(key, 0) + 1
        revision = _collection_revisions[key]
    # 写过东西了，引擎指纹的缓存就地作废（四次 upsert 都走这里，不用逐个补）
    invalidate_engine_fingerprints(collection_name)
    return revision


def get_chroma_client(persist_directory: Optional[str] = None) -> chromadb.PersistentClient:
    if persist_directory is None:
        persist_directory = str(config.get_db_path())
    path = Path(persist_directory).expanduser().resolve(strict=False)
    path.mkdir(parents=True, exist_ok=True)
    key = os.path.normcase(str(path))
    with _clients_lock:
        if key not in _chroma_clients:
            _chroma_clients[key] = chromadb.PersistentClient(
                path=str(path),
                settings=Settings(anonymized_telemetry=False, is_persistent=True),
            )
        return _chroma_clients[key]


def reset_chroma_client(persist_directory: Optional[str] = None) -> None:
    clients = []
    with _clients_lock:
        if persist_directory is None:
            clients = list(_chroma_clients.values())
            _chroma_clients.clear()
        else:
            key = os.path.normcase(
                str(Path(persist_directory).expanduser().resolve(strict=False))
            )
            client = _chroma_clients.pop(key, None)
            if client is not None:
                clients.append(client)
    # Chroma keeps a shared SQLite/system reference until close(). Dropping
    # only our cache entry leaves Windows file handles live and prevents the
    # project directory from being removed.
    for client in clients:
        try:
            client.close()
        except Exception as exc:
            logger.warning("关闭 Chroma client 失败: %s", exc)


class AudioIndexer:
    """Cosine audio-vector index with idempotent upserts."""

    def __init__(
        self,
        persist_directory: Optional[str] = None,
        collection_name: str = "audio_embeddings",
        project_id: Optional[str] = None,
    ):
        if persist_directory is None:
            persist_directory = str(config.get_db_path())
        self.persist_directory = str(Path(persist_directory).resolve(strict=False))
        self.collection_name = collection_name
        self.project_id = project_id
        self.client = get_chroma_client(self.persist_directory)
        self.collection = self.client.get_or_create_collection(
            name=collection_name,
            embedding_function=None,
            metadata=_collection_metadata(
                "SoundBot CLAP audio embeddings", AUDIO_COLLECTION_SCHEMA
            ),
        )
        # Chroma cannot change HNSW distance for an existing collection.  The
        # API layer must schedule a shadow rebuild when this is true.
        self._write_lock = threading.RLock()
        self._refresh_engine_state()
        if self.needs_rebuild:
            logger.warning(
                "Collection %s 的距离度量或引擎指纹不兼容，需执行影子重建后切换",
                collection_name,
            )
        logger.info(
            "Indexer 初始化完成: project=%s collection=%s count=%s",
            project_id,
            collection_name,
            self.collection.count(),
        )

    def _ensure_engine_compatible(self, fingerprint: str) -> None:
        """Never mix vectors from different CLAP revisions in an active collection."""
        fingerprint = str(fingerprint or "").strip()
        if not fingerprint:
            raise RuntimeError("CLAP engine fingerprint is missing")
        if int(self.collection.count()) > 0 and (
            self._unknown_engine_metadata
            or self._engine_fingerprints != {fingerprint}
        ):
            self.needs_rebuild = True
            raise RuntimeError(
                "CLAP engine fingerprint changed; active collection requires shadow rebuild"
            )

    def _refresh_engine_state(self, force: bool = False) -> None:
        # B02（审计）：这里原本每次真扫全表 metadatas。现在 30 秒 TTL + 带缓存的扫描；
        # 需要「当下事实」的判断（重建前校验）才传 force=True。
        now = time.monotonic()
        if not force and (now - getattr(self, "_engine_state_at", 0.0)) < _ENGINE_STATE_TTL:
            return
        self._engine_fingerprints, self._unknown_engine_metadata = (
            collection_engine_fingerprints(self.collection, cached=True)
        )
        count = int(self.collection.count())
        self.needs_rebuild = bool(
            not collection_uses_cosine(self.collection)
            or (
                count > 0
                and (
                    self._unknown_engine_metadata
                    or len(self._engine_fingerprints) != 1
                )
            )
        )

    def _record_engine_write(self, fingerprint: str) -> None:
        self._engine_fingerprints = {str(fingerprint)}
        self._unknown_engine_metadata = False
        # 自己写的指纹永远是当下的，顺手把 TTL 也刷新
        self._engine_state_at = time.monotonic()

    @property
    def indexed_files_meta(self) -> Dict[str, Dict[str, Any]]:
        """Compatibility view derived from Chroma, never from a sidecar.

        Pulls in bounded batches to avoid chroma's SQL variable limit on very
        large collections."""
        meta: Dict[str, Dict[str, Any]] = {}
        total = int(self.collection.count())
        batch = 1000
        offset = 0
        while offset < total:
            snapshot = self.collection.get(
                limit=batch, offset=offset, include=["metadatas"]
            )
            ids = snapshot.get("ids") or []
            metadatas = snapshot.get("metadatas") or []
            for i, file_id in enumerate(ids):
                meta[str(file_id)] = dict(metadatas[i] or {})
            if not ids:
                break
            offset += len(ids)
        return meta

    def _load_indexed_meta(self) -> None:
        """Deprecated no-op retained for old scripts."""

    def _save_indexed_meta(self) -> None:
        """Deprecated no-op retained for old scripts."""

    def _get_file_hash(self, file_path: str) -> str:
        return file_source_fingerprint(file_path)

    def _generate_file_id(self, file_path: str) -> str:
        return generate_file_id(file_path)

    def _record_id(self, file_path: str, metadata: Optional[Mapping[str, Any]] = None) -> str:
        explicit = (metadata or {}).get("file_id") or (metadata or {}).get("id")
        return str(explicit) if explicit else self._generate_file_id(file_path)

    def _generate_embedding_for_file(
        self,
        file_id: str,
        file_path: str,
        audio_file: Any,
        embedder: Any,
        precomputed_embedding: Optional[Sequence[float]] = None,
    ) -> Optional[Dict[str, Any]]:
        try:
            embedding = normalize_embedding(
                precomputed_embedding
                if precomputed_embedding is not None
                else embedder.audio_to_embedding(file_path)
            )
            metadata = _sanitize_metadata(
                {
                    "file_path": file_path,
                    "normalized_path": normalize_file_path(file_path),
                    "filename": audio_file.filename,
                    "duration": audio_file.duration,
                    "sample_rate": audio_file.sample_rate,
                    "channels": audio_file.channels,
                    "format": audio_file.format,
                    "size": audio_file.size,
                    "source_fingerprint": file_source_fingerprint(file_path),
                    # Keep the old key until callers migrate.
                    "hash": file_source_fingerprint(file_path),
                    "engine_fingerprint": getattr(embedder, "fingerprint", "clap:unknown"),
                    "folder_path": getattr(audio_file, "folder_path", ""),
                    "parsed_name": getattr(audio_file, "parsed_name", ""),
                    "name_description": getattr(audio_file, "name_description", ""),
                    "metadata_tags": getattr(audio_file, "metadata_tags", {}) or {},
                }
            )
            return {"file_id": file_id, "embedding": embedding.tolist(), "metadata": metadata}
        except Exception as exc:
            logger.error("生成 embedding 失败 %s: %s", file_path, exc)
            return None

    def _batch_process_files(
        self,
        files_to_process: List[Tuple[str, str, Any]],
        embedder: Any,
        is_update: bool = False,
        batch_size: int = 32,
        max_workers: int = 1,
    ) -> int:
        """Encode through the model's single worker and atomically upsert batches."""
        if not files_to_process or embedder is None:
            return 0
        if self.needs_rebuild:
            logger.error("拒绝写入不兼容 collection；请先执行影子重建")
            return 0
        try:
            self._ensure_engine_compatible(getattr(embedder, "fingerprint", ""))
        except RuntimeError as exc:
            logger.error("拒绝混写 CLAP collection: %s", exc)
            return 0
        if max_workers != 1:
            logger.debug("忽略 max_workers=%s；CLAP 推理固定为单 worker", max_workers)

        processed = 0
        started = time.monotonic()
        batch_encode = getattr(embedder, "encode_audio_batch", None)
        for batch_start in range(0, len(files_to_process), max(1, batch_size)):
            batch = files_to_process[batch_start : batch_start + max(1, batch_size)]
            if batch_encode is not None:
                # 一次 GPU forward 编码整批；失败文件返回 None，不中断批次
                embedding_map = batch_encode([fp for _fid, fp, _af in batch])
                generated = []
                for file_id, file_path, audio_file in batch:
                    embedding = embedding_map.get(file_path)
                    if embedding is None:
                        logger.error("生成 embedding 失败 %s: 批量编码未产出向量", file_path)
                        generated.append(None)
                        continue
                    try:
                        generated.append(
                            self._generate_embedding_for_file(
                                file_id, file_path, audio_file, embedder,
                                precomputed_embedding=embedding,
                            )
                        )
                    except Exception as exc:
                        logger.error("生成 embedding 失败 %s: %s", file_path, exc)
                        generated.append(None)
            else:
                generated = [
                    self._generate_embedding_for_file(file_id, file_path, audio_file, embedder)
                    for file_id, file_path, audio_file in batch
                ]
            rows = [row for row in generated if row is not None]
            if not rows:
                continue
            try:
                with self._write_lock:
                    self._ensure_engine_compatible(embedder.fingerprint)
                    self.collection.upsert(
                        ids=[row["file_id"] for row in rows],
                        embeddings=[row["embedding"] for row in rows],
                        metadatas=[row["metadata"] for row in rows],
                    )
                    bump_collection_revision(self.persist_directory, self.collection_name)
                    self._record_engine_write(embedder.fingerprint)
                processed += len(rows)
            except Exception:
                logger.exception("批量写入 ChromaDB 失败")
        logger.info(
            "向量批处理完成: success=%s failed=%s duration=%.2fs",
            processed,
            len(files_to_process) - processed,
            time.monotonic() - started,
        )
        return processed

    def index_audio_files(
        self, folder_path: str, recursive: bool = True, force_reindex: bool = False
    ) -> Dict[str, Any]:
        scanner = AudioScanner()
        audio_files = scanner.scan(folder_path, recursive)
        # This legacy synchronous entry point is dispatched to an indexing
        # worker by API callers, so it may load the model here. Async request
        # paths use the no-load availability probe instead.
        embedder = get_embedder()
        if embedder is None:
            return {
                "total_files": len(audio_files),
                "added": 0,
                "updated": 0,
                "skipped": len(audio_files),
                "failed": len(audio_files),
                "pending_model": True,
                "files": [item.path for item in audio_files],
                "total_indexed": self.get_indexed_count(),
            }

        existing = self.indexed_files_meta
        to_add: List[Tuple[str, str, Any]] = []
        to_update: List[Tuple[str, str, Any]] = []
        for audio_file in audio_files:
            file_path = audio_file.path
            file_id = self._generate_file_id(file_path)
            current = existing.get(file_id)
            fingerprint = file_source_fingerprint(file_path)
            if current is None:
                to_add.append((file_id, file_path, audio_file))
            elif (
                force_reindex
                or current.get("source_fingerprint", current.get("hash")) != fingerprint
                or current.get("engine_fingerprint") != getattr(embedder, "fingerprint", None)
            ):
                to_update.append((file_id, file_path, audio_file))

        added = self._batch_process_files(to_add, embedder)
        updated = self._batch_process_files(to_update, embedder, is_update=True)
        failed = len(to_add) + len(to_update) - added - updated
        return {
            "total_files": len(audio_files),
            "added": added,
            "updated": updated,
            "skipped": len(audio_files) - len(to_add) - len(to_update),
            "failed": failed,
            "pending_model": False,
            "total_indexed": self.get_indexed_count(),
            "needs_rebuild": self.needs_rebuild,
        }

    def add_single_audio(
        self, file_path: str, metadata: Optional[Dict[str, Any]] = None
    ) -> bool:
        """Idempotently encode and upsert one file.

        ``metadata['file_id']`` lets SQLite's project-local UUID become the
        vector ID. Without it, a normalized-path hash preserves compatibility.
        """
        metadata = dict(metadata or {})
        try:
            if self.needs_rebuild:
                logger.error("拒绝写入不兼容 collection；请先执行影子重建")
                return False
            embedder = get_embedder()
            if embedder is None:
                logger.warning("CLAP 模型不可用，文件保持 pending: %s", file_path)
                _index_diag(f"模型不可用: {file_path[:100]}")
                return False
            self._ensure_engine_compatible(getattr(embedder, "fingerprint", ""))
            file_id = self._record_id(file_path, metadata)
            if metadata.get("filename"):
                class AudioInfo:
                    pass

                audio_info = AudioInfo()
                audio_info.filename = metadata.get("filename", Path(file_path).name)
                audio_info.duration = metadata.get("duration", 0.0)
                audio_info.sample_rate = metadata.get("sample_rate", 0)
                audio_info.channels = metadata.get("channels", 0)
                audio_info.format = metadata.get("format", Path(file_path).suffix.lstrip("."))
                audio_info.size = metadata.get("size", os.path.getsize(file_path))
                audio_info.folder_path = metadata.get("folder_path", str(Path(file_path).parent))
                audio_info.parsed_name = metadata.get("parsed_name", "")
                audio_info.name_description = metadata.get("name_description", "")
                audio_info.metadata_tags = metadata.get("metadata_tags", {})
            else:
                audio_info = AudioScanner()._process_file(Path(file_path))
                if audio_info is None:
                    return False

            row = self._generate_embedding_for_file(file_id, file_path, audio_info, embedder)
            if row is None:
                _index_diag(f"单文件编码返回空: {file_path[:100]}")
                return False
            row["metadata"].update(_sanitize_metadata(metadata))
            row["metadata"]["file_path"] = file_path
            row["metadata"]["normalized_path"] = normalize_file_path(file_path)
            with self._write_lock:
                self._ensure_engine_compatible(embedder.fingerprint)
                self.collection.upsert(
                    ids=[file_id], embeddings=[row["embedding"]], metadatas=[row["metadata"]]
                )
                bump_collection_revision(self.persist_directory, self.collection_name)
                self._record_engine_write(embedder.fingerprint)
            return True
        except Exception as exc:
            logger.error("添加文件向量失败 %s: %s", file_path, exc)
            return False

    def add_audio_batch(
        self,
        entries: List[Tuple[str, str, Dict[str, Any]]],
        batch_size: int = 32,
    ) -> List[str]:
        """Batch-encode and upsert many files with one forward per batch.

        ``entries`` items are ``(file_path, file_id, metadata)`` tuples with
        the same metadata shape as :meth:`add_single_audio`. Encoding uses
        :meth:`CLIPEmbedder.encode_audio_batch` when available; upserts stay
        row-by-row so callers keep per-file bookkeeping. Returns the list of
        file ids that were successfully upserted.

        ``batch_size`` deliberately small (8): large GPU forward batches
        intermittently hang on this workload, small batches are stable.
        """
        if not entries:
            return []
        if self.needs_rebuild:
            logger.error("拒绝写入不兼容 collection；请先执行影子重建")
            return []
        embedder = get_embedder()
        if embedder is None:
            logger.warning("CLAP 模型不可用，批量添加全部跳过")
            return []
        batch_encode = getattr(embedder, "encode_audio_batch", None)
        if batch_encode is None:
            # 模型未实现批量编码时回退逐条
            added: List[str] = []
            for file_path, file_id, metadata in entries:
                merged = dict(metadata or {})
                merged.setdefault("file_id", file_id)
                if self.add_single_audio(file_path, merged):
                    added.append(file_id)
            return added

        from core import index_progress

        success: List[str] = []
        try:
            self._ensure_engine_compatible(getattr(embedder, "fingerprint", ""))
        except RuntimeError as exc:
            logger.error("拒绝混写 CLAP collection: %s", exc)
            return []
        for start in range(0, len(entries), max(1, batch_size)):
            batch = entries[start : start + max(1, batch_size)]
            # entries 项支持 3 元组 (path, file_id, metadata) 或
            # 4 元组 (path, file_id, metadata, precomputed_embedding)。
            # 已有预计算向量时跳过批量编码（批量 forward 大负载会触发
            # CUDA 偶发挂起；遍历阶段已逐文件编码缓存，落库仅 upsert）。
            embedding_map: Dict[str, Optional[Sequence[float]]] = {}
            missing_paths: List[str] = []
            for entry in batch:
                path = entry[0]
                if len(entry) >= 4 and entry[3] is not None:
                    embedding_map[path] = entry[3]
                else:
                    missing_paths.append(path)
            if missing_paths:
                encoded = batch_encode(missing_paths)
                for p in missing_paths:
                    embedding_map[p] = encoded.get(p)
            # 攒齐本批的向量后统一批量 upsert，避免 5 万条逐条
            # chroma 写入（每条都带写锁 + revision + 引擎记录，串行开销巨大）
            from core import index_progress as _ip
            pending: List[Tuple[str, Sequence[float], Dict[str, Any]]] = []
            for file_path, file_id, metadata in batch:
                embedding = embedding_map.get(file_path)
                if embedding is None:
                    # 带上 worker 回报的失败原因（decode_timeout / forward_none / ...）
                    try:
                        from core.embedder import _MEL_FAIL_REASONS

                        reason = _MEL_FAIL_REASONS.get(file_path) or "unknown"
                    except Exception:
                        reason = "unknown"
                    logger.error("批量编码未产出向量 %s（原因: %s）", file_path, reason)
                    # 明确落 failed：不落的话这条一直是 processing，
                    # 而 failed 已不再被对账捡起 → 计数永远不收敛（用户看到「处理中」卡住）。
                    try:
                        from core.database import get_db_manager

                        try:
                            from core.embedder import _MEL_FAIL_REASONS

                            _reason = _MEL_FAIL_REASONS.get(file_path) or "unknown"
                        except Exception:
                            _reason = "unknown"
                        get_db_manager().set_artifact_state(
                            self.project_id, file_id, 'audio_vector', 'failed',
                            error_code='encode_failed',
                            error_message=f'编解码未产出向量（{_reason}）',
                        )
                    except Exception as exc:
                        logger.debug("标记失败状态失败 %s: %s", file_path, exc)
                    continue
                try:
                    audio_info = self._build_audio_info(file_path, metadata)
                    row = self._generate_embedding_for_file(
                        file_id, file_path, audio_info, embedder,
                        precomputed_embedding=embedding,
                    )
                    if row is None:
                        continue
                    row["metadata"].update(_sanitize_metadata(metadata or {}))
                    row["metadata"]["file_path"] = file_path
                    row["metadata"]["normalized_path"] = normalize_file_path(file_path)
                    pending.append((file_id, row["embedding"], row["metadata"]))
                except Exception as exc:
                    logger.error("批量添加文件向量失败 %s: %s", file_path, exc)
            if pending:
                try:
                    _ip.bump("audio", len(pending))
                except Exception:
                    pass
                with self._write_lock:
                    self._ensure_engine_compatible(embedder.fingerprint)
                    self.collection.upsert(
                        ids=[p[0] for p in pending],
                        embeddings=[p[1] for p in pending],
                        metadatas=[p[2] for p in pending],
                    )
                    bump_collection_revision(self.persist_directory, self.collection_name)
                    self._record_engine_write(embedder.fingerprint)
                success.extend(p[0] for p in pending)
        return success

    @staticmethod
    def _build_audio_info(file_path: str, metadata: Optional[Mapping[str, Any]]) -> Any:
        """Build a lightweight audio-info object from metadata (mirrors add_single_audio)."""
        class AudioInfo:
            pass

        audio_info = AudioInfo()
        audio_info.filename = (metadata or {}).get("filename", Path(file_path).name)
        audio_info.duration = (metadata or {}).get("duration", 0.0)
        audio_info.sample_rate = (metadata or {}).get("sample_rate", 0)
        audio_info.channels = (metadata or {}).get("channels", 0)
        audio_info.format = (metadata or {}).get("format", Path(file_path).suffix.lstrip("."))
        audio_info.size = (metadata or {}).get("size", os.path.getsize(file_path))
        audio_info.folder_path = (metadata or {}).get("folder_path", str(Path(file_path).parent))
        audio_info.parsed_name = (metadata or {}).get("parsed_name", "")
        audio_info.name_description = (metadata or {}).get("name_description", "")
        audio_info.metadata_tags = (metadata or {}).get("metadata_tags", {})
        return audio_info

    def remove_audio(self, file_path: str, file_id: Optional[str] = None) -> bool:
        try:
            record_id = str(file_id) if file_id else self._generate_file_id(file_path)
            with self._write_lock:
                existing = self.collection.get(ids=[record_id], include=[])
                if not existing.get("ids"):
                    # Migration compatibility: locate an explicit SQLite UUID by path.
                    matches = self.collection.get(
                        where={"normalized_path": {"$eq": normalize_file_path(file_path)}},
                        include=[],
                    )
                    ids = matches.get("ids") or []
                    if not ids:
                        return False
                    self.collection.delete(ids=ids)
                else:
                    self.collection.delete(ids=[record_id])
                bump_collection_revision(self.persist_directory, self.collection_name)
                self._refresh_engine_state()
            return True
        except Exception as exc:
            logger.error("移除文件向量失败 %s: %s", file_path, exc)
            return False

    def get_indexed_count(self) -> int:
        return int(self.collection.count())

    def get_all_indexed_files(self) -> List[Dict[str, Any]]:
        return list(self.indexed_files_meta.values())

    def get_manifest(self) -> Dict[str, Any]:
        # Structural compatibility (metric, missing/mixed row metadata) is
        # necessary but not sufficient: a homogeneous collection produced by
        # model revision A must still be shadow-rebuilt when the currently
        # loaded CLAP engine is revision B.
        self._refresh_engine_state()
        engine = get_clap_engine_manifest(load=False)
        current_fingerprint = get_embedder_fingerprint(load=False)
        current_available = current_fingerprint != "clap:unavailable"
        stored_fingerprint = (
            next(iter(self._engine_fingerprints))
            if not self._unknown_engine_metadata
            and len(self._engine_fingerprints) == 1
            else None
        )
        engine_changed = bool(
            self.get_indexed_count() > 0
            and current_available
            and stored_fingerprint != current_fingerprint
        )
        if engine_changed:
            self.needs_rebuild = True
        return {
            "collection": self.collection_name,
            "schema": AUDIO_COLLECTION_SCHEMA,
            "metric": (getattr(self.collection, "metadata", None) or {}).get("hnsw:space"),
            "count": self.get_indexed_count(),
            "needs_rebuild": self.needs_rebuild,
            # Report what the active collection actually contains.  The
            # target is separate so SQLite never claims old active vectors
            # were already produced by the newly installed model.
            "engine_fingerprint": stored_fingerprint
            or (current_fingerprint if current_available else engine.get("engine_fingerprint")),
            "target_engine_fingerprint": (
                current_fingerprint if current_available else None
            ),
            "model_id": engine.get("model_id"),
            "model_revision": engine.get("model_revision"),
            "dimensions": _collection_dimension(self.collection)
            or engine.get("dimensions"),
            "preprocessing_version": engine.get("preprocessing_version"),
        }

    def reconcile(
        self,
        expected_files: Sequence[Mapping[str, Any]],
        *,
        remove_orphans: bool = False,
    ) -> Dict[str, Any]:
        """Compare SQLite-shaped records with Chroma without re-encoding."""
        expected: Dict[str, Mapping[str, Any]] = {}
        for record in expected_files:
            path = str(record.get("file_path") or record.get("path") or "")
            if not path:
                continue
            expected[self._record_id(path, record)] = record
        actual = self.indexed_files_meta
        missing = sorted(set(expected) - set(actual))
        orphaned = sorted(set(actual) - set(expected))
        stale: List[str] = []
        engine = get_embedder_fingerprint(load=False)
        for file_id in sorted(set(expected) & set(actual)):
            path = str(expected[file_id].get("file_path") or expected[file_id].get("path"))
            try:
                source = file_source_fingerprint(path)
            except OSError:
                source = "missing"
            metadata = actual[file_id]
            if (
                metadata.get("source_fingerprint", metadata.get("hash")) != source
                or (engine != "clap:unavailable" and metadata.get("engine_fingerprint") != engine)
            ):
                stale.append(file_id)
        if remove_orphans and orphaned:
            with self._write_lock:
                self.collection.delete(ids=orphaned)
                bump_collection_revision(self.persist_directory, self.collection_name)
                self._refresh_engine_state()
        return {
            "missing": missing,
            "stale": stale,
            "orphaned": orphaned,
            "removed_orphans": len(orphaned) if remove_orphans else 0,
            "needs_rebuild": self.needs_rebuild,
            "manifest": self.get_manifest(),
        }

    def clear_index(self) -> None:
        with self._write_lock:
            try:
                self.client.delete_collection(name=self.collection_name)
            except Exception:
                logger.debug("Collection %s 已不存在", self.collection_name)
            self.collection = self.client.get_or_create_collection(
                name=self.collection_name,
                embedding_function=None,
                metadata=_collection_metadata(
                    "SoundBot CLAP audio embeddings", AUDIO_COLLECTION_SCHEMA
                ),
            )
            self._refresh_engine_state()
            bump_collection_revision(self.persist_directory, self.collection_name)


def build_metadata_text(metadata: Mapping[str, Any]) -> str:
    """Create deterministic searchable text from file metadata."""
    parts: List[str] = []
    for key in (
        "filename",
        "logical_folder",
        "folder_path",
        "tags",
        "metadata_tags",
        "ucs_category",
        "category",
        "description",
        "name_description",
        "ai_description",
        "parsed_name",
    ):
        value = metadata.get(key)
        if value is None or value == "":
            continue
        if key == "ai_description" and isinstance(value, str):
            # 去掉文件名兜底描述的前缀标记，仅索引纯描述文本
            value = value.removeprefix("[auto]")
            if not value:
                continue
        if isinstance(value, str):
            rendered = value
        else:
            rendered = json.dumps(value, ensure_ascii=False, sort_keys=True)
        if rendered not in parts:
            parts.append(rendered)
    return "\n".join(parts).strip()


class TextMetadataIndexer:
    """Separate text-only metadata collection for hybrid retrieval."""

    def __init__(
        self,
        persist_directory: Optional[str] = None,
        collection_name: str = "text_metadata_embeddings",
        provider: Optional[TextEmbeddingProvider] = None,
        project_id: Optional[str] = None,
    ):
        if persist_directory is None:
            persist_directory = str(config.get_db_path())
        self.persist_directory = str(Path(persist_directory).resolve(strict=False))
        self.collection_name = collection_name
        self.project_id = project_id
        self.provider = provider
        self._provider_override = provider is not None
        self._provider_config_fingerprint: Optional[str] = None
        self.client = get_chroma_client(self.persist_directory)
        self.collection = self.client.get_or_create_collection(
            name=collection_name,
            embedding_function=None,
            metadata=_collection_metadata(
                "SoundBot searchable file metadata", TEXT_COLLECTION_SCHEMA
            ),
        )
        self._write_lock = threading.RLock()
        self._refresh_engine_state()

    def _refresh_engine_state(self, force: bool = False) -> None:
        # B02（审计）：这里原本每次真扫全表 metadatas。现在 30 秒 TTL + 带缓存的扫描；
        # 需要「当下事实」的判断（重建前校验）才传 force=True。
        now = time.monotonic()
        if not force and (now - getattr(self, "_engine_state_at", 0.0)) < _ENGINE_STATE_TTL:
            return
        self._engine_fingerprints, self._unknown_engine_metadata = (
            collection_engine_fingerprints(self.collection, cached=True)
        )
        count = int(self.collection.count())
        self.needs_rebuild = bool(
            not collection_uses_cosine(self.collection)
            or (
                count > 0
                and (
                    self._unknown_engine_metadata
                    or len(self._engine_fingerprints) != 1
                )
            )
        )

    def _ensure_engine_compatible(self, fingerprint: str) -> None:
        fingerprint = str(fingerprint or "").strip()
        if not fingerprint:
            raise RuntimeError("text embedding engine fingerprint is missing")
        if int(self.collection.count()) > 0 and (
            self._unknown_engine_metadata
            or self._engine_fingerprints != {fingerprint}
        ):
            self.needs_rebuild = True
            raise RuntimeError(
                "text embedding engine fingerprint changed; active collection "
                "requires shadow rebuild"
            )

    def _record_engine_write(self, fingerprint: str) -> None:
        self._engine_fingerprints = {str(fingerprint)}
        self._unknown_engine_metadata = False
        # 自己写的指纹永远是当下的，顺手把 TTL 也刷新
        self._engine_state_at = time.monotonic()

    def _provider(self) -> TextEmbeddingProvider:
        if self._provider_override:
            return self.provider
        configured = get_text_embedding_config_fingerprint()
        if self.provider is None or configured != self._provider_config_fingerprint:
            self.provider = get_text_embedding_provider()
            self._provider_config_fingerprint = configured
        return self.provider

    def _target_engine_fingerprint(self) -> Optional[str]:
        """Resolve the configured text engine without synchronously loading CLAP."""
        if self._provider_override:
            return str(self.provider.fingerprint) if self.provider is not None else None

        from core.llm_config_manager import get_llm_config_manager

        configured = get_llm_config_manager().get_embedding_config()
        provider_name = str(configured.get("provider", "default"))
        if provider_name == "default":
            clap_fingerprint = get_embedder_fingerprint(load=False)
            if clap_fingerprint == "clap:unavailable":
                return None
            return f"clap-text:{clap_fingerprint}"
        return str(self._provider().fingerprint)

    async def upsert_metadata(self, records: Sequence[Mapping[str, Any]]) -> Dict[str, Any]:
        if self.needs_rebuild:
            raise RuntimeError("文本 collection 使用旧距离度量，请先重建为 cosine")
        usable: List[Tuple[str, Dict[str, Any], str]] = []
        for source in records:
            metadata = dict(source)
            path = str(metadata.get("file_path") or metadata.get("path") or "")
            text = build_metadata_text(metadata)
            if not path or not text:
                continue
            explicit = metadata.get("file_id") or metadata.get("id")
            file_id = str(explicit) if explicit else generate_file_id(path)
            usable.append((file_id, metadata, text))
        if not usable:
            return {"indexed": 0, "failed": 0, "fingerprint": None}

        provider = self._provider()
        self._ensure_engine_compatible(provider.fingerprint)
        vectors = await provider.embed_texts([item[2] for item in usable])
        if len(vectors) != len(usable):
            raise RuntimeError("文本向量数量与元数据数量不一致")
        metadatas = []
        for (_, source, text), vector in zip(usable, vectors):
            normalize_embedding(vector)
            source.update(
                {
                    "file_path": str(source.get("file_path") or source.get("path")),
                    "normalized_path": normalize_file_path(
                        str(source.get("file_path") or source.get("path"))
                    ),
                    "metadata_text": text,
                    "engine_fingerprint": provider.fingerprint,
                }
            )
            metadatas.append(_sanitize_metadata(source))
        with self._write_lock:
            self._ensure_engine_compatible(provider.fingerprint)
            self.collection.upsert(
                ids=[item[0] for item in usable],
                embeddings=[normalize_embedding(vector).tolist() for vector in vectors],
                metadatas=metadatas,
            )
            bump_collection_revision(self.persist_directory, self.collection_name)
            self._record_engine_write(provider.fingerprint)
        return {
            "indexed": len(usable),
            "failed": 0,
            "fingerprint": provider.fingerprint,
            "needs_rebuild": self.needs_rebuild,
        }

    def remove(self, *, file_id: Optional[str] = None, file_path: Optional[str] = None) -> bool:
        if file_id:
            ids = [str(file_id)]
        elif file_path:
            result = self.collection.get(
                where={"normalized_path": {"$eq": normalize_file_path(file_path)}}, include=[]
            )
            ids = result.get("ids") or []
        else:
            raise ValueError("file_id 或 file_path 至少提供一个")
        if ids:
            with self._write_lock:
                self.collection.delete(ids=ids)
                bump_collection_revision(self.persist_directory, self.collection_name)
                self._refresh_engine_state()
        return bool(ids)

    def get_indexed_count(self) -> int:
        return int(self.collection.count())

    def reconcile(
        self,
        expected_files: Sequence[Mapping[str, Any]],
        *,
        remove_orphans: bool = False,
    ) -> Dict[str, Any]:
        """Compare SQLite UUID/source state with the metadata collection."""
        expected = {
            str(record.get("file_id") or record.get("id")): record
            for record in expected_files
            if record.get("file_id") or record.get("id")
        }
        snapshot = self.collection.get(include=["metadatas"]) if int(self.collection.count()) <= 1000 else None
        if snapshot is None:
            stored = {}
            total = int(self.collection.count())
            batch = 1000
            offset = 0
            while offset < total:
                part = self.collection.get(limit=batch, offset=offset, include=["metadatas"])
                ids = [str(value) for value in (part.get("ids") or [])]
                metadatas = part.get("metadatas") or []
                for index, file_id in enumerate(ids):
                    stored[file_id] = dict(metadatas[index] or {})
                if not ids:
                    break
                offset += len(ids)
        else:
            ids = [str(value) for value in (snapshot.get("ids") or [])]
            metadatas = snapshot.get("metadatas") or []
            stored = {
                file_id: dict(metadatas[index] or {})
                for index, file_id in enumerate(ids)
            }
        missing = sorted(set(expected) - set(stored))
        orphans = sorted(set(stored) - set(expected))
        stale: List[str] = []
        try:
            configured_fingerprint = self._provider().fingerprint
        except Exception:
            configured_fingerprint = None
        for file_id in sorted(set(expected) & set(stored)):
            expected_source = expected[file_id].get("source_fingerprint")
            actual = stored[file_id]
            if (
                expected_source
                and actual.get("source_fingerprint") != expected_source
            ) or (
                configured_fingerprint
                and actual.get("engine_fingerprint")
                and actual.get("engine_fingerprint") != configured_fingerprint
            ):
                stale.append(file_id)
        if remove_orphans and orphans:
            with self._write_lock:
                self.collection.delete(ids=orphans)
                bump_collection_revision(self.persist_directory, self.collection_name)
                self._refresh_engine_state()
        return {
            "missing": missing,
            "stale": stale,
            "orphans": orphans,
            "removed_orphans": len(orphans) if remove_orphans else 0,
            "count": self.get_indexed_count(),
        }

    def get_manifest(self) -> Dict[str, Any]:
        self._refresh_engine_state()
        target_fingerprint = self._target_engine_fingerprint()
        stored_fingerprint = (
            next(iter(self._engine_fingerprints))
            if not self._unknown_engine_metadata
            and len(self._engine_fingerprints) == 1
            else None
        )
        engine_changed = bool(
            self.get_indexed_count() > 0
            and target_fingerprint
            and stored_fingerprint != target_fingerprint
        )
        if engine_changed:
            self.needs_rebuild = True
        return {
            "collection": self.collection_name,
            "schema": TEXT_COLLECTION_SCHEMA,
            "metric": (getattr(self.collection, "metadata", None) or {}).get("hnsw:space"),
            "count": self.get_indexed_count(),
            "needs_rebuild": self.needs_rebuild,
            "engine_fingerprint": stored_fingerprint or target_fingerprint,
            "target_engine_fingerprint": target_fingerprint,
            "config_fingerprint": get_text_embedding_config_fingerprint(),
            "dimensions": _collection_dimension(self.collection),
            "preprocessing_version": "metadata-text-v1",
        }

    def clear_index(self) -> None:
        """Recreate the text collection with the required cosine metric."""
        with self._write_lock:
            try:
                self.client.delete_collection(name=self.collection_name)
            except Exception:
                logger.debug("Collection %s 已不存在", self.collection_name)
            self.collection = self.client.get_or_create_collection(
                name=self.collection_name,
                embedding_function=None,
                metadata=_collection_metadata(
                    "SoundBot searchable file metadata", TEXT_COLLECTION_SCHEMA
                ),
            )
            self._refresh_engine_state()
            bump_collection_revision(self.persist_directory, self.collection_name)


_indexers: Dict[Tuple[str, str], AudioIndexer] = {}
_text_indexers: Dict[Tuple[str, str], TextMetadataIndexer] = {}
_indexers_lock = threading.RLock()


def _project_id(project_id: Optional[str]) -> str:
    return str(project_id or config.CURRENT_PROJECT_ID)


def get_indexer(
    project_id: str = None,
    collection_name: str = "audio_embeddings",
) -> AudioIndexer:
    project_id = _project_id(project_id)
    key = (project_id, str(collection_name))
    with _indexers_lock:
        if key not in _indexers:
            path = safe_project_chroma_path(project_id)
            _indexers[key] = AudioIndexer(
                persist_directory=str(path),
                collection_name=collection_name,
                project_id=project_id,
            )
        return _indexers[key]


def get_text_indexer(
    project_id: str = None,
    provider: Optional[TextEmbeddingProvider] = None,
    collection_name: str = "text_metadata_embeddings",
) -> TextMetadataIndexer:
    project_id = _project_id(project_id)
    key = (project_id, str(collection_name))
    with _indexers_lock:
        if key not in _text_indexers:
            path = safe_project_chroma_path(project_id)
            _text_indexers[key] = TextMetadataIndexer(
                persist_directory=str(path),
                collection_name=collection_name,
                provider=provider,
                project_id=project_id,
            )
        elif provider is not None:
            _text_indexers[key].provider = provider
            _text_indexers[key]._provider_override = True
        return _text_indexers[key]


def reset_indexer(project_id: str = None) -> None:
    project_id = _project_id(project_id)
    with _indexers_lock:
        for key in [key for key in _indexers if key[0] == project_id]:
            _indexers.pop(key, None)
        for key in [key for key in _text_indexers if key[0] == project_id]:
            _text_indexers.pop(key, None)


def reset_all_indexers() -> None:
    with _indexers_lock:
        _indexers.clear()
        _text_indexers.clear()


def delete_project_index(project_id: str) -> bool:
    try:
        project_id = _project_id(project_id)
        db_path = safe_project_chroma_path(project_id, create=False)
        reset_indexer(project_id)
        reset_chroma_client(str(db_path))
        gc.collect()
        if db_path.exists():
            shutil.rmtree(db_path)
        return True
    except Exception as exc:
        logger.error("删除工程 %s 的向量数据库失败: %s", project_id, exc)
        return False
