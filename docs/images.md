# 图片生成、编辑和变体

在上游配置中选好协议，把支持生图或改图的实际模型映射到同一个对外名称，例如 `illustration`。为下游 Key 绑定分组并允许使用该模型。模型目录只表示已配置的路由，具体操作还取决于上游模型。以下示例会调用真实上游，可能产生费用。

## 从 OpenAI 客户端调用

| 接口 | OpenAI 兼容上游 | Gemini 上游 |
| --- | --- | --- |
| `POST /v1/images/generations` | 传递原生 JSON 参数 | 文本转 `generateContent` |
| `POST /v1/images/edits` | 传递 JSON 或 multipart，支持蒙版 | 文本和参考图转 `generateContent`，不支持蒙版 |
| `POST /v1/images/variations` | 传递 multipart | 无对应操作 |

`openai`、`chat`、`responses` 三类站点的图片请求都使用原生 OpenAI Images 接口。客户端使用下游 Key 并提供 `model`，网关在发送前替换为上游模型名和凭据。不要把管理员令牌交给客户端。

```sh
export WG_BASE=http://127.0.0.1:8091
curl -sS "$WG_BASE/v1/images/generations" \
  -H "Authorization: Bearer $WG_API_KEY" -H 'Content-Type: application/json' \
  -d '{"model":"illustration","prompt":"画一片秋日银杏林","size":"1024x1024","n":1}'

curl -sS "$WG_BASE/v1/images/edits" -H "Authorization: Bearer $WG_API_KEY" \
  -F model=illustration -F 'prompt=把两张参考图里的建筑放在同一条街上' \
  -F 'image[]=@left.png;type=image/png' -F 'image[]=@right.jpg;type=image/jpeg'
```

单图可用 `image`，多图可重复 `image[]` 或 `image`。JSON 编辑请求支持 `images` 数组。下面的 `…` 需替换为完整的标准 Base64 编码。

```json
{"model":"illustration","prompt":"把背景换成海边","images":[{"image_url":"data:image/png;base64,…"}]}
```

转换到 Gemini 时遵循以下约束。

- 支持单次生成 `n=1`，编辑最多提交 16 张内嵌 PNG、JPEG 或 WebP。网关核对文件头及声明的 MIME 类型，不主动下载外部图片，不把远端 URL、文件 ID、蒙版或任意上游配置翻译为提示词。
- `size=auto` 或缺省时由模型选择尺寸。`1024x1024`、`1536x1024` 和 `1024x1536` 映射为 `1:1`、`3:2` 和 `2:3`。`1792x1024` 和 `1024x1792` 近似映射为 `16:9` 和 `9:16`。实际像素由上游决定，网关不会拉伸图片。
- `response_format` 可省略或填 `b64_json`。`quality`、`moderation` 和 `background` 支持缺省或 `auto`。指定其他未能映射的参数时跳过该候选站，以便有能力的原生站点处理。没有兼容站点时返回 400。
- 非流式结果在 `data[].b64_json` 中，`output_format` 标示图片格式。请求 `stream=true` 时，网关在收到完整图像后发出一条 `image_generation.completed` 或 `image_edit.completed` 事件。跨协议仅允许 `partial_images=0` 或省略。需要增量预览时请选择支持该功能的原生 OpenAI 上游。

## 从 Gemini 客户端调用

Gemini 站点保留 `generateContent` 或 `streamGenerateContent` 原生选项，禁止客户端指定远端云存储输出目录。要让 OpenAI 兼容站点也参与选路，显式指定 `responseModalities` 为 `["IMAGE"]`。仅提交一轮用户内容，可以包含多个文本段和 `inlineData` 参考图。纯文本发送至图片生成接口，有参考图时将图片按顺序作为 multipart 上传到编辑接口。不能转换的图片请求不会改发到文本聊天接口。

```sh
curl -sS "$WG_BASE/v1beta/models/illustration:generateContent" \
  -H "x-goog-api-key: $WG_API_KEY" -H 'Content-Type: application/json' \
  -d '{"contents":[{"role":"user","parts":[{"text":"山坡上的风车"}]}],"generationConfig":{"responseModalities":["IMAGE"],"imageConfig":{"aspectRatio":"3:2"}}}'
```

- 可省略 `imageConfig`，或使用 `imageSize=1K` 和 `aspectRatio` 为 `1:1`、`2:3`、`3:2`。其他画幅、多轮编辑、工具、图文混合输出和供应商专有设置请使用原生 Gemini 站点。
- 跨协议需要 OpenAI 上游输出 `b64_json`。仅返回下载 URL 的上游不兼容。响应以 `candidates[0].content.parts[].inlineData` 返回，流式入口在完成后发送一次包含 `finishReason` 的 SSE 数据。

## 计量和失败处理

图片调用沿用[分组调度](gateway-v3.md)和[下游计量](meter.md)。上游故障切换复用同一笔网关计量记录。上游可能独立收费，外部计费以供应商账单为准。转换时保留原始用量计数，未报告用量的图片模型可使用按次计价。Gemini 明确返回安全拒绝时停止重试。

下游推理请求体上限为 16 MiB，包含 multipart 边界和 Base64 开销。图片请求首个响应等待时间为 180 秒，单个 SSE 事件上限 16 MiB，非流式上游响应上限 64 MiB。网关不保存提示词和图片内容到计量记录。

可运行 `cargo test --locked --offline --lib proxy::integration::image_tests`，测试仅使用回环地址和临时数据库。接口字段详见 [OpenAI 图片生成](https://developers.openai.com/api/reference/resources/images/methods/generate)、[OpenAI 图片编辑](https://developers.openai.com/api/reference/resources/images/methods/edit) 与 [Gemini GenerateContent](https://ai.google.dev/api/generate-content)。
