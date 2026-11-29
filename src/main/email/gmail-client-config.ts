declare const __KEQUING_GMAIL_CLIENT_ID__: string | undefined;
declare const __KEQUING_GMAIL_CLIENT_SECRET__: string | undefined;

export function getGmailClientId(): string | null {
  if (typeof __KEQUING_GMAIL_CLIENT_ID__ !== "string") return null;
  const clientId = __KEQUING_GMAIL_CLIENT_ID__.trim();
  return clientId.length > 0 ? clientId : null;
}

export function getGmailClientSecret(): string | null {
  if (typeof __KEQUING_GMAIL_CLIENT_SECRET__ !== "string") return null;
  const clientSecret = __KEQUING_GMAIL_CLIENT_SECRET__.trim();
  return clientSecret.length > 0 ? clientSecret : null;
}
