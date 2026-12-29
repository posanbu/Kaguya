/**
 * 功能概述：为每个就绪的登录连接独立维护已观察目录，供当前会话同步读取。
 * 主要职责：连接时预热，定时有界刷新，丢弃旧连接晚到的结果与过期快照。
 * 代码库关系：AdapterHost 管理生命周期，授权和在线复核留在 Runtime。
 * 输入输出与副作用：每个连接最多一个后台查询和一个单次计时器，读取无 I/O。
 */
import type {
  ObservedTargetDirectory,
  ObservedTargetSnapshot,
  TargetDirectorySnapshot,
} from "@kaguya/platform-adapters";

const refreshMs = 240_000;
const maximumAgeMs = 300_000;
const retryMs = 30_000;
interface Connection {
  snapshot?: ObservedTargetSnapshot;
  timer?: ReturnType<typeof setTimeout>;
}
export class ConnectedDirectories implements ObservedTargetDirectory {
  readonly #connections = new Map<string, Connection>();
  constructor(
    private readonly query: (id: string) => Promise<TargetDirectorySnapshot>,
    private readonly current: (generation: string) => boolean,
    private readonly now: () => Date,
  ) {}

  sync(id: string, ready: boolean) {
    const previous = this.#connections.get(id);
    if (previous) {
      clearTimeout(previous.timer);
      this.#connections.delete(id);
    }
    if (!ready) return;
    const connection: Connection = {};
    this.#connections.set(id, connection);
    void this.refresh(id, connection);
  }

  peekTargets(id: string) {
    const view = this.#connections.get(id)?.snapshot;
    if (!view || !this.current(view.generation)) return undefined;
    const age = this.now().getTime() - Date.parse(view.observedAt);
    return age >= 0 && age < maximumAgeMs ? view : undefined;
  }

  private async refresh(id: string, connection: Connection) {
    let delay = retryMs;
    try {
      const snapshot = await this.query(id);
      if (this.#connections.get(id) !== connection) return;
      if (snapshot.selfId && this.current(snapshot.generation)) {
        connection.snapshot = {
          ...snapshot,
          selfId: snapshot.selfId,
          observedAt: this.now().toISOString(),
        };
        delay = refreshMs;
      } else {
        delete connection.snapshot;
      }
    } catch {
      delete connection.snapshot;
    }
    if (this.#connections.get(id) !== connection) return;
    connection.timer = setTimeout(
      () => void this.refresh(id, connection),
      delay,
    );
    connection.timer.unref?.();
  }
}
