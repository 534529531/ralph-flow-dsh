import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-api-gateway/client";
import { RemoteSnapshotStream } from "@deepseek-ai/dsh-api-gateway/client";
import { parseStatusFrame, type StatusFrame, type ViewerAsset, type WorkflowStatus } from "../status-contract.js";
import type { ConnectionState } from "./connection.js";

export interface ClientStatus {
  status: WorkflowStatus | null;
  connection: ConnectionState;
  error: string | null;
  catalog: ViewerAsset[];
}

/** One lazy stream per Session, shared by the Session Panel activity and the input dock. Last unsubscribe releases it. */
export function createStatusSource(ctx: Context, sessionId: string) {
  let snapshot: ClientStatus = { status: null, connection: "connecting", error: null, catalog: [] };
  const listeners = new Set<() => void>();
  let stream: RemoteSnapshotStream<StatusFrame, StatusFrame> | undefined;
  let token = 0;
  const publish = (next: ClientStatus) => {
    if (JSON.stringify(next) === JSON.stringify(snapshot)) return;
    snapshot = next;
    for (const listener of listeners) listener();
  };
  const start = () => {
    const incarnation = ++token;
    publish({ ...snapshot, connection: "connecting" });
    // 物理断连仍由宿主 RemoteStream 自动重开：保留最后状态，文案由连接判据统一给。
    const reconnect = () => {
      if (incarnation === token) publish({ ...snapshot, connection: "offline" });
    };
    // 终结失败（正常 EOF、协议错误或会话校验失败）不会再重开：只保留最后状态。
    const terminal = (_error: unknown) => {
      if (incarnation === token) publish({ ...snapshot, connection: "ended" });
    };
    const accept = (raw: StatusFrame) => {
      if (incarnation !== token) return;
      const frame = parseStatusFrame(raw);
      if (frame.sessionId !== sessionId) throw new Error("status stream crossed Session binding");
      publish({ status: frame.status, connection: "live", error: frame.error, catalog: frame.catalog });
    };
    const carrier = ctx.remote.$stream<StatusFrame>({
      name: `ralphflow status ${sessionId}`,
      open: (signal) => ctx.remote.ralphflowStatus.watch(sessionId, signal),
      ended: () => new Error("workflow status stream ended"),
      carrierFailed: reconnect,
    });
    stream = new RemoteSnapshotStream(carrier, {
      name: "ralphflow status", isSnapshot: (frame): frame is StatusFrame => frame.kind === "snapshot",
      replace: accept, update: accept, failed: terminal,
    });
    stream.start();
  };
  const stop = () => {
    ++token;
    const current = stream; stream = undefined;
    void current?.dispose();
  };
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (listeners.size === 1) start();
      return () => { listeners.delete(listener); if (listeners.size === 0) stop(); };
    },
    dispose() { stop(); listeners.clear(); },
  };
}
