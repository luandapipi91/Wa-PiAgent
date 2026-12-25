WA PI Agent 0.14.1 更新内容:

【新增】

- 供应商设置切换 API 格式时，Base URL 自动跟着切到对应地址（如 OpenCode Go 的 OpenAI 兼容 ↔ Anthropic）；手动改过的自定义地址不会被覆盖，编辑已有供应商时自动识别所属预设

【改进】

- 选了供应商预设后只显示它支持的 API 格式（如 OpenCode Go 不再出现 pi-messages）
- 记忆页「我的补充」区分展示与编辑：默认纯文本展示，点「编辑/添加」才出现输入框；剩余字数提示改为「还可写 N 字」，随输入实时变化且与实际注入预算一致

【修复】

- 修复选择 OpenCode Go 等预设时 Base URL 与 API 格式被默认填成 Anthropic 地址的问题，现默认采用 OpenAI 兼容格式与对应地址
