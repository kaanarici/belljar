// SPDX-License-Identifier: Apache-2.0
import type { CreateWebhook, RegisteredWebhook, Webhook } from "@belljar/contracts";
import { RemoteHttpError } from "./remote-control.ts";

export {
  type CreateWebhook,
  type RegisteredWebhook,
  signWebhookPayload,
  verifyWebhookSignature,
  type Webhook,
  type WebhookEvent,
  type WebhookPayload,
} from "@belljar/contracts";

type Send = <T>(path: string, method: string, body?: CreateWebhook) => Promise<{ data: T }>;

export class RemoteWebhooks {
  constructor(private readonly send: Send) {}

  async registerWebhook(body: CreateWebhook) {
    return (await this.send<RegisteredWebhook>("/v1/webhooks", "POST", body)).data;
  }

  async listWebhooks() {
    return (await this.send<{ webhooks: Webhook[] }>("/v1/webhooks", "GET")).data.webhooks;
  }

  async deleteWebhook(id: string) {
    if (!/^[\w-]+$/.test(id)) throw new TypeError("invalid_webhook_id");
    try {
      await this.send<void>(`/v1/webhooks/${id}`, "DELETE");
      return true;
    } catch (error) {
      if (error instanceof RemoteHttpError && error.status === 404) return false;
      throw error;
    }
  }
}
