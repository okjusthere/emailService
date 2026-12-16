import { config } from "../../config/index.js";
import type { EmailProvider } from "./EmailProvider.js";
import { AzureEmailProvider } from "./AzureEmailProvider.js";
import { FakeEmailProvider } from "./FakeEmailProvider.js";
import { ResendEmailProvider } from "./ResendEmailProvider.js";

let provider: EmailProvider | undefined;

export function getEmailProvider(): EmailProvider {
  if (provider) return provider;
  switch (config.emailProvider) {
    case "fake":
      provider = new FakeEmailProvider();
      break;
    case "acs": {
      const { acsEndpoint, acsSender, acsCutoverAt, azureClientId, deliveryMode } = config;
      provider = new AzureEmailProvider({
        acsEndpoint,
        acsSender,
        acsCutoverAt,
        azureClientId,
        deliveryMode,
      });
      break;
    }
    case "resend":
      provider = new ResendEmailProvider(
        config.resendApiKey,
        config.resendWebhookSecret,
        config.resendWebhookPreviousSecret,
        config.resendWebhookPreviousSecretExpiresAt
      );
      break;
    default:
      throw new Error("Unsupported email provider");
  }
  return provider;
}

export function setEmailProviderForTest(value: EmailProvider | undefined): void {
  provider = value;
}
