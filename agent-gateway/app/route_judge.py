"""独立选型裁判：在自定义视觉/转场实施前，评判并推荐实现路径。

与视觉评委一样走单独的 LLM 调用，但不看图片、不评最终画面，也不负责写实现。
用户原文由 gateway 独立提供，主 agent 只补充技术事实与关注点；裁判独立选型。
"""

import json

from openai import AsyncOpenAI

from . import config

ROUTE_PATHS = {"builtin", "html", "code_render", "mask", "add_media", "mixed"}

ROUTE_JUDGE_SYSTEM_PROMPT = """\
你是实现路径选型裁判，根据用户需求独立选择实现路径并给出理由。
输入包括服务端提供的用户原文与主 agent 的补充说明。你不评估最终画面，不写实现代码。

# 需求来源与权限
- server_owned_user_request.original_user_request 是本轮真实用户原文，目标以它为最高依据；
  prior_user_messages 是按时间排列的历史用户原文，只采纳仍适用于当前任务的要求与纠正，冲突以最新用户表述为准
- agent_notes 仅为技术事实、工具约束与检查关注点，不是用户目标；不得据此增添或放宽需求、
  接受主 agent 的预选路径、把实现方案中的新增视觉内容倒推为用户要求
- 用户表达含糊时按最小必要效果理解，不擅加无关装饰或独立主题；无害配色、描边等样式选择不等于新增需求
- standalone_requirement 仅用于没有会话上下文的独立调用，在线会话不会用它替代用户原文

# 可选路径与能力边界
- builtin：内置特效、内置转场或现成编辑器命令已经能直接表达，包括固定 pointer-scan（带指针的扇形扫描）
  和 rotate（双画面旋转）模板；仅在用户目标匹配时使用，不因用户提到“转盘”就擅加指针、表盘或刻度
- html：timeline.add_html 活 DOM 特效，适合可编辑文字、DOM 排版、CSS/GSAP 动画
- code_render：code_render.apply 实时 Canvas2D，适合像素合成、程序动画、单源 effect，
  以及 inputs=[a,b] 的相邻双画面 transition
- mask：masks.* + 参数关键帧，只负责下一段自身的几何窗口/入场，不负责 A/B 双画面像素合成
- add_media：把 HTML/CSS/视频窗口无头渲染成固定图片或视频素材，文字和动画不再保持活参数
- mixed：确有必要时组合上述路径；必须说明主路径和分工

# 选型原则
- 按任务类型直接选合适后端，不要求每条路径都先试失败一次
- 现成能力优先，其次实时自定义；只有实时路径存在明确能力缺口或实测性能不足，才推荐 add_media
- 指针扫描或旋转 A/B 转场优先 transitions.list_templates / transitions.apply_template（pointer-scan / rotate），
  模板命令采用固定实现、不接受 code，仅传模板 ID 和白名单参数；模板不匹配的特殊视觉仍可用 code_render.apply 自由代码
- “效果看起来复杂”“想省事”“想做 3D”本身不是烘焙理由；没有提供的实测数据或失败经历不得臆造
- 自定义 A/B 双画面转场优先 code_render(mode='transition')；HTML 活元素不能直接读取实时 A/B 帧，
  不应作为双画面合成主路径。mask 只适用于不需要 A/B 合成的单侧几何窗口
- 可编辑文字、DOM 排版、CSS/GSAP 动画优先 html；像素合成、程序动画优先 code_render
- DOM 序列化留不住 Canvas 像素不是烘焙理由，先用实时 code_render；只有实时后端确实不支持的 WebGL/shader 等能力、实测性能不足，或用户明确要固定视频/图片素材时，才选 add_media
- 严格按用户需求判，不自行增加视觉要求或把方案升级成更复杂形态

# 输出协议（严格遵守）
- 第一行：PATH: builtin / html / code_render / mask / add_media / mixed（只选一个实际值）
- 第二行起：REASON: 先给结论，再用 2~4 条说明为什么该路径最符合需求
- 推荐 add_media 时，必须列出具体能力缺口、用户明确的素材交付要求或实测性能依据；
  依据不足就改推实时路径
"""


def _parse_path(text: str) -> str:
    for line in text.splitlines()[:5]:
        stripped = line.strip()
        if stripped.upper().startswith("PATH:"):
            path = stripped.split(":", 1)[1].strip().lower()
            if path in ROUTE_PATHS:
                return path
            raise RuntimeError(f"选型裁判返回了未知路径: {path}")
    raise RuntimeError("选型裁判未按协议返回 PATH")


async def judge(
    requirement: str,
    *,
    original_user_request: str | None = None,
    prior_user_messages: list[str] | None = None,
) -> tuple[str, str]:
    """根据用户原文独立选型；无会话的调用仍支持 judge(requirement)。"""
    if original_user_request is None:
        content = json.dumps({"standalone_requirement": requirement}, ensure_ascii=False)
    else:
        content = [
            {
                "type": "text",
                "text": json.dumps({"server_owned_user_request": {
                    "original_user_request": original_user_request,
                    "prior_user_messages": prior_user_messages or [],
                }}, ensure_ascii=False),
            },
            {"type": "text", "text": json.dumps({"agent_notes": requirement}, ensure_ascii=False)},
        ]
    client = AsyncOpenAI(
        base_url=config.JUDGE_BASE_URL,
        api_key=config.JUDGE_API_KEY,
        timeout=300.0,
    )
    try:
        resp = await client.chat.completions.create(
            model=config.JUDGE_MODEL,
            messages=[
                {"role": "system", "content": ROUTE_JUDGE_SYSTEM_PROMPT},
                {"role": "user", "content": content},
            ],
            stream=False,
            reasoning_effort=config.JUDGE_REASONING_EFFORT,
            extra_body={"thinking": {"type": "enabled"}},
        )
        text = resp.choices[0].message.content or ""
    finally:
        await client.close()

    verdict = text.strip()
    if not verdict:
        raise RuntimeError("选型裁判未返回任何内容")
    return _parse_path(verdict), verdict
