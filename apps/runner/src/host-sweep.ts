interface HostRow {
  start?: string;
  enabled?: boolean;
  labels?: string[];
  config?: Record<string, unknown>;
}

export function relayHostsOf(hostsOut: unknown): (HostRow & { sshHost: string })[] {
  const out: (HostRow & { sshHost: string })[] = [];
  for (const h of (hostsOut as { items?: HostRow[] }).items ?? []) {
    const sshHost = h.config?.ssh_host;
    if (h.start === "relay" && h.enabled !== false && typeof sshHost === "string" && sshHost)
      out.push({ ...h, sshHost });
  }
  return out;
}
