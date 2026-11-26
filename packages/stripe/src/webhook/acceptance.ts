import { SynzaError } from "synza/effect";
import { webhookStorageError } from "./webhook.storage.ts";

// @lat: [[storage#Jazz transaction acceptance]]
// Missing provider evidence and an uncertain local commit share a public code.
// The processor must not record a failed attempt after an uncertain completion.
export class WebhookAcceptanceUnknown extends SynzaError {
  constructor() {
    super({
      code: "OUTCOME_UNKNOWN",
      message: "Webhook completion acceptance requires reconciliation.",
    });
  }
}

export function webhookCompletionError(error: unknown): SynzaError {
  // Domain evidence failures inside the transaction are confirmed rejections,
  // not uncertain authority verdicts. Preserve the native error until this seam.
  if (error instanceof SynzaError) return error;
  const mapped = webhookStorageError(error);
  return mapped.code === "OUTCOME_UNKNOWN" ? new WebhookAcceptanceUnknown() : mapped;
}
