// hang-abort-pi.ts — 测试用假 pi rpc 进程：**吞掉 abort**（永不应答），其余命令正常回复。
// 用于端到端模拟「强行停止」场景（tests/force-stop-scenario.test.ts）：
// 真实 RpcClient 起本进程 → AgentManager 发 abort 后永远挂起（与真实 pi 在冷启动
// preflight 期间 await waitForIdle 不应答同形）→ 只能靠用户显式 forceStop 杀进程。
//
// 模式由环境变量 HANG_PI_MODE 指定（RpcClientOpts.env 注入）：
//   abort  （默认）prompt 回响应 + agent_start，永不发 agent_end —— 运行中、LLM 挂住
//   prompt           连 prompt 也吞掉（不回响应、不发事件）—— 冷启动 preflight 卡住
//   reject           prompt 立即回 success:false —— 真实启动失败（如无 API key），对照组
// 三种模式下 abort 一律吞掉；stdin 关闭也不退出，靠 dispose kill。

let buffer = "";
const MODE = process.env.HANG_PI_MODE ?? "abort";

function emit(obj: unknown): void {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

function handle(cmd: any): void {
  switch (cmd.type) {
    case "abort":
      // ★ 吞掉：不回响应。内核 abort() 一直挂起，直到 forceStop 杀进程
      //   （进程退出时 RpcClient 让挂起命令以「pi rpc 进程已退出」reject）
      break;
    case "prompt":
      if (MODE === "prompt") break; // ★ 连 prompt 都吞：模拟 preflight 卡住，RPC 永不返回
      if (MODE === "reject") {
        emit({ id: cmd.id, type: "response", command: "prompt", success: false, error: "No API key for provider e2e" });
        break;
      }
      emit({ id: cmd.id, type: "response", command: "prompt", success: true });
      emit({ type: "agent_start" });
      // 故意不发 message_end / agent_end / agent_settled：会话停留在运行中
      break;
    case "get_messages":
      emit({ id: cmd.id, type: "response", command: "get_messages", success: true, data: { messages: [] } });
      break;
    case "get_commands":
      emit({ id: cmd.id, type: "response", command: "get_commands", success: true, data: { commands: [] } });
      break;
    case "clear_queue":
      emit({ id: cmd.id, type: "response", command: "clear_queue", success: true, data: { steering: [], followUp: [] } });
      break;
    case "set_model":
      // 真实 pi 返回所设模型对象（内核缓存 contextWindow / maxTokens）
      emit({ id: cmd.id, type: "response", command: "set_model", success: true, data: { contextWindow: 128000, maxTokens: 4096 } });
      break;
    default:
      emit({ id: cmd.id, type: "response", command: cmd.type, success: true, data: {} });
  }
}

process.stdin.on("data", (chunk: Buffer | string) => {
  buffer += chunk.toString();
  for (;;) {
    const idx = buffer.indexOf("\n");
    if (idx === -1) break;
    let line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (!line.trim()) continue;
    try {
      handle(JSON.parse(line));
    } catch (err) {
      console.error("[hang-abort-pi] 解析失败:", err);
    }
  }
});

// 保持进程存活：模拟真实卡死/挂起的 pi，只能被 dispose 强杀
process.stdin.on("end", () => { /* stdin 关闭也不退出 */ });
