// Stands in for `tandem tunnel` inside the temporary repository copies that
// test/install.test.ts installs from: no systemd unit, no network. Each call
// appends its argv to FIXTURE_TUNNEL_LOG. `install` writes <state>/tunnel.json
// unless FIXTURE_TUNNEL_FAIL is set; `remove --keep-record` renames it to
// tunnel.saved.json, as the real command does.
import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

function stateDir(): string {
  const override = process.env["TANDEM_STATE_DIR"];
  if (override !== undefined && override !== "") return override;
  return join(process.env["XDG_STATE_HOME"] ?? join(homedir(), ".local", "state"), "tandem");
}

function option(argv: readonly string[], flag: string): string | undefined {
  const at = argv.indexOf(flag);
  return at < 0 ? undefined : argv[at + 1];
}

export const name = "tunnel";
export const summary = "fixture tunnel";

export function run(argv: readonly string[]): number {
  const log = process.env["FIXTURE_TUNNEL_LOG"];
  if (log !== undefined && log !== "") appendFileSync(log, `${JSON.stringify(argv)}\n`);
  const record = join(stateDir(), "tunnel.json");
  if (argv[0] === "install") {
    if (process.env["FIXTURE_TUNNEL_FAIL"] === "1") {
      console.error("no System One answer through the tunnel: probe_unreachable; the unit was removed");
      return 7;
    }
    const localPort = Number(option(argv, "--local-port") ?? "11438");
    mkdirSync(stateDir(), { recursive: true });
    writeFileSync(
      record,
      `${JSON.stringify({
        unit: "tandem-clef-tunnel.service",
        endpoint: `http://127.0.0.1:${localPort}/v1/systemone`,
        host: option(argv, "--host"),
        remote_port: Number(option(argv, "--remote-port")),
        local_port: localPort,
        identity: option(argv, "--identity") ?? null,
      })}\n`,
    );
    return 0;
  }
  if (argv[0] === "remove") {
    if (existsSync(record)) {
      if (argv.includes("--keep-record")) renameSync(record, join(stateDir(), "tunnel.saved.json"));
      else rmSync(record);
    }
    return 0;
  }
  return 2;
}
