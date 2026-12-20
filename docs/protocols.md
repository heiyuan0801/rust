# 推理协议与资源访问

客户端使用绑定分组的下游 Key。可在 `Authorization: Bearer …`、`x-api-key`、`x-goog-api-key` 中选一种传入。URL 中的 `key` 不用于认证。请先读取 `GET /v1/models`，确认要调用的外部模型名。下列例子会调用上游并可能产生费用。

```sh
export WG_BASE=http://127.0.0.1:8091
curl -N "$WG_BASE/v1/messages" -H "x-api-key: $WG_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"model":"assistant","max_tokens":256,"stream":true,"messages":[{"role":"user","content":"你好"}]}'
curl -N "$WG_BASE/v1beta/models/assistant:streamGenerateContent?alt=sse" \
  -H "x-goog-api-key: $WG_API_KEY" -H 'Content-Type: application/json' \
  -d '{"contents":[{"role":"user","parts":[{"text":"你好"}]}]}'
```

## 上游协议选择

站点配置中的 `options.protocol` 决定请求的上游格式。指定外部模型别名时，网关先按别名鉴权、选路和计量，发出请求时再改为上游实际模型名。返回结果中的标准模型字段会还原为客户端使用的名称。

| protocol | 对话请求的上游入口 | 上游认证 |
| --- | --- | --- |
| `openai` | Responses 请求发到 `/v1/responses`，其余对话发到 `/v1/chat/completions` | Bearer |
| `chat` | 统一发到 `/v1/chat/completions`，供仅支持 Chat 的上游使用 | Bearer |
| `responses` | 统一发到 `/v1/responses` | Bearer |
| `anthropic` | `/v1/messages` | `x-api-key`，固定 `anthropic-version: 2023-06-01` |
| `gemini` | 将站点地址末尾的 `/v1` 换为 `/v1beta`，追加模型名和生成动作 | `x-goog-api-key` |

例如，客户端使用 Responses，上游只提供 Chat 时，在上游的协议选项中选择 `chat`。客户端仍请求 `/v1/responses`，网关把请求转为 Chat，再把返回值还原为 Responses 的 JSON 或流式事件。默认的 `openai` 保留上游原生 Responses 接口。跨协议发送到 Responses 的请求显式设置 `store: false`，需要客户端携带完整历史。

上游只接收新建的协议头和站点配置的额外头。Cookie、客户端认证头和查询串不透传。Gemini 流式请求固定使用 `alt=sse`。需要会话固定时可传 `x-session-id`、`session_id`、`session-id`，或使用请求中的 `user`、`metadata.user_id`、`prompt_cache_key`。调度只缓存摘要，详见[配置](gateway-v3.md)。

## 对话、流与工具

- POST `/v1/chat/completions`、`/v1/responses`、`/v1/messages` 支持普通 JSON 和 `stream: true` 的 SSE。POST `/v1beta/models/{model}:generateContent` 与 `…:streamGenerateContent` 从路径读取模型与动作。Gemini 路径中的模型名仅使用英文字母、数字、点、下划线和短横线，不在请求体重复传 `model` 或 `stream`。
- 以上入口可以跨协议转换系统指令、文本、内嵌 base64 图像、函数声明、函数选择、工具调用和工具结果。支持常用的温度、top-p 和输出长度限制。转换到 Anthropic 时缺省输出上限为 4096。文本增量逐段发送，工具参数按调用索引收齐、验证为 JSON 对象后输出，支持并行调用。
- 转换以单候选为限。供应商特有选项、推理块、细粒度采样和缓存控制无法完整映射。仅在同协议上游使用依赖这些特性的请求。跨协议不支持任意外链图片、托管工具、远端会话引用、后台生成或存储会话。原生请求也会检查资源权限，拒绝未管理的向量库、文件搜索、容器、已有提示模板、Gemini 文件 URI 等引用。
- 站点目录与 Key 权限决定可用模型。GET `/v1beta/models` 返回相同范围的 Gemini 格式列表。兼容前缀有 `/gemini/v1beta`、`/gemini/v1` 和 `/anthropic/v1`。Anthropic 前缀开放 messages、messages/count_tokens 和 models。
- 网关仅在首次输出前尝试后续候选。普通请求首个可交付事件超时为 60 秒，图片接口和 Gemini 生图放宽至 180 秒，后续事件空闲超时为 120 秒。上游在流中返回错误、超时或缺少终止标记时直接中断，避免在已输出内容后重放。Chat 的 finish_reason 和 Gemini 的 finishReason 允许接收尾随用量后正常结束。上游错误正文、凭据原文和敏感自定义头的已知值不会作为诊断信息返回。
- HTTP 请求体、WebSocket 消息与单个 SSE 事件上限各为 16 MiB。非流式响应、下载和跨协议转换累计输入流上限各为 64 MiB。原生 SSE 逐帧转发。JSON 可能重新编码，依赖原始字节签名的请求不适用。

### 跨协议字段与边界

| 用途 | Chat | Responses | Anthropic | Gemini |
| --- | --- | --- | --- | --- |
| 系统指令 | `system`、`developer` 消息 | `instructions` | `system` | `systemInstruction` |
| 输出上限 | `max_completion_tokens` 或 `max_tokens` | `max_output_tokens` | `max_tokens` | `generationConfig.maxOutputTokens` |
| JSON Schema | `response_format.json_schema` | `text.format` | `output_config.format` | `responseJsonSchema` 或常见 `responseSchema` |
| 推理强度 | `reasoning_effort` | `reasoning.effort` | `output_config.effort` | `thinkingConfig.thinkingLevel` |

- 推理强度的通用取值是 low、medium 和 high。网关按目标协议调整大小写，实际支持范围由模型决定。供应商的思考预算、签名和密文不作为其他模型的历史正文重放。
- 网关单独处理上游已经返回的公开摘要。Chat 使用 `reasoning_content` 扩展，Responses 使用 `reasoning` 输出项的 `summary`，Gemini 使用带 `thought` 标志的文本。转成 Responses 流时摘要集中在收尾阶段发送。转成 Anthropic 时只输出答案及工具调用，不生成带签名的思考块。
- Gemini 的字段位于 `generationConfig` 下。常见请求字段支持驼峰和下划线命名。转换旧式 `responseSchema` 时会处理大写类型、嵌套属性、数组和 nullable，跳过属性排序提示。JSON Schema 仍需满足目标供应商支持的子集。纯 `json_object` 模式只在 Chat、Responses 和 Gemini 之间转换，目标为 Anthropic 时请提供明确的 schema。
- 多次并行调用保留独立 ID。Gemini 历史未带 ID 时，按函数名与调用顺序匹配结果。跨协议限制为单候选，Gemini 的 `allowedFunctionNames` 最多接受一个名称。跨协议发送到 Gemini 时不保证强制串行调用。输出为音频或其他非文本内容时请使用目标站原生接口，图片生成和编辑另见[图片接口](images.md)。
- 对于上游明确返回的内容拒答或长度截断，网关保留对应结束状态。跨协议的 Chat 流请求带 `stream_options.include_usage: true` 时，会在结束原因之后、`[DONE]` 之前收到单独的 `choices: []` 用量事件。缓存读写以及 Gemini 思考 token 按计量服务的累计快照换算，不把流尾的完整快照重复累加。排查实际费用时以[用量账本](meter.md)为准。

## 图片入口

OpenAI 与 Gemini 可互转图片生成和编辑。蒙版和变体需要原生支持，见[图片接口及限制](images.md)。

## 其他同协议入口

以下路径以 `/v1` 为前缀，默认使用 POST 和 OpenAI 兼容上游。只开放表中操作，不支持任意远端 URL 或自定义路径。实际模型和站点还须支持对应接口。

| 类别 | 路径与格式 |
| --- | --- |
| 向量、排序、分类 | `/embeddings`、`/rerank`、`/moderations`、`/decisions`、`/systemone` |
| 搜索与补全 | `/alpha/search`、`/search`、`/completions`，补全支持流式 |
| [图片](images.md) | `/images/generations`，`/images/edits` 支持 multipart 或带 images 数组的 JSON，`/images/variations` 使用 multipart |
| 音频 | `/audio/speech` 返回音频，`stream_format: "sse"` 时使用 SSE。转录 `/audio/transcriptions` 和翻译 `/audio/translations` 使用 multipart |
| 文件 | `/files` 使用 multipart。支持列表、详情、下载和删除 |
| 视频 | `/videos` 接收 JSON 或 multipart，`/videos/{id}/remix` 接收 JSON。支持列表、详情、下载和删除 |
| Responses | `/responses/compact`、`/responses/{id}/cancel`、GET 和 DELETE `/responses/{id}`、GET `/responses/{id}/input_items` |
| Anthropic | `/messages/count_tokens` 仅发给 Anthropic 站点 |

另有 `/jina/v1/embeddings`、`/jina/v1/rerank` 和 `/typesafe/v1/systemone`。Gemini 站点另支持 `/v1beta/models/{model}:countTokens`、`…:embedContent` 与 `/v1beta/interactions`，以及 GET、DELETE `/v1beta/interactions/{id}`。不开放托管 agent。

## 文件和视频

multipart 必须包含一个非空 `model` 文本字段，作为路由和权限依据。上传文件给上游的 `/files` 时会移除此字段。上传和音频请求使用 `file`，图像编辑使用 `image` 或多个 `image[]`，可附 `mask`，视频可附 `input_reference`。文件要有文件名、非空内容，文件名不能含路径分隔符、控制字符或双引号。请求会重建 multipart 边界。

```sh
curl "$WG_BASE/v1/files" -H "Authorization: Bearer $WG_API_KEY" \
  -F model=assistant -F purpose=user_data -F file=@example.txt
curl "$WG_BASE/v1/files?model=assistant" -H "Authorization: Bearer $WG_API_KEY"
```

- GET `/v1/files?model=…`、`/v1/videos?model=…` 仅列本地已登记且当前可访问的资源。可传 `limit`（1–100）和 `after`（上页末尾 ID）。列表按 ID 排序，不访问全站文件目录。
- GET 或 DELETE `/v1/files/{id}`、`/v1/videos/{id}` 使用原始模型。GET `…/{id}/content` 作为附件下载。创建、删除、视频重混、取消等操作一旦发出便不自动重试。
- 资源 ID 仅允许字母、数字、下划线和短横线。网关将 ID 绑定到下游 Key、分组、外部模型、上游模型、站点、实际地址和上游凭据指纹，不保存上传内容。后续直接读取、下载、删除及请求内的 `file_id`、`previous_response_id` 等引用都要匹配该绑定。换组、改别名映射、上游换密钥或切换镜像可能导致旧资源不可再访问。
- 文件上传、查询、下载、删除和取消会检查请求配额、RPM、并发和权限，不重复收取历史用量。生成和重混按实际请求计量，跨站重试共用一次计量。无令牌用量的音频、图片、视频等可使用按次定价。详见[计量说明](meter.md)。

## WebSocket

- GET `/v1/responses` 与 `/backend-api/codex/responses` 使用认证后的 WebSocket。每次发送 `{"type":"response.create","model":"assistant","input":"你好"}` 都会重新授权。网关使用 HTTP SSE 调用上游，每条 JSON 事件转为独立文本消息。一次只处理一个生成请求，处理中收到新建请求返回 409，`response.cancel` 可中止当前请求。支持回传 `stream_id`，不并发复用不同通道。
- Codex 可发 `generate:false` 做本地预热。连接仅保留最近一次预热内容，必须使用相同模型和 stream_id 引用该预热 ID。预热检查权限和请求配额，不产生上游生成费用。普通 POST `/backend-api/codex/responses` 和 `/backend-api/codex/responses/compact` 也可使用。
- GET `/v1/realtime?model=…`、`/qwen/v1/realtime?model=…` 使用 OpenAI 站点的原生 WebSocket，握手成功后固定站点和凭据。仅转发受支持的 JSON 文本事件，支持显式 `response.create`、取消、会话设置、对话条目和音频缓冲。先关闭自动语音分段并等待上游确认，再上传音频。禁止在会话中换模型、开启自动回复或另行启用转录。每个 response.done 结算一轮，下一轮重新核验站点、凭据与配额。没有逐轮完成事件的 `/v1/realtime/translations` 在正常结束时按会话结算。实际用量需上游返回对应计数。
- 未覆盖供应商专有 WebSocket 扩展、二进制音频帧、WebRTC 或在途连接热切换。流中异常和客户端断开会释放调度槽，未确定金额按计量策略处理。

### 协议字段参考

字段及事件名称参照 [OpenAI Responses 流事件](https://developers.openai.com/api/reference/resources/responses/streaming-events)、[Anthropic 结构化输出](https://platform.claude.com/docs/en/build-with-claude/structured-outputs) 和 [Gemini generateContent](https://ai.google.dev/api/generate-content)。可用参数仍取决于模型和上游实现。

## 验证

`cargo test --offline --locked --lib proxy` 使用临时数据库和回环模拟上游，覆盖文本、工具和 SSE 转换、鉴权、密钥回显、上传、视频处理、资源隔离、首输出前切站、断流、Codex 预热、Realtime 和多轮计量。测试不需要真实上游凭据。单独执行 `cargo test --offline --locked --lib proxy::integration::conversion_tests` 可验证四种协议之间的常用字段、流式收尾、并行工具、拒答、计量和 Chat 专用站点。
