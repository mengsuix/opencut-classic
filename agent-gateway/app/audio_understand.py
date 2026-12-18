"""Qwen3.8-Omni 音频理解：主 agent 的音频 sidecar。"""

from openai import AsyncOpenAI

from . import config

AUDIO_SYSTEM_PROMPT = """你是剪辑助手的音频理解器。只依据输入音频回答，使用中文。
准确保留可辨识的语音原文与关键声音事件；无法辨认时明确说不确定，不编造，不推测画面。
一次输入可能包含多个带编号的样本。必须逐样本回答，每节以「样本 N（start–end 秒）」开头，不合并不同样本的内容。
默认说明语音内容、可判断的说话人与语气，以及音乐、音效、环境声；用户有特定关注点时优先回答该关注点。"""


async def understand(*, clips: list[dict], question: str = "") -> str:
    if not config.QWEN_OMNI_API_KEY:
        raise RuntimeError("未配置 QWEN_OMNI_API_KEY 或 DASHSCOPE_API_KEY")
    content = []
    for clip in clips:
        content.append({
            "type": "text",
            "text": (
                f"样本 {clip['index'] + 1}：原素材 {clip['start']:.3f}–{clip['end']:.3f} 秒"
            ),
        })
        content.append({
            "type": "input_audio",
            "input_audio": {"data": clip["audio_data"], "format": "wav"},
        })
    prompt = "请逐样本理解以上音频，并按样本编号和时间分别作答。"
    if question.strip():
        prompt += f"\n用户关注点：{question.strip()}"
    content.append({"type": "text", "text": prompt})

    client = AsyncOpenAI(
        base_url=config.QWEN_OMNI_BASE_URL,
        api_key=config.QWEN_OMNI_API_KEY,
        timeout=config.QWEN_OMNI_TIMEOUT_SECONDS,
    )
    try:
        response = await client.chat.completions.create(
            model=config.QWEN_OMNI_MODEL,
            messages=[
                {"role": "system", "content": AUDIO_SYSTEM_PROMPT},
                {"role": "user", "content": content},
            ],
            modalities=["text"],
            stream=False,
        )
        text = response.choices[0].message.content or ""
    finally:
        await client.close()
    if not text.strip():
        raise RuntimeError("Qwen 音频理解未返回任何内容")
    return text.strip()
