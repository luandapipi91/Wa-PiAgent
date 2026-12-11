// fake-session-client.ts — AgentManager 测试用的假 pi rpc client。
//
// 与 RpcClient 同形（仅实现 AgentManager 用到的方法），由测试驱动：
// - prompted/steered/models/thinkingLevels/aborts 记录所有调用，供断言
// - emit() 手动注入事件（agent_start / turn_end / agent_settled / message_end ...）
// - autoSettle=true 时 prompt 后自动发 agent_start + agent_settled（默认空闲回路）
// - simulateCrash() 模拟进程意外退出（走 onExit 回调）

import type { RpcClientOpts, RpcEvent } from "../../src/rpc-client";

export class FakeSessionClient {
	readonly opts: RpcClientOpts;
	started = false;
	alive = true;
	autoSettle = true;

	prompted: string[] = [];
	/** prompt 调用总数（含抛错失败——drain 尝试的确定性信号，prompted 只记成功） */
	promptAttempts = 0;
	/** prompt 时传入的 images 数组（opts.images），与 prompted 同步记录 */
	promptImages: any[][] = [];
	/** prompt 时传入的 streamingBehavior（与 prompted 同步记录；未传为 undefined） */
	promptStreamingBehaviors: Array<"steer" | "followUp" | undefined> = [];
	steered: string[] = [];
	/** steer 时传入的 images 数组，与 steered 同步记录 */
	steerImages: any[][] = [];
	followUps: string[] = [];
	/** compact 调用记录（customInstructions 未传时为 undefined） */
	compacted: Array<{ customInstructions?: string }> = [];
	/** 下一次 compact 抛该错误（注入压缩失败路径），用后自动清除 */
	nextCompactError: Error | null = null;
	/** compact 挂起毫秒数（模拟长压缩，测试压缩期间消息排队） */
	compactDelayMs = 0;
	aborts = 0;
	models: Array<{ provider: string; modelId: string }> = [];
	/** set_model 回传的模型对象（contextWindow / maxTokens 等），默认 undefined */
	modelToReturn: any = undefined;
	thinkingLevels: string[] = [];
	messagesToReturn: any[] = [];
	availableModels: Array<{ id: string; provider: string }> = [];
	/** get_commands 返回的命令清单（默认空） */
	commandsToReturn: Array<{
		name: string;
		description?: string;
		source: string;
		sourceInfo?: { path: string };
	}> = [];
	/** 下一次 prompt 抛该错误（注入失败路径），用后自动清除 */
	nextPromptError: Error | null = null;
	/** 下一次 steer 抛该错误（注入失败路径，如 EPIPE rpc 写失败），用后自动清除 */
	nextSteerError: Error | null = null;
	/** start 时抛该错误（注入启动失败路径） */
	startError: Error | null = null;
	/** getMessages 时抛该错误 */
	getMessagesError: Error | null = null;
	/** getMessages 调用次数（验证压缩后快照重拉等行为） */
	getMessagesCalls = 0;
	/** prompt 时同步注入的事件（在自动 settle 之前，按序发出） */
	onPromptEvents: RpcEvent[] = [];

	constructor(opts: RpcClientOpts) {
		this.opts = opts;
	}

	async start(): Promise<void> {
		if (this.startError) throw this.startError;
		this.started = true;
	}

	isAlive(): boolean {
		return this.alive;
	}

	async command(cmd: Record<string, unknown>): Promise<any> {
		const type = cmd.type as string;
		switch (type) {
			case "get_messages":
				return { messages: this.messagesToReturn };
			case "get_available_models":
				return { models: this.availableModels };
			case "get_commands":
				return { commands: this.commandsToReturn };
			case "get_last_assistant_text":
				return {
					text: this.messagesToReturn.at(-1)?.content?.[0]?.text ?? null,
				};
			default:
				throw new Error(`FakeSessionClient 未实现的命令: ${cmd.type}`);
		}
	}

	async getMessages(): Promise<any[]> {
		this.getMessagesCalls++;
		if (this.getMessagesError) throw this.getMessagesError;
		return this.messagesToReturn;
	}

	/** get_session_stats 返回的 contextUsage（默认 undefined = 不触发自动压缩） */
	contextUsageToReturn: any = undefined;

	async getSessionStats(): Promise<any> {
		return { contextUsage: this.contextUsageToReturn };
	}

	async getCommands(): Promise<{ commands: any[] }> {
		return { commands: this.commandsToReturn };
	}

	async prompt(
		text: string,
		opts?: { images?: any[]; streamingBehavior?: "steer" | "followUp" },
	): Promise<void> {
		this.promptAttempts++;
		if (this.nextPromptError) {
			const err = this.nextPromptError;
			this.nextPromptError = null;
			throw err;
		}
		this.prompted.push(text);
		this.promptImages.push(opts?.images ?? []);
		this.promptStreamingBehaviors.push(opts?.streamingBehavior);
		for (const e of this.onPromptEvents) this.emit(e);
		this.onPromptEvents = [];
		if (this.autoSettle) {
			this.emit({ type: "agent_start" });
			this.emit({ type: "agent_settled" });
		}
	}

	async steer(text: string, images?: any[]): Promise<void> {
		if (this.nextSteerError) {
			const err = this.nextSteerError;
			this.nextSteerError = null;
			throw err;
		}
		this.steered.push(text);
		this.steerImages.push(images ?? []);
	}

	/** clear_queue 调用记录（pi 0.84.4 新增 RPC） */
	clearQueueCalls = 0;
	/** clear_queue 返回值：pi 侧被清空的 steering/followUp 文本 */
	clearQueueToReturn: any = { steering: [], followUp: [] };
	/** 下一次 clearQueue 押该错误（注入旧版 pi 无 clear_queue 的失败路径），用后自动清除 */
	nextClearQueueError: Error | null = null;

	async clearQueue(): Promise<any> {
		this.clearQueueCalls++;
		if (this.nextClearQueueError) {
			const err = this.nextClearQueueError;
			this.nextClearQueueError = null;
			throw err;
		}
		return this.clearQueueToReturn;
	}

	/** 热重载扩展调用记录（_reloadIfDirty 经此触发 session.reload()）。
	 *  设 reloadExtensionsError 注入失败路径（回退整进程重建）。 */
	reloaded = 0;
	reloadExtensionsError: Error | null = null;
	async reloadExtensions(): Promise<void> {
		if (this.reloadExtensionsError) {
			const err = this.reloadExtensionsError;
			this.reloadExtensionsError = null;
			throw err;
		}
		this.reloaded++;
	}

	async followUp(text: string): Promise<void> {
		this.followUps.push(text);
	}

	async compact(customInstructions?: string): Promise<void> {
		if (this.nextCompactError) {
			const err = this.nextCompactError;
			this.nextCompactError = null;
			throw err;
		}
		if (this.compactDelayMs) {
			await new Promise((r) => setTimeout(r, this.compactDelayMs));
		}
		this.compacted.push({ customInstructions });
	}

	/** abort 挂起开关（模拟 pi agent loop 卡死：abort RPC 永不响应） */
	hangAbort = false;
	/** abort 门闸（模拟真实管道时序：pi 事件先于 abort RPC 响应到达 kernel。
	 *  置为 pending promise 时 abort 挂起，resolve 后继续返回。 */
	abortGate: Promise<void> | null = null;

	async abort(): Promise<void> {
		this.aborts++;
		if (this.hangAbort) {
			// 真实管道语义：进程被杀后挂起的 abort RPC 以「进程已退出」reject（onProcExit），
			// dispose() 真杀时才触发——surviveDisposes 模拟的「杀而未死」不应打断挂起 RPC。
			await new Promise<void>((_resolve, reject) => {
				this.hungAbortRejects.push(() =>
					reject(new Error("pi rpc 进程已退出 (code=137, signal=SIGKILL)")),
				);
			});
		}
		if (this.abortGate) await this.abortGate;
	}

	/** hangAbort 挂起的 abort 的 reject 回调，dispose 真杀时逐个触发 */
	private hungAbortRejects: Array<() => void> = [];

	async setModel(provider: string, modelId: string): Promise<any> {
		this.models.push({ provider, modelId });
		// 真实 pi 的 set_model 会回传模型对象（含 contextWindow / maxTokens）
		return this.modelToReturn;
	}

	async setThinkingLevel(level: string): Promise<void> {
		this.thinkingLevels.push(level);
	}

	/** dispose 调用次数（探活重试断言用） */
	disposeCalls = 0;
	/** 前 N 次 dispose 后进程仍存活（模拟强杀未生效/竞态），之后恢复默认真死 */
	surviveDisposes = 0;

	async dispose(): Promise<void> {
		this.disposeCalls++;
		if (this.disposeCalls <= this.surviveDisposes) return; // 强杀未落地：进程还活着
		this.alive = false;
		for (const reject of this.hungAbortRejects.splice(0)) reject();
	}

	/** 手动注入事件（驱动 AgentManager 的 busy/队列状态机） */
	emit(e: RpcEvent): void {
		this.opts.onEvent(e);
	}

	/** 模拟进程意外退出（AgentManager 应标记崩溃并合成错误事件） */
	simulateCrash(code = 1): void {
		this.alive = false;
		this.opts.onExit?.(code, null);
	}
}

/**
 * 生成 createClientFn 工厂：每次 AgentManager spawn 记录一个 FakeSessionClient 到数组。
 * 用法：const fakes: FakeSessionClient[] = []; new AgentManager({ ..., createClientFn: fakeClientFactory(fakes) })
 */
export function fakeClientFactory(fakes: FakeSessionClient[]) {
	return (opts: RpcClientOpts) => {
		const fake = new FakeSessionClient(opts);
		fakes.push(fake);
		// AgentManager 类型要求 RpcClient，按同形结构桥接
		return fake as unknown as import("../../src/rpc-client").RpcClient;
	};
}
