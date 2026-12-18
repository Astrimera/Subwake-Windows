import type { V1Input, V1Run } from "../types/protocol";
import { canSteerV1Run, selectV1ChatRun } from "./v1Adapters";
import { v1Api } from "./v1Client";

export interface ChatDelivery {
  chatId: string;
  requestId: string;
  targetRun: string | null;
}

type DeliveryApi = Pick<typeof v1Api, "getChatRuns" | "getRun" | "steerRun" | "submitRun">;

export async function planChatDelivery(
  chatId: string, requestId: string, api: Pick<DeliveryApi, "getChatRuns"> = v1Api
): Promise<ChatDelivery> {
  const running = selectV1ChatRun((await api.getChatRuns(chatId, { limit: 30 })).runs);
  return { chatId, requestId, targetRun: canSteerV1Run(running) ? running.id : null };
}

// Retries use the original destination even if a different turn has started.
// The server checks its request receipt before reporting a finished turn.
export async function deliverChatInput(
  route: ChatDelivery,
  input: V1Input,
  options: { model_id?: string | null; effort?: string | null } = {},
  api: DeliveryApi = v1Api
): Promise<V1Run> {
  const { chatId, requestId, targetRun } = route;
  if (targetRun) {
    // Notes can survive an app restart. Validate the persisted run against
    // the file's actual owner before sending any text or attachment.
    if ((await api.getRun(targetRun)).chat_id !== chatId) throw new Error("Run belongs to another chat");
    try {
      return await api.steerRun(targetRun, requestId, input);
    } catch (error) {
      if (!(error instanceof Error) || !error.message.endsWith("submit a new turn for a finished run")) throw error;
    }
  }
  return api.submitRun(chatId, { ...options, request_id: requestId, input });
}
