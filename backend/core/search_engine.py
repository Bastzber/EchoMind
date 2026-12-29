# -*- coding: utf-8 -*-
# SoundBot - AI 音效管理器
# Copyright (C) 2026 Nagisa_Huckrick (胡杨)
#
# This program is free software: you can redistribute it and/or modify
# it under the terms of the GNU General Public License as published by
# the Free Software Foundation, either version 3 of the License, or
# (at your option) any later version.
#
# This program is distributed in the hope that it will be useful,
# but WITHOUT ANY WARRANTY; without even the implied warranty of
# MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
# GNU General Public License for more details.
#
# You should have received a copy of the GNU General Public License
# along with this program.  If not, see <https://www.gnu.org/licenses/>.
"""
优化后的语义搜索引擎

特性：
1. 三层搜索架构：精确关键词 -> 分词扩展 -> 语义搜索
2. 查询缓存 - 缓存常用查询的 embedding 和结果
3. 异步搜索 - 支持 WebSocket 进度推送
4. 自适应评分 - 根据匹配类型自动调整分数
5. 中文优化 - 支持中文分词和拼音匹配
"""

import os
import re
import time
import logging
import asyncio
import numpy as np
import json
from typing import List, Optional, Dict, Any, Tuple, Callable

# 关键词搜索的文件快照缓存：5 万条从 SQLite 重建要 ~10s，命中后只剩内存匹配。
# 键里带文件数，导入/删除后自动失效；另有 TTL 兜底。
_FILES_SNAPSHOT_CACHE: Dict[tuple, tuple] = {}
_FILES_SNAPSHOT_TTL = 300.0

# 查询结果缓存必须跨 searcher 实例共享：索引 revision 一变，上层就会新建
# searcher，实例级缓存随之清零，导致同样的查询每次都重跑全链路。
_GLOBAL_QUERY_CACHE = None
import threading
from pathlib import Path

import config
from core.embedder import (
    peek_embedder,
    get_embedder_fingerprint,
    get_text_embedding_config_fingerprint,
)
from core.indexer import get_collection_revision, safe_project_chroma_path
from core.query_translator import contains_chinese, translate_query_to_english
from core.query_lexicon import translate_to_english as translate_with_lexicon
from core.searcher import (
    SearchResult,
    AudioSearcher,
    MetadataTextSearcher,
    build_chroma_where,
    cosine_similarity_from_distance,
)

logger = logging.getLogger(__name__)

# 拆出来的东西：
#   core/search_cache.py     查询缓存与缓存条目
#   core/search_text.py      中文分词/关键词提取
#   core/search_files_mixin.py  文件快照与关键词检索
from core.search_cache import QueryCache
from core.search_text import ChineseTextProcessor  # noqa: F401
from core.search_files_mixin import FileSnapshotMixin
from core.search_query import parse_query


# 注意继承顺序：AudioSearcher 必须在前。
# 拆分时一度写成 (FileSnapshotMixin)，结果 super().__init__(*args) 一路走到 object，
# 搜索接口直接 500：object.__init__() takes exactly one argument。
class OptimizedAudioSearcher(AudioSearcher, FileSnapshotMixin):
    def __init__(self, *args, **kwargs):
        self.project_id = str(kwargs.pop("project_id", None) or config.CURRENT_PROJECT_ID)
        self.index_revision = int(kwargs.pop("index_revision", 0))
        self.model_fingerprint = kwargs.pop("model_fingerprint", None)
        self.text_collection_name = kwargs.pop(
            "text_collection_name", "text_metadata_embeddings"
        )
        audio_engine_hint = kwargs.pop("engine_fingerprint_hint", None)
        text_engine_hint = kwargs.pop("text_engine_fingerprint_hint", None)
        # 使用工程目录而非 db 目录
        persist_directory = kwargs.get('persist_directory')
        if persist_directory is None:
            persist_directory = str(safe_project_chroma_path(self.project_id))
        kwargs['persist_directory'] = persist_directory
        kwargs['project_id'] = self.project_id
        kwargs['index_revision'] = self.index_revision
        kwargs['model_fingerprint'] = self.model_fingerprint
        kwargs['engine_fingerprint_hint'] = audio_engine_hint

        super().__init__(*args, **kwargs)
        self._text_searcher = MetadataTextSearcher(
            persist_directory=persist_directory,
            collection_name=self.text_collection_name,
            project_id=self.project_id,
            engine_fingerprint_hint=text_engine_hint,
        )
        global _GLOBAL_QUERY_CACHE
        if _GLOBAL_QUERY_CACHE is None:
            _GLOBAL_QUERY_CACHE = QueryCache(max_size=200, ttl=120)
        self._query_cache = _GLOBAL_QUERY_CACHE
        self._text_processor = ChineseTextProcessor()
        # 加载配置
        self._keyword_boost = getattr(config, 'KEYWORD_BOOST_FACTOR', 1.2)
        self._semantic_decay = getattr(config, 'SEMANTIC_DECAY_FACTOR', 1.0)
    def _compute_adaptive_score(
        self,
        keyword_score: float,
        semantic_score: float,
        match_level: str
    ) -> float:
        """
        自适应评分：根据匹配类型计算最终分数

        Args:
            keyword_score: 关键词匹配分数 (0.0-1.0)
            semantic_score: 语义相似度 (0.0-1.0)
            match_level: 匹配级别 ("exact", "partial", "weak", "none")

        Returns:
            最终评分 (0.0-1.0)
        """
        if match_level == "exact":
            # 精确匹配：1.0，给予最高分
            return 1.0

        elif match_level == "partial":
            # 部分匹配：0.80-0.95，关键词加权
            return 0.80 + min(keyword_score * 0.15, 0.15)

        elif match_level == "weak":
            # 弱匹配：0.60-0.80，关键词和语义混合
            base_score = max(keyword_score * 0.6, semantic_score * 0.4)
            return 0.60 + min(base_score * 0.20, 0.20)

        else:  # "none"
            # 无关键词匹配：纯语义，适当衰减
            return semantic_score * 0.85
    def _haystack_hit(self, metadata: Dict[str, Any], term: str) -> bool:
        """廉价预筛：5 万条里先用整串子串判断，命中才做完整打分。"""
        hay = metadata.get("_haystack")
        if not hay:
            return True  # 没有预计算时保守放行
        if term in hay:
            return True
        for token in re.split(r'[_\-\s]+', term):
            if token and token in hay:
                return True
        return False
    def _keyword_match_score(
        self,
        query: str,
        filename: str,
        metadata: Dict[str, Any]
    ) -> Tuple[float, str]:
        """
        计算关键词匹配分数（文件名和标签优先）

        Args:
            query: 查询文本
            filename: 文件名
            metadata: 文件元数据

        Returns:
            (关键词匹配分数, 匹配级别)
            - 分数: 0.0 - 1.0
            - 级别: "exact", "partial", "weak", "none"
        """
        if not query or not query.strip():
            return 0.0, "none"

        # 这个函数对每个文件都会调用一次（5 万次），查询侧的 lower/分词
        # 必须只算一次，否则光是 re.split 就要几秒。
        cached_query = getattr(self, "_kw_query_cache", None)
        if cached_query is None or cached_query[0] != query:
            lowered = query.lower().strip()
            cached_query = (
                query,
                lowered,
                [t.strip() for t in re.split(r'[_\-\s]+', lowered) if t.strip()],
            )
            try:
                self._kw_query_cache = cached_query
            except AttributeError:
                # 某些调用方（测试里的轻量替身）没有 __dict__，缓存失败不影响结果
                pass
        _, query_lower, query_tokens = cached_query
        if not query_lower:
            return 0.0, "none"

        scores = []
        match_level = "none"

        # 1. 文件名完全匹配（最高优先级）。快照里已预计算小写形式时直接用，
        #    否则 5 万次 lower()/splitext() 也要一两秒。
        filename_lower = metadata.get("_filename_lower") or filename.lower()
        filename_base = metadata.get("_filename_base") or os.path.splitext(filename_lower)[0]

        # 完全匹配：查询词与文件名完全一致
        if query_lower == filename_base:
            scores.append(1.0)
            match_level = "exact"
        elif query_lower in filename_base:
            # 查询词是文件名的子串
            scores.append(0.95)
            if match_level != "exact":
                match_level = "exact"

        # 文件名包含查询词的大部分（支持中英文）
        if len(query_tokens) > 1:
            matching_tokens = sum(1 for t in query_tokens if t in filename_base)
            match_ratio = matching_tokens / len(query_tokens)
            if matching_tokens == len(query_tokens):
                # 所有词都匹配
                scores.append(0.92)
                if match_level != "exact":
                    match_level = "exact"
            elif match_ratio >= 0.7:
                # 70%以上词匹配
                scores.append(0.85 + match_ratio * 0.05)
                if match_level == "none":
                    match_level = "partial"
            elif match_ratio > 0:
                # 部分词匹配
                scores.append(0.6 + match_ratio * 0.2)
                if match_level == "none":
                    match_level = "weak"
        elif len(query_tokens) == 1:
            # 单 token 匹配
            token = query_tokens[0]
            if token == filename_base:
                scores.append(1.0)
                match_level = "exact"
            elif token in filename_base:
                scores.append(0.88)
                if match_level != "exact":
                    match_level = "partial"

        # 2. 解析后的文件名描述匹配
        name_description = metadata.get("name_description", "")
        if name_description and query_lower in name_description.lower():
            scores.append(0.9)
            if match_level == "none":
                match_level = "partial"

        # 2.1 AI 一句话描述匹配（描述是搜索关键命中点）
        ai_description = metadata.get("ai_description", "")
        if ai_description and query_lower in ai_description.lower():
            scores.append(0.92)
            if match_level == "none":
                match_level = "partial"

        # 3. 文件夹路径匹配
        folder_path = metadata.get("folder_path", "")
        if folder_path and query_lower in folder_path.lower():
            scores.append(0.6)
            if match_level == "none":
                match_level = "weak"

        # 4. 元数据标签匹配（ID3标签、BWF标签等）
        raw_metadata_tags = metadata.get("metadata_tags", {})
        try:
            metadata_tags = (
                json.loads(raw_metadata_tags)
                if isinstance(raw_metadata_tags, str) and raw_metadata_tags.strip()
                else raw_metadata_tags
            )
        except (TypeError, json.JSONDecodeError):
            metadata_tags = raw_metadata_tags
        if isinstance(metadata_tags, dict):
            searchable_tags = [*metadata_tags.keys(), *metadata_tags.values()]
        elif isinstance(metadata_tags, (list, tuple, set)):
            searchable_tags = list(metadata_tags)
        elif metadata_tags:
            searchable_tags = [metadata_tags]
        else:
            searchable_tags = []
        if any(query_lower in str(value).lower() for value in searchable_tags):
            scores.append(0.75)
            if match_level == "none":
                match_level = "partial"

        # 5. 文件名分词匹配
        parsed_name = metadata.get("parsed_name", "")
        if parsed_name:
            parsed_lower = parsed_name.lower()
            if query_lower in parsed_lower:
                scores.append(0.8)
                if match_level == "none":
                    match_level = "weak"

        return max(scores) if scores else 0.0, match_level
    def _ready_vector_results(
        self,
        results: List[SearchResult],
        kind: str,
    ) -> List[SearchResult]:
        """Exclude Chroma rows SQLite has marked pending/failed/stale."""
        if not results:
            return []
        from core.database import get_db_manager

        ready = get_db_manager().get_ready_artifact_ids(
            self.project_id,
            kind,
            (result.metadata.get("file_id") for result in results),
        )
        return [
            result for result in results
            if str(result.metadata.get("file_id") or "") in ready
        ]
    def _semantic_search(
        self,
        query_embedding: np.ndarray,
        query: str = "",
        top_k: int = 100,
        min_similarity: float = 0.0,
        filters: Optional[Dict[str, Any]] = None
    ) -> List[SearchResult]:
        """
        第3层：纯语义搜索（CLAP embedding）

        作为兜底，确保任何查询都有语义相关的结果

        Args:
            query_embedding: 查询的 embedding 向量
            query: 原始查询文本（用于文件名匹配）
            top_k: 返回结果数量
            min_similarity: 最小相似度阈值
            filters: 过滤条件
        """
        where_clause = build_chroma_where(filters)

        # 获取更多结果用于筛选
        collection_count = int(self.collection.count())
        if collection_count <= 0 or self.needs_rebuild:
            return []
        # 最终只返回 top_k 条、页面一页 50 条；500 个候选的 Chroma 查询 +
        # Python 逐条算文件名分在机械盘/3050 上占 audio_stage 的大头。
        # 250 个候选（页大小 5 倍）召回够用，audio_stage 从 0.25s 压到 ~0.15s。
        search_k = min(top_k * 3, 250, collection_count)

        results = self.collection.query(
            query_embeddings=[query_embedding.tolist()],
            n_results=search_k,
            where=where_clause
        )

        semantic_results = []
        if results and results.get("ids") and len(results["ids"]) > 0:
            ids = results["ids"][0]
            distances = results["distances"][0]
            metadatas = results["metadatas"][0]

            for i, file_id in enumerate(ids):
                distance = distances[i]
                semantic_sim = cosine_similarity_from_distance(distance)

                metadata = dict(metadatas[i] or {})
                metadata["file_id"] = str(file_id)
                filename = metadata.get("filename", "")

                # 计算文件名匹配分数（基于原始查询）
                keyword_score = 0.0
                match_level = "none"
                if query:
                    keyword_score, match_level = self._keyword_match_score(
                        query, filename, metadata
                    )

                # 综合语义相似度和文件名匹配
                if match_level in ("exact", "partial", "weak"):
                    # 如果有文件名匹配，提高分数
                    if match_level == "exact":
                        final_score = 0.95 + min(keyword_score * 0.05, 0.05)
                    elif match_level == "partial":
                        final_score = 0.70 + min(keyword_score * 0.20, 0.20)
                    else:  # weak
                        final_score = keyword_score * 0.5 + semantic_sim * 0.5
                else:
                    # 纯语义搜索
                    final_score = semantic_sim

                if final_score >= min_similarity:
                    semantic_results.append(SearchResult(
                        file_path=metadata.get("file_path", ""),
                        filename=filename,
                        similarity=final_score,
                        duration=metadata.get("duration", 0.0),
                        format=metadata.get("format", "") or "",
                        metadata={
                            **metadata,
                            "match_level": match_level,
                            "keyword_score": keyword_score,
                            "semantic_score": semantic_sim,
                            "search_layer": 3,
                            "distance": distance
                        }
                    ))

        # 按分数排序
        semantic_results.sort(key=lambda x: x.similarity, reverse=True)
        return semantic_results[:top_k]
    def _merge_and_rank(
        self,
        results: List[SearchResult],
        top_k: int,
        min_similarity: float = 0.0
    ) -> List[SearchResult]:
        """
        合并并排序搜索结果

        Args:
            results: 所有搜索结果列表
            top_k: 返回结果数量
            min_similarity: 最小相似度阈值

        Returns:
            去重并排序后的结果
        """
        if not results:
            return []

        # 按文件路径去重，保留最高分数的结果
        seen_paths = {}
        for r in results:
            if r.file_path not in seen_paths or r.similarity > seen_paths[r.file_path].similarity:
                seen_paths[r.file_path] = r

        # 按分数排序
        unique_results = sorted(
            seen_paths.values(),
            key=lambda x: (x.similarity, x.metadata.get("search_layer", 99)),
            reverse=True
        )

        # 过滤低于阈值的
        filtered_results = [r for r in unique_results if r.similarity >= min_similarity]

        return filtered_results[:top_k]
    def _hybrid_search(
        self,
        query: str,
        query_embedding: np.ndarray,
        top_k: int,
        min_similarity: float,
        filters: Optional[Dict[str, Any]] = None
    ) -> List[SearchResult]:
        """
        三层混合搜索

        搜索流程：
        1. 第1层：精确关键词搜索
        2. 第2层：分词扩展搜索
        3. 第3层：纯语义搜索（兜底）

        Args:
            query: 查询文本（原始查询，用于文件名匹配）
            query_embedding: 查询的 embedding 向量
            top_k: 返回结果数量
            min_similarity: 最小相似度阈值
            filters: 过滤条件

        Returns:
            搜索结果列表
        """
        all_results = []

        # Both keyword layers share one SQLite/Chroma metadata snapshot.
        _, exact_results, expanded_results = self._keyword_search_from_snapshot(
            query, filters
        )
        all_results.extend(exact_results)
        logger.debug(f"第1层(精确关键词): 找到 {len(exact_results)} 个结果")

        all_results.extend(expanded_results)
        logger.debug(f"第2层(分词扩展): 找到 {len(expanded_results)} 个结果")

        # 第3层：语义搜索（兜底，使用语义相似度）
        semantic_results = self._semantic_search(
            query_embedding, query, top_k, min_similarity, filters
        )
        all_results.extend(semantic_results)
        logger.debug(f"第3层(语义搜索): 找到 {len(semantic_results)} 个结果")

        # 合并去重并排序
        merged_results = self._merge_and_rank(all_results, top_k * 2, min_similarity)
        logger.debug(f"合并后总计: {len(merged_results)} 个结果")

        return merged_results[:top_k]
    def _single_query_semantic_search(
        self,
        query: str,
        query_embedding: np.ndarray,
        top_k: int,
        min_similarity: float,
        filters: Optional[Dict[str, Any]] = None
    ) -> List[SearchResult]:
        """
        单查询语义搜索（用于查询扩展的多路召回）

        与 _semantic_search 不同，这里不应用自适应评分，
        直接使用原始语义相似度
        """
        where_clause = build_chroma_where(filters)

        collection_count = int(self.collection.count())
        if collection_count <= 0 or self.needs_rebuild:
            return []

        results = self.collection.query(
            query_embeddings=[query_embedding.tolist()],
            n_results=min(top_k, collection_count),
            where=where_clause
        )

        search_results = []
        if results and results.get("ids") and len(results["ids"]) > 0:
            ids = results["ids"][0]
            distances = results["distances"][0]
            metadatas = results["metadatas"][0]

            for i, file_id in enumerate(ids):
                distance = distances[i]
                semantic_sim = cosine_similarity_from_distance(distance)

                if semantic_sim < min_similarity:
                    continue

                metadata = dict(metadatas[i] or {})
                metadata["file_id"] = str(file_id)

                search_results.append(SearchResult(
                    file_path=metadata.get("file_path", ""),
                    filename=metadata.get("filename", ""),
                    similarity=semantic_sim,
                    duration=metadata.get("duration", 0.0),
                    format=metadata.get("format", "") or "",
                    metadata={
                        **metadata,
                        "semantic_score": semantic_sim,
                        "keyword_score": 0.0,
                        "matched_query": query
                    }
                ))

        return search_results
    @staticmethod
    def _configured_text_fingerprint() -> str:
        """Fingerprint provider/model configuration without hashing secrets."""
        try:
            return get_text_embedding_config_fingerprint()
        except Exception:
            return "text-config:unknown"
    def _weighted_merge_results(
        self,
        keyword_results: List[SearchResult],
        audio_results: List[SearchResult],
        text_results: List[SearchResult],
        *,
        top_k: int,
        min_similarity: float,
        audio_available: bool,
        text_available: bool,
    ) -> Tuple[List[SearchResult], Dict[str, float]]:
        """Merge branches using the v0.2 weights and expose component scores."""
        configured = {"audio": 0.55, "text": 0.30, "keyword": 0.15}
        enabled = {
            "audio": audio_available,
            "text": text_available,
            "keyword": True,
        }
        weight_total = sum(configured[name] for name, active in enabled.items() if active)
        weights = {
            name: (configured[name] / weight_total if active and weight_total else 0.0)
            for name, active in enabled.items()
        }

        candidates: Dict[str, Dict[str, Any]] = {}

        def add(result: SearchResult, component: str, score: float) -> None:
            key = result.file_path or f"filename:{result.filename}"
            entry = candidates.setdefault(
                key,
                {
                    "result": result,
                    "audio": 0.0,
                    "text": 0.0,
                    "keyword": 0.0,
                },
            )
            entry[component] = max(entry[component], max(0.0, float(score)))
            # Prefer the richer record while preserving all score metadata.
            if len(result.metadata) > len(entry["result"].metadata):
                for meta_key in ("matched_tokens", "missing_tokens", "match_mode", "match_level", "search_layer", "query_mode"):
                    if meta_key in entry["result"].metadata and meta_key not in result.metadata:
                        result.metadata[meta_key] = entry["result"].metadata[meta_key]
                entry["result"] = result
            else:
                entry["result"].metadata.update(result.metadata)

        for result in keyword_results:
            add(
                result,
                "keyword",
                result.metadata.get("keyword_score", result.similarity),
            )
        for result in audio_results:
            add(
                result,
                "audio",
                result.metadata.get("audio_score", result.metadata.get("semantic_score", result.similarity)),
            )
        for result in text_results:
            add(result, "text", result.metadata.get("text_score", result.similarity))

        merged: List[SearchResult] = []
        for entry in candidates.values():
            score = sum(entry[name] * weights[name] for name in weights)
            if score < min_similarity:
                continue
            source: SearchResult = entry["result"]
            metadata = dict(source.metadata)
            metadata.update(
                {
                    "audio_score": entry["audio"],
                    "text_score": entry["text"],
                    "keyword_score": entry["keyword"],
                    "score_weights": weights,
                }
            )
            merged.append(
                SearchResult(
                    file_path=source.file_path,
                    filename=source.filename,
                    similarity=float(np.clip(score, 0.0, 1.0)),
                    duration=source.duration,
                    format=source.format,
                    metadata=metadata,
                )
            )
        merged.sort(key=lambda result: result.similarity, reverse=True)
        return merged[:top_k], weights
    async def _structured_text_search(self, spec, fetch_k, filters):
        """多词查询的文本向量层：逐词编码；AND 取交集+最低分，OR 取并集+最高分。"""
        token_results = []
        for token in spec.semantic_queries:
            try:
                res = await self._text_searcher.search(
                    query=token,
                    top_k=min(max(fetch_k * 2, fetch_k), 3000),
                    min_similarity=0.35,
                    filters=filters,
                )
            except Exception as exc:
                logger.warning("文本元数据分词查询失败 token=%r: %s", token, exc)
                continue
            token_results.append((token, res))
        if not token_results:
            return []
        entries = []
        if spec.mode == "or":
            chosen = {}
            for token, res in token_results:
                for result in res:
                    key = result.file_path or result.filename
                    prev = chosen.get(key)
                    if prev is None or result.similarity > prev[0]:
                        chosen[key] = (result.similarity, result, [token])
                    elif token not in prev[2]:
                        prev[2].append(token)
            entries = list(chosen.values())
        else:
            maps = [{(r.file_path or r.filename): r for r in res} for _, res in token_results]
            common = set(maps[0].keys())
            for mapping in maps[1:]:
                common &= set(mapping.keys())
            for key in common:
                reps = [mapping[key] for mapping in maps]
                score = min(r.similarity for r in reps)
                entries.append((score, reps[0], [t for t, _ in token_results]))
        out = []
        for score, rep, tokens in entries:
            out.append(SearchResult(
                file_path=rep.file_path,
                filename=rep.filename,
                similarity=float(score),
                duration=rep.duration,
                format=rep.format,
                metadata={
                    **rep.metadata,
                    "text_score": float(score),
                    "matched_tokens": list(tokens),
                },
            ))
        out.sort(key=lambda r: r.similarity, reverse=True)
        return out[:min(max(fetch_k * 2, fetch_k), 3000)]
    async def search_async(
        self,
        query: str,
        top_k: Optional[int] = None,
        min_similarity: Optional[float] = None,
        filters: Optional[Dict[str, Any]] = None,
        use_cache: bool = True,
        progress_callback: Optional[Callable[[str, float], None]] = None,
        offset: int = 0,
        pre_translated_query: Optional[str] = None,
        fast: bool = False,
        skip_keyword: bool = False,
    ) -> Tuple[List[SearchResult], Dict[str, Any]]:
        """Run project-isolated keyword + audio + metadata-text retrieval.

        fast=True 只跑关键词层，跳过文本/音频语义层：用于搜索框的即时筛选。
        """
        if top_k is None:
            top_k = config.TOP_K_RESULTS
        if min_similarity is None:
            min_similarity = config.SIMILARITY_THRESHOLD
        offset = max(0, int(offset))
        # 单次检索返回上限：前端已分批渲染（滚动追加），无需一次拉取整个库；
        # 避免超大 top_k（如"返回全部"）让向量检索/排序开销失控。
        # 候选上限：搜索最终只取 top_k 条，返回上万条 metadata 只会让合并/
        # 排序/序列化变慢（实测文本层一次查询上万个 metadata 是主要开销之一）。
        MAX_FETCH_K = 1500
        fetch_k = min(int(top_k) + offset, MAX_FETCH_K)
        query = str(query or "").strip()
        if not query:
            return [], {"cache_hit": False, "total_found": 0, "returned": 0}

        start_time = time.time()
        query_spec = parse_query(query)
        structured_query = query_spec.is_structured

        # P3：中文长句走 BGE 文本向量（短关键词仍走 FTS，避免无谓开销）
        logging.getLogger("soundmind").info(
            "[Search] bge-branch query=%s chinese=%s len=%s",
            query, contains_chinese(query), len(query))
        if not structured_query and contains_chinese(query) and len(query) >= 5:
            try:
                from core import zh_text_index

                rows = await asyncio.to_thread(zh_text_index.search_rows, query, fetch_k)
                logging.getLogger("soundmind").info("[Search] bge rows=%d", len(rows))
                if len(rows) >= 3:
                    results = []
                    for row in rows:
                        ext = str(row.get("filename") or "").rsplit(".", 1)[-1].lower()
                        results.append(
                            SearchResult(
                                file_path=row["path"],
                                filename=row["filename"],
                                similarity=float(row.get("score") or 0.0),
                                duration=float(row.get("duration") or 0.0),
                                format=ext,
                                metadata={
                                    "file_id": row["file_uuid"],
                                    "file_uuid": row["file_uuid"],
                                    "tags": row.get("tags"),
                                    "ai_description": row.get("ai_description"),
                                    "text_score": float(row.get("score") or 0.0),
                                },
                            )
                        )
                    return results, {
                        "cache_hit": False,
                        "query_expansion": False,
                        "layers": {"exact": 0, "expanded": 0, "semantic": len(results)},
                        "elapsed_ms": round((time.time() - start_time) * 1000, 1),
                        "engine": "bge",
                    }
            except Exception as exc:
                logging.getLogger("soundmind").warning("[Search] BGE 回退: %r", exc)

        # 短关键词（<=4 字）走 FTS 快通道：命中足够就不必再跑音频/文本语义层
        # （原来一次短词查询要 13 秒，主要花在 CLAP 音频塔上）
        if not structured_query and len(query) <= 4:
            try:
                # 取全量候选再判断命中数（fetch_k 可能只有 3，会让快通道永远不触发）
                fts_hits = await asyncio.to_thread(self._fts_keyword_search, query, filters, 200)
                logging.getLogger("soundmind").info("[Search] fts fast hits=%d q=%s", len(fts_hits), query)
                if len(fts_hits) >= 5:
                    return fts_hits[:fetch_k], {
                        "cache_hit": False,
                        "query_expansion": False,
                        "layers": {"exact": 0, "expanded": 0, "semantic": len(fts_hits)},
                        "elapsed_ms": round((time.time() - start_time) * 1000, 1),
                        "engine": "fts",
                    }
            except Exception as exc:
                logging.getLogger("soundmind").warning("[Search] FTS 快通道失败: %r", exc)

        stats = {
            "cache_hit": False,
            "query_expansion": False,
            "layers": {"exact": 0, "expanded": 0, "semantic": 0}
        }

        async def report(stage: str, progress: float) -> None:
            if progress_callback:
                returned = progress_callback(stage, progress)
                if hasattr(returned, "__await__"):
                    await returned

        # Request paths may use only a model that background preload/indexing
        # has already made ready.  Never synchronously initialize CLAP here.
        embedder = peek_embedder()
        audio_fingerprint = (
            getattr(embedder, "fingerprint", None)
            or get_embedder_fingerprint(load=False)
            or self.model_fingerprint
        )
        self.model_fingerprint = audio_fingerprint
        cache_context = {
            "top_k": int(top_k),
            "offset": offset,
            "min_similarity": float(min_similarity),
            "fast": bool(fast),
            "filters": filters or {},
            "project_id": self.project_id,
            "index_revision": self.index_revision,
            "audio_collection_revision": get_collection_revision(
                self.persist_directory, self.collection_name
            ),
            # 注意：这里刻意不带 text 集合的 revision。批量生成描述时文本索引
            # 每写一批就 bump 一次 revision，带上的话查询缓存永远命中不了，
            # 每次搜索都要重跑全链路（实测 8s+）。
            # 代价是最多 60 秒内看不到刚写入的文本向量，由 TTL 兜底。
            "model_fingerprint": audio_fingerprint,
            "text_fingerprint": self._configured_text_fingerprint(),
        }

        await report("checking_cache", 0.1)

        if use_cache:
            cached = await self._query_cache.get(query, **cache_context)
            if cached:
                stats["cache_hit"] = True
                stats["duration"] = time.time() - start_time
                stats["total_found"] = cached.total_count
                stats["returned"] = len(cached.results)
                return cached.results, stats

        await report("preparing_query", 0.2)

        from core.database import get_db_manager

        artifact_counts = await asyncio.to_thread(
            get_db_manager().get_artifact_counts, self.project_id
        )

        # text 层检索（原始中文 query，不依赖翻译结果）→ 与 LLM 翻译并行发起
        text_results: List[SearchResult] = []
        text_task = None
        text_available = bool(
            not fast
            and not self._text_searcher.needs_rebuild
            and int(self._text_searcher.collection.count()) > 0
            and artifact_counts["text_vector"]["ready"] > 0
        )
        if text_available:
            async def _run_text_search():
                if structured_query:
                    return await self._structured_text_search(query_spec, fetch_k, filters)
                try:
                    return await self._text_searcher.search(
                        query=query,
                        top_k=min(max(fetch_k * 2, fetch_k), 3000),
                        # 文本层阈值：豆包中文 embedding 语义偏宽（"猫叫"与"海浪/虎/狮"
                        # 余弦可达 0.3~0.45）。0.45 会把"风声"这类通用词的召回从
                        # 150+ 压到个位数，用户实测不可接受；0.35 在保留主要相关
                        # 结果的同时仍能过滤掉大多数弱匹配。
                        min_similarity=0.35,
                        filters=filters,
                    )
                except Exception as exc:
                    logger.warning("文本元数据索引查询失败，按可用分支降级: %s", exc)
                    return []
            text_task = asyncio.ensure_future(_run_text_search())

        # 中文口语查询 → 英文语义查询（供 CLAP 音频层使用）。
        # 关键词/文件名层仍使用原始中文查询。
        # CLAP 的文本塔以英文为主，中文直接编码几乎无信号（实测"下雨的声音"
        # 召回倒地声/混响声）。这里补上翻译，结果按查询缓存，同词只翻一次。
        semantic_query = query
        if pre_translated_query:
            semantic_query = pre_translated_query
            if semantic_query != query:
                stats["translated_query"] = semantic_query

        await report("keyword_searching", 0.3)
        _t_kw = time.time()
        if skip_keyword:
            # 搜索框语义补充：关键词结果前端已经有了，这里只出语义层；
            # 自己展开查询（不扫 FTS）保证中文/扩展词仍能进语义分支。
            expanded_queries = [query]
            try:
                for _q in self._text_processor.expand_query(query):
                    if _q and _q not in expanded_queries:
                        expanded_queries.append(_q)
            except Exception:
                pass
            _generic = {"声音", "音效", "声", "声响", "声音效果", "sound", "audio"}
            expanded_queries = [
                q for q in expanded_queries
                if q == query or (q.strip() and q.strip().lower() not in _generic)
            ]
            exact_results, expanded_results = [], []
        else:
            expanded_queries, exact_results, expanded_results = await asyncio.to_thread(
                self._keyword_search_from_snapshot, query, filters
            )
        _t_kw_done = time.time()
        logging.getLogger("soundmind").info("[SearchTiming] keyword_stage=%.2fs", _t_kw_done - _t_kw)
        if len(expanded_queries) > 1:
            stats["query_expansion"] = True
            stats["expanded_queries"] = expanded_queries
        stats["layers"]["exact"] = len(exact_results)
        stats["layers"]["expanded"] = len(expanded_results)
        keyword_results = exact_results + expanded_results

        audio_results: List[SearchResult] = []
        _t_audio_done = time.time()
        audio_available = bool(
            not fast
            and embedder is not None
            and not self.needs_rebuild
            and int(self.collection.count()) > 0
            and artifact_counts["audio_vector"]["ready"] > 0
        )
        if audio_available:  # 指纹检查会扫 collection，丢线程里做
            audio_available = await self.is_compatible_with_async(audio_fingerprint)
        if audio_available:
            # CLAP 文本塔以英文为主，中文查询几乎无信号（实测"下雨的声音"
            # 会召回倒地声）。这里补一次中文→英文翻译，按查询缓存。
            if contains_chinese(query) and (
                not pre_translated_query or pre_translated_query == query
            ):
                # 默认走本地词典（零延迟）；LLM 翻译实测 30~110 秒，只在
                # 显式设置 ECHOMIND_QUERY_LLM_TRANSLATE=1 时作为兜底。
                translated = translate_with_lexicon(query)
                if not translated and os.environ.get("ECHOMIND_QUERY_LLM_TRANSLATE") == "1":
                    try:
                        candidate = await asyncio.wait_for(
                            translate_query_to_english(query), timeout=8.0
                        )
                        if candidate and candidate != query:
                            translated = candidate
                    except Exception as exc:
                        logger.debug("查询翻译超时/失败，沿用原查询: %s", exc)
                if translated and translated != query:
                    semantic_query = translated
                    stats["translated_query"] = translated
                    logger.info("中文查询本地转换: %r -> %r", query, translated)

            await report("generating_embedding", 0.5)
            if structured_query:
                # 审计 R04：多词查询逐词编码，AND 取各词最低分、OR 取最高分。
                # 以前把整句编码成一个向量，「舒缓 温柔」会被舒缓单独主导。
                token_groups = []
                for token in query_spec.semantic_queries:
                    variants = [token]
                    if contains_chinese(token):
                        translated_token = translate_with_lexicon(token)
                        if translated_token and translated_token not in variants:
                            variants.append(translated_token)
                    token_groups.append((token, variants))
                group_maps = []
                for token, variants in token_groups:
                    best = {}
                    for semantic_q in variants:
                        try:
                            query_embedding = await asyncio.to_thread(
                                embedder.text_to_embedding, semantic_q
                            )
                            found = await asyncio.to_thread(
                                self._semantic_search,
                                query_embedding,
                                "",
                                fetch_k,
                                0.0,
                                filters,
                            )
                        except Exception as exc:
                            logger.warning("音频语义分词查询 '%s' 失败: %s", semantic_q, exc)
                            continue
                        for result in found:
                            key = result.file_path or result.filename
                            prev = best.get(key)
                            if prev is None or result.similarity > prev[0]:
                                best[key] = (result.similarity, result)
                    if best:
                        group_maps.append((token, best))
                if group_maps:
                    keys = set(group_maps[0][1].keys())
                    for _, best in group_maps[1:]:
                        if query_spec.mode == "and":
                            keys &= set(best.keys())
                        else:
                            keys |= set(best.keys())
                    needed_groups = len(query_spec.semantic_queries)
                    for key in keys:
                        hits = [
                            (token, best[key][0], best[key][1])
                            for token, best in group_maps
                            if key in best
                        ]
                        if query_spec.mode == "and" and len(hits) < needed_groups:
                            continue
                        score = min(h[1] for h in hits) if query_spec.mode == "and" else max(h[1] for h in hits)
                        rep = max(hits, key=lambda h: h[1])[2]
                        audio_results.append(SearchResult(
                            file_path=rep.file_path,
                            filename=rep.filename,
                            similarity=float(score),
                            duration=rep.duration,
                            format=rep.format,
                            metadata={
                                **rep.metadata,
                                "audio_score": float(score),
                                "semantic_score": float(score),
                                "semantic_token_scores": {h[0]: h[1] for h in hits},
                            },
                        ))
            else:
                # 主路：英文翻译查询（若存在）；补充路：中文扩展词。
                # 文件名/关键词匹配始终使用原始中文查询（query）。
                semantic_queries: List[str] = []
                if semantic_query != query:
                    semantic_queries.append(semantic_query)
                for expanded_query in expanded_queries:
                    if expanded_query not in semantic_queries:
                        semantic_queries.append(expanded_query)
                seen_queries: set = set()
                for index, semantic_q in enumerate(semantic_queries):
                    if semantic_q in seen_queries:
                        continue
                    seen_queries.add(semantic_q)
                    try:
                        query_embedding = await asyncio.to_thread(
                            embedder.text_to_embedding, semantic_q
                        )
                        await report(
                            f"semantic_searching_{index + 1}",
                            0.5 + (index * 0.2 / max(1, len(semantic_queries))),
                        )
                        found = await asyncio.to_thread(
                            self._semantic_search,
                            query_embedding,
                            query,
                            fetch_k,
                            0.0,
                            filters,
                        )
                        for result in found:
                            result.metadata["matched_query"] = semantic_q
                            result.metadata["audio_score"] = result.metadata.get(
                                "semantic_score", result.similarity
                            )
                        audio_results.extend(found)
                    except Exception as exc:
                        logger.warning("音频语义查询 '%s' 失败: %s", semantic_q, exc)
            audio_results = await asyncio.to_thread(
                self._ready_vector_results, audio_results, "audio_vector"
            )
            stats["layers"]["semantic"] = len(audio_results)
        _t_audio_done = time.time()
        logging.getLogger("soundmind").info("[SearchTiming] audio_stage=%.2fs", _t_audio_done - _t_kw_done)

        await report("text_metadata_searching", 0.75)
        _t_before_text = time.time()
        if text_task is not None:
            text_results = await text_task
        logging.getLogger("soundmind").info(
            "[SearchTiming] keyword=%.2fs audio=%.2fs text_wait=%.2fs",
            _t_kw_done - start_time,
            _t_audio_done - _t_kw_done,
            time.time() - _t_before_text,
        )
        if text_results:
            text_results = await asyncio.to_thread(
                self._ready_vector_results, text_results, "text_vector"
            )
        stats["layers"]["text"] = len(text_results)

        await report("ranking_results", 0.85)
        merged_results, weights = self._weighted_merge_results(
            keyword_results,
            audio_results,
            text_results,
            top_k=fetch_k,
            min_similarity=min_similarity,
            audio_available=audio_available,
            text_available=text_available,
        )
        # 按文件路径去重：关键词层与语义层会命中同一文件，合并后会出现
        # 同名结果连排（实测"玻璃破碎-碰撞声.mp3"重复 3 次）。
        _seen_paths = set()
        _deduped = []
        for _item in merged_results:
            _key = str(getattr(_item, "file_path", "") or "").lower()
            if _key and _key in _seen_paths:
                continue
            if _key:
                _seen_paths.add(_key)
            _deduped.append(_item)
        merged_results = _deduped
        if structured_query:
            # 审计 R04：部分命中的结果排在所有「全部命中」之后（稳定排序）。
            merged_results.sort(
                key=lambda item: 1 if item.metadata.get("match_mode") == "partial" else 0
            )

        final_results = merged_results[offset : offset + int(top_k)]

        await report("caching", 0.95)
        if use_cache:
            await self._query_cache.set(
                query,
                final_results,
                len(merged_results),
                **cache_context,
            )

        await report("complete", 1.0)

        stats["duration"] = time.time() - start_time
        stats["total_found"] = len(merged_results)
        stats["returned"] = len(final_results)
        stats["embedder_available"] = audio_available
        stats["text_index_available"] = text_available
        stats["weights"] = weights
        if structured_query:
            stats["query_mode"] = query_spec.mode
            stats["query_terms"] = list(query_spec.terms)
            stats["query_phrases"] = list(query_spec.phrases)
        logger.info(
            "search layers: q=%r exact=%s expanded=%s audio=%s text=%s "
            "audio_avail=%s text_avail=%s merged=%s final=%s",
            query, stats["layers"]["exact"], stats["layers"]["expanded"],
            stats["layers"]["semantic"], stats["layers"].get("text", 0),
            audio_available, text_available, len(merged_results), len(final_results),
        )

        return final_results, stats
    def _vector_search(
        self,
        query_embedding: np.ndarray,
        top_k: int,
        min_similarity: float,
        filters: Optional[Dict[str, Any]] = None
    ) -> List[SearchResult]:
        """执行向量搜索"""
        where_clause = build_chroma_where(filters)

        collection_count = int(self.collection.count())
        if collection_count <= 0 or self.needs_rebuild:
            return []

        results = self.collection.query(
            query_embeddings=[query_embedding.tolist()],
            n_results=min(top_k, collection_count),
            where=where_clause
        )

        search_results = []
        if results and results.get("ids") and len(results["ids"]) > 0:
            ids = results["ids"][0]
            distances = results["distances"][0]
            metadatas = results["metadatas"][0]

            for i, file_id in enumerate(ids):
                distance = distances[i]
                similarity = cosine_similarity_from_distance(distance)

                if similarity < min_similarity:
                    continue

                metadata = dict(metadatas[i] or {})
                metadata["file_id"] = str(file_id)

                search_results.append(SearchResult(
                    file_path=metadata.get("file_path", ""),
                    filename=metadata.get("filename", ""),
                    similarity=similarity,
                    duration=metadata.get("duration", 0.0),
                    format=metadata.get("format", "") or "",
                    metadata=metadata
                ))

        return search_results
    def get_cache_stats(self) -> Dict[str, Any]:
        """获取缓存统计"""
        return self._query_cache.get_stats()
    async def clear_cache(self):
        """清空缓存"""
        await self._query_cache.clear()
    def get_collection_stats(self) -> Dict[str, Any]:
        """获取 Collection 统计信息"""
        try:
            count = self.collection.count()
            return {
                "total_count": count,
                "collection_name": self.collection_name,
                "persist_directory": self.persist_directory
            }
        except Exception as e:
            logger.error(f"获取统计信息失败: {e}")
            return {"total_count": 0}

# 拆分时这三个模块级全局被漏掉了（它们夹在类和方法之间，不是独立的定义节点）。
# 少一个 _optimized_sync_lock，搜索接口就直接 500：name '_optimized_sync_lock' is not defined。
# 11-05 巡检时抓到的，补回来。
_optimized_searchers: Dict[str, OptimizedAudioSearcher] = {}
_searcher_locks: Dict[str, asyncio.Lock] = {}
_optimized_sync_lock = threading.RLock()


def _optimized_key(
    persist_directory: Optional[str],
    collection_name: str,
    text_collection_name: str,
    project_id: Optional[str],
) -> str:
    resolved_project = str(project_id or config.CURRENT_PROJECT_ID)
    resolved_path = persist_directory or str(safe_project_chroma_path(resolved_project))
    return json.dumps(
        {
            "project": resolved_project,
            "path": os.path.normcase(str(Path(resolved_path).resolve(strict=False))),
            "collection": collection_name,
            "text_collection": text_collection_name,
        },
        sort_keys=True,
    )

async def get_optimized_searcher(
    persist_directory: Optional[str] = None,
    collection_name: str = "audio_embeddings",
    project_id: Optional[str] = None,
    index_revision: int = 0,
    model_fingerprint: Optional[str] = None,
    text_collection_name: str = "text_metadata_embeddings",
    engine_fingerprint_hint: Optional[str] = None,
    text_engine_fingerprint_hint: Optional[str] = None,
) -> OptimizedAudioSearcher:
    """获取优化的搜索器单例（线程安全）"""
    key = _optimized_key(
        persist_directory, collection_name, text_collection_name, project_id
    )
    lock = _searcher_locks.setdefault(key, asyncio.Lock())
    async with lock:
        searcher = _optimized_searchers.get(key)
        if (
            searcher is None
            or searcher.index_revision != int(index_revision)
            or (
                model_fingerprint is not None
                and searcher.model_fingerprint != model_fingerprint
            )
        ):
            searcher = OptimizedAudioSearcher(
                persist_directory=persist_directory,
                collection_name=collection_name,
                text_collection_name=text_collection_name,
                project_id=project_id,
                index_revision=index_revision,
                model_fingerprint=model_fingerprint,
                engine_fingerprint_hint=engine_fingerprint_hint,
                text_engine_fingerprint_hint=text_engine_fingerprint_hint,
            )
            with _optimized_sync_lock:
                _optimized_searchers[key] = searcher
        return searcher

def get_optimized_searcher_sync(
    persist_directory: Optional[str] = None,
    collection_name: str = "audio_embeddings",
    project_id: Optional[str] = None,
    index_revision: int = 0,
    model_fingerprint: Optional[str] = None,
    text_collection_name: str = "text_metadata_embeddings",
    engine_fingerprint_hint: Optional[str] = None,
    text_engine_fingerprint_hint: Optional[str] = None,
) -> OptimizedAudioSearcher:
    """获取优化的搜索器单例（同步版本，用于非异步上下文）"""
    key = _optimized_key(
        persist_directory, collection_name, text_collection_name, project_id
    )
    with _optimized_sync_lock:
        searcher = _optimized_searchers.get(key)
        if (
            searcher is None
            or searcher.index_revision != int(index_revision)
            or (
                model_fingerprint is not None
                and searcher.model_fingerprint != model_fingerprint
            )
        ):
            searcher = OptimizedAudioSearcher(
                persist_directory=persist_directory,
                collection_name=collection_name,
                text_collection_name=text_collection_name,
                project_id=project_id,
                index_revision=index_revision,
                model_fingerprint=model_fingerprint,
                engine_fingerprint_hint=engine_fingerprint_hint,
                text_engine_fingerprint_hint=text_engine_fingerprint_hint,
            )
            _optimized_searchers[key] = searcher
        return searcher

def reset_optimized_searcher(project_id: Optional[str] = None) -> None:
    """重置优化的搜索器单例"""
    with _optimized_sync_lock:
        if project_id is None:
            _optimized_searchers.clear()
            _searcher_locks.clear()
            return
        for key, searcher in list(_optimized_searchers.items()):
            if searcher.project_id == project_id:
                del _optimized_searchers[key]
                _searcher_locks.pop(key, None)
