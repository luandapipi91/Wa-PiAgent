/** ws-server 在 prompt / ensureStarted 失败时，判断是否该静默「agent 启动失败」误报。
 *  两类是内核自己收尾导致在途 RPC 失败，并非启动失败：
 *  - 用户显式强行停止（forceStop）：合成的「已强行停止」终态已告知用户，再弹「启动失败」自相矛盾；
 *  - SESSION_DISPOSED：创建期被删除 / 强停时以「会话已清理」退出。
 *  其他真实失败（无 API key、模型校验不过、非收尾的崩溃）照常广播。 */
export function isBenignStartFailure(
	err: unknown,
	userForceStopped: boolean,
): boolean {
	if (userForceStopped) return true;
	return (err as { code?: string } | null)?.code === "SESSION_DISPOSED";
}
