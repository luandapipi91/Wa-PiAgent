// ProjectStore 的记忆感知装饰（记忆整理管线任务 5，规格 §4.3.1 来源删除口径）：
// - deleteSession（软删进回收站）：base 成功后把该会话支撑的自动知识立即失效——「忘掉」的即时性；
// - restoreSession（回收站恢复）：base 成功后撤销因 source_deleted 失效且来源已恢复的知识；
// - permanentlyDeleteSessions（彻底删除）：直接透传 base。物理删除只发生在软删之后，
//   相关知识在软删阶段已失效，此处无额外记忆动作。
//
// 装饰方式：Proxy 转发 base，仅覆盖上述方法。不用 Object.create(base) 原型委托——
// ProjectStore 全部写路径走 serialized() 读写 this.writeQueue，原型链委托会让写队列
// 在包装对象上分叉（this 指向 wrapper 后写出新属性），失去「读-改-写」互斥，
// 正是 projects.json 丢失更新事故的根因；Proxy 对每个函数 bind(target)，
// 保证包括 CascadingProjectStore 覆写方法在内的所有方法 this 都落在 base 上。
import type { Database } from "bun:sqlite";
import { ProjectStore } from "../../project-store";
import { CurationStore } from "./store";
import { invalidateUnsupportedKnowledge, restoreSupportedKnowledge } from "./retention";

export function createMemoryAwareProjectStore(base: ProjectStore, db: Database): ProjectStore {
  const store = new CurationStore(db);
  return new Proxy(base, {
    get(target, prop) {
      if (prop === "deleteSession") {
        return async (id: string): Promise<void> => {
          // base 失败（loadStrict 抛错）即中断：会话记录还在，知识不该被失效
          await target.deleteSession(id);
          // 传播失败（记忆库损坏/busy_timeout 耗尽/磁盘故障）只告警不抛：会话已删成功，
          // 异常抛回调用方会让用户重试扑空（回收站里找不到刚删的会话）。记忆降级条款：
          // 传播缺席只是失效不即时，绝不能阻断删除/恢复主流程。
          try {
            store.runInTransaction(() => invalidateUnsupportedKnowledge(store, [id]));
          } catch (err) {
            console.warn(`[kernel] 会话删除后的知识失效传播失败（会话 ${id} 已删，不影响删除主流程）:`, err);
          }
        };
      }
      if (prop === "restoreSession") {
        return async (id: string): Promise<void> => {
          await target.restoreSession(id);
          try {
            store.runInTransaction(() => restoreSupportedKnowledge(store, [id]));
          } catch (err) {
            console.warn(`[kernel] 会话恢复后的知识恢复传播失败（会话 ${id} 已恢复，不影响恢复主流程）:`, err);
          }
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  }) as ProjectStore;
}
