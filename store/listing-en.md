# Store Listing (English)

> Draft for the optional English listing. Contact email, GitHub profile and privacy URL are already filled in.

## Name

Bili SubNote — Subtitles & AI Notes for Bilibili

## Short description (≤ 132 chars)

Read and export Bilibili subtitles in a side panel, transcribe videos without captions, and build timestamped AI notes with your own screenshots.

## Detailed description

**Bili SubNote** adds a lightweight study panel to Bilibili video pages. Subtitles, screenshots and AI-generated notes live in one place, on the page you are already watching. No account or API key is sent to the developer.

### Features

- **Subtitle side panel**: lists CC / AI subtitles, click any line to seek, highlights and follows playback, supports search and inline correction.
- **Export**: export subtitles as SRT, VTT, TXT, Markdown or JSON.
- **Fallback transcription for videos without subtitles**: downloads the lowest-bitrate audio and transcribes it in segments with a Whisper-compatible endpoint (OpenAI, Groq, SiliconFlow, local faster-whisper / whisper.cpp) or the DeepSeek speech recognition API using your own key. Supports cancel, per-segment resume and automatic retries; results are cached per video.
- **Manual screenshots**: press `Alt+S` or click "Capture frame" to attach the current frame at the current timestamp with an optional note; screenshots persist per video and are managed in a dedicated tab.
- **Bring your own AI**: presets for DeepSeek, Qwen (DashScope), Zhipu GLM, Groq, OpenAI, SiliconFlow and local Ollama. Keys and settings stay in local extension storage.
- **Note workspace**: outlines, timeline, key points, Q&A cards, terms/exam points or a custom prompt; optional screenshots (with an optional vision model, or choose "never upload screenshots"); up to six history versions; one-click shorten / expand / rewrite as Q&A cards; manual Markdown editing.
- **Offline export**: self-contained HTML with embedded images and clickable timestamps that jump back to the video, or Markdown with embedded images.

### Notes

- The extension does **not** download videos and never uploads anything in the background.
- AI notes, vision and transcription require your own third-party API and may incur usage fees. Without any AI configuration, subtitles, export, manual screenshots and the no-AI HTML export still work.
- DeepSeek transcription returns plain text without per-sentence timestamps; timing is estimated per segment. Whisper-compatible endpoints provide sentence-level timestamps.
- Not affiliated with Bilibili. Use in accordance with Bilibili's terms of service.
- AI / transcription endpoints are requested per-origin when you save settings; manage them in the extension's "Permissions & Privacy" page.

### Privacy

Settings, API keys, screenshots, subtitle and note caches stay in your browser's local extension storage. There is no developer-operated server and no telemetry. See the privacy policy: `https://mylight-ai.github.io/bili-subnote-privacy/`

## Support

- Email: `https://github.com/mylight-ai`
- Homepage / issues: `https://github.com/mylight-ai`
