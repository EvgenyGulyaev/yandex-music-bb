import type { AccountInfo } from "./types.ts";

export function accountIdentity(account: AccountInfo | null): string {
  if (!account) return "loading";
  if (account.authenticated) return `auth:${account.uid ?? account.name ?? "unknown"}`;
  return account.hasToken ? "invalid" : "guest";
}

export class LatestGeneration {
  private value = 0;

  begin(): number {
    return ++this.value;
  }

  invalidate(): void {
    this.value += 1;
  }

  isCurrent(token: number): boolean {
    return token === this.value;
  }
}
