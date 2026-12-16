# -*- coding: utf-8 -*-
"""多关键词搜索语法解析（审计 20261216-01 R04）。

约定：
  - 空格 / 下划线 / 连字符分隔的词 = AND（全部都要命中）
  - `|` 或 ` OR ` 分隔的词 = OR（命中任意一个即可）
  - 英文双引号 / 中文引号包起来的内容 = 短语（按整段子串匹配，且必选）

这个模块只做纯字符串解析与匹配，不碰数据库/向量，方便单测。
"""

import re
from dataclasses import dataclass
from typing import List, Tuple

_QUOTED = re.compile(r'"([^"]+)"|“([^”]+)”|「([^」]+)」')
_OR_SPLIT = re.compile(r'\s*(?:\||\s+OR\s+)\s*', re.IGNORECASE)
_TOKEN_SPLIT = re.compile(r'[_\-\s]+')


@dataclass(frozen=True)
class QuerySpec:
    raw: str
    phrases: Tuple[str, ...] = ()
    terms: Tuple[str, ...] = ()
    mode: str = "and"  # "and" | "or"

    @property
    def is_structured(self) -> bool:
        """是否启用多词语法（单关键词继续走原来的 BGE/FTS 通道）。"""
        return (
            bool(self.phrases)
            or self.mode == "or"
            or len(self.terms) > 1
        )

    @property
    def required_terms(self) -> Tuple[str, ...]:
        """参与匹配的完整词表（短语 + 词）。"""
        return self.phrases + self.terms

    @property
    def semantic_queries(self) -> Tuple[str, ...]:
        """语义层逐词向量化用的查询列表。"""
        return tuple(dict.fromkeys(self.phrases + self.terms))


def parse_query(raw: str) -> QuerySpec:
    text = str(raw or "").strip()
    if not text:
        return QuerySpec(raw=text)

    phrases: List[str] = []

    def _take_phrase(match: "re.Match[str]") -> str:
        value = next((g for g in match.groups() if g), "")
        value = value.strip().lower()
        if value:
            phrases.append(value)
        return " "

    rest = _QUOTED.sub(_take_phrase, text)
    parts = [p.strip() for p in _OR_SPLIT.split(rest) if p and p.strip()]
    mode = "or" if len(parts) > 1 else "and"

    terms: List[str] = []
    if mode == "or":
        for part in parts:
            for token in _TOKEN_SPLIT.split(part.lower()):
                token = token.strip()
                if token and token not in terms:
                    terms.append(token)
    else:
        for token in _TOKEN_SPLIT.split(rest.lower()):
            token = token.strip()
            if token and token not in terms:
                terms.append(token)

    return QuerySpec(
        raw=text,
        phrases=tuple(dict.fromkeys(phrases)),
        terms=tuple(terms),
        mode=mode,
    )


def match_query(spec: QuerySpec, haystack: str) -> Tuple[bool, Tuple[str, ...], Tuple[str, ...]]:
    """返回 (是否满足语法, 已命中的词, 未命中的词)。

    短语与普通词都在小写 haystack 里做子串判断：
      - AND：短语全部命中且所有词全部命中
      - OR：短语全部命中，且至少命中一个词
    """
    hay = (haystack or "").lower()
    matched: List[str] = []
    missing: List[str] = []

    for phrase in spec.phrases:
        (matched if phrase in hay else missing).append(phrase)

    if spec.mode == "or":
        term_hits = [t for t in spec.terms if t in hay]
        term_misses = [t for t in spec.terms if t not in hay]
        matched.extend(term_hits)
        # OR 下未命中的词不算“缺失”，只有短语缺失才算不通过
        if spec.terms:
            phrases_ok = not any(p in missing for p in spec.phrases)
            ok = phrases_ok and bool(term_hits)
            if not ok:
                missing.extend(term_misses)
                return False, tuple(matched), tuple(missing)
            return True, tuple(matched), tuple(missing)
        return (not missing), tuple(matched), tuple(missing)

    for term in spec.terms:
        (matched if term in hay else missing).append(term)
    return (not missing), tuple(matched), tuple(missing)
