#!/usr/bin/env bash
# 定时任务文件夹化 REST API 集成验收（自含起停临时 kernel）
#
# 与 channels-api-it.sh 假设外部已起 kernel 不同，本脚本自己拉起一个隔离的临时 kernel：
#   - WA_PI_DIR 用 mktemp -d 隔离（不触碰真实 ~/.pi/agent 与宿主 9776/9778）
#   - 端口用唯一值（默认从 9900 起，用 lsof 探测一个空闲端口）
#   - 脚本结束经 trap 清理（kill kernel + rm -rf 临时目录）
# 数据唯一来源：全局目录 $WA_PI_DIR/scheduled-tasks/{tasks,logs}（任务定义 md + 执行日志）。
set -euo pipefail

# 从脚本位置推导 kernel 目录，保证从任意 cwd 都能跑
KERNEL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../packages/kernel" && pwd)"

RESP="$(mktemp -d)"     # 响应体临时目录（trap 清理）
WORK_DIR="$(mktemp -d)" # 隔离的 WA_PI_DIR
KPID=""
PORT=""
HANGPID=""

fail() {
  echo "❌ $1"
  exit 1
}

# 找一个空闲端口（避免与宿主 9776/9778 及其它测试撞上）；有 lsof 用 lsof，否则用 /dev/tcp 端口探测
pick_port() {
  local base=9900
  local p=$base
  while [ $p -lt $((base + 60)) ]; do
    if command -v lsof >/dev/null 2>&1; then
      if ! lsof -iTCP:"$p" -sTCP:LISTEN >/dev/null 2>&1; then
        printf '%s' "$p"
        return 0
      fi
    else
      # 无 lsof（如 Windows Git Bash）：用 /dev/tcp 连接探测，连接失败视为空闲
      if ! (echo >/dev/tcp/127.0.0.1/"$p") 2>/dev/null; then
        printf '%s' "$p"
        return 0
      fi
    fi
    p=$((p + 1))
  done
  return 1
}

PORT="$(pick_port)" || fail "找不到可用端口（9900-9959 全被占用）"

# 退出清理：kill 临时 kernel + 删临时目录（先杀进程再删数据，避免部分文件被重建）
cleanup() {
  local rc=$?
  set +e
  trap - EXIT INT TERM
  if [ -n "$KPID" ] && kill -0 "$KPID" 2>/dev/null; then
    # 第一层：先给 kernel 发 TERM（优雅退出），再顺手杀它的直接子进程（如 run 触发时
    # agentManager.ensureStarted 实际 spawn 的 pi 子进程），兜底那些因 resolveTaskModel
    # 无 provider 抛错、catch 只置 failed 而未被内核回收的孤儿 pi（不用 setsid——macOS 无此命令）。
    kill -TERM "$KPID" 2>/dev/null
    pkill -TERM -P "$KPID" 2>/dev/null
    # 宽限 4s：kernel 收到 SIGTERM 后走优雅退出（shutdown → agentManager.disposeAll() 会
    # 回收所有 pi 子进程）；太短（原 1s）会把这套回收打断、留下孤儿，太长则拖慢测试收尾。
    sleep 4
    # 第二层：宽限期后仍存活（优雅退出被卡住）则强制 KILL 兜底。
    kill -0 "$KPID" 2>/dev/null && kill -KILL "$KPID" 2>/dev/null
  fi
  # 挂起 provider（模拟「模型长时间不响应」）也要回收
  if [ -n "$HANGPID" ] && kill -0 "$HANGPID" 2>/dev/null; then
    kill -TERM "$HANGPID" 2>/dev/null
    sleep 1
    kill -0 "$HANGPID" 2>/dev/null && kill -KILL "$HANGPID" 2>/dev/null
  fi
  [ -n "$WORK_DIR" ] && rm -rf "$WORK_DIR"
  [ -n "$RESP" ] && rm -rf "$RESP"
  exit $rc
}
trap cleanup EXIT

# —— 启动临时 kernel（pushd+简单命令后台化，$! 才是 kernel 真实 pid）——
cd "$KERNEL_DIR"
WA_PI_DIR="$WORK_DIR" WA_PI_WS_PORT="$PORT" bun run src/desktop-server.ts >"$RESP/kernel.log" 2>&1 &
KPID=$!
cd - >/dev/null 2>&1 || true

# 就绪探测：轮询 /api/scheduled-tasks 直到 200，或进程死亡/超时即失败
ready=0
for i in $(seq 1 40); do
  # 未就绪时 curl 可能 connection refused（退出码非 0），|| true 避免在 set -e 下提前终止
  code=$(curl -s -o /dev/null -w "%{http_code}" "http://127.0.0.1:$PORT/api/scheduled-tasks" 2>/dev/null || true)
  [ "$code" = "200" ] && {
    ready=1
    echo "✅ 临时 kernel 就绪（${i}s，端口 $PORT）"
    break
  }
  kill -0 "$KPID" 2>/dev/null || fail "kernel 启动失败（端口 $PORT），日志见 $RESP/kernel.log"
  sleep 1
done
[ "$ready" = "1" ] || fail "kernel 就绪超时（40s），端口 $PORT"

BASE="http://127.0.0.1:$PORT"
TASKDIR="$WORK_DIR/scheduled-tasks/tasks"
LOGDIR="$WORK_DIR/scheduled-tasks/logs"

# 中文/保留字符 URL 编码（纯 shell，逐字节 %HH，不依赖 JS 运行时）
urlencode() {
  local s="$1" out=""
  local i=0 len=${#s}
  while [ $i -lt $len ]; do
    local c="${s:$i:1}"
    case "$c" in
    [a-zA-Z0-9.~_-]) out+="$c" ;;
    *)
      local bytes
      bytes=$(printf '%s' "$c" | od -An -tx1 | tr -d ' \n')
      local j=0
      while [ $j -lt ${#bytes} ]; do
        out+="%${bytes:$j:2}"
        j=$((j + 2))
      done
      ;;
    esac
    i=$((i + 1))
  done
  printf '%s' "$out"
}

list() { curl -s "$BASE/api/scheduled-tasks"; }

# ===== 场景 1：POST 建任务（省略 projectId → 落到默认工作区 __system__）=====
# 注意：Windows 下 curl.exe 命令行参数里的非 ASCII 会经 ANSI 代码页转换导致乱码，
# 含中文的 JSON 统一经 stdin（--data-binary @-）传 UTF-8 原始字节
printf '%s' '{"name":"每日巡检","schedule":{"type":"daily","time":"09:30"},"agentId":"前端开发者","prompt":"请检查项目状态并输出摘要。"}' | \
  curl -s -X POST "$BASE/api/scheduled-tasks" -H "Content-Type: application/json" \
  --data-binary @- >"$RESP/create.json"
TASK_A_ID=$(grep -o '"id":"[^"]*"' "$RESP/create.json" | head -1 | sed 's/"id":"//;s/"//')
[ -n "$TASK_A_ID" ] || fail "创建任务应返回非空 task.id"
[ -f "$TASKDIR/${TASK_A_ID}.md" ] || fail "任务文件应落盘: $TASKDIR/${TASK_A_ID}.md"
echo "✅ 场景1 建任务并落盘（id=$TASK_A_ID）"

# ===== 场景 2：GET 列表含该任务，errors 为空数组 =====
list >"$RESP/list.json"
grep -q "$TASK_A_ID" "$RESP/list.json" || fail "列表应含任务 $TASK_A_ID"
grep -q '"errors":\[\]' "$RESP/list.json" || fail "当前 errors 应为空数组"
echo "✅ 场景2 列表含任务且 errors 为空"

# ===== 场景 3：模拟 agent/CLI 外部写入合法 md → watcher 热加载 =====
cat >"$TASKDIR/外部巡检.md" <<'EOF'
---
name: "外部巡检"
schedule: {"type":"daily","time":"08:00"}
agentId: "前端开发者"
enabled: true
---

请执行外部巡检
EOF
sleep 1 # 等 watcher 防抖（DEBOUNCE_MS=300）
list >"$RESP/list3.json"
grep -q "外部巡检" "$RESP/list3.json" || fail "watcher 应热加载外部写入的 外部巡检"
grep -q '"errors":\[\]' "$RESP/list3.json" || fail "外部合法文件不应产生 errors"
echo "✅ 场景3 外部写入被 watcher 热加载"

# ===== 场景 4：写坏文件（缺 key / 非法 JSON）→ errors 含该 taskId =====
cat >"$TASKDIR/坏任务.md" <<'EOF'
---
schedule: {type:
---
EOF
sleep 1
list >"$RESP/list4.json"
grep -q '"taskId":"坏任务"' "$RESP/list4.json" || fail "errors 应含坏文件 taskId=坏任务"
echo "✅ 场景4 坏文件进入 errors"

# ===== 场景 5：PUT 修复坏文件 → 200，errors 清空（upsert 覆盖写）=====
# 注意：文件 id 仍是 坏任务（文件名），改的是 name 字段 → 修复后任务 id 不变
BAD_ID=$(urlencode "坏任务")
code=$(printf '%s' '{"name":"修复坏任务","schedule":{"type":"daily","time":"10:00"},"agentId":"前端开发者","prompt":"修复后的提示词"}' | \
  curl -s -o "$RESP/put.json" -w "%{http_code}" -X PUT "$BASE/api/scheduled-tasks/$BAD_ID" \
  -H "Content-Type: application/json" --data-binary @-)
[ "$code" = "200" ] || fail "PUT 修复坏文件应返回 200，实际 $code"
list >"$RESP/list5.json"
grep -q '"errors":\[\]' "$RESP/list5.json" || fail "PUT 修复后 errors 应清空"
grep -q "修复坏任务" "$RESP/list5.json" || fail "修复后的任务应在列表可见"
echo "✅ 场景5 PUT 修复坏文件，errors 清空"

# ===== 场景 6：POST run → 200 + running 记录（响应即带记录：前端不必等 SSE 就能刷新「最近执行」）=====
RUN_ID=$(urlencode "$TASK_A_ID")
code=$(curl -s -o "$RESP/run.json" -w "%{http_code}" -X POST "$BASE/api/scheduled-tasks/$RUN_ID/run")
[ "$code" = "200" ] || fail "run 应返回 200，实际 $code"
grep -q '"ok":true' "$RESP/run.json" || fail "run 响应应含 ok:true"
grep -q '"record":{"id":"' "$RESP/run.json" || fail "run 响应应带 running 记录"
grep -q '"status":"running"' "$RESP/run.json" || fail "run 响应记录状态应为 running"
# 不等不重试：紧接着查执行记录就已存在（服务端先把 running 落盘再响应）
curl -s "$BASE/api/execution-records?taskId=$RUN_ID" >"$RESP/rec-immediate.json"
grep -q '"status":"' "$RESP/rec-immediate.json" || fail "run 返回后应立即能查到执行记录"
echo "✅ 场景6 run 返回 200 且响应带 running 记录（立即执行即时可见）"

# ===== 场景 6b：真实在飞的「取消执行」=====
# 用挂起 provider（接受连接但永不响应）把执行钉在 in-flight，验证：
# 取消 → 中止会话 → 记录收敛为 failed + errorCode=scheduler.taskCancelled（不是 success）
HANG_PORT="$(pick_port)" || fail "找不到挂起 provider 可用端口"
HANG_PORT="$HANG_PORT" bun -e 'Bun.serve({ port: Number(process.env.HANG_PORT), fetch: () => new Promise(() => {}) })' >"$RESP/hang.log" 2>&1 &
HANGPID=$!
disown "$HANGPID" 2>/dev/null || true # 避免回收时打印 "Terminated" 噪声
sleep 1
kill -0 "$HANGPID" 2>/dev/null || fail "挂起 provider 未启动"
curl -s -X POST "$BASE/api/providers" -H "Content-Type: application/json" \
  -d '{"provider":{"id":"it-hang","name":"IT Hang","slug":"it-hang","baseUrl":"http://127.0.0.1:'"$HANG_PORT"'/v1","apiKey":"sk-it","api":"openai-completions","models":[{"id":"hang-model","contextWindow":128000,"maxTokens":4096}]}}' \
  >"$RESP/provider.json"
printf '%s' '{"name":"取消验证","schedule":{"type":"daily","time":"04:00"},"agentId":"dev","model":"it-hang/hang-model","prompt":"占位。"}' | \
  curl -s -X POST "$BASE/api/scheduled-tasks" -H "Content-Type: application/json" \
  --data-binary @- >"$RESP/create-cancel.json"
CANCEL_ID=$(grep -o '"id":"[^"]*"' "$RESP/create-cancel.json" | head -1 | sed 's/"id":"//;s/"//')
[ -n "$CANCEL_ID" ] || fail "创建取消验证任务失败"
CANCEL_ENC=$(urlencode "$CANCEL_ID")
code=$(curl -s -o "$RESP/run-cancel.json" -w "%{http_code}" -X POST "$BASE/api/scheduled-tasks/$CANCEL_ENC/run")
[ "$code" = "200" ] || fail "run 应返回 200，实际 $code"
CANCEL_REC=$(grep -o '"record":{"id":"[^"]*"' "$RESP/run-cancel.json" | sed 's/.*"id":"//;s/"//')
[ -n "$CANCEL_REC" ] || fail "run 响应应带 running 记录"
# 立刻取消（此时该执行必然在飞）
code=$(curl -s -o "$RESP/cancel-inflight.json" -w "%{http_code}" -X POST "$BASE/api/scheduled-tasks/$CANCEL_ENC/cancel")
[ "$code" = "200" ] || fail "cancel 应返回 200，实际 $code"
grep -q '"cancelled":true' "$RESP/cancel-inflight.json" || fail "在飞执行取消应返回 cancelled:true（实际 $(cat "$RESP/cancel-inflight.json")）"
# 记录收敛为「已取消」（cancelled 分支，不是 success）
CANCEL_OK=0
for _ in $(seq 1 40); do
  sleep 1
  curl -s "$BASE/api/execution-records?taskId=$CANCEL_ENC&limit=10" >"$RESP/cancel-rec.json"
  if grep -q '"errorCode":"scheduler.taskCancelled"' "$RESP/cancel-rec.json"; then
    CANCEL_OK=1
    break
  fi
done
[ "$CANCEL_OK" = "1" ] || fail "取消后记录应收敛为 scheduler.taskCancelled（实际 $(cat "$RESP/cancel-rec.json")）"
grep -q '"status":"failed"' "$RESP/cancel-rec.json" || fail "取消后的记录状态应为 failed"
curl -s -X DELETE "$BASE/api/scheduled-tasks/$CANCEL_ENC" >/dev/null
echo "✅ 场景6b 在飞执行可取消（记录收敛为「已取消」终态）"

# ===== 场景 7：执行记录（fire-and-forget 可能有竞态，短等待/重试）=====
REC=""
for _ in 1 2 3 4 5 6 7 8; do
  sleep 1
  curl -s "$BASE/api/execution-records?taskId=$RUN_ID" >"$RESP/rec.json"
  grep -q '"status":"' "$RESP/rec.json" && {
    REC="$RESP/rec.json"
    break
  }
done
[ -n "$REC" ] || fail "run 后应产生至少一条带 status 的执行记录"
grep -q "\"taskId\":\"$TASK_A_ID\"" "$RESP/rec.json" || fail "记录应归属 taskId=$TASK_A_ID"
echo "✅ 场景7 执行记录存在且带 status"

# ===== 场景 7b：悬空 running 对账（模拟应用重启残留的「执行中」）=====
# 用独立任务造数据，避免与场景 6 的真在飞执行互相干扰：
# 直接向该任务日志追加一条 running 记录（模拟进程被杀、终态行来不及落盘），
# 再调 POST /cancel：无在飞执行 → 退化为对账，把残留状态收尾为「已中断」
printf '%s' '{"name":"悬空对账","schedule":{"type":"daily","time":"03:00"},"agentId":"前端开发者","prompt":"占位。"}' | \
  curl -s -X POST "$BASE/api/scheduled-tasks" -H "Content-Type: application/json" \
  --data-binary @- >"$RESP/create-stale.json"
STALE_ID=$(grep -o '"id":"[^"]*"' "$RESP/create-stale.json" | head -1 | sed 's/"id":"//;s/"//')
[ -n "$STALE_ID" ] || fail "创建悬空对账任务失败"
STALE_REC='{"id":"stale-rec-1","taskId":"'"$STALE_ID"'","taskName":"'"$STALE_ID"'","status":"running","startedAt":1700000000000}'
printf '[2023-11-15 06:13:20] 执行中 | %s\n' "$STALE_REC" >>"$LOGDIR/$STALE_ID.log"
curl -s "$BASE/api/execution-records?latest=1" >"$RESP/latest-before.json"
grep -q '"id":"stale-rec-1"' "$RESP/latest-before.json" || fail "latest 索引应指向新写入的悬空 running"
STALE_ENC=$(urlencode "$STALE_ID")
code=$(curl -s -o "$RESP/cancel.json" -w "%{http_code}" -X POST "$BASE/api/scheduled-tasks/$STALE_ENC/cancel")
[ "$code" = "200" ] || fail "cancel 应返回 200，实际 $code"
grep -q '"cancelled":false' "$RESP/cancel.json" || fail "无在飞执行时 cancel 应返回 cancelled:false"
grep -q '"reconciled":1' "$RESP/cancel.json" || fail "应报告清理了 1 条悬空执行记录"
STALE_REC_ENC=$(urlencode "$STALE_ID")
curl -s "$BASE/api/execution-records?taskId=$STALE_REC_ENC&limit=10" >"$RESP/after-cancel.json"
grep -q '"id":"stale-rec-1"' "$RESP/after-cancel.json" || fail "对账后仍应保留该记录（改写为终态）"
grep -q '"status":"failed"' "$RESP/after-cancel.json" || fail "悬空 running 应被收尾为 failed"
grep -q '"errorCode":"scheduler.taskInterrupted"' "$RESP/after-cancel.json" || fail "收尾记录应带 scheduler.taskInterrupted"
echo "✅ 场景7b 悬空「执行中」被对账为「已中断」"

# ===== 场景 8：DELETE → 200，文件消失 =====
DEL_ID=$(urlencode "外部巡检")
code=$(curl -s -o "$RESP/del.json" -w "%{http_code}" -X DELETE "$BASE/api/scheduled-tasks/$DEL_ID")
[ "$code" = "200" ] || fail "DELETE 应返回 200，实际 $code"
[ -f "$TASKDIR/外部巡检.md" ] && fail "DELETE 后文件应消失"
echo "✅ 场景8 DELETE 后文件消失"

# ===== 场景 9：错误路径（POST 缺 name → 400；PUT 不存在 id → 404）=====
code=$(curl -s -o "$RESP/e1.json" -w "%{http_code}" -X POST "$BASE/api/scheduled-tasks" \
  -H "Content-Type: application/json" \
  -d '{"schedule":{"type":"daily","time":"09:00"},"agentId":"a","prompt":"p"}')
[ "$code" = "400" ] || fail "POST 缺 name 应返回 400，实际 $code"
grep -q "name 不能为空" "$RESP/e1.json" || fail "400 错误信息应含 name 不能为空"
code=$(curl -s -o "$RESP/e2.json" -w "%{http_code}" -X PUT "$BASE/api/scheduled-tasks/%E4%B8%8D%E5%AD%98%E5%9C%A8%E4%BB%BB%E5%8A%A1" \
  -H "Content-Type: application/json" \
  -d '{"name":"x","schedule":{"type":"daily","time":"09:00"},"agentId":"a","prompt":"p"}')
[ "$code" = "404" ] || fail "PUT 不存在 id 应返回 404，实际 $code"
echo "✅ 场景9 错误路径 400/404 正确"

# ===== 场景 10：暂停/恢复（PUT {enabled} 部分更新 + GET 列表回读）=====
TASK_ENC=$(urlencode "$TASK_A_ID")
# 读回指定任务字段的辅助：从 GET /api/scheduled-tasks 结果中按 id 精确取出某字段
task_field() {
  local id="$1" field="$2"
  curl -s "$BASE/api/scheduled-tasks" | TASK_ID="$id" TASK_FIELD="$field" bun -e '
    const j = JSON.parse(await Bun.stdin.text());
    const t = (j.tasks ?? []).find((x) => x.id === process.env.TASK_ID);
    const v = t ? t[process.env.TASK_FIELD] : undefined;
    process.stdout.write(v === undefined ? "" : String(v));
  '
}
# 新建任务默认值：inheritContext=false（默认不继承）、contextEpoch=1
[ "$(task_field "$TASK_A_ID" inheritContext)" = "false" ] || fail "任务默认 inheritContext 应为 false（默认不继承）"
[ "$(task_field "$TASK_A_ID" contextEpoch)" = "1" ] || fail "任务默认 contextEpoch 应为 1"
code=$(curl -s -o "$RESP/disable.json" -w "%{http_code}" -X PUT "$BASE/api/scheduled-tasks/$TASK_ENC" \
  -H "Content-Type: application/json" -d '{"enabled":false}')
[ "$code" = "200" ] || fail "PUT enabled:false 应返回 200，实际 $code"
[ "$(task_field "$TASK_A_ID" enabled)" = "false" ] || fail "GET 回读 enabled 应为 false"
code=$(curl -s -o "$RESP/enable.json" -w "%{http_code}" -X PUT "$BASE/api/scheduled-tasks/$TASK_ENC" \
  -H "Content-Type: application/json" -d '{"enabled":true}')
[ "$code" = "200" ] || fail "PUT enabled:true 应返回 200，实际 $code"
[ "$(task_field "$TASK_A_ID" enabled)" = "true" ] || fail "GET 回读 enabled 应为 true"
echo "✅ 场景10 暂停/恢复（enabled 开关）PUT 与回读一致"

# ===== 场景 11：inheritContext 与 contextEpoch 的合并语义（缺省任务 PUT false = 关→关，代际不抬升）=====
code=$(curl -s -o "$RESP/inherit.json" -w "%{http_code}" -X PUT "$BASE/api/scheduled-tasks/$TASK_ENC" \
  -H "Content-Type: application/json" -d '{"inheritContext":false}')
[ "$code" = "200" ] || fail "PUT inheritContext:false 应返回 200，实际 $code"
[ "$(task_field "$TASK_A_ID" inheritContext)" = "false" ] || fail "GET 回读 inheritContext 应为 false"
[ "$(task_field "$TASK_A_ID" contextEpoch)" = "1" ] || fail "改 inheritContext 不应重置 contextEpoch"
# 手工推进代际到 2，再只传 enabled:false，验证未传字段沿用原值
code=$(curl -s -o "$RESP/epoch2.json" -w "%{http_code}" -X PUT "$BASE/api/scheduled-tasks/$TASK_ENC" \
  -H "Content-Type: application/json" -d '{"contextEpoch":2}')
[ "$code" = "200" ] || fail "PUT contextEpoch:2 应返回 200，实际 $code"
[ "$(task_field "$TASK_A_ID" contextEpoch)" = "2" ] || fail "GET 回读 contextEpoch 应为 2"
[ "$(task_field "$TASK_A_ID" inheritContext)" = "false" ] || fail "只改 contextEpoch 不应丢失 inheritContext=false"
code=$(curl -s -o "$RESP/merge.json" -w "%{http_code}" -X PUT "$BASE/api/scheduled-tasks/$TASK_ENC" \
  -H "Content-Type: application/json" -d '{"enabled":false}')
[ "$code" = "200" ] || fail "PUT enabled:false 应返回 200，实际 $code"
[ "$(task_field "$TASK_A_ID" enabled)" = "false" ] || fail "GET 回读 enabled 应为 false"
[ "$(task_field "$TASK_A_ID" inheritContext)" = "false" ] || fail "只传 enabled 不应丢失 inheritContext=false"
[ "$(task_field "$TASK_A_ID" contextEpoch)" = "2" ] || fail "只传 enabled 不应丢失 contextEpoch=2"
curl -s -X PUT "$BASE/api/scheduled-tasks/$TASK_ENC" -H "Content-Type: application/json" -d '{"enabled":true}' >/dev/null
echo "✅ 场景11 inheritContext/contextEpoch 部分更新合并语义正确"

# ===== 场景 12：POST reset-context 递增 contextEpoch，不存在任务 404 =====
printf '%s' '{"name":"上下文代际验证","schedule":{"type":"daily","time":"05:00"},"agentId":"前端开发者","prompt":"占位。"}' | \
  curl -s -X POST "$BASE/api/scheduled-tasks" -H "Content-Type: application/json" \
  --data-binary @- >"$RESP/create-reset.json"
RESET_ID=$(grep -o '"id":"[^"]*"' "$RESP/create-reset.json" | head -1 | sed 's/"id":"//;s/"//')
[ -n "$RESET_ID" ] || fail "创建上下文代际验证任务失败"
RESET_ENC=$(urlencode "$RESET_ID")
[ "$(task_field "$RESET_ID" contextEpoch)" = "1" ] || fail "新任务 contextEpoch 应为 1"
code=$(curl -s -o "$RESP/reset1.json" -w "%{http_code}" -X POST "$BASE/api/scheduled-tasks/$RESET_ENC/reset-context")
[ "$code" = "200" ] || fail "reset-context 应返回 200，实际 $code"
grep -q '"contextEpoch":2' "$RESP/reset1.json" || fail "reset-context 响应 task.contextEpoch 应为 2（实际 $(cat "$RESP/reset1.json")）"
[ "$(task_field "$RESET_ID" contextEpoch)" = "2" ] || fail "GET 回读 contextEpoch 应为 2"
code=$(curl -s -o "$RESP/reset2.json" -w "%{http_code}" -X POST "$BASE/api/scheduled-tasks/$RESET_ENC/reset-context")
[ "$code" = "200" ] || fail "二次 reset-context 应返回 200，实际 $code"
grep -q '"contextEpoch":3' "$RESP/reset2.json" || fail "二次 reset-context 响应 contextEpoch 应为 3（实际 $(cat "$RESP/reset2.json")）"
[ "$(task_field "$RESET_ID" contextEpoch)" = "3" ] || fail "GET 回读 contextEpoch 应为 3"
code=$(curl -s -o "$RESP/reset404.json" -w "%{http_code}" -X POST "$BASE/api/scheduled-tasks/%E4%B8%8D%E5%AD%98%E5%9C%A8%E4%BB%BB%E5%8A%A1/reset-context")
[ "$code" = "404" ] || fail "reset-context 不存在任务应返回 404，实际 $code"
curl -s -X DELETE "$BASE/api/scheduled-tasks/$RESET_ENC" >/dev/null
echo "✅ 场景12 reset-context 递增代际（1→2→3），不存在任务 404"

# ===== 场景 13：新建任务显式指定 inheritContext:true 回读（缺省已是关，见场景 10）=====
printf '%s' '{"name":"显式继承上下文验证","schedule":{"type":"daily","time":"06:00"},"agentId":"前端开发者","prompt":"占位。","inheritContext":true}' | \
  curl -s -X POST "$BASE/api/scheduled-tasks" -H "Content-Type: application/json" \
  --data-binary @- >"$RESP/create-inherit.json"
INHERIT_ID=$(grep -o '"id":"[^"]*"' "$RESP/create-inherit.json" | head -1 | sed 's/"id":"//;s/"//')
[ -n "$INHERIT_ID" ] || fail "创建显式继承上下文验证任务失败"
[ "$(task_field "$INHERIT_ID" inheritContext)" = "true" ] || fail "新建 inheritContext:true 应回读为 true"
[ "$(task_field "$INHERIT_ID" contextEpoch)" = "1" ] || fail "新建任务 contextEpoch 默认应为 1"
curl -s -X DELETE "$BASE/api/scheduled-tasks/$(urlencode "$INHERIT_ID")" >/dev/null
echo "✅ 场景13 新建任务显式 inheritContext:true 回读一致"

# ===== 场景 14：真实清理链路（reset-context / DELETE 真的删 jsonl 与会话记录）=====
# 造一个连接必败的 provider（空闲端口无监听）让执行快速收敛为终态失败；
# 只要 record.sessionId 回填、会话 jsonl 落盘即可验证清理链路（不依赖真实模型）。
DEAD_PORT="$(pick_port)" || fail "找不到快速失败 provider 可用端口"
curl -s -X POST "$BASE/api/providers" -H "Content-Type: application/json" \
  -d '{"provider":{"id":"it-dead","name":"IT Dead","slug":"it-dead","baseUrl":"http://127.0.0.1:'"$DEAD_PORT"'/v1","apiKey":"sk-it","api":"openai-completions","models":[{"id":"dead-model","contextWindow":128000,"maxTokens":4096}]}}' \
  >"$RESP/provider-dead.json"

# 触发一次 run 并等该次记录进入带 sessionId 的终态，输出 sessionId
run_and_wait_session() {
  local enc="$1"
  local code rec_id sid i
  code=$(curl -s -o "$RESP/clean-run.json" -w "%{http_code}" -X POST "$BASE/api/scheduled-tasks/$enc/run")
  [ "$code" = "200" ] || fail "清理验证 run 应返回 200，实际 $code"
  rec_id=$(grep -o '"record":{"id":"[^"]*"' "$RESP/clean-run.json" | sed 's/.*"id":"//;s/"//')
  [ -n "$rec_id" ] || fail "清理验证 run 响应应带 running 记录"
  sid=""
  for i in $(seq 1 60); do
    curl -s "$BASE/api/execution-records?taskId=$enc&limit=50" >"$RESP/clean-poll.json"
    sid=$(REC_ID="$rec_id" bun -e '
      const j = JSON.parse(await Bun.stdin.text());
      const r = (j.records ?? []).find((x) => x.id === process.env.REC_ID);
      process.stdout.write(r && r.status && r.status !== "running" && r.sessionId ? String(r.sessionId) : "");
    ' <"$RESP/clean-poll.json")
    [ -n "$sid" ] && break
    sleep 1
  done
  [ -n "$sid" ] || fail "等待终态记录与 sessionId 超时（record=$rec_id，实际 $(cat "$RESP/clean-poll.json")）"
  printf '%s' "$sid"
}

printf '%s' '{"name":"清理验证","schedule":{"type":"daily","time":"07:00"},"agentId":"前端开发者","model":"it-dead/dead-model","prompt":"占位。","inheritContext":true}' | \
  curl -s -X POST "$BASE/api/scheduled-tasks" -H "Content-Type: application/json" \
  --data-binary @- >"$RESP/create-clean.json"
CLEAN_ID=$(grep -o '"id":"[^"]*"' "$RESP/create-clean.json" | head -1 | sed 's/"id":"//;s/"//')
[ -n "$CLEAN_ID" ] || fail "创建清理验证任务失败"
CLEAN_ENC=$(urlencode "$CLEAN_ID")

# 首次执行 → sched-{id}-1，jsonl 落盘、会话记录入 projects.json
SID1=$(run_and_wait_session "$CLEAN_ENC")
[ "$SID1" = "sched-$CLEAN_ID-1" ] || fail "首次执行 sessionId 应为 sched-$CLEAN_ID-1，实际 $SID1"
[ -f "$WORK_DIR/sessions/$SID1.jsonl" ] || fail "首次执行应生成会话 jsonl: $WORK_DIR/sessions/$SID1.jsonl"
grep -q "$SID1" "$WORK_DIR/projects.json" || fail "首次执行会话记录应写入 projects.json"

# reset-context → 200，epoch=2，旧会话 jsonl 与记录被物理删除
code=$(curl -s -o "$RESP/clean-reset.json" -w "%{http_code}" -X POST "$BASE/api/scheduled-tasks/$CLEAN_ENC/reset-context")
[ "$code" = "200" ] || fail "reset-context 应返回 200，实际 $code"
[ "$(task_field "$CLEAN_ID" contextEpoch)" = "2" ] || fail "reset-context 后 contextEpoch 应为 2"
[ ! -f "$WORK_DIR/sessions/$SID1.jsonl" ] || fail "reset-context 后旧会话 jsonl 应不存在"
! grep -q "$SID1" "$WORK_DIR/projects.json" || fail "reset-context 后 projects.json 不应再含旧会话 $SID1"

# 再执行 → 新代际 sched-{id}-2
SID2=$(run_and_wait_session "$CLEAN_ENC")
[ "$SID2" = "sched-$CLEAN_ID-2" ] || fail "重置后执行 sessionId 应为 sched-$CLEAN_ID-2，实际 $SID2"
[ "$SID2" != "$SID1" ] || fail "重置后 sessionId 应变化"
[ -f "$WORK_DIR/sessions/$SID2.jsonl" ] || fail "重置后新会话 jsonl 应存在"

# DELETE → 该代际会话 jsonl 与记录一并被物理删除
code=$(curl -s -o /dev/null -w "%{http_code}" -X DELETE "$BASE/api/scheduled-tasks/$CLEAN_ENC")
[ "$code" = "200" ] || fail "DELETE 应返回 200，实际 $code"
[ ! -f "$WORK_DIR/sessions/$SID2.jsonl" ] || fail "DELETE 后会话 jsonl 应不存在"
! grep -q "$SID2" "$WORK_DIR/projects.json" || fail "DELETE 后 projects.json 不应再含会话 $SID2"

# 同名重建 → 同 id；首次执行从 epoch=1 重新开始（不继承旧上下文）。两处创建都显式 inheritContext:true（缺省已是不继承）
printf '%s' '{"name":"清理验证","schedule":{"type":"daily","time":"07:00"},"agentId":"前端开发者","model":"it-dead/dead-model","prompt":"占位。","inheritContext":true}' | \
  curl -s -X POST "$BASE/api/scheduled-tasks" -H "Content-Type: application/json" \
  --data-binary @- >"$RESP/recreate-clean.json"
REBUILT_ID=$(grep -o '"id":"[^"]*"' "$RESP/recreate-clean.json" | head -1 | sed 's/"id":"//;s/"//')
[ "$REBUILT_ID" = "$CLEAN_ID" ] || fail "同名重建应得到同 id（期望 $CLEAN_ID，实际 $REBUILT_ID）"
[ "$(task_field "$CLEAN_ID" contextEpoch)" = "1" ] || fail "同名重建后 contextEpoch 应从 1 起"
SID3=$(run_and_wait_session "$CLEAN_ENC")
[ "$SID3" = "sched-$CLEAN_ID-1" ] || fail "重建后首次执行 sessionId 应为 sched-$CLEAN_ID-1，实际 $SID3"
[ -f "$WORK_DIR/sessions/$SID3.jsonl" ] || fail "重建后首次执行应生成新会话 jsonl"
curl -s -X DELETE "$BASE/api/scheduled-tasks/$CLEAN_ENC" >/dev/null
[ ! -f "$WORK_DIR/sessions/$SID3.jsonl" ] || fail "最终 DELETE 后会话 jsonl 应不存在"
echo "✅ 场景14 真实清理链路：reset-context/DELETE 物理删除 jsonl 与会话记录，同名重建从第 1 代重来"

echo ""
echo "✅ 定时任务文件夹化 API 集成验收全部通过"
exit 0
