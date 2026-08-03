// Svastha app customer lookup.
//
// The bot calls this when an existing customer shares their registered mobile
// number, so it can greet them by name and answer plan questions when the team
// is offline.
//
// EXPECTED API CONTRACT (implement this endpoint on the Svastha app backend):
//   GET  {CUSTOMER_API_URL}?phone=<digits, incl. country code if not Indian>
//   Header: Authorization: Bearer {CUSTOMER_API_KEY}
//   200 → { "found": true,  "name": "...", "phone": "...",
//           "active_plan": "...", "plan_expiry": "YYYY-MM-DD", ... }
//   200 → { "found": false }
// Any extra fields returned are passed to the AI as-is, so the backend can add
// fields (e.g. coach name, renewal link) without changing this code.
// If the backend uses different query/field names, adapt them here only.
import { ENV } from "./settings.js";

export interface CustomerInfo {
  found: boolean;
  [key: string]: unknown;
}

export function customerLookupConfigured(): boolean {
  return Boolean(ENV.CUSTOMER_API_URL);
}

/** Normalize: keep digits; 10-digit numbers are treated as Indian (+91). */
export function normalizePhone(raw: string): string {
  let digits = raw.replace(/\D/g, "");
  if (digits.length === 10) digits = "91" + digits;
  return digits;
}

export async function lookupCustomer(
  phoneRaw: string,
): Promise<CustomerInfo | { error: string }> {
  if (!customerLookupConfigured()) {
    return {
      error: "Customer lookup is not configured (CUSTOMER_API_URL not set).",
    };
  }
  const phone = normalizePhone(phoneRaw);
  try {
    const url = new URL(ENV.CUSTOMER_API_URL);
    url.searchParams.set("phone", phone);
    const r = await fetch(url, {
      headers: ENV.CUSTOMER_API_KEY
        ? { Authorization: `Bearer ${ENV.CUSTOMER_API_KEY}` }
        : {},
      signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) {
      console.error(
        `Customer API ${r.status}: ${(await r.text()).slice(0, 200)}`,
      );
      return { error: `Customer lookup failed (${r.status}).` };
    }
    const data = (await r.json()) as CustomerInfo;
    return data;
  } catch (err) {
    console.error("Customer API error:", (err as Error).message);
    return { error: "Customer lookup temporarily unavailable." };
  }
}
