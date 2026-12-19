"""Agent Gateway 配置 - 全部通过环境变量覆盖"""

import os
from pathlib import Path

GATEWAY_HOST = os.environ.get("GATEWAY_HOST", "127.0.0.1")
GATEWAY_PORT = int(os.environ.get("GATEWAY_PORT", "8787"))

# CORS 放行的前端源
WEB_ORIGIN = os.environ.get("WEB_ORIGIN", "http://localhost:3000")

# Agent 会话数据目录（Claude CLI 的 CLAUDE_CONFIG_DIR、SQLite 默认位置）
AGENT_DATA_DIR = Path(
    os.environ.get("AGENT_DATA_DIR", str(Path(__file__).resolve().parent.parent / "data"))
)

# ---------------------------------------------------------------------------
# 鉴权模式：
#   dev         — 直通，所有请求视为同一本地用户（默认，本地开发零依赖）
#   better_auth — 查 apps/web better-auth 的 PG sessions 表（apps/web 现状的过渡方案）
# 接入自己的鉴权时：在 auth.py 中新增一个 provider 并在此增加模式名。
# ---------------------------------------------------------------------------
AUTH_MODE = os.environ.get("AUTH_MODE", "dev")

# 自有表存储（必填，自动建库建表）：
#   mysql://user:pass@host:3306/opencut_agent  — 本地/线上 MySQL
#   postgres://... / postgresql://...          — 与 apps/web 共享的 PG（better_auth 模式必须）
DATABASE_URL = os.environ.get(
    "DATABASE_URL", "mysql://root:password@127.0.0.1:3306/opencut_agent"
)

# 模型提供商配置：通过 AGENT_PROVIDER 一键切换
_PROVIDER_CONFIGS = {
    "deepseek": {
        "base_url": "https://api.deepseek.com/anthropic",
        "api_key_env": "DEEPSEEK_API_KEY",
        "model": "deepseek-flash[1m]",
        "subagent_model": "deepseek-flash",
        # 视觉评委走 OpenAI 兼容端点（模型名无 [1m] 后缀，那是 Anthropic 端点写法）
        "openai_base_url": "https://api.deepseek.com",
        "judge_model": "deepseek-flash",
    },
    "zhipu": {
        "base_url": "https://open.bigmodel.cn/api/anthropic",
        "api_key_env": "ZHIPU_API_KEY",
        "model": "glm-5.3-flash[1m]",
        "subagent_model": "glm-5.3-flash[1m]",
        "openai_base_url": "https://open.bigmodel.cn/api/paas/v4",
        "judge_model": "glm-5.3-flash",
    },
}

AGENT_PROVIDER = os.environ.get("AGENT_PROVIDER", "deepseek").strip().lower()
if AGENT_PROVIDER not in _PROVIDER_CONFIGS:
    raise ValueError("AGENT_PROVIDER 必须是 deepseek 或 zhipu")

_provider_config = _PROVIDER_CONFIGS[AGENT_PROVIDER]
AGENT_MODEL = _provider_config["model"]
AGENT_HAIKU_MODEL = _provider_config["subagent_model"]
AGENT_BASE_URL = _provider_config["base_url"]
AGENT_AUTH_TOKEN = os.environ.get(_provider_config["api_key_env"], "")

AGENT_ENV = {
    "ANTHROPIC_BASE_URL": AGENT_BASE_URL,
    "ANTHROPIC_AUTH_TOKEN": AGENT_AUTH_TOKEN,
    "ANTHROPIC_MODEL": AGENT_MODEL,
    "ANTHROPIC_DEFAULT_OPUS_MODEL": AGENT_MODEL,
    "ANTHROPIC_DEFAULT_SONNET_MODEL": AGENT_MODEL,
    "ANTHROPIC_DEFAULT_HAIKU_MODEL": AGENT_HAIKU_MODEL,
    "CLAUDE_CODE_SUBAGENT_MODEL": AGENT_HAIKU_MODEL,
    "CLAUDE_CODE_EFFORT_LEVEL": "high",
    "CLAUDE_CODE_AUTO_COMPACT_WINDOW": "786432",
    "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
    "API_TIMEOUT_MS": "3000000",
}

# ---------------------------------------------------------------------------
# HyperFrames 特效渲染（fx.render 工具）：HTML → 透明 WebM/PNG，产物经静态路由回传浏览器
# ---------------------------------------------------------------------------
FX_RENDER_TIMEOUT_SECONDS = float(os.environ.get("FX_RENDER_TIMEOUT_SECONDS", "900"))
FX_QUEUE_TIMEOUT_SECONDS = 30
# 视频帧覆盖度门槛：窗口段首尾边界帧提取会有少量损失（实测 1s@30fps 提取 28 帧
# = 93.3%），渲染器默认 95% 会中止出片；放宽到 80%——真正提取失败（近 0%）仍会被拦
FX_VIDEO_COVERAGE_THRESHOLD = os.environ.get("FX_VIDEO_COVERAGE_THRESHOLD", "0.8")
# 特效产物（data/fx/<session>/<job>）保留时长，超期由空闲清理循环删除，默认 7 天
FX_ARTIFACT_TTL_SECONDS = float(os.environ.get("FX_ARTIFACT_TTL_SECONDS", str(7 * 24 * 3600)))

# ---------------------------------------------------------------------------
# 素材窗口段（media.supply_window 上传，data/media/）保留时长，默认 24 小时
# ---------------------------------------------------------------------------
MEDIA_ARTIFACT_TTL_SECONDS = float(
    os.environ.get("MEDIA_ARTIFACT_TTL_SECONDS", str(24 * 3600))
)

# ---------------------------------------------------------------------------
# 独立视觉评委（judge_visual 工具，visual_judge.py）
# 走 provider 的 OpenAI 兼容端点（非 Anthropic 端点），默认复用同一 API key
# ---------------------------------------------------------------------------
JUDGE_BASE_URL = os.environ.get("JUDGE_BASE_URL", _provider_config["openai_base_url"])
JUDGE_API_KEY = os.environ.get("JUDGE_API_KEY", AGENT_AUTH_TOKEN)
JUDGE_MODEL = os.environ.get("JUDGE_MODEL", _provider_config["judge_model"])
# 不传 max_tokens：走 DeepSeek 思考模式默认上限（默认 64K，effort=max 时 128K），
# 正常评判合计仅数百~数千 token，默认值足够且避免截断
# 思考强度：none/low/high/max（思考模式下 temperature 不生效，故不传）
JUDGE_REASONING_EFFORT = os.environ.get("JUDGE_REASONING_EFFORT", "high")

# Qwen3.8-Omni 音频理解（understand_audio 工具）；密钥与 endpoint 必须属于同一地域
QWEN_OMNI_BASE_URL = os.environ.get(
    "QWEN_OMNI_BASE_URL",
    "https://llm-2eks5azlsju7hj0t.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
).rstrip("/")
QWEN_OMNI_API_KEY = os.environ.get(
    "QWEN_OMNI_API_KEY", os.environ.get("DASHSCOPE_API_KEY", "")
)
QWEN_OMNI_MODEL = os.environ.get("QWEN_OMNI_MODEL", "qwen3.8-omni-flash")
QWEN_OMNI_TIMEOUT_SECONDS = float(os.environ.get("QWEN_OMNI_TIMEOUT_SECONDS", "300"))

MAX_TURNS_PER_SESSION = 1000
IDLE_SESSION_SECONDS = float(os.environ.get("IDLE_SESSION_SECONDS", str(2 * 3600)))
IDLE_CLEANUP_INTERVAL_SECONDS = 600

# ---------------------------------------------------------------------------
# 在线语音转写（WaveSpeed elevenlabs/scribe-v3）+ COS 中转
# 桶为私有读：编辑器用 STS 临时密钥直传，服务端用永久密钥签预签名 GET 供 WaveSpeed 拉取
# ---------------------------------------------------------------------------
WAVESPEED_API_KEY = os.environ.get("WAVESPEED_API_KEY", "")
WAVESPEED_BASE_URL = "https://api.wavespeed.ai/api/v3"
WAVESPEED_TRANSCRIBE_MODEL = "elevenlabs/scribe-v3"
WAVESPEED_POLL_INTERVAL_SECONDS = 2.0
WAVESPEED_TRANSCRIBE_TIMEOUT_SECONDS = float(
    os.environ.get("WAVESPEED_TRANSCRIBE_TIMEOUT_SECONDS", "900")
)

# 在线配乐生成（WaveSpeed wavespeed-ai/ace-music-v1-flash）
# 纯器乐时不传 lyrics；输出 48kHz 立体声，编辑器侧下载后入本地素材库
# 实测 30 秒配乐耗时约 8.5 分钟，轮询上限须留足余量；须小于 editor_bridge 中
# music.generate 的桥接超时（1200s），否则浏览器侧来不及下载入库就先被桥接超时掐掉
WAVESPEED_MUSIC_MODEL = "wavespeed-ai/ace-music-v1-flash"
WAVESPEED_MUSIC_TIMEOUT_SECONDS = float(
    os.environ.get("WAVESPEED_MUSIC_TIMEOUT_SECONDS", "900")
)

# 在线音效生成（WaveSpeed elevenlabs/sound-effects-v3），输出 MP3
WAVESPEED_SFX_MODEL = "elevenlabs/sound-effects-v3"
WAVESPEED_SFX_TIMEOUT_SECONDS = float(
    os.environ.get("WAVESPEED_SFX_TIMEOUT_SECONDS", "300")
)

# 在线配音与单次参考音频（Fish Audio）；模型固定在 fish_audio.py，前端不选择模型
FISH_API_KEY = os.environ.get("FISH_API_KEY", "")
FISH_BASE_URL = os.environ.get("FISH_BASE_URL", "https://api.fish.audio").rstrip("/")
FISH_REFERENCE_MAX_BYTES = 25 * 1024 * 1024

COS_SECRET_ID = os.environ.get("COS_SECRET_ID", "")
COS_SECRET_KEY = os.environ.get("COS_SECRET_KEY", "")
COS_BUCKET = os.environ.get("COS_BUCKET", "infer-w-1308091668")
COS_REGION = os.environ.get("COS_REGION", "ap-guangzhou")
# opencut 专用前缀，与 infer-web 的 infer-images/ 隔离；STS 临时密钥只放行本前缀
COS_TRANSCRIBE_PREFIX = "opencut-stt"
COS_STS_DURATION_SECONDS = 1800
# WaveSpeed 在提交后拉取音频，预签名 URL 需覆盖排队 + 下载时间
COS_SIGNED_URL_EXPIRED_SECONDS = 3600
