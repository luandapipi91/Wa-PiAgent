param([string]$Release, [string]$Channel, [switch]$AutoStart, [switch]$NoAutoStart, [switch]$NoPathUpdate, [switch]$RequireSignature, [switch]$NoConnect, [switch]$NoTest)
# E2E 桩：什么都不装，直接成功退出（扩展复核找不到驱动 → 进度 failed「未找到驱动」）
# 每次被调用往标记文件追加一行，供 E2E 断言"桩确实被执行过"
if ($env:WA_CUA_E2E_STUB_MARKER) { Add-Content -Path $env:WA_CUA_E2E_STUB_MARKER -Value ("run " + (Get-Date -Format o)) }
exit 0
