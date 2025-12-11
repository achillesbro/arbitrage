import { DaemonClient } from "@arb/hypercore";

export async function getDaemon(): Promise<DaemonClient> {
  const d = new DaemonClient();
  await d.connect();
  return d;
}
