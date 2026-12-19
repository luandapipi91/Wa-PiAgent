#!/usr/bin/env bash
# E2E 桩：什么都不装，直接成功退出；每次被调用往标记文件追加一行
[ -n "$WA_CUA_E2E_STUB_MARKER" ] && echo "run $(date -Ioseconds)" >> "$WA_CUA_E2E_STUB_MARKER"
exit 0
