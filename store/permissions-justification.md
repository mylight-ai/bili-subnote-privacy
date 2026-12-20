# 权限用途说明（审核用）

> 提审时可直接复制对应段落填写到 Edge Partner Center / Chrome Web Store 的权限说明框。内容需与 `manifest.json` 保持一致；若后续修改权限，请同步更新本文件。

## 单一用途（Single purpose）

在哔哩哔哩视频页右侧展示当前视频的字幕列表，并允许用户导出字幕、手动截取当前画面，以及在用户自行配置的 AI 接口帮助下生成带时间戳与截图的个人学习笔记。

## 权限逐项说明

| 权限 / 主机 | 类型 | 为什么需要 | 何时触发 |
|---|---|---|---|
| `storage` | API 权限 | 本机保存用户设置、服务商/模型、API Key、截图、字幕与转写缓存、笔记历史。 | 用户保存设置、截帧、加载/转写字幕、生成笔记时 |
| `unlimitedStorage` | API 权限 | 截图（base64）、长视频字幕与断点续传的分段缓存可能超过普通存储配额。 | 同上 |
| `offscreen` | API 权限 | 在后台文档中下载音频、按 fMP4 分片重组、解码为 WAV 并逐段调用语音转写接口，避免用户切走页面时任务被中断。 | 用户点击「转写 / 语音转写生成字幕」后 |
| `declarativeNetRequestWithHostAccess` | API 权限 | B 站音频 CDN 会校验 `Referer`，而扩展页面发起的 fetch 默认不带 Referer 且脚本无法手动设置。用一条仅在内存会话中生效的规则，只为**本扩展自身发往 B 站音频 CDN** 的请求补充 `Referer: https://www.bilibili.com/`，用于下载当前视频的音频做语音转写。不拦截、不修改其它请求头，不改 `Origin`，不作用于其它网站。 | 用户点击「转写」前注册；浏览器会话结束自动失效 |
| `https://api.bilibili.com/*` | 主机权限 | 调用 B 站公开的视频信息、字幕轨、播放地址接口，获取当前视频标题、分 P、字幕列表与音频流地址。 | 打开视频页、点击转写时 |
| `https://*.hdslb.com/*` | 主机权限 | 下载 B 站返回的字幕 JSON 文件（`subtitle_url` 位于 hdslb CDN）。 | 加载字幕时 |
| `https://*.bilivideo.com/*`、`https://*.bilivideo.cn/*`、`https://*.akamaized.net/*`、`https://*.mountaintoys.cn/*`、`https://*.solseed.cn/*`、`https://*.szbdyd.com/*`、`https://*.biliapi.net/*` | 主机权限 | B 站音频/视频流可能返回的 CDN 与备用线路（`baseUrl` / `backupUrl`），仅在用户点击转写后下载当前视频音频时访问。其中部分为 B 站实际会下发的音频 CDN 域名；若审核认为过宽，可按实际返回域名收窄后重新验证转写。 | 用户点击「转写」时 |
| `http://localhost/*`、`http://127.0.0.1/*` | 主机权限 | 允许连接用户在本机运行的 Ollama、faster-whisper-server、whisper.cpp server 等本地 AI / 转写服务（用户可选，不是必须）。 | 用户把接口地址填为本机地址时 |
| `https://*/*`、`http://*/*`（**可选**主机权限） | optional_host_permissions | 用户可自行填写任意 OpenAI 兼容接口的地址（DeepSeek、通义、智谱、Groq、OpenAI、硅基流动等）。不在安装时授予；只保存了地址并不能访问，需在用户点击「保存设置 / 测试连接 / 生成笔记 / 转写」时按**具体域名**向用户申请（`chrome.permissions.request`），用户可拒绝；可在扩展「授权与隐私设置」页查看并撤销。 | 用户主动连接其填写的接口时 |

## 数据流说明

1. **B 站接口**在内容脚本中直接 `fetch`（`api.bilibili.com`），沿用用户当前浏览器的登录 Cookie，不把 Cookie 发送给开发者或任何第三方。
2. **字幕文件、AI 接口、转写接口**通过后台脚本 `fetch` 发出，仅用于把响应返回给扩展界面；扩展没有自有服务器。
3. **未授权行为**：`bgFetch` 在发请求前检查目标 origin 是否已授权，未授权的 AI/转写域名不会发出请求并会提示用户去授权页。
4. **远程代码**：无。所有 JS 均打包在扩展内，不从远程加载或执行脚本；对 AI 接口的调用只是数据请求（JSON / 表单），不执行返回内容。

## 数据收集与披露（对应商店隐私表单）

开发者不收集、不出售、不共享任何用户数据，也不使用统计 / 广告 / 崩溃上报 SDK。以下数据仅在用户主动操作时，由用户浏览器直接发往用户自行配置的第三方：

- 字幕文本：发送到用户填写的 AI 接口用于生成笔记；
- 截图：仅在用户配置视觉模型且未勾选「绝不上传截图」时发送；
- 音频分段：仅在用户同意上传说明后发送到用户填写的转写接口；
- API Key：仅保存于本机存储，并作为 `Authorization` 头发送给对应的接口地址。

## 审核沟通模板（如被问及 DNR 或可选主机权限）

> This extension only adds `Referer: https://www.bilibili.com/` to its own requests that fetch audio from Bilibili's CDN, because the CDN rejects requests without a Bilibili referer (HTTP 403). The rule is scoped by `initiatorDomains: [extension id]` and only targets Bilibili CDN domains returned by the player API; it is registered as a session rule at runtime and does not block or modify any other traffic.
>
> Optional host permissions are used because users may configure any OpenAI-compatible endpoint. We request access only for the specific origin the user entered, only after a user gesture, and provide a page to review and revoke granted origins.
