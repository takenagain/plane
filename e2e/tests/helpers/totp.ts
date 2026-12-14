import { generateSync } from "otplib";

export function generateE2eTotpCode(secret: string): string {
  return generateSync({ secret });
}
