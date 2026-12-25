import { createHmac, timingSafeEqual } from "node:crypto";

const TOLERANCE_SECONDS = 300;

export function sign(body: string, secret: string, nowMs: number): string {
  const t = Math.floor(nowMs / 1000);
  return `t=${t},v1=${mac(t, body, secret)}`;
}

/** Check a `t=<unix seconds>,v1=<hex hmac>` header. Old signatures fail, which stops replays. */
export function verify(header: string, body: string, secret: string, nowMs: number): boolean {
  const match = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/.exec(header);
  if (!match?.[1] || !match[2]) return false;
  const t = Number(match[1]);
  if (Math.abs(nowMs / 1000 - t) > TOLERANCE_SECONDS) return false;
  return timingSafeEqual(Buffer.from(match[2], "hex"), Buffer.from(mac(t, body, secret), "hex"));
}

function mac(t: number, body: string, secret: string): string {
  return createHmac("sha256", secret).update(`${t}.${body}`).digest("hex");
}
