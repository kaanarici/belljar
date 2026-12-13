import type { CdpGateway } from "@belljar/bridge";
import { type GrantScope, WS_CLOSE_CODES } from "@belljar/contracts";
import type { RuntimeSession } from "@belljar/runtime";
import { DaemonHttpError } from "./ops.ts";
export function assertCdpAvailable(scope: GrantScope, runtime: RuntimeSession) {
  if (scope === "cdp_owner" && runtime.handoff().state !== "active") {
    throw new DaemonHttpError(409, "bad_request", "action_refused:controller_busy");
  }
}

export function guardOwnerGateway(gateway: CdpGateway, runtime: RuntimeSession) {
  const handoff = runtime.handoff();
  const { handleMessage, attachSocket } = gateway;
  gateway.attachSocket = (socket, role) =>
    handoff.state === "active"
      ? attachSocket(socket, role)
      : { ok: false, code: WS_CLOSE_CODES.SCOPE_OR_REVOKED, reason: "controller_busy" };
  gateway.handleMessage = async (socket, text) => {
    if (handoff.state !== "active") {
      gateway.detachSocket(socket);
      socket.close(WS_CLOSE_CODES.SCOPE_OR_REVOKED, "controller_busy");
      return;
    }
    using _input = handoff.beginInput();
    await handleMessage(socket, text);
  };
}
