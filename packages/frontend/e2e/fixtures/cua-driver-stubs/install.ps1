param([string]$Release, [string]$Channel, [switch]$AutoStart, [switch]$NoAutoStart, [switch]$NoPathUpdate, [switch]$RequireSignature, [switch]$NoConnect, [switch]$NoTest)
# E2E 桩：什么都不装，直接成功退出（扩展复核找不到驱动 → 进度 failed「未找到驱动」）
exit 0
