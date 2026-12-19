---
name: speech-generation
description: 本 skill 用于 OpenCut 的文本生语音。用户要求配音、旁白、调整语速、获取词级时间戳、用参考音频，或用“轻柔女声”等文字描述单次设计音色时，先读取本 skill。官方音色使用 referenceId，素材参考音频使用 referenceAssetId + referenceText，文字设计使用 voiceDescription；均不创建云端持久音色。
---

# 配音与单次参考音频

通过 Fish Audio `s3-pro` 创建单说话人配音。可以使用官方音色，也可以每次从素材库选择参考音频并填写逐字稿，单次指定声音。配音生成后自动入素材库，并插入音频轨的播放头位置。

**不创建云端持久音色。** 不提供克隆音色创建、列表、重命名或删除能力，也不调用 Fish 音色的创建、重命名或删除接口。

## 能力边界

- `referenceId`：官方音色 ID，来自 `speech.list_voices`。
- `referenceAssetId`：素材库中的音频素材 ID，用于单次指定声音；与 `referenceId` 互斥。
- `referenceText`：参考音频的准确逐字稿，使用 `referenceAssetId` 时必填。
- `voiceDescription`：文字音色描述，最多 2000 字符，用于无参考音频时单次设计音色。
- `language`：`voiceDescription` 的预览语言提示，默认 `zh`，英文内容可用 `en`。
- 官方 `referenceId`、素材 `referenceAssetId`、文字 `voiceDescription` 三种方式必须且只能选一种。
- `text`：待朗读文案，1–20000 字符。
- `direction`：可选自然语言语气指导，最多 200 字符，默认空串。
- `format`：`mp3` 或 `wav`，默认 `mp3`。
- `speed`：语速倍率，0.5–2.0，默认 1。
- `includeTimestamps`：是否返回词级时间戳，默认 `false`。
- `name`：可选素材名，默认 `配音 HHMMSS`。
- 不覆盖多说话人、实时流式、PCM/Opus、音量或其他结构化韵律参数；不要编造参数。

## 调用前确认

- 配音按文本与语气指导的 UTF-8 字节计费，价格为 `$15 / 100 万字节`；中文通常每字 3 字节。
- 真实生成前，用一段自然的口语向用户确认，不贴 JSON、参数表或字段名。说清楚「读什么内容、用什么声音、什么语气、有哪些非默认设置和估算费用」，让用户不看技术文档也能明白。
- 必须展示完整待朗读文案和音色方式：官方音色说音色名，素材参考音频说素材名，文字设计直接说音色描述。不要只写「按之前那个声音」或「生成一段配音」。
- `direction` 有值时，用「语气轻柔克制」「用新闻播报的感觉」等自然表达；没有语气指导就省略，不要写「direction 为空」。
- 只展示非默认设置：`speed` 不为 1 时说几倍速，`format` 为 WAV 时特别说明，`includeTimestamps` 为 true 时说会返回词级时间戳，`language` 非中文预览时说明预览语言。
- 默认 MP3、1 倍速、不返回时间戳、中文预览和自动素材名都不展示，不要为了显得完整而逐项罗列。
- 文字设计要明确告诉用户会多一次 Voice Design 调用；参考音频要说明会本次上传素材及逐字稿，并取得使用权确认。
- 费用估算清楚后再问「确认后生成，可以吗？」，得到明确同意才调用。用户最初那句配音需求不是确认；修改文案、声音或参数后，重新用自然语言确认一遍。

官方音色且全部走默认设置的示例：

> 这次会用官方音色「温和女声」读这段旁白：「……」。预计费用约 $0.0005，确认后生成，可以吗？

素材参考音频且有非默认设置的示例：

> 这次会用素材「参考.wav」里的声音读：「……」，语气轻柔克制，语速 0.9 倍，输出 WAV，同时返回词级时间戳。参考逐字稿是「……」。预计费用约 $0.0005，确认后生成，可以吗？

文字设计音色的示例：

> 这次会先按「轻柔温和的年轻女声」设计一个声音，再用它读：「……」，语气温柔克制。会比普通配音多一次 Voice Design 调用，配音费用估算约 $0.0005。确认后生成，可以吗？

- 使用参考音频时，每次生成都会把音频和逐字稿上传给语音服务。先确认用户有权使用该音频；不得假定授权。
- 参考音频建议使用约 10–30 秒、清晰、单人说话、无明显背景音乐和噪声的 WAV、MP3 或 FLAC，文件不能超过 25 MB。逐字稿必须准确对应音频内容，不要把待生成的新文案误填为逐字稿。

## 使用官方音色

1. 调用 `speech.list_voices`，从 `official` 中选择音色，原样使用返回的 `id`，不要猜测或编造。
2. 确认参数和费用后调用：

   ```
   execute_command("speech.generate", {
     "text": "欢迎来到本期节目。",
     "referenceId": "official-voice-id",
     "direction": "warm, composed documentary narration",
     "format": "mp3",
     "speed": 1,
     "includeTimestamps": false,
     "name": "节目开场旁白"
   })
   ```

## 使用单次参考音频

1. 用 `get_editor_state` 的 `mediaAssets` 找到 `type: "audio"` 的参考素材并取 `id`。素材不在库中时，先请用户导入，不要伪造 `referenceAssetId`。
2. 展示参考素材和逐字稿，确认用户有权上传和使用。
3. 调用 `speech.generate`，不要传 `referenceId`：

   ```
   execute_command("speech.generate", {
     "text": "这是一段需要朗读的新文案。",
     "referenceAssetId": "audio-asset-id",
     "referenceText": "这是参考音频里实际说出的逐字内容。",
     "direction": "warm, composed narration",
     "format": "mp3",
     "speed": 1,
     "includeTimestamps": false,
     "name": "参考音频旁白"
   })
   ```

每次生成都独立上传参考音频，不创建云端音色。需要再次使用相同声音时，重复提供同一素材和逐字稿。

## 使用文字描述设计音色

没有参考音频、只有“轻柔女声”等描述时，使用 `voiceDescription`。先用无状态的 `voice-design-1` 生成一个候选音频，再把候选音频用于本次 `references`，不创建持久音色。

   ```
   execute_command("speech.generate", {
     "text": "这是一段需要朗读的新文案。",
     "voiceDescription": "轻柔温和的年轻女声，吐字清晰，适合纪录片旁白",
     "language": "zh",
     "direction": "温柔、克制",
     "format": "mp3",
     "speed": 0.9,
     "includeTimestamps": false,
     "name": "轻柔女声旁白"
   })
   ```

- `voiceDescription` 决定“谁在说”的声音特征；`direction` 只补充“怎么说”的表演方式，两者不要混用替代。
- 文字设计会额外调用一次 Voice Design，产生额外等待和费用，固定只生成一个候选，不要为了挑选而重复生成。
- `language` 是候选预览文本的语言提示，不改变最终文案内容。默认 `zh`，英文预览使用 `en`。
- 同一种描述再次生成仍可能得到不同声音；需要稳定复用时，优先官方音色或固定参考素材。

## 调整语速

- 使用 Fish 原生 `speed`，不要改用时间线变速代替模型生成参数。
- 慢速清晰旁白可用 0.75–0.9；加快信息密度可用 1.1–1.5。仅在用户有明确目标时调整，不要自行反复生成比较。
- 语速会改变实际音频时长，以返回的 `duration` 为准。

## 获取词级时间戳

设置 `includeTimestamps: true`，官方音色、单次参考音频和文字设计音色均可使用：

   ```
   execute_command("speech.generate", {
     "text": "Hello world.",
     "referenceId": "official-voice-id",
     "format": "wav",
     "speed": 1.25,
     "includeTimestamps": true,
     "name": "带时间戳的旁白"
   })
   ```

返回在 `{ assetId, name, duration, trackId }` 外增加：

   ```
   "timestamps": [
     { "text": "Hello", "start": 0, "end": 0.5 },
     { "text": "world", "start": 0.5, "end": 1.1 }
   ]
   ```

- `start` / `end` 单位为秒，相对于生成音频的 0 秒起点，不是项目时间线的绝对时间。
- 映射到已落轨元素时，加上该元素的 `startTime`。
- 时间戳可用于后续字幕或高亮，但本命令不自动创建字幕轨。
- 纯标点、声音标签等内容可能没有词级对齐，返回空数组是合法结果，不要补造时间。

## 返回与汇报

- 如实汇报素材名、实际时长和落轨信息；开启时间戳时说明返回数量及时间基准。
- 不要声称试听过或评价音质。

## 失败处理

- `语音服务尚未配置`：说明服务端缺少 Fish Audio 配置，不要反复重试。
- 素材不存在或不是音频：重新读取 `mediaAssets`，不要改用其他素材代替。
- 授权缺失：停止使用参考音频，先取得明确授权。
- 文件过大、格式不支持、逐字稿缺失、文案或语速越界：调整输入后再调用。
- 同时传多个音色方式：官方 `referenceId`、素材 `referenceAssetId`、文字 `voiceDescription` 只能保留一种。
- 429：语音服务繁忙，稍后重试，不要并发重复提交。
- 生成超时：先用 `get_editor_state` 检查是否已经生成并入轨，避免重复扣费或重复落轨。
