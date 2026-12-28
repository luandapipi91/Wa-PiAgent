WA PI Agent 0.14.3 更新内容:

【改进】

- 底层引擎升级至 pi 1.12.0：新增 Claude Opus 5.6、Claude Sonnet 5.6、Gemini Helium 等模型；长对话与长提示渲染提速（千行提示上移 365ms→0.5ms）；Windows 下 bash / powershell 每条命令启动快约 100–250ms；修复文件工具对 @ 开头与 Unicode 空格路径、OAuth 登录与凭证刷新、模型目录刷新等问题；修复 semver 版本区间解析安全漏洞（ReDoS）与 bash 超时提示计时

【修复】

- 修复 MCP 连接器「未检测到可用浏览器」提示误提 Edge：实际支持 Chrome / Chromium / Brave，并提示点「安装浏览器」下载
- 修复模型异常输出大量缺参提问或超长截断工具调用导致整页「应用发生错误」与事件风暴：畸形提问不再渲染或阻塞输入，超限工具调用与历史回读做收敛处理
