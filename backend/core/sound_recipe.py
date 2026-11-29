# -*- coding: utf-8 -*-
"""声音配方：用分层采样 + 参数映射「演奏」出一个音效。

与 AI 文本生成的区别：这里是本地、毫秒级、可实时调节的。
每个配方 = 若干层样本 + 两个轴（远近 / 轻重），
轴的值映射到低通、增益、音高与各层的触发概率。
"""

import io
import logging
import os
import random
import wave
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Sequence, Tuple

import numpy as np

logger = logging.getLogger(__name__)

TARGET_SR = 48000

# 配方级高通：床层默认 30 Hz（只去次声），个别素材本身低频很浑的切深一点
_STEM_HPASS: Dict[str, float] = {
    "amb_rain": 90.0,
    "amb_windowrain": 90.0,
    "amb_night": 70.0,
    "amb_stream": 60.0,
}

# 配方级低频搁架：只有「素材本身偏薄」的配方才补，否则雨天/虫鸣这类会补出一片嗡嗡
_STEM_SHELF: Dict[str, List[Tuple[float, float]]] = {
    "amb_wind": [(250.0, 5.0), (150.0, 7.0)],
    "amb_fire": [(200.0, 3.0)],
}



@dataclass
class Layer:
    id: str
    pool: List[str]
    gain_db: float = 0.0
    prob: float = 1.0
    offset_ms: Tuple[int, int] = (0, 0)
    pitch_span: float = 0.0
    trim_seconds: float = 1.2
    label: str = ""
    strength_gain: float = 0.0      # x=1（最强）时额外增益
    prob_min: float = -1.0          # y=0（纯净）时的触发概率
    prob_max: float = -1.0          # y=1（丰富）时的触发概率
    audio: List[np.ndarray] = field(default_factory=list)

    def ensure_audio(self, max_seconds: float = 1.2) -> None:
        """首次触发时解码并缓存，之后每次触发都是纯内存操作。"""
        if self.audio:
            return
        for path in self.pool:
            samples = _decode(path)
            if samples is None or samples.size == 0:
                continue
            self.audio.append(_onset_trim(samples, max_seconds))
            if len(self.audio) >= 12:
                break


@dataclass
class Recipe:
    id: str
    name: str
    category: str
    layers: List[Layer] = field(default_factory=list)
    mode: str = "step"   # step: X=远近 Y=轻重；env: X=强弱 Y=细节
    synth: str = ""      # wind / rain / sea / fire：程序化合成，不用库内素材

    def to_dict(self) -> Dict[str, Any]:
        return {
            "id": self.id,
            "name": self.name,
            "category": self.category,
            "mode": self.mode,
            "layers": [
                {
                    "id": l.id,
                    "label": l.label or l.id,
                    "pool": len(l.pool),
                    "prob": l.prob,
                    "gain_db": l.gain_db,
                    "strength_gain": l.strength_gain,
                    "samples": [p for p in l.pool[:20]],
                }
                for l in self.layers
            ],
        }


def _db_to_gain(db: float) -> float:
    return 10 ** (float(db) / 20.0)


def _decode(path: str) -> Optional[np.ndarray]:
    """解码为 48k 单声道 float32；失败返回 None。"""
    try:
        from core.audio_service import get_audio_service

        decoded = get_audio_service().decode(path, mono=True)
        samples = np.asarray(decoded.samples, dtype=np.float32)
        if samples.ndim > 1:
            samples = samples.mean(axis=1)
        sr = int(decoded.sample_rate or TARGET_SR)
        if sr != TARGET_SR and len(samples):
            n = int(len(samples) * TARGET_SR / sr)
            idx = np.linspace(0, len(samples) - 1, max(n, 1))
            samples = np.interp(idx, np.arange(len(samples)), samples).astype(np.float32)
        peak = float(np.max(np.abs(samples))) if samples.size else 0.0
        if peak > 1.0:
            samples = samples / peak
        return samples
    except Exception as exc:
        logger.debug("解码样本失败 %s: %s", path, exc)
        return None


def _pitch_shift(samples: np.ndarray, semitones: float) -> np.ndarray:
    """用线性重采样做粗糙移调（够用且快）。"""
    if abs(semitones) < 0.05 or samples.size == 0:
        return samples
    ratio = 2 ** (float(semitones) / 12.0)
    new_len = max(1, int(len(samples) / ratio))
    idx = np.linspace(0, len(samples) - 1, new_len)
    return np.interp(idx, np.arange(len(samples)), samples).astype(np.float32)


def _lowpass(samples: np.ndarray, cutoff_hz: float) -> np.ndarray:
    """一阶低通（频域实现，避免 Python 逐样本循环拖慢触发）。"""
    if samples.size < 16 or cutoff_hz >= TARGET_SR / 2.2:
        return samples
    spectrum = np.fft.rfft(samples)
    freqs = np.fft.rfftfreq(len(samples), 1.0 / TARGET_SR)
    spectrum = spectrum / np.sqrt(1.0 + (freqs / max(cutoff_hz, 60.0)) ** 2)
    return np.fft.irfft(spectrum, len(samples)).astype(np.float32)


def _low_shelf(samples: np.ndarray, cutoff_hz: float = 250.0, gain_db: float = 6.0) -> np.ndarray:
    """低频搁架：把 cutoff 以下整体抬一点。

    和参考软件同一条「风与气流」逐段比频段能量，我们 60~250 Hz 少了 8~10 dB ——
    听感上就是「薄、亮、像沙沙」，而对方是「厚、有风压」。这里补一个 250 Hz 的搁架。
    """
    if samples.size < 16 or abs(gain_db) < 0.1:
        return samples
    g = 10 ** (float(gain_db) / 20.0)
    spectrum = np.fft.rfft(samples)
    freqs = np.fft.rfftfreq(len(samples), 1.0 / TARGET_SR)
    shape = 1.0 / (1.0 + (freqs / max(cutoff_hz, 20.0)) ** 2)   # 低频 1 → 高频 0
    spectrum = spectrum * (1.0 + (g - 1.0) * shape)
    return np.fft.irfft(spectrum, len(samples)).astype(np.float32)


def _highpass(samples: np.ndarray, cutoff_hz: float) -> np.ndarray:
    """一阶高通（频域实现）：削掉直流与低频轰鸣。

    「风与气流」那几条长录音本身低频很足（文件名就叫「深沉低频风声震动」「低频轰鸣」），
    四层叠起来再循环播放，低频会互相拍频，听起来就是一片嗡嗡声。
    循环音轨里这层低频也最容易在循环点形成周期性起伏，所以统一在成床之前切掉。
    """
    if samples.size < 16:
        return samples
    cutoff = max(10.0, float(cutoff_hz))
    if cutoff >= TARGET_SR / 2.2:
        return samples
    spectrum = np.fft.rfft(samples)
    freqs = np.fft.rfftfreq(len(samples), 1.0 / TARGET_SR)
    # 一阶高通响应：|H| = f / sqrt(f^2 + fc^2)
    spectrum = spectrum * (freqs / np.sqrt(freqs ** 2 + cutoff ** 2 + 1e-9))
    out = np.fft.irfft(spectrum, len(samples)).astype(np.float32)
    out = out - float(np.mean(out))
    return out


def _onset_trim(samples: np.ndarray, max_seconds: float = 0.45) -> np.ndarray:
    """只保留第一个起音后的短片段：保证一次触发 = 一步，而不是一串脚步。"""
    if samples.size == 0:
        return samples
    peak = float(np.max(np.abs(samples)))
    if peak <= 0:
        return samples
    threshold = peak * 0.15
    voiced = np.where(np.abs(samples) > threshold)[0]
    start = int(voiced[0]) if voiced.size else 0
    # 起音前留 10ms，避免削掉瞬态头
    start = max(0, start - int(0.01 * TARGET_SR))
    end = min(len(samples), start + int(max_seconds * TARGET_SR))
    return _trim(samples[start:end], max_seconds)


def _trim(samples: np.ndarray, max_seconds: float = 4.0) -> np.ndarray:
    """单个样本截断 + 淡入淡出，避免长素材把一次触发拉成几十秒。"""
    limit = int(max_seconds * TARGET_SR)
    if len(samples) > limit:
        samples = samples[:limit]
    fade = min(int(0.008 * TARGET_SR), len(samples) // 4)
    if fade > 1:
        ramp = np.linspace(0.0, 1.0, fade, dtype=np.float32)
        samples[:fade] *= ramp
        samples[-fade:] *= ramp[::-1]
    return samples


_SAMPLE_CACHE: Dict[str, np.ndarray] = {}


def _load_single(path: str, trim_seconds: float = 0.9) -> Optional[np.ndarray]:
    cached = _SAMPLE_CACHE.get(path)
    if cached is not None:
        return cached
    samples = _decode(path)
    if samples is None or samples.size == 0:
        return None
    samples = _onset_trim(samples, trim_seconds)
    _SAMPLE_CACHE[path] = samples
    return samples


def list_recipe_samples(recipe: Recipe, limit: int = 30) -> List[Dict[str, Any]]:
    """列出配方主层的候选样本（供「选择素材」用）。"""
    import os as _os

    out: List[Dict[str, Any]] = []
    seen = set()
    for layer in recipe.layers:
        for path in layer.pool:
            if path in seen:
                continue
            seen.add(path)
            try:
                size = _os.path.getsize(path)
            except OSError:
                size = 0
            out.append(
                {
                    "path": path,
                    "filename": _os.path.basename(path),
                    "size": size,
                    "layer": layer.id,
                }
            )
            if len(out) >= limit:
                return out
    return out


def render_hit(
    recipe: Recipe,
    x: float,
    y: float,
    seed: Optional[int] = None,
    sample: Optional[str] = None,
    variation: float = 1.0,
    enabled: Optional[Sequence[str]] = None,
    layer_samples: Optional[Dict[str, str]] = None,
) -> np.ndarray:
    """x=远近(0 近,1 远)  y=轻重(0 轻,1 重)。返回混好的单声道 float32。"""
    rng = random.Random(seed)
    x = min(max(float(x), 0.0), 1.0)
    y = min(max(float(y), 0.0), 1.0)

    # 每种引擎的素材该多长：脚步/单击是短促一击，衣物摩擦要 2 秒，车辆驶过要整条 8 秒
    trim_seconds = {"vehicle": 8.0, "cloth": 2.4, "steps": 1.2, "oneshot": 2.0}.get(recipe.mode, 0.9)
    cutoff = 18000 * (2500 / 18000) ** x        # 远处更闷
    gain_db = -9.0 * x                           # 远处更轻
    pitch_semi = 3.0 - 7.0 * y                   # 重步更低沉

    pieces: List[Tuple[int, np.ndarray]] = []
    variation = min(max(float(variation), 0.0), 1.0)

    # 指定了单个素材：只播这一条，不叠任何层（最干净）
    if sample:
        single = _load_single(sample, trim_seconds)
        if single is not None:
            jitter_pitch = rng.uniform(-0.25, 0.25) * variation
            jitter_gain = rng.uniform(-1.5, 1.5) * variation
            single = _pitch_shift(single, pitch_semi + jitter_pitch)
            single = single * _db_to_gain(gain_db + jitter_gain)
            rms = float(np.sqrt(np.mean(np.square(single)))) if single.size else 0.0
            if rms > 1e-5:
                single = single * (0.12 / rms)
            single = _trim_compat(single)
            pieces.append((0, single))
            buffer = _finalize(pieces, cutoff)
            return buffer

    enabled_set = set(enabled) if enabled else None
    for layer in recipe.layers:
        if enabled_set is not None and layer.id not in enabled_set:
            continue
        # env 模式：y 控制细节层概率，x 控制强度层增益
        if recipe.mode == "env" and layer.prob_max >= 0:
            layer_prob = layer.prob_min + (layer.prob_max - layer.prob_min) * y
        else:
            layer_prob = layer.prob
        if rng.random() > layer_prob:
            continue
        if not layer.pool:
            continue
        # 单层指定素材：优先用用户选的那条
        override_path = (layer_samples or {}).get(layer.id)
        if override_path:
            single = _load_single(override_path, layer.trim_seconds)
            if single is not None:
                extra_gain = layer.strength_gain * x if recipe.mode == "env" else 0.0
                pieces.append((0, single * _db_to_gain(layer.gain_db + gain_db + extra_gain)))
                continue

        if not layer.audio:
            layer.ensure_audio(max(layer.trim_seconds or 0.0, trim_seconds))
            # 干净优先：只保留最短的一批样本（长样本往往是一串脚步/带环境）
            if layer.audio:
                layer.audio.sort(key=lambda arr: len(arr))
                layer.audio = layer.audio[: max(3, len(layer.audio) // 2)]
        if not layer.audio:
            continue
        samples = rng.choice(layer.audio)
        # 响度归一：避免某条样本特别轻/特别响把整体搞脏
        rms = float(np.sqrt(np.mean(np.square(samples)))) if samples.size else 0.0
        if rms > 1e-5:
            samples = samples * (0.12 / rms)
        samples = _pitch_shift(samples, pitch_semi + rng.uniform(-layer.pitch_span, layer.pitch_span))
        offset_ms = rng.randint(*layer.offset_ms)
        extra_gain = layer.strength_gain * x if recipe.mode == "env" else 0.0
        pieces.append(
            (int(offset_ms * TARGET_SR / 1000), samples * _db_to_gain(layer.gain_db + gain_db + extra_gain))
        )

    if not pieces:
        return np.zeros(int(0.2 * TARGET_SR), dtype=np.float32)

    total = max(offset + len(samples) for offset, samples in pieces)
    buffer = np.zeros(total, dtype=np.float32)
    for offset, samples in pieces:
        buffer[offset:offset + len(samples)] += samples
    buffer = _lowpass(buffer, cutoff)
    # 高通掉 90Hz 以下的低频轰鸣（房间噪声常在这里）
    if buffer.size > 32:
        spec = np.fft.rfft(buffer)
        freqs = np.fft.rfftfreq(len(buffer), 1.0 / TARGET_SR)
        spec = spec * np.clip(freqs / 90.0, 0.0, 1.0)
        buffer = np.fft.irfft(spec, len(buffer)).astype(np.float32)

    # 触发结果长度：脚步/单击 1 秒内，布料 2.4 秒，车辆整条（最多 9 秒）
    limit = int({"vehicle": 9.0, "cloth": 2.4, "steps": 1.0, "oneshot": 2.4}.get(recipe.mode, 1.0) * TARGET_SR)
    if len(buffer) > limit:
        buffer = buffer[:limit]
    # 车辆驶过：给整条加一个「远 → 近 → 远」的包络，否则就是一段生硬的车声
    if recipe.mode == "vehicle" and buffer.size > TARGET_SR // 2:
        n = buffer.size
        t = np.linspace(0.0, 1.0, n, dtype=np.float32)
        peak_at = 0.35 + 0.25 * x            # x 越远，最近点越靠后
        sigma = 0.22 + 0.10 * (1.0 - x)
        arc = np.exp(-0.5 * ((t - peak_at) / sigma) ** 2)
        buffer = buffer * (0.15 + 0.85 * arc)

    tail = min(int(0.07 * TARGET_SR), len(buffer) // 3)
    if tail > 1:
        buffer[-tail:] *= np.linspace(1.0, 0.0, tail, dtype=np.float32)
    peak = float(np.max(np.abs(buffer))) if buffer.size else 0.0
    if peak > 0.98:
        buffer = buffer * (0.98 / peak)
    return buffer


def _trim_compat(samples: np.ndarray) -> np.ndarray:
    tail = min(int(0.07 * TARGET_SR), len(samples) // 3)
    if tail > 1:
        samples = samples.copy()
        samples[-tail:] *= np.linspace(1.0, 0.0, tail, dtype=np.float32)
    return samples


def _finalize(pieces: List[Tuple[int, np.ndarray]], cutoff: float) -> np.ndarray:
    total = max(offset + len(samples) for offset, samples in pieces)
    buffer = np.zeros(total, dtype=np.float32)
    for offset, samples in pieces:
        buffer[offset:offset + len(samples)] += samples
    buffer = _lowpass(buffer, cutoff)
    if buffer.size > 32:
        spec = np.fft.rfft(buffer)
        freqs = np.fft.rfftfreq(len(buffer), 1.0 / TARGET_SR)
        buffer = np.fft.irfft(spec * np.clip(freqs / 90.0, 0.0, 1.0), len(buffer)).astype(np.float32)
    limit = int(1.0 * TARGET_SR)
    if len(buffer) > limit:
        buffer = buffer[:limit]
    buffer = _trim_compat(buffer)
    peak = float(np.max(np.abs(buffer))) if buffer.size else 0.0
    if peak > 0.98:
        buffer = buffer * (0.98 / peak)
    return buffer


def render_session(recipe: Recipe, events: Sequence[Dict[str, Any]], max_seconds: float = 60.0) -> np.ndarray:
    """按事件时间戳把多次 hit 拼接成一段音频（用于「完成录制」）。"""
    limit = int(max_seconds * TARGET_SR)
    buffer = np.zeros(limit, dtype=np.float32)
    for event in events:
        t = float(event.get("t", 0) or 0)
        if t < 0 or t >= max_seconds:
            continue
        hit = render_hit(
            recipe,
            event.get("x", 0.3),
            event.get("y", 0.5),
            None,
            event.get("sample"),
            float(event.get("variation", 1.0) or 0),
        )
        start = int(t * TARGET_SR)
        end = min(limit, start + len(hit))
        if end > start:
            buffer[start:end] += hit[: end - start]
    peak = float(np.max(np.abs(buffer))) if buffer.size else 0.0
    if peak > 0.98:
        buffer = buffer * (0.98 / peak)
    return buffer


def render_ambience(
    recipe: Recipe,
    x: float,
    y: float,
    seconds: float = 6.0,
    variation: float = 1.0,
    enabled: Optional[Sequence[str]] = None,
    layer_samples: Optional[Dict[str, str]] = None,
) -> np.ndarray:
    """渲染一段可无缝循环的环境床。

    优先级：配方有真实素材层就走素材床（跟 /stems 一致），
    只有在完全没有素材层时才退回 noise_ambience 的程序化合成。
    以前是「有 synth 就直接合成」，导致导出的「创造音效」是噪声而不是录音 ——
    实测我们导出的频谱重心 2823 Hz，大羽同一条只有 667 Hz。
    """
    if recipe.synth and not recipe.layers:
        from core.noise_ambience import synth_ambience

        return synth_ambience(recipe.synth, x, y, seconds)

    rng = random.Random()
    x = min(max(float(x), 0.0), 1.0)
    y = min(max(float(y), 0.0), 1.0)
    total = int(seconds * TARGET_SR)
    fade = int(0.35 * TARGET_SR)
    buffer = np.zeros(total + fade, dtype=np.float32)
    enabled_set = set(enabled) if enabled else None

    for layer in recipe.layers:
        if enabled_set is not None and layer.id not in enabled_set:
            continue
        layer_prob = (
            layer.prob_min + (layer.prob_max - layer.prob_min) * y
            if layer.prob_max >= 0 else layer.prob
        )
        if rng.random() > max(layer_prob, 0.02):
            continue
        override = (layer_samples or {}).get(layer.id)
        if override:
            source = _load_single(override, 2.4)
        else:
            # 床层要完整长素材（12 秒上限），细节层继续用 1~2 秒的触发片段
            if layer.id in ("base", "bed", "open", "step"):
                _long = [_decode_for_stems(p) for p in (layer.pool or [])[:4]]
                _long = [a for a in _long if a is not None and a.size > TARGET_SR]
                if _long:
                    source = rng.choice(_long)
                else:
                    continue
            else:
                if not layer.audio:
                    layer.ensure_audio(layer.trim_seconds)
                if not layer.audio:
                    continue
                source = rng.choice(layer.audio)
        if source is None or source.size == 0:
            continue

        gain = _db_to_gain(layer.gain_db - 6.0 * x)
        if layer.strength_gain:
            gain *= _db_to_gain(layer.strength_gain * x)

        is_bed = layer.id in ("base", "bed", "open", "step")
        if is_bed:
            # 底声：循环铺满整段，首尾交叉淡化保证无缝
            pos = 0
            while pos < total + fade:
                chunk = source * gain
                end = min(len(buffer), pos + len(chunk))
                buffer[pos:end] += chunk[: end - pos]
                pos += len(chunk) - int(0.05 * TARGET_SR)
        else:
            # 细节层：随机点缀若干次
            count = max(1, int(seconds * (0.6 + layer_prob * 2.5)))
            for _ in range(count):
                start = rng.randint(0, max(1, total - len(source)))
                end = min(len(buffer), start + len(source))
                buffer[start:end] += source[: end - start] * gain

    # 首尾交叉淡化 → 可无缝 loop
    head = buffer[:fade].copy()
    tail = buffer[total:total + fade]
    ramp = np.linspace(0.0, 1.0, fade, dtype=np.float32)
    buffer[total:total + fade] = tail * (1.0 - ramp) + head * ramp
    out = buffer[:total]

    # 慢速阵风：整段床叠一个 0.12~0.45 Hz 的起伏，循环点数整周期以保持无缝
    if out.size:
        rate = 0.12 + 0.33 * random.random()
        depth = 0.35 + 0.35 * random.random()
        phase = random.random() * 2 * np.pi
        t = np.arange(out.size, dtype=np.float32) / TARGET_SR
        cycles = max(1.0, round(rate * out.size / TARGET_SR))
        out = out * (1.0 - depth + depth * (0.5 + 0.5 * np.sin(2 * np.pi * cycles * t / (out.size / TARGET_SR) + phase))).astype(np.float32)

    peak = float(np.max(np.abs(out))) if out.size else 0.0
    if peak > 0.95:
        out = out * (0.95 / peak)
    return out


def _xy_at(points: Sequence[Dict[str, float]], t: float) -> tuple:
    """按时间在轨迹上线性插值出 (x, y)。"""
    if not points:
        return 0.5, 0.5
    if t <= points[0]["t"]:
        return float(points[0]["x"]), float(points[0]["y"])
    if t >= points[-1]["t"]:
        return float(points[-1]["x"]), float(points[-1]["y"])
    for index in range(len(points) - 1):
        a, b = points[index], points[index + 1]
        if a["t"] <= t <= b["t"]:
            span = max(1e-6, b["t"] - a["t"])
            k = (t - a["t"]) / span
            return (float(a["x"]) + (float(b["x"]) - float(a["x"])) * k,
                    float(a["y"]) + (float(b["y"]) - float(a["y"])) * k)
    return float(points[-1]["x"]), float(points[-1]["y"])


def render_ambience_performance(
    recipe: Recipe,
    events: Sequence[Dict[str, Any]],
    max_seconds: float = 60.0,
    enabled: Optional[Sequence[str]] = None,
    layer_samples: Optional[Dict[str, str]] = None,
) -> np.ndarray:
    """把演奏过程渲染成一段录音。

    两条完全不同的路径：
    - **环境音（env）**：铺满整段连续床，按轨迹插值 XY。以前这里是「只按事件时间点
      渲染若干 0.8~8 秒片段、其余留空」，用户按一下就开始录制、中途不拖的时候，
      整段几乎没有声音（实测保存下来的文件只有 5.3% 非零、前 3 秒全静音）。
    - **拟音（step）**：本来就是离散触发，按事件拼片是对的，保持原逻辑。
    """
    total = int(max_seconds * TARGET_SR)
    buffer = np.zeros(total, dtype=np.float32)
    if total <= 0:
        return buffer

    points = sorted(
        (
            {
                "t": max(0.0, float(e.get("t", 0) or 0)),
                "x": float(e.get("x", 0.5) or 0.5),
                "y": float(e.get("y", 0.5) or 0.5),
            }
            for e in events
        ),
        key=lambda item: item["t"],
    )

    if recipe.mode == "env" or recipe.layers and not points:
        # 环境音：连续铺满，XY 按轨迹插值（没有轨迹就用中心）
        seg_seconds = 4.0
        hop = seg_seconds - 0.4
        fade = int(0.2 * TARGET_SR)
        buf = np.zeros(total, dtype=np.float32)
        wsum = np.zeros(total, dtype=np.float32)
        pos = 0.0
        guard = 0
        while pos < max_seconds - 0.05 and guard < 2000:
            guard += 1
            x, y = _xy_at(points, pos + seg_seconds / 2.0)
            length = min(seg_seconds, max_seconds - pos + 0.4)
            if length < 0.4:
                break
            segment = render_ambience(recipe, x, y, length, 1.0, enabled, layer_samples)
            if segment is None or segment.size == 0:
                break
            n = int(min(segment.size, total - int(pos * TARGET_SR)))
            if n <= 0:
                break
            win = np.ones(n, dtype=np.float32)
            k = int(min(fade, max(1, n // 3)))
            if k > 1:
                ramp = np.sin(np.linspace(0.0, np.pi / 2.0, k)).astype(np.float32)
                win[:k] = ramp
                win[-k:] = ramp[::-1]
            i0 = int(pos * TARGET_SR)
            buf[i0:i0 + n] += segment[:n] * win
            wsum[i0:i0 + n] += win
            pos += hop
        out = buf / np.maximum(wsum, 1e-6)
        peak = float(np.max(np.abs(out))) if out.size else 0.0
        if peak > 0.95:
            out = out * (0.95 / peak)
        return out.astype(np.float32)

    if not points:
        return buffer

    # 拟音：按事件时间拼片段（离散触发，原逻辑）
    merged = []
    for point in points:
        if merged and point["t"] - merged[-1]["t"] < 1.0:
            merged[-1] = point
        else:
            merged.append(point)
    points = merged

    fade = int(0.4 * TARGET_SR)
    for index, point in enumerate(points):
        start = int(max(0.0, point["t"]) * TARGET_SR)
        if start >= total:
            break
        end_t = points[index + 1]["t"] if index + 1 < len(points) else max_seconds
        segment_seconds = max(0.8, min(end_t - point["t"] + 0.5, 8.0))
        segment = render_ambience(
            recipe, point["x"], point["y"], segment_seconds, 1.0, enabled, layer_samples
        )
        seg_fade = min(fade, len(segment) // 3)
        if seg_fade > 1:
            ramp = np.linspace(0.0, 1.0, seg_fade, dtype=np.float32)
            segment[:seg_fade] *= ramp
            segment[-seg_fade:] *= ramp[::-1]
        end = min(total, start + len(segment))
        if end > start:
            buffer[start:end] += segment[: end - start]

    peak = float(np.max(np.abs(buffer))) if buffer.size else 0.0
    if peak > 0.95:
        buffer = buffer * (0.95 / peak)
    return buffer


_STEM_SOURCE_CACHE: Dict[str, np.ndarray] = {}


def _decode_for_stems(path: str, max_seconds: float = 12.0) -> Optional[np.ndarray]:
    """给「长循环音轨」用的解码：完整读进来（最多 max_seconds），带缓存。

    不能复用 Layer.audio —— 那是给单次触发用的，已经被 _onset_trim 裁到 1~2 秒，
    拿它做环床只会得到「一秒多的碎片反复循环」，听着就是一截一截的。
    """
    key = path + "|" + str(max_seconds)
    hit = _STEM_SOURCE_CACHE.get(key)
    if hit is not None:
        return hit
    samples = _decode(path)
    if samples is None or samples.size == 0:
        return None
    limit = int(max_seconds * TARGET_SR)
    if samples.size > limit:
        # 取中段：开头常有淡入、结尾常有尾巴
        start = max(0, (samples.size - limit) // 3)
        samples = samples[start:start + limit]
    out = np.asarray(samples, dtype=np.float32)
    if len(_STEM_SOURCE_CACHE) > 48:
        _STEM_SOURCE_CACHE.clear()
    _STEM_SOURCE_CACHE[key] = out
    return out


def _circ_smooth(x: np.ndarray, win: int) -> np.ndarray:
    """环形滑动平均。循环点处也要连续，所以用首尾环绕填充。"""
    if win < 3 or x.size < win * 2:
        return x
    k = np.ones(win, dtype=np.float32) / float(win)
    pad = np.concatenate([x[-win:], x, x[:win]])
    y = np.convolve(pad, k, mode="same")
    return y[win:win + x.size]


def _ring_bed(pool: List[np.ndarray], total: int, sr: int, rng, cross: float = 0.6) -> np.ndarray:
    """把样本以等功率交叉淡化的方式「环绕」铺进一个环，得到恒定电平、首尾天然相接的环境床。

    跟「首尾拼接」相比的关键差别：每一段都在环上随机位置叠进去，重叠处按权重归一化，
    所以既没有拼接缝（前一段的尾巴和后一段的头是同时存在的），也不会在接缝处掉电平。
    环是模运算写入的，写到结尾会绕回开头继续叠 → 循环点本身就不是「接缝」。
    """
    buf = np.zeros(total, dtype=np.float32)
    wsum = np.zeros(total, dtype=np.float32)
    xf = max(8, int(cross * sr))
    pos = 0
    guard = 0
    while pos < total and guard < 4000:
        guard += 1
        piece = np.asarray(pool[rng.randrange(len(pool))], dtype=np.float32).flatten()
        if piece.size < 64:
            continue
        # 单段最长 6 秒，避免一段长录音把整张床「刷」成同一个声音
        max_len = int(6.0 * sr)
        if piece.size > max_len:
            start = rng.randrange(0, piece.size - max_len)
            piece = piece[start:start + max_len]
        n = int(piece.size)
        k = int(min(xf, max(1, n // 2)))
        win = np.ones(n, dtype=np.float32)
        if k > 1:
            ramp = np.sin(np.linspace(0.0, np.pi / 2.0, k)).astype(np.float32)
            win[:k] = ramp
            win[-k:] = ramp[::-1]
        seg = piece * win
        first = int(min(n, total - pos))
        buf[pos:pos + first] += seg[:first]
        wsum[pos:pos + first] += win[:first]
        rest = n - first
        if rest > 0:
            buf[:rest] += seg[first:]
            wsum[:rest] += win[first:]
        pos += max(1, n - k)
    # 权重包络也要环形平滑：直接按逐点权重归一化，循环点会留一个台阶（实测接缝 0.126）
    smooth = _circ_smooth(wsum, max(3, int(0.04 * sr)))
    return (buf / np.maximum(smooth, 1e-6)).astype(np.float32)


def _ring_events(pool: List[np.ndarray], total: int, sr: int, rng, count: int) -> np.ndarray:
    """细节层：把样本当成事件随机撒在环上（环绕写入，所以跨越循环点也连续）。"""
    buf = np.zeros(total, dtype=np.float32)
    if not pool:
        return buf
    max_len = int(2.5 * sr)
    for _ in range(max(1, count)):
        piece = np.asarray(pool[rng.randrange(len(pool))], dtype=np.float32).flatten()
        if piece.size < 64:
            continue
        if piece.size > max_len:
            start = rng.randrange(0, piece.size - max_len)
            piece = piece[start:start + max_len]
        gain = 0.35 + 0.65 * rng.random()
        start = rng.randrange(0, total)
        n = int(piece.size)
        first = int(min(n, total - start))
        buf[start:start + first] += piece[:first] * gain
        rest = n - first
        if rest > 0:
            buf[:rest] += piece[first:] * gain
    return buf


def build_recipe_stems(recipe: Recipe, seconds: float = 45.0) -> Optional[Dict[str, np.ndarray]]:
    """把配方的层素材拼成 4 条「可无缝循环」的音轨（真实录音，不是噪声合成）。

    连续性怎么保证（这是跟「首尾拼接」最大的不同）：
    - 底声层（base/bed/open/step）用 _ring_bed：样本环绕叠进一个环，重叠处按权重归一化，
      电平恒定、没有拼接缝，循环点天然连续；
    - 细节层（gust/strong/accent/drops…）用 _ring_events：事件随机撒在环上，环绕写入；
    - 每条按 RMS 归一到统一电平，再按层 gain_db 拉开层次，最后削峰防爆音。
    """
    layers = [layer for layer in (recipe.layers or []) if layer is not None][:4]
    if not layers:
        return None

    import random as _random

    rng = _random.Random()
    total = int(max(2.0, seconds) * TARGET_SR)
    stems: Dict[str, np.ndarray] = {}
    base_pool: List[np.ndarray] = []

    for _layer_index, layer in enumerate(layers):
        pool = []
        for _path in (layer.pool or [])[:6]:
            _arr = _decode_for_stems(_path)
            if _arr is not None and _arr.size > TARGET_SR // 2:
                pool.append(_arr)
        borrowed = False
        if not pool:
            pool = list(base_pool)
            borrowed = True
        if not pool:
            continue

        is_bed = layer.id in ("base", "bed", "open", "step")
        if is_bed and not base_pool:
            base_pool.extend(pool)

        # 素材本身就是「长录音」时，这一层也做连续床，而不是撒事件。
        # 大羽的配方里每一层都是长循环素材，XY 只做交叉淡化，所以任何位置都听不到断档；
        # 我们之前把 gust/strong/accent 做成随机事件，中间有几秒空档，用户就听成「断断续续」。
        try:
            _durs = [float(np.asarray(a).size) / TARGET_SR for a in pool if a is not None]
            _median = float(np.median(_durs)) if _durs else 0.0
        except Exception:
            _median = 0.0
        continuous = is_bed or _median >= 8.0

        if continuous:
            signal = _ring_bed(pool, total, TARGET_SR, rng)
            # 细节层做连续床时压低一点，别把底声盖掉
            if not is_bed:
                signal = signal * 0.55
        else:
            # 短素材才撒事件（脚步/门这类本来就该是断续的）
            count = max(3, int(seconds / (2.0 + 2.0 * rng.random())))
            signal = _ring_events(pool, total, TARGET_SR, rng, count)

        # 切低频：底声留一点厚度（35 Hz 起），细节层直接抬到 90 Hz，
        # 免得四层低频叠在一起互相拍频变成嗡嗡声
        # 微失谐：同一份素材在多层出现时，±6 音分就能打散完全相关的叠加
        if _layer_index > 0:
            signal = _pitch_shift(signal, 0.12 * (_layer_index % 2) - 0.06)

        signal = _highpass(signal, (_STEM_HPASS.get(recipe.id, 30.0) if is_bed else 80.0))
        if is_bed:
            # 低频搁架只给「素材本身偏薄」的配方。雨天/虫鸣/溪流这类素材低频本来就足，
            # 再补 150Hz 会把雨声压成一团嗡嗡（用户反馈「雨天嗡得厉害、雨点反而听不见」）。
            _shelf = _STEM_SHELF.get(recipe.id)
            if _shelf:
                for _freq, _db in _shelf:
                    signal = _low_shelf(signal, _freq, _db)

        # 慢速阵风：大羽的导出实测包络动态 25 dB、调制主频 0.40 Hz，
        # 我们的渲染是 0 dB（完全平），听起来就是一片死噪。这里给床叠一个慢 LFO。
        if continuous and signal.size:
            _rate = 0.12 + 0.33 * rng.random()          # 0.12~0.45 Hz
            _depth = 0.45 + 0.35 * rng.random()         # 起伏深度（对齐对方 19 dB 包络动态）
            _phase = rng.random() * 2 * np.pi
            _t = np.arange(signal.size, dtype=np.float32) / TARGET_SR
            # 整数周期，保证循环点相位连续
            _cycles = max(1.0, round(_rate * signal.size / TARGET_SR))
            _lfo = 1.0 - _depth + _depth * (0.5 + 0.5 * np.sin(2 * np.pi * _cycles * _t / (signal.size / TARGET_SR) + _phase)).astype(np.float32)
            signal = signal * _lfo.astype(np.float32)

        rms = float(np.sqrt(np.mean(np.square(signal)))) if signal.size else 0.0
        if rms <= 1e-9:
            continue
        head = signal * (0.42 / rms)
        head = head * _db_to_gain(layer.gain_db or 0.0)
        if borrowed:
            head = head * 0.5
        peak = float(np.max(np.abs(head))) if head.size else 0.0
        if peak > 0.9:
            head = head * (0.9 / peak)
        stems[layer.id] = head.astype(np.float32)

    return stems or None


def to_stereo(samples: np.ndarray, sample_rate: int = TARGET_SR, spread_ms: float = 9.0) -> np.ndarray:
    """单声道 → 立体声（L/R 形状为 (n, 2)）。

    做法是给右声道一个 9ms 的短延迟（Haas 效应）+ 微量交叉混合：
    - 不会像「双单声道」那样听起来还是在正中间（那种相关度 1.0，等于没做）
    - 也不会相位相反导致单声道折叠时消失（交叉混合保证了相关度仍然很高）
    """
    mono = np.asarray(samples, dtype=np.float32).flatten()
    if mono.size == 0:
        return np.zeros((0, 2), dtype=np.float32)
    delay = max(1, int(spread_ms * sample_rate / 1000.0))
    if mono.size > delay * 4:
        right = np.concatenate([np.zeros(delay, dtype=np.float32), mono[:-delay]])
    else:
        right = mono
    left_out = mono + 0.12 * right
    right_out = right + 0.12 * mono
    peak = float(max(np.max(np.abs(left_out)), np.max(np.abs(right_out))))
    if peak > 0.99:
        left_out *= 0.99 / peak
        right_out *= 0.99 / peak
    return np.stack([left_out, right_out], axis=1).astype(np.float32)


def to_wav_bytes(samples: np.ndarray, sample_rate: int = TARGET_SR, stereo: bool = True) -> bytes:
    """PCM16 WAV。默认输出立体声（素材是单声道时用 Haas 延迟展开）。"""
    arr = np.asarray(samples, dtype=np.float32)
    if stereo and arr.ndim == 1:
        arr = to_stereo(arr, sample_rate)
    if arr.ndim == 1:
        pcm = np.clip(arr, -1.0, 1.0)
        interleaved = (pcm * 32767).astype("<i2")
        channels = 1
    else:
        pcm = np.clip(arr, -1.0, 1.0)
        interleaved = (pcm * 32767).astype("<i2").reshape(-1)
        channels = int(arr.shape[1])
    out = io.BytesIO()
    with wave.open(out, "wb") as handle:
        handle.setnchannels(channels)
        handle.setsampwidth(2)
        handle.setframerate(sample_rate)
        handle.writeframes(interleaved.tobytes())
    return out.getvalue()


def build_from_library(
    recipe_id: str,
    name: str,
    category: str,
    queries: List[Dict[str, Any]],
    limit: int = 12,
    max_sample_seconds: float = 3.0,
    mode: str = "step",
    synth: str = "",
    fixed_files: Optional[Dict[str, List[str]]] = None,
) -> Recipe:
    """用库内检索结果自动组装一个配方。

    queries: [{"layer": "step", "q": "脚步 木板", "prob": 1.0, "gain_db": 0}]
    """
    from core.database import get_db_manager

    db = get_db_manager()
    layers: List[Layer] = []
    for spec in queries:
        layer_id = str(spec.get("layer") or "layer")
        # 固定素材优先：配方里点名的文件，不再走关键词随机池（大羽那种「专用素材包」思路）
        named = [p for p in ((fixed_files or {}).get(layer_id) or []) if p and os.path.exists(p)]
        if named:
            layers.append(
                Layer(
                    id=layer_id,
                    pool=named[:limit],
                    gain_db=float(spec.get("gain_db", 0) or 0),
                    prob=float(spec.get("prob", 1.0) or 1.0),
                    offset_ms=tuple(spec.get("offset_ms", (0, 0)) or (0, 0)),
                    pitch_span=float(spec.get("pitch_span", 0.0) or 0.0),
                    trim_seconds=float(spec.get("trim_seconds", 1.2) or 1.2),
                    label=str(spec.get("label") or layer_id),
                    strength_gain=float(spec.get("strength_gain", 0.0) or 0.0),
                    prob_min=float(spec.get("prob_min", -1.0)),
                    prob_max=float(spec.get("prob_max", -1.0)),
                )
            )
            continue
        rows = db.fts_search("default", spec["q"], limit=limit * 4)
        required = [str(k).lower() for k in (spec.get("require") or []) if str(k).strip()]

        def _ok(row: Dict[str, Any]) -> bool:
            duration = float(row.get("duration") or 0)
            if not (0.15 <= duration <= max_sample_seconds):
                return False
            if not required:
                return True
            text = (str(row.get("filename") or "") + " " + str(row.get("ai_description") or "")).lower()
            return any(k in text for k in required)

        pool = [row["file_path"] for row in rows if row.get("file_path") and _ok(row)][:limit]
        if not pool:
            # 放宽：只要时长合适
            pool = [
                row["file_path"]
                for row in rows
                if row.get("file_path") and 0.15 <= float(row.get("duration") or 0) <= max_sample_seconds
            ][:limit]
        if not pool:
            pool = [row["file_path"] for row in rows if row.get("file_path")][:limit]
        if not pool:
            continue
        layers.append(
            Layer(
                id=str(spec.get("layer") or "layer"),
                pool=pool,
                gain_db=float(spec.get("gain_db", 0) or 0),
                prob=float(spec.get("prob", 1.0) or 1.0),
                offset_ms=tuple(spec.get("offset_ms", (0, 0)) or (0, 0)),
                pitch_span=float(spec.get("pitch_span", 0.0) or 0.0),
                trim_seconds=float(spec.get("trim_seconds", 1.2) or 1.2),
                label=str(spec.get("label") or spec.get("layer") or ""),
                strength_gain=float(spec.get("strength_gain", 0.0) or 0.0),
                prob_min=float(spec.get("prob_min", -1.0)),
                prob_max=float(spec.get("prob_max", -1.0)),
            )
        )
    return Recipe(id=recipe_id, name=name, category=category, layers=layers, mode=mode, synth=synth)
