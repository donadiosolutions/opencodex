import type { TFn } from "../i18n/shared";
import type { LogEntry } from "../components/logs-page/logs-entry-model";

export function transportLabel(transport: string | undefined, t: TFn): string {
  if (transport === "http") return t("logs.transport.http");
  if (transport === "websocket") return t("logs.transport.websocket");
  if (transport === "mixed") return t("logs.transport.mixed");
  return t("logs.notRecorded");
}

export function accountLabel(account: string | undefined, t: TFn, aliases?: ReadonlyMap<string, string>): string {
  if (!account) return t("logs.notRecorded");
  if (account === "main") return t("logs.account.main");
  const alias = aliases?.get(account);
  return alias ? t("logs.account.withAlias", { alias, label: account }) : account;
}

export function hasTransportOrAccount(log: Pick<LogEntry, "inboundTransport" | "upstreamTransport" | "accountLogLabel">): boolean {
  return Boolean(log.inboundTransport || log.upstreamTransport || log.accountLogLabel);
}
