# 上架提交清单（Edge Add-ons 优先，Chrome Web Store 可选）

> 目标：把当前 v1.6.0 提交到 Microsoft Edge Add-ons。所有带 `<...>` 的字段需要你提供真实信息。

## 阶段 0：发布前你需要提供的两样东西

1. **联系邮箱**：填到 `PRIVACY.md` 第 60 行（以及商店「支持邮箱」）。建议用一个长期可用、能收审核邮件的邮箱。
2. **公开主页 / 问题反馈地址**：填到 `PRIVACY.md` 第 61 行。可以是 GitHub 仓库地址，或一个简单的个人页面；没有的话用 GitHub Issues 地址最简单。

## 阶段 1：把隐私政策放到公开地址（约 10 分钟）

以 GitHub Pages 为例：

1. 在 GitHub 新建一个公开仓库（例如 `bili-subnote-privacy`），把根目录的 `PRIVACY.md` 上传到仓库；建议同时把 `store/` 之外的 `PRIVACY.md` 改名为 `index.md` 或保留 `PRIVACY.md` 均可。
2. 仓库 `Settings → Pages`：Source 选 `Deploy from a branch`，分支 `main`，目录 `/ (root)`，保存。
3. 等 1–2 分钟后，在无痕窗口打开 `https://<你的用户名>.github.io/<仓库名>/PRIVACY` （或 `.html`），确认能看到正文。
4. 把最终 URL 填入：
   - 商店后台「隐私政策 URL」
   - `store/listing-zh.md` / `listing-en.md` / `privacy-practices.md` 中的 `<PRIVACY_URL>`
   - `PRIVACY.md` 中无需再写 URL（只要联系邮箱和主页真实即可）
5. 若不用 GitHub Pages，任何可公开访问的 https 页面都行（例如自己的静态站点 / Cloudflare Pages / Gitee Pages）。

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
   - 支持邮箱：联系邮箱
   - 截图：3–5 张；图标自动读取 manifest 的 128px 图标
   - 权限说明：按 `permissions-justification.md` 粘贴
4. 提交审核，等待邮件（通常几个工作日；首次可能被要求解释 `declarativeNetRequestWithHostAccess` 或可选主机权限，用 `permissions-justification.md` 末尾英文模板回复）。
5. 审核通过后扩展会出现在 Edge 加载项商店，可分享商店链接。

## 阶段 4：Chrome Web Store（可选，之后再做）

1. 注册 Chrome 开发者账号（一次性 $5）。
2. 上传同一个 `bili-subnote-extension.zip`，填写与上面相同的信息；隐私权规范按 `privacy-practices.md` 填写。
3. 审核通常 1–3 天；若遇到"权限过宽"提示，附上权限说明。

## 提交前最后自检

- [ ] `PRIVACY.md` 的 `<发布前填写>` 占位符已全部替换
- [ ] `store/listing-zh.md`、`listing-en.md`、`privacy-practices.md` 中 `<...>` 占位符已替换（或不提交这些草稿到公开仓库）
- [ ] zip 解压后加载到 Edge 能正常出现面板（版本号 1.6.0）
- [ ] 商店文案没有"下载视频/破解/去广告"等表述；明确与 B 站官方无关
- [ ] 已在真实 Edge 完成一轮验收（字幕、截图、转写、生成笔记、授权流程）
