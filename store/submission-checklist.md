# 上架提交清单（Edge Add-ons 优先，Chrome Web Store 可选）

> 目标：把当前 v1.6.0 提交到 Microsoft Edge Add-ons。联系邮箱与 GitHub 主页已填写；privacy 静态页已备好，只需创建仓库并开启 Pages。

## 阶段 0：发布前你需要提供的两样东西

1. **联系邮箱**：填到 `PRIVACY.md` 第 60 行（以及商店「支持邮箱」）。建议用一个长期可用、能收审核邮件的邮箱。
2. **公开主页 / 问题反馈地址**：填到 `PRIVACY.md` 第 61 行。可以是 GitHub 仓库地址，或一个简单的个人页面；没有的话用 GitHub Issues 地址最简单。

## 阶段 1：把隐私政策放到公开地址（约 5 分钟）

已经准备好可直接上传的静态页：`privacy-site/index.html`（样式化隐私政策，含联系邮箱与主页），目标地址为 `https://mylight-ai.github.io/bili-subnote-privacy/`，并已写入 `store/` 文案。

1. 用 GitHub 账号 **mylight-ai** 登录，打开 `https://github.com/new`，新建**公开**仓库，仓库名填 `bili-subnote-privacy`；不要勾选 README / Add .gitignore / license，点 `Create repository`。
2. 在空仓库页面点 `uploading an existing file`，把 `privacy-site/index.html` 拖进去，在下方填提交说明（如 `add privacy policy`），点 `Commit changes`。
3. 打开仓库的 `Settings → Pages`：`Build and deployment` 的 Source 选 `Deploy from a branch`，Branch 选 `main`，目录 `/ (root)`，点 `Save`。
4. 等 1–2 分钟，在无痕窗口打开 `https://mylight-ai.github.io/bili-subnote-privacy/`；能正常看到隐私政策即可。
5. 商店后台的「隐私政策 URL」直接填 `https://mylight-ai.github.io/bili-subnote-privacy/`（如果 GitHub 账号尚未开启 Pages 或仓库名不同，请把实际链接替换到 `store/listing-zh.md`、`listing-en.md`、`privacy-practices.md`）。
6. 可选：把 `PRIVACY.md` 也上传到同一仓库根目录，方便别人查看 Markdown 源文件；不要上传 API Key、截图或其它个人文件。

## 阶段 2：准备商店物料

- [ ] 按 `store/screenshot-guide.md` 拍 3–5 张 1280×800 截图，放入 `store/screenshots/`
- [ ] 可选：制作 440×280 小宣传图（Chrome 需要；Edge 可选）
- [ ] 复制 `store/listing-zh.md` 到后台对应字段（名称、简短描述、详细描述、分类、关键词、更新日志）
- [ ] 复制 `store/permissions-justification.md` 填写逐项权限用途
- [ ] 按 `store/privacy-practices.md` 回答隐私权规范表单
- [ ] 检查 `manifest.json` 的 `version` = 1.6.0，`description` 长度 82（< 132）

## 阶段 3：Edge Add-ons 提审

1. 打开 `https://partner.microsoft.com/dashboard/microsoftedge/overview`，用 Microsoft 账号注册开发者（个人免费）。
2. 「新建扩展 / New extension」→ 上传 `bili-subnote-extension.zip`（**不是**外层文件夹，zip 根目录应直接是 `manifest.json`）。
3. 按提示填写：
   - 名称、简短描述、详细描述（中文；可再填英文）
   - 分类：生产力 / Productivity
   - 语言：中文（简体）
   - 隐私政策 URL：阶段 1 的公开地址
   - 支持邮箱：3370237188@qq.com
   - 截图：3–5 张；图标自动读取 manifest 的 128px 图标
   - 权限说明：按 `permissions-justification.md` 粘贴
4. 提交审核，等待邮件（通常几个工作日；首次可能被要求解释 `declarativeNetRequestWithHostAccess` 或可选主机权限，用 `permissions-justification.md` 末尾英文模板回复）。
5. 审核通过后扩展会出现在 Edge 加载项商店，可分享商店链接。

## 阶段 4：Chrome Web Store（可选，之后再做）

1. 注册 Chrome 开发者账号（一次性 $5）。
2. 上传同一个 `bili-subnote-extension.zip`，填写与上面相同的信息；隐私权规范按 `privacy-practices.md` 填写。
3. 审核通常 1–3 天；若遇到"权限过宽"提示，附上权限说明。

## 提交前最后自检

- [x] `PRIVACY.md` 联系邮箱与主页已填（3370237188@qq.com / https://github.com/mylight-ai）
- [x] GitHub 公开仓库 `bili-subnote-privacy` 已创建、上传 `privacy-site/index.html` 并开启 Pages；已确认 https://mylight-ai.github.io/bili-subnote-privacy/ 返回 200（2026-12-20 22:21）
- [ ] zip 解压后加载到 Edge 能正常出现面板（版本号 1.6.0）
- [ ] 商店文案没有"下载视频/破解/去广告"等表述；明确与 B 站官方无关
- [ ] 已在真实 Edge 完成一轮验收（字幕、截图、转写、生成笔记、授权流程）
