// The form also asks for a hash before the user has entered a valid account.
import { duskRecipientHash as hash } from "@dusk-network/protocols/hyperlane";

export function duskRecipientHash(account) {
  try {
    return hash(String(account ?? "").trim());
  } catch {
    return null;
  }
}
