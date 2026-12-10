"""用户语料的 TTS 与「已播音频」的 ASR，带磁盘缓存。

两个方向都走 **OpenAI 兼容的 HTTP 接口**（DashScope 的 compatible-mode 就是这套），
所以只用标准库 `urllib` 就够，不需要 `dashscope` / `requests` 包。

配置全部走环境变量（键名见下方常量，值不打印、不落盘）：

| 用途 | 变量 | 默认 |
|---|---|---|
| TTS 端点 | `JIO_TTS_BASE_URL` | DashScope compatible-mode |
| TTS 模型 | `JIO_TTS_MODEL` | `qwen3-tts-flash` |
| TTS 音色 | `JIO_TTS_VOICE` | `Cherry` |
| ASR 端点 | `JIO_ASR_BASE_URL` | 同 TTS |
| ASR 模型 | `JIO_ASR_MODEL` | `qwen3-asr-flash` |
| key | `JIO_TTS_API_KEY` / `JIO_ASR_API_KEY` | 回落 `DASHSCOPE_API_KEY` → `OPENAI_API_KEY` |

拿不到 key 或接口不通时**不静默降级**：`AudioUnavailable` 会把缺什么直接说出来 ——
拿一段静音当"用户说了话"跑完 14 场，比直接报错贵得多。
"""
from __future__ import annotations

import base64
import hashlib
import io
import json
import os
import time
import urllib.error
import urllib.request
import uuid
import wave
from pathlib import Path
from typing import Any, Iterable, Optional

RETRYABLE_HTTP_CODES = frozenset({429, 500, 502, 503, 504})


def _urlopen_bytes(request: Any, *, timeout: float, attempts: int = 3,
                   backoff_s: float = 1.5) -> tuple[bytes, dict[str, str]]:
    """带有限退避重试的 HTTP 读取：仅重试瞬时网络/超时/429/5xx，4xx 立刻失败。"""
    last_exc: Optional[BaseException] = None
    for attempt in range(max(1, attempts)):
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:
                headers = {k.lower(): v for k, v in response.headers.items()}
                return response.read(), headers
        except urllib.error.HTTPError as exc:
            if exc.code not in RETRYABLE_HTTP_CODES or attempt + 1 >= attempts:
                raise
            last_exc = exc
        except (urllib.error.URLError, TimeoutError, ConnectionError) as exc:
            if attempt + 1 >= attempts:
                raise
            last_exc = exc
        time.sleep(backoff_s * (attempt + 1))
    assert last_exc is not None
    raise last_exc

REPO_ROOT = Path(__file__).resolve().parents[2]
DASHSCOPE_API = "https://dashscope.aliyuncs.com/api/v1"
DASHSCOPE_COMPAT = "https://dashscope.aliyuncs.com/compatible-mode/v1"
OPENAI_BASE_URL = "https://api.openai.com/v1"
DASHSCOPE_ASR_MODEL = "qwen3-asr-flash"
#: 上行固定 16 kHz
TARGET_RATE = 16_000


class AudioUnavailable(RuntimeError):
    """缺 key / 缺端点 / 接口报错 —— 都要让调用方立刻停，而不是跑一场静音。"""


# ---------------------------------------------------------------- 环境

def load_env_file(path: Optional[Path] = None) -> None:
    """把仓库根的 `.env` 读进 `os.environ`（已存在的变量不覆盖）。值不会被打印。"""
    env_path = Path(os.environ.get("JIO_ENV_FILE") or (path or REPO_ROOT / ".env"))
    if not env_path.is_file():
        return
    try:
        text = env_path.read_text(encoding="utf-8")
    except OSError:
        return
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        key = key.strip()
        value = value.strip().strip('"').strip("'")
        if key and value and key not in os.environ:
            os.environ[key] = value


def _api_key(vendor: str, *names: str) -> Optional[str]:
    """按供应商取 key：**绝不跨供应商回落**。

    把 OpenAI 的 key 发给 DashScope、或反过来，表现是 401 而不是「没配」，
    排查一轮才发现是 key 用错了 —— 这里直接按 vendor 收口。
    """
    for name in names:
        value = os.environ.get(name, "").strip()
        if value:
            return value
    fallback = "DASHSCOPE_API_KEY" if vendor == "dashscope" else "OPENAI_API_KEY"
    value = os.environ.get(fallback, "").strip()
    return value or None


# ---------------------------------------------------------------- WAV

def pcm16_to_wav_bytes(pcm: bytes, rate: int) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(rate)
        handle.writeframes(pcm)
    return buf.getvalue()


def write_wav(path: Path, pcm: bytes, rate: int) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(pcm16_to_wav_bytes(pcm, rate))


def read_wav(path: Path) -> tuple[bytes, int]:
    with wave.open(str(path), "rb") as handle:
        if handle.getnchannels() != 1 or handle.getsampwidth() != 2:
            raise AudioUnavailable(f"{path} 不是 16 bit 单声道 WAV")
        return handle.readframes(handle.getnframes()), handle.getframerate()


# ---------------------------------------------------------------- 重采样

def resample_pcm16(pcm: bytes, src_rate: int, dst_rate: int) -> bytes:
    """线性插值。用户语料是离线合成的，音质要求远低于延迟，够用。"""
    if src_rate == dst_rate or not pcm:
        return pcm
    import array

    samples = array.array("h")
    samples.frombytes(pcm[: len(pcm) // 2 * 2])
    if not samples:
        return b""
    n_out = int(len(samples) * dst_rate / src_rate)
    if n_out <= 0:
        return b""
    ratio = src_rate / dst_rate
    out = array.array("h", bytes(n_out * 2))
    last = len(samples) - 1
    for i in range(n_out):
        pos = i * ratio
        idx = int(pos)
        frac = pos - idx
        a = samples[idx] if idx <= last else samples[last]
        b = samples[idx + 1] if idx + 1 <= last else a
        out[i] = int(a + (b - a) * frac)
    return out.tobytes()


# ---------------------------------------------------------------- TTS

class UserVoice:
    """把一句中文变成 16 kHz PCM16，结果按文本哈希缓存在 `cache_dir`。"""

    def __init__(self, cache_dir: Path, *, base_url: Optional[str] = None,
                 model: Optional[str] = None, voice: Optional[str] = None) -> None:
        self.cache_dir = cache_dir
        self.cache_dir.mkdir(parents=True, exist_ok=True)
        #: `openai` = 任何 OpenAI 兼容的 `/audio/speech`；`none` = 只吃缓存。
        #: DashScope 的 compatible-mode **没有** `/audio/speech`，所以没配端点时默认 `none`：
        #: 宁可报错说清楚缺哪个文件，也不要跑一场 404。
        explicit = (os.environ.get("JIO_TTS_BACKEND") or "").strip().lower()
        self.backend = explicit or ("openai" if os.environ.get("JIO_TTS_BASE_URL", "").strip() else "dashscope")
        self.base_url = (base_url or os.environ.get("JIO_TTS_BASE_URL") or "").rstrip("/")
        if not self.base_url:
            self.base_url = OPENAI_BASE_URL if self.backend == "openai" else ""
        self.model = model or os.environ.get("JIO_TTS_MODEL") or (
            "gpt-4o-mini-tts" if self.backend == "openai" else "qwen3-tts-flash")
        self.voice = voice or os.environ.get("JIO_TTS_VOICE") or (
            "alloy" if self.backend == "openai" else "Cherry")

    def _cache_path(self, text: str) -> Path:
        # 缓存键必须带上后端/端点/模型/音色：换音色后拿到旧音频会让整场「声音不对」
        key = "|".join((self.backend, self.base_url, self.model, self.voice, text))
        digest = hashlib.sha1(key.encode("utf-8")).hexdigest()[:16]
        return self.cache_dir / f"{digest}.wav"

    def pcm(self, text: str) -> bytes:
        path = self._cache_path(text)
        if path.is_file():
            pcm, rate = read_wav(path)
            return resample_pcm16(pcm, rate, TARGET_RATE)
        if self.backend == "none":
            raise AudioUnavailable(
                f"JIO_TTS_BACKEND=none，但缓存里没有这句话的音频：{text!r}\n"
                f"  缺 {path}。把预合成的 16 kHz 单声道 WAV 放到这个位置即可。"
            )
        pcm = self._synth(text)
        if not pcm:
            raise AudioUnavailable(f"TTS 对 {text!r} 返回了空音频（重采样后长度为 0）")
        write_wav(path, pcm, TARGET_RATE)
        return pcm

    def _synth(self, text: str) -> bytes:
        if self.backend == "dashscope":
            return self._synth_dashscope(text)
        return self._synth_openai(text)

    def _synth_dashscope(self, text: str) -> bytes:
        """DashScope 原生 TTS：`multimodal-generation/generation` → 音频 URL → WAV。

        compatible-mode **没有** `/audio/speech`；这条才是 `qwen3-tts-flash` 的 REST 形状。
        key 只认 `JIO_TTS_API_KEY` / `DASHSCOPE_API_KEY`，**绝不回落 OPENAI_API_KEY**。
        """
        key = _api_key("dashscope", "JIO_TTS_API_KEY")
        if not key:
            raise AudioUnavailable(
                "DashScope TTS 没有 key：设 JIO_TTS_API_KEY 或 DASHSCOPE_API_KEY")
        body = json.dumps({
            "model": self.model,
            "input": {"text": text, "voice": self.voice, "language_type": "Chinese"},
        }, ensure_ascii=False).encode("utf-8")
        request = urllib.request.Request(
            f"{DASHSCOPE_API}/services/aigc/multimodal-generation/generation",
            data=body,
            headers={"Content-Type": "application/json", "Authorization": f"Bearer {key}"},
            method="POST")
        try:
            raw, _ = _urlopen_bytes(request, timeout=60)
            payload = json.loads(raw.decode("utf-8", "replace"))
        except urllib.error.HTTPError as exc:
            detail = exc.read()[:300].decode("utf-8", "replace")
            raise AudioUnavailable(f"DashScope TTS {exc.code}：{detail}") from None
        except (urllib.error.URLError, TimeoutError, ConnectionError) as exc:
            reason = getattr(exc, "reason", exc)
            raise AudioUnavailable(f"DashScope TTS 连不上：{reason}") from None
        url = ((payload.get("output") or {}).get("audio") or {}).get("url")
        if not url:
            raise AudioUnavailable(f"DashScope TTS 没给音频 URL：{str(payload)[:300]}")
        try:
            audio, _ = _urlopen_bytes(url, timeout=60)
        except (urllib.error.URLError, TimeoutError, ConnectionError, ValueError) as exc:
            raise AudioUnavailable(f"下载 TTS 音频失败：{exc}") from None
        import tempfile

        with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as handle:
            handle.write(audio)
            tmp = Path(handle.name)
        try:
            pcm, rate = read_wav(tmp)
        except Exception as exc:  # noqa: BLE001
            raise AudioUnavailable(f"TTS 音频不是可解析的 WAV：{exc}") from None
        finally:
            tmp.unlink(missing_ok=True)
        return resample_pcm16(pcm, rate, TARGET_RATE)

    def _synth_openai(self, text: str) -> bytes:
        key = _api_key("openai", "JIO_TTS_API_KEY")
        if not key:
            raise AudioUnavailable(
                "没有 TTS key：设 JIO_TTS_API_KEY（或 OPENAI_API_KEY），"
                "或把预合成 WAV 放进 out/_audio/tts/ 命中缓存"
            )
        if not self.base_url:
            raise AudioUnavailable(
                "JIO_TTS_BACKEND=openai 但没有端点：设 JIO_TTS_BASE_URL（默认会用 "
                "https://api.openai.com/v1）")
        body = json.dumps(
            {
                "model": self.model,
                "input": text,
                "voice": self.voice,
                "response_format": "pcm",  # 24 kHz 裸 PCM16，省掉一次解码
            },
            ensure_ascii=False,
        ).encode("utf-8")
        request = urllib.request.Request(
            f"{self.base_url}/audio/speech",
            data=body,
            headers={"Content-Type": "application/json", "Authorization": f"Bearer {key}"},
            method="POST",
        )
        try:
            audio, headers = _urlopen_bytes(request, timeout=60)
            content_type = headers.get("content-type", "").split(";")[0].strip().lower()
        except urllib.error.HTTPError as exc:
            detail = exc.read()[:300].decode("utf-8", "replace")
            raise AudioUnavailable(f"TTS 接口 {exc.code}：{detail}") from None
        except (urllib.error.URLError, TimeoutError, ConnectionError) as exc:
            reason = getattr(exc, "reason", exc)
            raise AudioUnavailable(f"TTS 连不上 {self.base_url}：{reason}") from None
        if not audio:
            raise AudioUnavailable("TTS 返回空音频")
        # 把 404/401 的错误页当 PCM 缓存下来，会在 ASR 阶段报一个完全无关的错
        if content_type.startswith("text/") or content_type.endswith("json"):
            raise AudioUnavailable(
                f"TTS 返回的不是音频（Content-Type: {content_type or '空'}）："
                f"{audio[:200].decode('utf-8', 'replace')}")
        # 兼容两种返回：裸 PCM（约定 24 kHz）或 WAV 容器
        if audio[:4] == b"RIFF":
            import tempfile

            with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as handle:
                handle.write(audio)
                tmp = Path(handle.name)
            try:
                pcm, rate = read_wav(tmp)
            finally:
                tmp.unlink(missing_ok=True)
            return resample_pcm16(pcm, rate, TARGET_RATE)
        return resample_pcm16(audio, 24_000, TARGET_RATE)


# ---------------------------------------------------------------- ASR

def build_asr_context_terms(request_texts: Iterable[str], *, max_chars: int = 400) -> str:
    """把用户提问侧文本压成 ASR 的提示词：去重保序、压空白、按上限截断。

    只该传**用户原话**（`request.text`）。工具结果、锚点、期望值都是答案侧信息，
    泄漏进 ASR 提示词会让转写朝着「已经知道答案」的方向猜。
    """
    if max_chars <= 0:
        return ""
    seen: set[str] = set()
    unique: list[str] = []
    for raw in request_texts:
        text = " ".join((raw or "").split())
        if not text or text in seen:
            continue
        seen.add(text)
        unique.append(text)
    return " ".join(unique)[:max_chars]


class PlayedAsr:
    """把「真正播出去的 PCM」转成文本。按音频哈希缓存，同一段只转一次。"""

    def __init__(self, cache_dir: Path, *, base_url: Optional[str] = None,
                 model: Optional[str] = None, language: str = "zh",
                 context_terms: Optional[str] = None) -> None:
        self.cache_dir = cache_dir
        self.cache_dir.mkdir(parents=True, exist_ok=True)
        #: `dashscope` = `qwen3-asr-flash` 的 OpenAI 兼容 `/chat/completions`
        #: （与本仓 `src/runtime/asr-refine.ts` 同一条路）；`openai` = `/audio/transcriptions`
        self.backend = (os.environ.get("JIO_ASR_BACKEND") or "dashscope").strip().lower()
        default_base = (DASHSCOPE_COMPAT if self.backend == "dashscope" else OPENAI_BASE_URL)
        self.base_url = (base_url or os.environ.get("JIO_ASR_BASE_URL") or default_base).rstrip("/")
        default_model = (DASHSCOPE_ASR_MODEL if self.backend == "dashscope" else "gpt-4o-transcribe")
        self.model = model or os.environ.get("JIO_ASR_MODEL") or default_model
        self.language = language
        self.context_terms = (context_terms or "").strip()

    def _cache_key(self, wav: bytes) -> str:
        """缓存键必须覆盖「会改变转写结果的一切」：后端、模型、语言、提示词、音频。

        只哈希音频的话，换了模型或提示词仍会命中旧转写 —— 静默拿到上一轮的结果。
        """
        digest = hashlib.sha1()
        for part in (self.backend, self.model, self.language, self.context_terms):
            digest.update(str(part).encode("utf-8"))
            digest.update(b"\x00")
        digest.update(wav)
        return digest.hexdigest()[:20]

    def transcribe(self, pcm: bytes, *, rate: int = 24_000) -> str:
        if is_silent_pcm(pcm):
            return ""
        wav = pcm16_to_wav_bytes(pcm, rate)
        digest = self._cache_key(wav)
        cached = self.cache_dir / f"{digest}.txt"
        if cached.is_file():
            cached_text = cached.read_text(encoding="utf-8")
            if cached_text.strip():
                return cached_text.rstrip("\r\n")
        text = self._call_dashscope(wav) if self.backend == "dashscope" else self._call_openai(wav)
        if not isinstance(text, str):
            raise AudioUnavailable(f"ASR 返回了非字符串：{type(text).__name__}")
        if not text.strip():
            raise AudioUnavailable(
                f"ASR 对 {len(pcm)} 字节的非静音音频返回了空文本（model={self.model}）——"
                "不缓存，先查端点/模型名"
            )
        cached.write_text(text.rstrip("\r\n") + "\n", encoding="utf-8", newline="\n")
        return text

    def _key(self) -> str:
        key = _api_key(self.backend, "JIO_ASR_API_KEY")
        if not key:
            raise AudioUnavailable(
                "没有 ASR key：设 JIO_ASR_API_KEY（DashScope 用 DASHSCOPE_API_KEY，"
                "OpenAI 用 OPENAI_API_KEY）——「用户听到什么」必须由已播音频转写得出，"
                "不许拿服务端 say 事件顶替"
            )
        return key

    def _post(self, url: str, body: bytes, headers: dict[str, str]) -> Any:
        request = urllib.request.Request(url, data=body, headers=headers, method="POST")
        try:
            raw, _ = _urlopen_bytes(request, timeout=120)
            return json.loads(raw.decode("utf-8", "replace"))
        except urllib.error.HTTPError as exc:
            detail = exc.read()[:300].decode("utf-8", "replace")
            raise AudioUnavailable(f"ASR 接口 {exc.code}：{detail}") from None
        except (urllib.error.URLError, TimeoutError, ConnectionError) as exc:
            reason = getattr(exc, "reason", exc)
            raise AudioUnavailable(f"ASR 连不上 {self.base_url}：{reason}") from None
        except json.JSONDecodeError:
            raise AudioUnavailable("ASR 返回的不是 JSON") from None

    def _call_dashscope(self, wav: bytes) -> str:
        """`qwen3-asr-flash`：OpenAI 兼容 `/chat/completions` + `input_audio`。

        形状照抄 `src/runtime/asr-refine.ts`：`system.content` 必须是文本块数组，
        传纯字符串会被服务端 400。
        """
        messages: list[dict[str, Any]] = []
        if self.context_terms:
            messages.append({
                "role": "system",
                "content": [{"type": "text", "text": self.context_terms}],
            })
        messages.append({
            "role": "user",
            "content": [{
                "type": "input_audio",
                "input_audio": {"data": f"data:audio/wav;base64,{base64.b64encode(wav).decode()}"},
            }],
        })
        options: dict[str, Any] = {"enable_itn": True}
        if self.language:
            options["language"] = self.language
        payload = self._post(
            f"{self.base_url}/chat/completions",
            json.dumps({"model": self.model, "messages": messages, "asr_options": options},
                       ensure_ascii=False).encode("utf-8"),
            {"Content-Type": "application/json", "Authorization": f"Bearer {self._key()}"},
        )
        return _chat_text(payload)

    def _call_openai(self, wav: bytes) -> str:
        boundary = f"jio{uuid.uuid4().hex}"
        parts: list[bytes] = []
        fields = [("model", self.model), ("language", self.language),
                  ("response_format", "json")]
        if self.context_terms:
            fields.append(("prompt", self.context_terms))
        for name, value in fields:
            parts.append(
                f"--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n".encode()
            )
        parts.append(
            f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; "
            f"filename=\"played.wav\"\r\nContent-Type: audio/wav\r\n\r\n".encode()
        )
        parts.append(wav)
        parts.append(f"\r\n--{boundary}--\r\n".encode())
        payload = self._post(
            f"{self.base_url}/audio/transcriptions",
            b"".join(parts),
            {"Content-Type": f"multipart/form-data; boundary={boundary}",
             "Authorization": f"Bearer {self._key()}"},
        )
        if isinstance(payload, dict):
            text = payload.get("text") or ""
            if not text and isinstance(payload.get("output"), dict):
                text = payload["output"].get("text") or ""
            return str(text).strip()
        raise AudioUnavailable(f"ASR 返回了意外的结构：{type(payload).__name__}")


def is_silent_pcm(pcm: bytes, threshold: int = 200) -> bool:
    """整段峰值低于阈值就当静音（PCM16 单声道）。"""
    peak = 0
    for i in range(0, len(pcm) - 1, 2):
        sample = int.from_bytes(pcm[i:i + 2], "little", signed=True)
        if sample < 0:
            sample = -sample
        if sample > peak:
            peak = sample
            if peak >= threshold:
                return False
    return True


def _chat_text(payload: Any) -> str:
    """`choices[0].message.content`：字符串直接用；数组只拼 `type == 'text'` 的块。"""
    if not isinstance(payload, dict):
        raise AudioUnavailable(f"ASR 返回了意外的结构：{type(payload).__name__}")
    if payload.get("error"):
        raise AudioUnavailable(f"ASR 报错：{payload['error']}")
    choices = payload.get("choices")
    if not isinstance(choices, list) or not choices:
        return ""
    message = choices[0].get("message") if isinstance(choices[0], dict) else None
    content = message.get("content") if isinstance(message, dict) else ""
    if isinstance(content, str):
        return content.strip()
    if isinstance(content, list):
        return "".join(
            str(block.get("text") or "") for block in content
            if isinstance(block, dict) and block.get("type") == "text"
        ).strip()
    return ""
