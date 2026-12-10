// Alert notification text, in the language the rule was created in (rule.locale).
const en = {
  firing: "{name}: {what} is {value} ({op} {threshold})",
  firingChange: "{name}: {what} changed {value}% vs the previous {window} min ({op} {threshold}%)",
  resolved: "{name} is back to normal ({value})",
  agentOffline: "{name}: {count} player(s) offline for more than {minutes} min: {names}",
  players: "Players",
  sites: "Sites",
  site: {
    offline: "{name}: {count} site(s) offline for more than {minutes} min: {names}",
    backlog: "{name}: {count} site(s) with data waiting more than {minutes} min: {names}",
    disk: "{name}: {count} site(s) with the disk {threshold}% full or more: {names}",
    update_failed: "{name}: {count} site(s) failed or rolled back an update: {names}",
    drift: "{name}: {count} site(s) behind the latest release: {names}",
  },
  group: "Group",
  firingGroup: "{name}: {met} of {total} in {group} — {what} {op} {threshold} (worst {value}): {names}",
  firingGroupChange: "{name}: {met} of {total} in {group} — {what} changed {op} {threshold}% vs the previous {window} min (worst {value}%): {names}",
  emailSubject: "[{severity}] {name} — {org}",
  emailBody: "{message}\n\nDevice: {device}\nTime: {time}\n\nOpen the alerts app: {link}\n\nSent by zc8.",
  severity: { info: "Info", warning: "Warning", critical: "Critical" },
};
const ptBR: typeof en = {
  firing: "{name}: {what} está em {value} ({op} {threshold})",
  firingChange: "{name}: {what} variou {value}% em relação aos {window} min anteriores ({op} {threshold}%)",
  resolved: "{name} voltou ao normal ({value})",
  agentOffline: "{name}: {count} player(s) offline há mais de {minutes} min: {names}",
  players: "Players",
  sites: "Sites",
  site: {
    offline: "{name}: {count} site(s) offline há mais de {minutes} min: {names}",
    backlog: "{name}: {count} site(s) com dados à espera há mais de {minutes} min: {names}",
    disk: "{name}: {count} site(s) com o disco {threshold}% cheio ou mais: {names}",
    update_failed: "{name}: {count} site(s) com atualização que falhou ou foi revertida: {names}",
    drift: "{name}: {count} site(s) atrás da versão mais recente: {names}",
  },
  group: "Grupo",
  firingGroup: "{name}: {met} de {total} em {group} — {what} {op} {threshold} (pior {value}): {names}",
  firingGroupChange: "{name}: {met} de {total} em {group} — {what} variou {op} {threshold}% em relação aos {window} min anteriores (pior {value}%): {names}",
  emailSubject: "[{severity}] {name} — {org}",
  emailBody: "{message}\n\nDispositivo: {device}\nHorário: {time}\n\nAbra o app de alertas: {link}\n\nEnviado pelo zc8.",
  severity: { info: "Info", warning: "Atenção", critical: "Crítico" },
};
export const alertStrings = (locale: string) => (locale === "pt-BR" ? ptBR : en);
export const fill = (s: string, vars: Record<string, string | number>) => s.replace(/\{(\w+)\}/g, (w, k: string) => (k in vars ? String(vars[k]) : w));
