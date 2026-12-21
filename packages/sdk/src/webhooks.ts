// SPDX-License-Identifier: Apache-2.0
import type { CreateWebhook, RegisteredWebhook, Webhook, WebhookDeadLetter } from "@belljar/contracts";
import { RemoteHttpError } from "./remote-control.ts";

export {
  type CreateWebhook,
  type RegisteredWebhook,
  signWebhookPayload,
  verifyWebhookSignature,
  type Webhook,
  type WebhookDeadLetter,
  type WebhookEvent,
  type WebhookPayload,
} from "@belljar/contracts";

type Send = <T>(path: string, method: string, body?: CreateWebhook) => Promise<{ data: T }>;
/** Filters for `listWebhookDlq`: one webhook's dead letters, newest first, at most `limit`. */
export type WebhookDlqQuery = { webhookId?: string; limit?: number };

const ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const MAX_DLQ_LIMIT = 200;
const deliveryPath = (id: string) => {
  if (!ID_RE.test(id)) throw new TypeError("invalid_delivery_id");
  return `/v1/webhooks/dlq/${id}`;
};

export class RemoteWebhooks {
  constructor(private readonly send: Send) {}

  async registerWebhook(body: CreateWebhook) {
    return (await this.send<RegisteredWebhook>("/v1/webhooks", "POST", body)).data;
  }

  async listWebhooks() {
    return (await this.send<{ webhooks: Webhook[] }>("/v1/webhooks", "GET")).data.webhooks;
  }

  async deleteWebhook(id: string) {
    if (!ID_RE.test(id)) throw new TypeError("invalid_webhook_id");
    return this.#delete(`/v1/webhooks/${id}`);
  }

  /** Dead-lettered deliveries for this principal, newest first. */
  async listWebhookDlq({ webhookId, limit }: WebhookDlqQuery = {}): Promise<WebhookDeadLetter[]> {
    const query = new URLSearchParams();
    if (webhookId !== undefined) {
      if (!ID_RE.test(webhookId)) throw new TypeError("invalid_webhook_id");
      query.set("webhookId", webhookId);
    }
    if (limit !== undefined) {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_DLQ_LIMIT)
        throw new TypeError("invalid_limit");
      query.set("limit", String(limit));
    }
    const path = query.size ? `/v1/webhooks/dlq?${query}` : "/v1/webhooks/dlq";
    return (await this.send<{ deliveries: WebhookDeadLetter[] }>(path, "GET")).data.deliveries;
  }

  /** Requeues a dead letter with its attempts reset; a missing or foreign id rejects with HTTP 404. */
  async retryWebhookDelivery(deliveryId: string): Promise<WebhookDeadLetter> {
    const path = `${deliveryPath(deliveryId)}/retry`;
    return (await this.send<{ delivery: WebhookDeadLetter }>(path, "POST")).data.delivery;
  }

  /** Drops a dead letter; `false` when it does not exist. */
  async deleteWebhookDelivery(deliveryId: string): Promise<boolean> {
    return this.#delete(deliveryPath(deliveryId));
  }

  async #delete(path: string) {
    try {
      await this.send<void>(path, "DELETE");
      return true;
    } catch (error) {
      if (error instanceof RemoteHttpError && error.status === 404) return false;
      throw error;
    }
  }
}
