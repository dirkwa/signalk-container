/**
 * Manual verification that `ApiKeepalive` keeps a socket-activated podman API
 * service from exiting between the plugin's polls.
 *
 * Not part of `npm test`: it needs a live podman whose `podman.service` is
 * started by `podman.socket` with the default idle timeout, and it spends a
 * minute of wall clock.
 *
 * It polls the socket the way the plugin's timers do, with one `version()`
 * call every POLL_MS (longer than the service's 5 s idle timeout), and reads
 * `podman.service`'s MainPID around each poll. Every new PID is a service
 * that exited and was started again.
 *
 * Usage, from the repo root after `npm run build`:
 *
 *   node dist/scripts/tests/verify-api-keepalive.js            # keepalive on
 *   node dist/scripts/tests/verify-api-keepalive.js baseline   # off: the churn
 *
 * Exits non-zero if the service was started again while the keepalive held
 * it, and with 2 when there is no podman.service to watch.
 */
import { execFileSync } from "node:child_process";
import Docker from "dockerode";
import { ApiKeepalive, KEEPALIVE_EVENTS_FILTER } from "../../apiKeepalive.js";

const SOCKET = `/run/user/${String(process.getuid?.() ?? 1000)}/podman/podman.sock`;
const POLL_MS = 15_000;
const POLLS = 4;
/** Time for the first stream to open before the first poll. */
const SETTLE_MS = 1_000;

function servicePid(): number {
  const out = execFileSync(
    "systemctl",
    ["--user", "show", "podman.service", "-p", "MainPID", "--value"],
    { encoding: "utf8" },
  );
  return Number.parseInt(out.trim(), 10);
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

async function main(): Promise<number> {
  const baseline = process.argv[2] === "baseline";
  try {
    servicePid();
  } catch {
    console.error("no user podman.service to watch (systemctl failed)");
    return 2;
  }
  const docker = new Docker({ socketPath: SOCKET });
  const keepalive = new ApiKeepalive({
    open: (signal) =>
      docker.getEvents({
        filters: KEEPALIVE_EVENTS_FILTER,
        abortSignal: signal,
      }),
    now: () => Date.now(),
    setTimer: (fn, delayMs) => setTimeout(fn, delayMs),
    clearTimer: (handle) => clearTimeout(handle as NodeJS.Timeout),
    debug: (msg) => console.log(`  ${msg}`),
  });
  if (!baseline) keepalive.start();
  await sleep(SETTLE_MS);

  const pids = new Set<number>();
  try {
    for (let i = 0; i < POLLS; i++) {
      await docker.version();
      const pid = servicePid();
      pids.add(pid);
      console.log(
        `  poll ${String(i + 1)}/${String(POLLS)}: MainPID ${String(pid)}`,
      );
      if (i < POLLS - 1) await sleep(POLL_MS);
    }
  } finally {
    keepalive.stop();
  }

  const starts = pids.size - 1;
  console.log(
    `${baseline ? "baseline" : "keepalive"}: ${String(starts)} restart(s) of podman.service over ${String(POLLS)} polls`,
  );
  return !baseline && starts > 0 ? 1 : 0;
}

process.exitCode = await main();
