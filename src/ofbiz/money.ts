/**
 * Money as integer paise (bigint), never floating point: 0.1 + 0.2 !== 0.3 in JavaScript.
 * OFBiz returns prices as decimal strings such as "27.00".
 */

/** "27.5" -> 2750n. Throws on anything that is not a plain decimal amount. */
export function toPaise(amount: string | number): bigint {
  const s = String(amount).trim();
  const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(s);
  if (!m) throw new Error(`Not an amount: ${s}`);
  return BigInt(m[1]!) * 100n + BigInt((m[2] ?? '').padEnd(2, '0'));
}

/** 143000n -> "1430.00" */
export function formatRupees(paise: bigint): string {
  const rupees = paise / 100n;
  const rest = (paise % 100n).toString().padStart(2, '0');
  return `${rupees}.${rest}`;
}
