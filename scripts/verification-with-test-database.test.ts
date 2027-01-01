import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

const repoRoot = path.resolve(import.meta.dirname, "..");
const scriptPath = path.join(
  repoRoot,
  "scripts/verification/with-test-database.sh",
);
const SANITIZED_HEADER =
  "[with-test-database] local PostgreSQL startup failed; sanitized server.log tail:";
const MISSING_LOG_NOTICE =
  "[with-test-database] local PostgreSQL startup failed; server.log is missing or empty.";
const REDACTED_LINE = "[redacted diagnostic line]";

const fixtureRoots: string[] = [];

const CONFLICTING_LOCALE_VARS = [
  "LANGUAGE",
  "LC_COLLATE",
  "LC_CTYPE",
  "LC_IDENTIFICATION",
  "LC_MESSAGES",
  "LC_MONETARY",
  "LC_NUMERIC",
  "LC_PAPER",
  "LC_TIME",
] as const;

const CONFLICTING_PG_VARS = [
  "PGHOST",
  "PGHOSTADDR",
  "PGPORT",
  "PGDATABASE",
  "PGUSER",
  "PGSERVICE",
  "PGSERVICEFILE",
  "PGPASSFILE",
  "PGOPTIONS",
  "PGSSLMODE",
  "PGSSLNEGOTIATION",
  "PGSSLCERT",
  "PGSSLCERTMODE",
  "PGSSLKEY",
  "PGSSLKEYLOGFILE",
  "PGSSLROOTCERT",
  "PGSSLCRL",
  "PGSSLCRLDIR",
  "PGSSLSNI",
  "PGSSLMINPROTOCOLVERSION",
  "PGSSLMAXPROTOCOLVERSION",
  "PGMINPROTOCOLVERSION",
  "PGMAXPROTOCOLVERSION",
  "PGGSSENCMODE",
  "PGGSSLIB",
  "PGGSSDELEGATION",
  "PGCHANNELBINDING",
  "PGREQUIREAUTH",
  "PGREQUIREPEER",
  "PGREQUIRESSL",
  "PGKRBSRVNAME",
  "PGDATA",
  "PGCLIENTENCODING",
  "PGAPPNAME",
  "PGCONNECT_TIMEOUT",
  "PGLOADBALANCEHOSTS",
  "PGTARGETSESSIONATTRS",
  "PG_FUTURE_LIBPQ_OPTION",
] as const;

function shSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

afterEach(async () => {
  await Promise.all(
    fixtureRoots
      .splice(0)
      .map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  fixtureRoots.push(dir);
  return dir;
}

async function allocatePort(): Promise<number> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const port = await new Promise<number>((resolve, reject) => {
      const server = net.createServer();
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (!address || typeof address === "string") {
          server.close(() => reject(new Error("Failed to allocate TCP port")));
          return;
        }
        const allocated = address.port;
        server.close((error) => (error ? reject(error) : resolve(allocated)));
      });
    });
    if (port > 1024 && port !== 5432 && port !== 54339) {
      return port;
    }
  }
  throw new Error("Could not allocate an isolated non-reserved TCP port");
}

function parseEnvDump(content: string): Record<string, string> {
  const parsed: Record<string, string> = {};
  for (const line of content.split("\n")) {
    if (!line) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    parsed[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return parsed;
}

async function writeExecutable(filePath: string, body: string): Promise<void> {
  await writeFile(filePath, body, { encoding: "utf8", mode: 0o755 });
  await chmod(filePath, 0o755);
}

function extractSanitizedTailLines(stderr: string): string[] {
  const parts = stderr.split(`${SANITIZED_HEADER}\n`);
  expect(parts.length).toBe(2);
  return (parts[1] ?? "").trimEnd().split("\n");
}

type PgCtlStartMode =
  | "succeed"
  | "fail-normal-diagnostics"
  | "fail-uri-edge-cases"
  | "fail-sensitive-keywords"
  | "fail-literal-secrets-and-metachars"
  | "fail-missing-log"
  | "fail-empty-log";

interface FakePgFixture {
  readonly root: string;
  readonly pgBin: string;
  readonly fakeHome: string;
  readonly fakeTmp: string;
  readonly envDir: string;
  readonly childScript: string;
  readonly childEnvFile: string;
  readonly secretsFile: string;
}

async function createFakePgFixture(options?: {
  readonly pgCtlStartMode?: PgCtlStartMode;
  readonly pgCtlExitCode?: number;
}): Promise<FakePgFixture> {
  const mode = options?.pgCtlStartMode ?? "succeed";
  const failExitCode = options?.pgCtlExitCode ?? 1;
  const root = await makeTempDir("linger-with-test-db-");
  const pgBin = path.join(root, "pg-bin");
  const fakeHome = path.join(root, "home");
  const fakeTmp = path.join(root, "tmp");
  const envDir = path.join(root, "captured-env");
  const childScript = path.join(root, "child.sh");
  const childEnvFile = path.join(root, "child.env");
  const secretsFile = path.join(root, "secrets.env");

  await mkdir(pgBin, { recursive: true });
  await mkdir(fakeHome, { recursive: true });
  await mkdir(fakeTmp, { recursive: true });
  await mkdir(envDir, { recursive: true });

  await writeExecutable(
    path.join(pgBin, "postgres"),
    `#!/usr/bin/env bash
set -euo pipefail
env > ${shSingleQuote(path.join(envDir, "postgres.env"))}
printf 'postgres (PostgreSQL) 17.12 (Fake)\\n'
`,
  );

  await writeExecutable(
    path.join(pgBin, "initdb"),
    `#!/usr/bin/env bash
set -euo pipefail
env > ${shSingleQuote(path.join(envDir, "initdb.env"))}
data_dir=""
while (($# > 0)); do
  case "$1" in
    -D)
      data_dir="$2"
      shift 2
      ;;
    *)
      shift
      ;;
  esac
done
mkdir -p "$data_dir"
`,
  );

  let pgCtlStartBehavior = `
    mkdir -p "$data_dir"
    printf '12345\\n' > "$data_dir/postmaster.pid"
    printf 'waiting for server to start.... done\\nserver started\\n'
    exit 0
  `;

  if (mode === "fail-normal-diagnostics") {
    pgCtlStartBehavior = `
    pg_root=$(dirname "$log_file")
    printf 'PG_ROOT=%s\\n' "$pg_root" > ${shSingleQuote(secretsFile)}
    long_line=$(printf 'x%.0s' {1..340})
    {
      printf 'EARLY_DROPPED_NOISE_01\\n'
      printf 'EARLY_DROPPED_NOISE_02\\n'
      printf 'EARLY_DROPPED_NOISE_03\\n'
      printf 'EARLY_DROPPED_NOISE_04\\n'
      printf '\\n'
      printf '   \\t   \\n'
      printf 'LOG: line 01 data=%s/data/pg_hba.conf\\n' "$pg_root"
      printf 'LOG: line 02 home=%s/config.ini\\n' "\${HOME:-}"
      printf 'LOG: line 03 bypass check passed on loopback\\n'
      printf 'LOG: line 04 https://127.0.0.1:5432/healthz ok\\n'
      printf 'LOG: line 05 \\033]0;bel-title\\007\\033]0;st-title\\033\\\\\\033[31mcolored startup message\\033[0m\\r\\n'
      printf 'LOG: line 06 long=%s\\n' "$long_line"
      printf 'LOG: line 07 listening on IPv4 address "127.0.0.1", port 54321\\n'
      printf 'LOG: line 08 starting PostgreSQL 17.12 (Homebrew)\\n'
      printf '2027-01-01 14:21:17.811 CST [77333] FATAL:  postmaster became multithreaded during startup\\n'
      printf '2027-01-01 14:21:17.811 CST [77333] HINT:  Set the LC_ALL environment variable to a valid locale.\\n'
      printf '2027-01-01 14:21:17.811 CST [77333] LOG:  database system is shut down\\n'
      printf 'LOG: line 12 unterminated final diagnostic line'
    } > "$log_file"
    printf 'pg_ctl: could not start server\\nExamine the log output.\\n' >&2
    exit ${failExitCode}
  `;
  } else if (mode === "fail-uri-edge-cases") {
    pgCtlStartBehavior = `
    pg_root=$(dirname "$log_file")
    printf 'PG_ROOT=%s\\n' "$pg_root" > ${shSingleQuote(secretsFile)}
    cat <<'EOFLOG' > "$log_file"
LOG: replica=https://unit:demo'value@example.test/path
LOG: replica=https://unit:demo,value@example.test/path
LOG: replica=https://unit:demo;value@example.test/path
LOG: replica=https://unit:demo)value@example.test/path
LOG: (https://u:p(1)@host/p), https://u2:p2@host2
LOG: dsn=postgres://u:p@ss@host:5432/db
LOG: primary=postgres://u1:secret1@127.0.0.1:5432/db replica=https://u2:secret2@example.com/hook
LOG: quoted='postgres://quoted_u:quoted_p@h/db'
LOG: custom=redis://ruser:rpass@127.0.0.1:6379/0
LOG: 2027-01-01 14:21:17.811 CST [77333] FATAL:  postmaster became multithreaded during startup
EOFLOG
    printf 'pg_ctl: could not start server\\n' >&2
    exit ${failExitCode}
  `;
  } else if (mode === "fail-sensitive-keywords") {
    pgCtlStartBehavior = `
    pg_root=$(dirname "$log_file")
    printf 'PG_ROOT=%s\\n' "$pg_root" > ${shSingleQuote(secretsFile)}
    pad=$(printf 'z%.0s' {1..320})
    {
      printf 'LOG: detail password=my_db_pass host=127.0.0.1\\n'
      printf 'LOG: PGPASSWORD=pg_secret_val\\n'
      printf 'LOG: Authorization: Bearer top_secret_jwt\\n'
      printf 'LOG: Set-Cookie: sid=cookie_secret_val; HttpOnly\\n'
      printf 'LOG: api_key=sk_live_111 apikey=sk_live_222\\n'
      printf 'LOG: client_secret=shh_val token=tok_val\\n'
      printf 'LOG: pwd=short_pwd_val\\n'
      printf 'LOG: PASS: colon_pass_val\\n'
      printf 'LOG: \\033[31mpassword\\033[0m=ansi_hidden_secret\\n'
      printf 'LOG: %s password=past_col_300_secret\\n' "$pad"
      printf 'LOG: %s https://late_u:late_s@example.test/p\\n' "$pad"
      printf 'LOG: bypass check passed without leaking\\n'
    } > "$log_file"
    printf 'pg_ctl: could not start server\\n' >&2
    exit ${failExitCode}
  `;
  } else if (mode === "fail-literal-secrets-and-metachars") {
    pgCtlStartBehavior = `
    pg_root=$(dirname "$log_file")
    generated_pw=$(cat "$pg_root/password")
    {
      printf 'PG_ROOT=%s\\n' "$pg_root"
      printf 'PGPASSWORD=%s\\n' "$generated_pw"
      printf 'TEAMHUB_TEST_RUN_TOKEN=%s\\n' "\${TEAMHUB_TEST_RUN_TOKEN:-}"
    } > ${shSingleQuote(secretsFile)}
    {
      printf 'LOG: literal-pw %s\\n' "$generated_pw"
      printf 'LOG: literal-tok %s\\n' "\${TEAMHUB_TEST_RUN_TOKEN:-}"
      printf 'LOG: safe-home %s\\\\pg.conf and root %s/data\\n' "\${HOME:-}" "$pg_root"
      printf 'LOG: 2027-01-01 14:21:17.811 CST [77333] HINT:  Set the LC_ALL environment variable to a valid locale.\\n'
    } > "$log_file"
    printf 'pg_ctl: could not start server\\n' >&2
    exit ${failExitCode}
  `;
  } else if (mode === "fail-missing-log") {
    pgCtlStartBehavior = `
    pg_root=$(dirname "$log_file")
    printf 'PG_ROOT=%s\\n' "$pg_root" > ${shSingleQuote(secretsFile)}
    printf 'pg_ctl: could not start server\\n' >&2
    exit ${failExitCode}
  `;
  } else if (mode === "fail-empty-log") {
    pgCtlStartBehavior = `
    pg_root=$(dirname "$log_file")
    printf 'PG_ROOT=%s\\n' "$pg_root" > ${shSingleQuote(secretsFile)}
    printf '   \\n\\t\\r\\n' > "$log_file"
    printf 'pg_ctl: could not start server\\n' >&2
    exit ${failExitCode}
  `;
  }

  await writeExecutable(
    path.join(pgBin, "pg_ctl"),
    `#!/usr/bin/env bash
set -euo pipefail
data_dir=""
log_file=""
action=""
while (($# > 0)); do
  case "$1" in
    -D)
      data_dir="$2"
      shift 2
      ;;
    -l)
      log_file="$2"
      shift 2
      ;;
    -m|-o)
      shift 2
      ;;
    start|stop)
      action="$1"
      shift
      ;;
    *)
      shift
      ;;
  esac
done
env > ${shSingleQuote(envDir)}"/pg_ctl_\${action}.env"
if [[ "$action" == "start" ]]; then
  ${pgCtlStartBehavior}
fi
if [[ "$action" == "stop" ]]; then
  rm -f -- "$data_dir/postmaster.pid"
  exit 0
fi
exit 1
`,
  );

  await writeExecutable(
    path.join(pgBin, "createdb"),
    `#!/usr/bin/env bash
set -euo pipefail
env > ${shSingleQuote(path.join(envDir, "createdb.env"))}
`,
  );

  await writeExecutable(
    path.join(pgBin, "psql"),
    `#!/usr/bin/env bash
set -euo pipefail
env > ${shSingleQuote(path.join(envDir, "psql.env"))}
`,
  );

  await writeExecutable(
    childScript,
    `#!/usr/bin/env bash
set -euo pipefail
env > ${shSingleQuote(childEnvFile)}
`,
  );

  return {
    root,
    pgBin,
    fakeHome,
    fakeTmp,
    envDir,
    childScript,
    childEnvFile,
    secretsFile,
  };
}

describe("scripts/verification/with-test-database.sh", () => {
  it("isolates locale to LC_ALL=C and LANG=C for PG binaries under stripped e2e-like env without mutating child env", async () => {
    const fixture = await createFakePgFixture();
    const port = await allocatePort();

    const result = spawnSync("bash", [scriptPath, fixture.childScript], {
      cwd: repoRoot,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: fixture.fakeHome,
        TMPDIR: fixture.fakeTmp,
        E2E_REAL_PG_BIN: fixture.pgBin,
        TEAMHUB_TEST_POSTGRES_PORT: String(port),
      },
    });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).not.toContain(SANITIZED_HEADER);
    expect(result.stderr).not.toContain(MISSING_LOG_NOTICE);

    for (const tool of [
      "postgres",
      "initdb",
      "pg_ctl_start",
      "createdb",
      "psql",
      "pg_ctl_stop",
    ]) {
      const captured = parseEnvDump(
        await readFile(path.join(fixture.envDir, `${tool}.env`), "utf8"),
      );
      expect(captured.LC_ALL, `${tool} LC_ALL`).toBe("C");
      expect(captured.LANG, `${tool} LANG`).toBe("C");
      expect(
        captured.WITH_TEST_DB_PGPASSWORD,
        `${tool} internal pw`,
      ).toBeUndefined();
      for (const localeVar of CONFLICTING_LOCALE_VARS) {
        expect(captured[localeVar], `${tool} ${localeVar}`).toBeUndefined();
      }
      if (tool === "createdb" || tool === "psql") {
        expect(captured.PGPASSWORD, `${tool} PGPASSWORD`).toMatch(
          /^[0-9a-f]{40}$/,
        );
      } else {
        expect(captured.PGPASSWORD, `${tool} PGPASSWORD`).toBeUndefined();
      }
    }

    const childEnv = parseEnvDump(await readFile(fixture.childEnvFile, "utf8"));
    expect(childEnv.LC_ALL).toBeUndefined();
    expect(childEnv.LANG).toBeUndefined();
    expect(childEnv.TEAMHUB_TEST_DATABASE).toBe("isolated");
    expect(childEnv.TEST_DATABASE_URL).toMatch(
      new RegExp(
        `^postgres://teamhub:[0-9a-f]{40}@127\\.0\\.0\\.1:${port}/teamhub_test_control\\?sslmode=disable$`,
      ),
    );
    expect(childEnv.TEAMHUB_ARTIFACT_STORAGE_ROOT).toBeTruthy();
    const pgTempRoot = path.dirname(childEnv.TEAMHUB_ARTIFACT_STORAGE_ROOT!);
    expect(existsSync(pgTempRoot)).toBe(false);
  });

  it("strips conflicting macOS locale and host PG* overrides while preserving compatibility vars and child env", async () => {
    const fixture = await createFakePgFixture();
    const port = await allocatePort();

    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: fixture.fakeHome,
      TMPDIR: fixture.fakeTmp,
      E2E_REAL_PG_BIN: fixture.pgBin,
      TEAMHUB_TEST_POSTGRES_PORT: String(port),
      LANG: "UTF-8",
      LC_ALL: "en_US.UTF-8",
      LANGUAGE: "zh_CN",
      LC_COLLATE: "en_US.UTF-8",
      LC_CTYPE: "UTF-8",
      LC_IDENTIFICATION: "zh_CN.UTF-8",
      LC_MESSAGES: "zh_CN.UTF-8",
      LC_MONETARY: "en_US.UTF-8",
      LC_NUMERIC: "en_US.UTF-8",
      LC_PAPER: "en_US.UTF-8",
      LC_TIME: "en_US.UTF-8",
      PGHOST: "10.0.0.1",
      PGHOSTADDR: "10.0.0.1",
      PGPORT: "9999",
      PGDATABASE: "prod",
      PGUSER: "admin",
      PGPASSWORD: "host-secret-password",
      WITH_TEST_DB_PGPASSWORD: "host-spoofed-password",
      PGSERVICE: "prod",
      PGSERVICEFILE: "/tmp/pg_service.conf",
      PGPASSFILE: "/tmp/host-pgpass",
      PGOPTIONS: "-c statement_timeout=1",
      PGSSLMODE: "verify-full",
      PGSSLNEGOTIATION: "direct",
      PGSSLCERT: "/tmp/client.crt",
      PGSSLCERTMODE: "require",
      PGSSLKEY: "/tmp/client.key",
      PGSSLKEYLOGFILE: "/tmp/ssl-keylog.txt",
      PGSSLROOTCERT: "/tmp/root.crt",
      PGSSLCRL: "/tmp/root.crl",
      PGSSLCRLDIR: "/tmp/crl",
      PGSSLSNI: "1",
      PGSSLMINPROTOCOLVERSION: "TLSv1.3",
      PGSSLMAXPROTOCOLVERSION: "TLSv1.3",
      PGMINPROTOCOLVERSION: "3.0",
      PGMAXPROTOCOLVERSION: "3.0",
      PGGSSENCMODE: "require",
      PGGSSLIB: "gssapi",
      PGGSSDELEGATION: "1",
      PGCHANNELBINDING: "require",
      PGREQUIREAUTH: "md5",
      PGREQUIREPEER: "postgres",
      PGREQUIRESSL: "1",
      PGKRBSRVNAME: "postgres",
      PGDATA: "/tmp/host-pgdata",
      PGCLIENTENCODING: "LATIN1",
      PGAPPNAME: "host-app",
      PGCONNECT_TIMEOUT: "1",
      PGLOADBALANCEHOSTS: "random",
      PGTARGETSESSIONATTRS: "read-only",
      PG_FUTURE_LIBPQ_OPTION: "future-value",
      OPENSSL_CONF: "/tmp/custom-openssl.cnf",
      OPENSSL_MODULES: "/tmp/custom-ossl-modules",
      SSL_CERT_FILE: "/tmp/custom-ca.pem",
      SSL_CERT_DIR: "/tmp/custom-certs",
      TZ: "America/Los_Angeles",
      CUSTOM_COMPAT_VAR: "keep-me",
    };

    const result = spawnSync("bash", [scriptPath, fixture.childScript], {
      cwd: repoRoot,
      encoding: "utf8",
      env,
    });

    expect(result.status, result.stderr).toBe(0);

    for (const tool of [
      "postgres",
      "initdb",
      "pg_ctl_start",
      "createdb",
      "psql",
      "pg_ctl_stop",
    ]) {
      const captured = parseEnvDump(
        await readFile(path.join(fixture.envDir, `${tool}.env`), "utf8"),
      );
      expect(captured.LC_ALL, `${tool} LC_ALL`).toBe("C");
      expect(captured.LANG, `${tool} LANG`).toBe("C");
      expect(
        Object.keys(captured).filter((key) => key.startsWith("LC_")),
        `${tool} LC_* keys`,
      ).toEqual(["LC_ALL"]);
      expect(
        captured.WITH_TEST_DB_PGPASSWORD,
        `${tool} internal pw`,
      ).toBeUndefined();
      for (const localeVar of CONFLICTING_LOCALE_VARS) {
        expect(captured[localeVar], `${tool} ${localeVar}`).toBeUndefined();
      }
      for (const pgVar of CONFLICTING_PG_VARS) {
        expect(captured[pgVar], `${tool} ${pgVar}`).toBeUndefined();
      }
      expect(captured.OPENSSL_CONF).toBe("/tmp/custom-openssl.cnf");
      expect(captured.OPENSSL_MODULES).toBe("/tmp/custom-ossl-modules");
      expect(captured.SSL_CERT_FILE).toBe("/tmp/custom-ca.pem");
      expect(captured.SSL_CERT_DIR).toBe("/tmp/custom-certs");
      expect(captured.TZ).toBe("America/Los_Angeles");
      expect(captured.CUSTOM_COMPAT_VAR).toBe("keep-me");
      expect(captured.HOME).toBe(fixture.fakeHome);
      expect(captured.TMPDIR).toBe(fixture.fakeTmp);
      expect(captured.PATH).toBe(env.PATH);
      const pgKeys = Object.keys(captured).filter((key) =>
        key.startsWith("PG"),
      );
      if (tool === "createdb" || tool === "psql") {
        expect(pgKeys, `${tool} PG* keys`).toEqual(["PGPASSWORD"]);
        expect(captured.PGPASSWORD, `${tool} PGPASSWORD`).toMatch(
          /^[0-9a-f]{40}$/,
        );
        expect(captured.PGPASSWORD).not.toBe("host-secret-password");
        expect(captured.PGPASSWORD).not.toBe("host-spoofed-password");
      } else {
        expect(pgKeys, `${tool} PG* keys`).toEqual([]);
      }
    }

    const childEnv = parseEnvDump(await readFile(fixture.childEnvFile, "utf8"));
    expect(childEnv.LANG).toBe("UTF-8");
    expect(childEnv.LC_ALL).toBe("en_US.UTF-8");
    expect(childEnv.LC_CTYPE).toBe("UTF-8");
    expect(childEnv.LC_IDENTIFICATION).toBe("zh_CN.UTF-8");
    expect(childEnv.LANGUAGE).toBe("zh_CN");
    expect(childEnv.PGSSLMODE).toBe("verify-full");
    expect(childEnv.PGSSLNEGOTIATION).toBe("direct");
    expect(childEnv.PGREQUIREAUTH).toBe("md5");
    expect(childEnv.PGSSLCERTMODE).toBe("require");
    expect(childEnv.PGLOADBALANCEHOSTS).toBe("random");
    expect(childEnv.PGTARGETSESSIONATTRS).toBe("read-only");
    expect(childEnv.PGGSSDELEGATION).toBe("1");
    expect(childEnv.PGSSLKEYLOGFILE).toBe("/tmp/ssl-keylog.txt");
    expect(childEnv.PG_FUTURE_LIBPQ_OPTION).toBe("future-value");
    expect(childEnv.PGOPTIONS).toBe("-c statement_timeout=1");
    expect(childEnv.TZ).toBe("America/Los_Angeles");
    expect(childEnv.OPENSSL_CONF).toBe("/tmp/custom-openssl.cnf");
    expect(childEnv.CUSTOM_COMPAT_VAR).toBe("keep-me");
  });

  it("preserves normal PG startup diagnostics with path redaction, ANSI stripping, 12-line and 300-char bounds", async () => {
    const fixture = await createFakePgFixture({
      pgCtlStartMode: "fail-normal-diagnostics",
    });
    const port = await allocatePort();

    const result = spawnSync("bash", [scriptPath, fixture.childScript], {
      cwd: repoRoot,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: fixture.fakeHome,
        TMPDIR: fixture.fakeTmp,
        E2E_REAL_PG_BIN: fixture.pgBin,
        TEAMHUB_TEST_POSTGRES_PORT: String(port),
      },
    });

    expect(result.status).toBe(1);

    const secrets = parseEnvDump(await readFile(fixture.secretsFile, "utf8"));
    expect(secrets.PG_ROOT).toBeTruthy();
    expect(existsSync(secrets.PG_ROOT!)).toBe(false);

    const tailLines = extractSanitizedTailLines(result.stderr);
    expect(tailLines).toHaveLength(12);
    for (const line of tailLines) {
      expect(line.length).toBeLessThanOrEqual(300);
    }

    expect(tailLines[0]).toBe(
      "LOG: line 01 data=[pg-temp-root]/data/pg_hba.conf",
    );
    expect(tailLines[1]).toBe("LOG: line 02 home=[home]/config.ini");
    expect(tailLines[2]).toBe("LOG: line 03 bypass check passed on loopback");
    expect(tailLines[3]).toBe("LOG: line 04 https://127.0.0.1:5432/healthz ok");
    expect(tailLines[4]).toBe("LOG: line 05 colored startup message");
    expect(tailLines[5]!.endsWith("...")).toBe(true);
    expect(tailLines[5]!.length).toBe(300);
    expect(tailLines[8]).toBe(
      "2027-01-01 14:21:17.811 CST [77333] FATAL:  postmaster became multithreaded during startup",
    );
    expect(tailLines[9]).toBe(
      "2027-01-01 14:21:17.811 CST [77333] HINT:  Set the LC_ALL environment variable to a valid locale.",
    );
    expect(tailLines[11]).toBe(
      "LOG: line 12 unterminated final diagnostic line",
    );

    const combined = `${result.stdout}\n${result.stderr}`;
    const fakeHomeReal = await realpath(fixture.fakeHome);
    for (const forbidden of [
      secrets.PG_ROOT!,
      fixture.fakeHome,
      fakeHomeReal,
      "EARLY_DROPPED_NOISE_01",
      "bel-title",
      "st-title",
      "\u001b",
    ]) {
      expect(combined).not.toContain(forbidden);
    }
  });

  it("preserves non-zero pg_ctl exit status while printing sanitized server.log tail", async () => {
    const fixture = await createFakePgFixture({
      pgCtlStartMode: "fail-normal-diagnostics",
      pgCtlExitCode: 37,
    });
    const port = await allocatePort();

    const result = spawnSync("bash", [scriptPath, fixture.childScript], {
      cwd: repoRoot,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: fixture.fakeHome,
        TMPDIR: fixture.fakeTmp,
        E2E_REAL_PG_BIN: fixture.pgBin,
        TEAMHUB_TEST_POSTGRES_PORT: String(port),
      },
    });

    expect(result.status).toBe(37);
    const tailLines = extractSanitizedTailLines(result.stderr);
    expect(tailLines[8]).toBe(
      "2027-01-01 14:21:17.811 CST [77333] FATAL:  postmaster became multithreaded during startup",
    );
    const secrets = parseEnvDump(await readFile(fixture.secretsFile, "utf8"));
    expect(secrets.PG_ROOT).toBeTruthy();
    expect(existsSync(secrets.PG_ROOT!)).toBe(false);
  });

  it("does not mangle paths when HOME is /", async () => {
    const fixture = await createFakePgFixture({
      pgCtlStartMode: "fail-normal-diagnostics",
    });
    const port = await allocatePort();

    const result = spawnSync("bash", [scriptPath, fixture.childScript], {
      cwd: repoRoot,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: "/",
        TMPDIR: fixture.fakeTmp,
        E2E_REAL_PG_BIN: fixture.pgBin,
        TEAMHUB_TEST_POSTGRES_PORT: String(port),
      },
    });

    expect(result.status).toBe(1);
    const tailLines = extractSanitizedTailLines(result.stderr);
    expect(tailLines[0]).toBe(
      "LOG: line 01 data=[pg-temp-root]/data/pg_hba.conf",
    );
    expect(tailLines[3]).toBe("LOG: line 04 https://127.0.0.1:5432/healthz ok");
    expect(result.stderr).not.toContain("[home]");
  });

  it("fail-closes whole lines on every credentialed URI and RFC 3986 userinfo variant", async () => {
    const fixture = await createFakePgFixture({
      pgCtlStartMode: "fail-uri-edge-cases",
    });
    const port = await allocatePort();

    const result = spawnSync("bash", [scriptPath, fixture.childScript], {
      cwd: repoRoot,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: fixture.fakeHome,
        TMPDIR: fixture.fakeTmp,
        E2E_REAL_PG_BIN: fixture.pgBin,
        TEAMHUB_TEST_POSTGRES_PORT: String(port),
      },
    });

    expect(result.status).toBe(1);

    const secrets = parseEnvDump(await readFile(fixture.secretsFile, "utf8"));
    expect(secrets.PG_ROOT).toBeTruthy();
    expect(existsSync(secrets.PG_ROOT!)).toBe(false);

    const tailLines = extractSanitizedTailLines(result.stderr);
    expect(tailLines).toEqual([
      REDACTED_LINE,
      REDACTED_LINE,
      REDACTED_LINE,
      REDACTED_LINE,
      REDACTED_LINE,
      REDACTED_LINE,
      REDACTED_LINE,
      REDACTED_LINE,
      REDACTED_LINE,
      "LOG: 2027-01-01 14:21:17.811 CST [77333] FATAL:  postmaster became multithreaded during startup",
    ]);

    const combined = `${result.stdout}\n${result.stderr}`;
    for (const forbidden of [
      "unit:demo",
      "demo'value",
      "demo,value",
      "demo;value",
      "demo)value",
      "u:p(1)",
      "u2:p2",
      "p@ss",
      "u1:secret1",
      "u2:secret2",
      "quoted_u",
      "quoted_p",
      "ruser",
      "rpass",
    ]) {
      expect(combined).not.toContain(forbidden);
    }
  });

  it("fail-closes whole lines on case-insensitive sensitive keywords, ANSI-wrapped secrets, and secrets past col 300", async () => {
    const fixture = await createFakePgFixture({
      pgCtlStartMode: "fail-sensitive-keywords",
    });
    const port = await allocatePort();

    const result = spawnSync("bash", [scriptPath, fixture.childScript], {
      cwd: repoRoot,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: fixture.fakeHome,
        TMPDIR: fixture.fakeTmp,
        E2E_REAL_PG_BIN: fixture.pgBin,
        TEAMHUB_TEST_POSTGRES_PORT: String(port),
      },
    });

    expect(result.status).toBe(1);

    const secrets = parseEnvDump(await readFile(fixture.secretsFile, "utf8"));
    expect(secrets.PG_ROOT).toBeTruthy();
    expect(existsSync(secrets.PG_ROOT!)).toBe(false);

    const tailLines = extractSanitizedTailLines(result.stderr);
    expect(tailLines).toEqual([
      REDACTED_LINE,
      REDACTED_LINE,
      REDACTED_LINE,
      REDACTED_LINE,
      REDACTED_LINE,
      REDACTED_LINE,
      REDACTED_LINE,
      REDACTED_LINE,
      REDACTED_LINE,
      REDACTED_LINE,
      REDACTED_LINE,
      "LOG: bypass check passed without leaking",
    ]);

    const combined = `${result.stdout}\n${result.stderr}`;
    for (const forbidden of [
      "my_db_pass",
      "pg_secret_val",
      "top_secret_jwt",
      "cookie_secret_val",
      "sk_live_111",
      "sk_live_222",
      "shh_val",
      "tok_val",
      "short_pwd_val",
      "colon_pass_val",
      "ansi_hidden_secret",
      "past_col_300_secret",
      "late_u",
      "late_s",
      "\u001b",
    ]) {
      expect(combined).not.toContain(forbidden);
    }
  });

  it("redacts literal secrets and paths containing backslashes, ampersands, and regex metacharacters via ENVIRON", async () => {
    const fixture = await createFakePgFixture({
      pgCtlStartMode: "fail-literal-secrets-and-metachars",
    });
    const fakeToolsBin = path.join(fixture.root, "tools-bin");
    await mkdir(fakeToolsBin, { recursive: true });
    await writeExecutable(
      path.join(fakeToolsBin, "openssl"),
      `#!/usr/bin/env bash
set -euo pipefail
if [[ "\${1:-}" == "rand" && "\${2:-}" == "-hex" && "\${3:-}" == "20" ]]; then
  printf '%s\\n' 'a\\nb\\tc&.*+?$^'
  exit 0
fi
if [[ "\${1:-}" == "rand" && "\${2:-}" == "-hex" && "\${3:-}" == "16" ]]; then
  printf '%s\\n' 'r\\nt&[0-9]+$'
  exit 0
fi
exit 1
`,
    );

    const port = await allocatePort();
    const specialHome = "C:\\Users\\a+b.c(d)&e\\name";
    const result = spawnSync("bash", [scriptPath, fixture.childScript], {
      cwd: repoRoot,
      encoding: "utf8",
      env: {
        PATH: `${fakeToolsBin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        HOME: specialHome,
        TMPDIR: fixture.fakeTmp,
        E2E_REAL_PG_BIN: fixture.pgBin,
        TEAMHUB_TEST_POSTGRES_PORT: String(port),
      },
    });

    expect(result.status).toBe(1);

    const secrets = parseEnvDump(await readFile(fixture.secretsFile, "utf8"));
    expect(secrets.PG_ROOT).toBeTruthy();
    expect(secrets.PGPASSWORD).toBe("a\\nb\\tc&.*+?$^");
    expect(secrets.TEAMHUB_TEST_RUN_TOKEN).toBe("r\\nt&[0-9]+$");
    expect(existsSync(secrets.PG_ROOT!)).toBe(false);

    const tailLines = extractSanitizedTailLines(result.stderr);
    expect(tailLines).toEqual([
      REDACTED_LINE,
      REDACTED_LINE,
      "LOG: safe-home [home]\\pg.conf and root [pg-temp-root]/data",
      "LOG: 2027-01-01 14:21:17.811 CST [77333] HINT:  Set the LC_ALL environment variable to a valid locale.",
    ]);

    const combined = `${result.stdout}\n${result.stderr}`;
    for (const forbidden of [
      "a\\nb\\tc&.*+?$^",
      "r\\nt&[0-9]+$",
      specialHome,
      secrets.PG_ROOT!,
    ]) {
      expect(combined).not.toContain(forbidden);
    }
  });

  it.each(["fail-missing-log", "fail-empty-log"] as const)(
    "handles %s gracefully on pg_ctl failure without awk or unbound errors",
    async (mode) => {
      const fixture = await createFakePgFixture({ pgCtlStartMode: mode });
      const port = await allocatePort();

      const result = spawnSync("bash", [scriptPath, fixture.childScript], {
        cwd: repoRoot,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          HOME: fixture.fakeHome,
          TMPDIR: fixture.fakeTmp,
          E2E_REAL_PG_BIN: fixture.pgBin,
          TEAMHUB_TEST_POSTGRES_PORT: String(port),
        },
      });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(MISSING_LOG_NOTICE);
      expect(result.stderr).not.toContain(SANITIZED_HEADER);
      expect(result.stderr).not.toMatch(/awk:|unbound variable|No such file/i);

      const secrets = parseEnvDump(await readFile(fixture.secretsFile, "utf8"));
      expect(secrets.PG_ROOT).toBeTruthy();
      expect(existsSync(secrets.PG_ROOT!)).toBe(false);
    },
  );

  it("delegates untouched to apps/teamhub/scripts/with-test-database.sh when E2E_REAL_PG_BIN is unset", async () => {
    const sandbox = await makeTempDir("linger-with-test-db-docker-");
    const wrapperCopy = path.join(
      sandbox,
      "scripts/verification/with-test-database.sh",
    );
    const delegateStub = path.join(
      sandbox,
      "apps/teamhub/scripts/with-test-database.sh",
    );
    const delegateEnvFile = path.join(sandbox, "delegate.env");
    const delegateArgsFile = path.join(sandbox, "delegate.args");

    await mkdir(path.dirname(wrapperCopy), { recursive: true });
    await mkdir(path.dirname(delegateStub), { recursive: true });
    await copyFile(scriptPath, wrapperCopy);
    await chmod(wrapperCopy, 0o755);

    await writeExecutable(
      delegateStub,
      `#!/usr/bin/env bash
set -euo pipefail
env > ${shSingleQuote(delegateEnvFile)}
printf '%s\\n' "$@" > ${shSingleQuote(delegateArgsFile)}
`,
    );

    const result = spawnSync("bash", [wrapperCopy, "echo", "hello-docker"], {
      cwd: sandbox,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: sandbox,
        TMPDIR: sandbox,
        LANG: "en_US.UTF-8",
        LC_CTYPE: "UTF-8",
        PGSSLMODE: "require",
        TEST_DATABASE_URL: "postgres://should-be-unset@127.0.0.1:5432/db",
        TEAMHUB_ALLOW_EXTERNAL_TEST_DATABASE: "1",
        TEAMHUB_TEST_RUN_TOKEN: "stale-token",
      },
    });

    expect(result.status, result.stderr).toBe(0);

    const delegateEnv = parseEnvDump(await readFile(delegateEnvFile, "utf8"));
    const delegateArgs = (await readFile(delegateArgsFile, "utf8"))
      .trimEnd()
      .split("\n");

    expect(delegateArgs).toEqual(["echo", "hello-docker"]);
    expect(delegateEnv.TEAMHUB_TEST_DATABASE).toBe("isolated");
    expect(delegateEnv.TEST_DATABASE_URL).toBeUndefined();
    expect(delegateEnv.TEAMHUB_ALLOW_EXTERNAL_TEST_DATABASE).toBeUndefined();
    expect(delegateEnv.TEAMHUB_TEST_RUN_TOKEN).toBeUndefined();
    expect(delegateEnv.LANG).toBe("en_US.UTF-8");
    expect(delegateEnv.LC_CTYPE).toBe("UTF-8");
    expect(delegateEnv.PGSSLMODE).toBe("require");
  });
});
