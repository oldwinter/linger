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

const fixtureRoots: string[] = [];

const CONFLICTING_LOCALE_VARS = [
  "LANGUAGE",
  "LC_COLLATE",
  "LC_CTYPE",
  "LC_MESSAGES",
  "LC_MONETARY",
  "LC_NUMERIC",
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
  "PGSSLCERT",
  "PGSSLKEY",
  "PGSSLROOTCERT",
  "PGSSLCRL",
  "PGSSLCRLDIR",
  "PGSSLSNI",
  "PGSSLMINPROTOCOLVERSION",
  "PGSSLMAXPROTOCOLVERSION",
  "PGGSSENCMODE",
  "PGGSSLIB",
  "PGCHANNELBINDING",
  "PGREQUIREPEER",
  "PGREQUIRESSL",
  "PGKRBSRVNAME",
  "PGDATA",
  "PGCLIENTENCODING",
  "PGAPPNAME",
  "PGCONNECT_TIMEOUT",
  "PGTARGETSESSIONATTRS",
] as const;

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
  readonly pgCtlStartMode?:
    | "succeed"
    | "fail-with-secrets"
    | "fail-multi-and-backslash"
    | "fail-userinfo-subdelims"
    | "fail-missing-log"
    | "fail-empty-log";
}): Promise<FakePgFixture> {
  const mode = options?.pgCtlStartMode ?? "succeed";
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
env > ${JSON.stringify(path.join(envDir, "postgres.env"))}
printf 'postgres (PostgreSQL) 17.12 (Fake)\\n'
`,
  );

  await writeExecutable(
    path.join(pgBin, "initdb"),
    `#!/usr/bin/env bash
set -euo pipefail
env > ${JSON.stringify(path.join(envDir, "initdb.env"))}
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
  if (mode === "fail-with-secrets") {
    pgCtlStartBehavior = `
    pg_root=$(dirname "$log_file")
    {
      printf 'PG_ROOT=%s\\n' "$pg_root"
      printf 'PGPASSWORD=%s\\n' "\${PGPASSWORD:-}"
      printf 'TEAMHUB_TEST_RUN_TOKEN=%s\\n' "\${TEAMHUB_TEST_RUN_TOKEN:-}"
    } > ${JSON.stringify(secretsFile)}
    long_tail=$(printf 'x%.0s' {1..340})
    {
      printf 'EARLY_DROPPED_NOISE_LINE_01\\n'
      printf 'EARLY_DROPPED_NOISE_LINE_02\\n'
      printf 'EARLY_DROPPED_NOISE_LINE_03\\n'
      printf 'EARLY_DROPPED_NOISE_LINE_04\\n'
      printf 'EARLY_DROPPED_NOISE_LINE_05\\n'
      printf 'EARLY_DROPPED_NOISE_LINE_06\\n'
      printf '\\n'
      printf '   \\t  \\n'
      printf 'LOG: leaked pw=%s token=%s\\n' "\${PGPASSWORD:-}" "\${TEAMHUB_TEST_RUN_TOKEN:-}"
      printf 'LOG: dsn postgresql://teamhub:super-secret@127.0.0.1:5432/linger and https://alice:web-secret@example.test/hook\\n'
      printf 'LOG: paths %s/private/key and %s/data/pg_hba.conf\\n' "\${HOME:-}" "$pg_root"
      printf 'LOG: Authorization: Bearer top_secret_jwt\\n'
      printf 'LOG: standalone Bearer raw_bearer_tok\\n'
      printf 'LOG: detail password=my_db_pass host=127.0.0.1\\n'
      printf 'LOG: Cookie: session=abc123\\n'
      printf 'LOG: api_key=sk_test_999\\n'
      printf 'LOG: long-line %s\\n' "$long_tail"
      printf '\\033[31m2027-01-01 14:21:17.810 CST [77333] LOG:  starting PostgreSQL 17.12 (Homebrew)\\033[0m\\r\\n'
      printf '2027-01-01 14:21:17.811 CST [77333] FATAL:  postmaster became multithreaded during startup\\n'
      printf '2027-01-01 14:21:17.811 CST [77333] HINT:  Set the LC_ALL environment variable to a valid locale.\\n'
      printf '\\n'
    } > "$log_file"
    printf 'pg_ctl: could not start server\\nExamine the log output.\\n' >&2
    exit 1
  `;
  } else if (mode === "fail-multi-and-backslash") {
    pgCtlStartBehavior = `
    pg_root=$(dirname "$log_file")
    {
      printf 'PG_ROOT=%s\\n' "$pg_root"
      printf 'PGPASSWORD=%s\\n' "\${PGPASSWORD:-}"
      printf 'TEAMHUB_TEST_RUN_TOKEN=%s\\n' "\${TEAMHUB_TEST_RUN_TOKEN:-}"
    } > ${JSON.stringify(secretsFile)}
    pad=$(printf 'z%.0s' {1..265})
    {
      printf 'LOG: primary=postgres://u1:secret1@127.0.0.1:5432/db replica=https://u2:secret2@example.com/hook\\n'
      printf 'LOG: list=postgres://a1:s1@127.0.0.1:5432/db,postgresql://a2:s2@127.0.0.2:5432/db;http://a3:s3@example.test/p\\n'
      printf 'LOG: clean=postgres://127.0.0.1:5432/db dirty=https://u3:secret3@example.com/cb\\n'
      printf 'LOG: token=first_secret password=second_secret\\n'
      printf 'LOG: Authorization: Bearer tok1; TOKEN=tok2\\n'
      printf 'LOG: Bearer lone_tok1; Bearer lone_tok2\\n'
      printf 'LOG: x-api-key: key_one; api_key=key_two\\n'
      printf 'LOG: backslash home=%s\\\\pg.conf run=%s pw=%s\\n' "\${HOME:-}" "\${TEAMHUB_TEST_RUN_TOKEN:-}" "\${PGPASSWORD:-}"
      printf 'LOG: %s postgres://tail:tail_uri_secret@127.0.0.1:5432/db\\n' "$pad"
      printf '2027-01-01 14:21:17.811 CST [77333] FATAL:  postmaster became multithreaded during startup\\n'
    } > "$log_file"
    printf 'pg_ctl: could not start server\\nExamine the log output.\\n' >&2
    exit 1
  `;
  } else if (mode === "fail-userinfo-subdelims") {
    pgCtlStartBehavior = `
    pg_root=$(dirname "$log_file")
    printf 'PG_ROOT=%s\\n' "$pg_root" > ${JSON.stringify(secretsFile)}
    cat <<'EOFLOG' > "$log_file"
LOG: replica=https://unit:demo,value@example.test/path
LOG: replica=https://unit:demo;value@example.test/path
LOG: replica=https://unit:demo)value@example.test/path
LOG: replica=https://unit:demo(value@example.test/path
LOG: (https://u:p,1@host/p), https://u2:p2;x@host2
LOG: (https://example.test/no-auth), https://u2:p2)x@host2
LOG: (https://example.test), https://u2:p2)x@host2
LOG: https://user:p@ss@example.test/path
LOG: 'https://noauth.example','https://u:p@host'
LOG: 'https://noauth.example',email='a@b'
LOG: https://u1:p1@host1,https://u2:p2@host2
LOG: https://@ https://[redacted]@
EOFLOG
    printf 'pg_ctl: could not start server\\nExamine the log output.\\n' >&2
    exit 1
  `;
  } else if (mode === "fail-missing-log") {
    pgCtlStartBehavior = `
    pg_root=$(dirname "$log_file")
    printf 'PG_ROOT=%s\\n' "$pg_root" > ${JSON.stringify(secretsFile)}
    printf 'pg_ctl: could not start server\\n' >&2
    exit 1
  `;
  } else if (mode === "fail-empty-log") {
    pgCtlStartBehavior = `
    pg_root=$(dirname "$log_file")
    printf 'PG_ROOT=%s\\n' "$pg_root" > ${JSON.stringify(secretsFile)}
    printf '   \\n\\t\\r\\n' > "$log_file"
    printf 'pg_ctl: could not start server\\n' >&2
    exit 1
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
env > ${JSON.stringify(envDir)}"/pg_ctl_\${action}.env"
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
env > ${JSON.stringify(path.join(envDir, "createdb.env"))}
`,
  );

  await writeExecutable(
    path.join(pgBin, "psql"),
    `#!/usr/bin/env bash
set -euo pipefail
env > ${JSON.stringify(path.join(envDir, "psql.env"))}
`,
  );

  await writeExecutable(
    childScript,
    `#!/usr/bin/env bash
set -euo pipefail
env > ${JSON.stringify(childEnvFile)}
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
      for (const localeVar of CONFLICTING_LOCALE_VARS) {
        expect(captured[localeVar], `${tool} ${localeVar}`).toBeUndefined();
      }
      if (tool !== "postgres") {
        expect(captured.PGPASSWORD, `${tool} PGPASSWORD`).toMatch(
          /^[0-9a-f]{40}$/,
        );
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
      LANGUAGE: "zh_CN",
      LC_COLLATE: "en_US.UTF-8",
      LC_CTYPE: "UTF-8",
      LC_MESSAGES: "zh_CN.UTF-8",
      LC_MONETARY: "en_US.UTF-8",
      LC_NUMERIC: "en_US.UTF-8",
      LC_TIME: "en_US.UTF-8",
      PGHOST: "10.0.0.1",
      PGHOSTADDR: "10.0.0.1",
      PGPORT: "9999",
      PGDATABASE: "prod",
      PGUSER: "admin",
      PGSERVICE: "prod",
      PGSERVICEFILE: "/tmp/pg_service.conf",
      PGPASSFILE: "/tmp/host-pgpass",
      PGOPTIONS: "-c statement_timeout=1",
      PGSSLMODE: "require",
      PGSSLCERT: "/tmp/client.crt",
      PGSSLKEY: "/tmp/client.key",
      PGSSLROOTCERT: "/tmp/root.crt",
      PGSSLCRL: "/tmp/root.crl",
      PGSSLCRLDIR: "/tmp/crl",
      PGSSLSNI: "1",
      PGSSLMINPROTOCOLVERSION: "TLSv1.3",
      PGSSLMAXPROTOCOLVERSION: "TLSv1.3",
      PGGSSENCMODE: "require",
      PGGSSLIB: "gssapi",
      PGCHANNELBINDING: "require",
      PGREQUIREPEER: "postgres",
      PGREQUIRESSL: "1",
      PGKRBSRVNAME: "postgres",
      PGDATA: "/tmp/host-pgdata",
      PGCLIENTENCODING: "LATIN1",
      PGAPPNAME: "host-app",
      PGCONNECT_TIMEOUT: "1",
      PGTARGETSESSIONATTRS: "read-write",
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
      if (tool !== "postgres") {
        expect(captured.PGPASSWORD, `${tool} PGPASSWORD`).toMatch(
          /^[0-9a-f]{40}$/,
        );
      }
    }

    const childEnv = parseEnvDump(await readFile(fixture.childEnvFile, "utf8"));
    expect(childEnv.LANG).toBe("UTF-8");
    expect(childEnv.LC_CTYPE).toBe("UTF-8");
    expect(childEnv.LANGUAGE).toBe("zh_CN");
    expect(childEnv.PGSSLMODE).toBe("require");
    expect(childEnv.PGOPTIONS).toBe("-c statement_timeout=1");
    expect(childEnv.TZ).toBe("America/Los_Angeles");
    expect(childEnv.OPENSSL_CONF).toBe("/tmp/custom-openssl.cnf");
    expect(childEnv.CUSTOM_COMPAT_VAR).toBe("keep-me");
  });

  it("prints a bounded, sanitized startup log tail on pg_ctl failure and cleans up the temp root", async () => {
    const fixture = await createFakePgFixture({
      pgCtlStartMode: "fail-with-secrets",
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
    expect(secrets.PGPASSWORD).toMatch(/^[0-9a-f]{40}$/);
    expect(secrets.TEAMHUB_TEST_RUN_TOKEN).toMatch(/^[0-9a-f]{32}$/);
    expect(existsSync(secrets.PG_ROOT!)).toBe(false);

    const header =
      "with-test-database.sh: temporary PostgreSQL startup log (sanitized tail):";
    expect(result.stderr).toContain(header);
    expect(result.stderr).toContain(
      "FATAL:  postmaster became multithreaded during startup",
    );
    expect(result.stderr).toContain(
      "HINT:  Set the LC_ALL environment variable to a valid locale.",
    );
    expect(result.stderr).toContain(
      "LOG: leaked pw=[redacted] token=[redacted]",
    );
    expect(result.stderr).toContain("LOG: standalone Bearer [redacted]");
    expect(result.stderr).toContain("LOG: Authorization:[redacted]");
    expect(result.stderr).toContain("LOG: detail password=[redacted]");
    expect(result.stderr).toContain("LOG: Cookie:[redacted]");
    expect(result.stderr).toContain("LOG: api_key=[redacted]");
    expect(result.stderr).toContain("[pg-temp-root]/data/pg_hba.conf");
    expect(result.stderr).toContain("[home]/private/key");
    expect(result.stderr).toContain(
      "postgresql://[redacted]@127.0.0.1:5432/linger",
    );
    expect(result.stderr).toContain("https://[redacted]@example.test/hook");
    expect(result.stderr).toContain("starting PostgreSQL 17.12 (Homebrew)");

    const combined = `${result.stdout}\n${result.stderr}`;
    const fakeHomeReal = await realpath(fixture.fakeHome);
    for (const forbidden of [
      secrets.PGPASSWORD!,
      secrets.TEAMHUB_TEST_RUN_TOKEN!,
      secrets.PG_ROOT!,
      fixture.fakeHome,
      fakeHomeReal,
      "super-secret",
      "web-secret",
      "top_secret_jwt",
      "raw_bearer_tok",
      "my_db_pass",
      "session=abc123",
      "sk_test_999",
      "EARLY_DROPPED_NOISE_LINE_01",
      "\u001b",
    ]) {
      expect(combined).not.toContain(forbidden);
    }

    const tailSection = result.stderr.split(`${header}\n`)[1] ?? "";
    const tailLines = tailSection.trimEnd().split("\n");
    expect(tailLines.length).toBeGreaterThan(0);
    expect(tailLines.length).toBeLessThanOrEqual(12);
    for (const line of tailLines) {
      expect(line.length).toBeLessThanOrEqual(300);
    }
  });

  it("redacts multiple URIs, multiple secret pairs, and backslash-containing literal values via ENVIRON", async () => {
    const fixture = await createFakePgFixture({
      pgCtlStartMode: "fail-multi-and-backslash",
    });
    const fakeToolsBin = path.join(fixture.root, "tools-bin");
    await mkdir(fakeToolsBin, { recursive: true });
    await writeExecutable(
      path.join(fakeToolsBin, "openssl"),
      `#!/usr/bin/env bash
set -euo pipefail
if [[ "\${1:-}" == "rand" && "\${2:-}" == "-hex" && "\${3:-}" == "20" ]]; then
  printf '%s\\n' 'pw\\tval\\\\end'
  exit 0
fi
if [[ "\${1:-}" == "rand" && "\${2:-}" == "-hex" && "\${3:-}" == "16" ]]; then
  printf '%s\\n' 'tok\\nval'
  exit 0
fi
exit 1
`,
    );

    const port = await allocatePort();
    const windowsHome = "C:\\Users\\team\\name";
    const result = spawnSync("bash", [scriptPath, fixture.childScript], {
      cwd: repoRoot,
      encoding: "utf8",
      env: {
        PATH: `${fakeToolsBin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        HOME: windowsHome,
        TMPDIR: fixture.fakeTmp,
        E2E_REAL_PG_BIN: fixture.pgBin,
        TEAMHUB_TEST_POSTGRES_PORT: String(port),
      },
    });

    expect(result.status).toBe(1);

    const secrets = parseEnvDump(await readFile(fixture.secretsFile, "utf8"));
    expect(secrets.PG_ROOT).toBeTruthy();
    expect(secrets.PGPASSWORD).toBe("pw\\tval\\\\end");
    expect(secrets.TEAMHUB_TEST_RUN_TOKEN).toBe("tok\\nval");
    expect(existsSync(secrets.PG_ROOT!)).toBe(false);

    expect(result.stderr).toContain(
      "LOG: primary=postgres://[redacted]@127.0.0.1:5432/db replica=https://[redacted]@example.com/hook",
    );
    expect(result.stderr).toContain(
      "LOG: list=postgres://[redacted]@127.0.0.1:5432/db,postgresql://[redacted]@127.0.0.2:5432/db;http://[redacted]@example.test/p",
    );
    expect(result.stderr).toContain(
      "LOG: clean=postgres://127.0.0.1:5432/db dirty=https://[redacted]@example.com/cb",
    );
    expect(result.stderr).toContain("LOG: token=[redacted]");
    expect(result.stderr).toContain("LOG: Authorization:[redacted]");
    expect(result.stderr).toContain("LOG: Bearer [redacted]");
    expect(result.stderr).toContain("LOG: x-api-key:[redacted]");
    expect(result.stderr).toContain(
      "LOG: backslash home=[home]\\pg.conf run=[redacted] pw=[redacted]",
    );
    expect(result.stderr).toContain(
      "FATAL:  postmaster became multithreaded during startup",
    );

    const combined = `${result.stdout}\n${result.stderr}`;
    for (const forbidden of [
      "u1:secret1",
      "secret1",
      "u2:secret2",
      "secret2",
      "u3:secret3",
      "secret3",
      "a1:s1",
      "a2:s2",
      "a3:s3",
      "first_secret",
      "second_secret",
      "tok1",
      "tok2",
      "lone_tok1",
      "lone_tok2",
      "key_one",
      "key_two",
      "tok\\nval",
      "pw\\tval\\\\end",
      windowsHome,
      "tail:tail_uri",
      "tail_uri_secret",
    ]) {
      expect(combined).not.toContain(forbidden);
    }

    const header =
      "with-test-database.sh: temporary PostgreSQL startup log (sanitized tail):";
    const tailSection = result.stderr.split(`${header}\n`)[1] ?? "";
    const tailLines = tailSection.trimEnd().split("\n");
    expect(tailLines.length).toBeLessThanOrEqual(12);
    for (const line of tailLines) {
      expect(line.length).toBeLessThanOrEqual(300);
    }
  });

  it("redacts RFC 3986 userinfo sub-delims while preserving outer punctuation and non-credentialed URIs", async () => {
    const fixture = await createFakePgFixture({
      pgCtlStartMode: "fail-userinfo-subdelims",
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

    const header =
      "with-test-database.sh: temporary PostgreSQL startup log (sanitized tail):";
    const tailSection = result.stderr.split(`${header}\n`)[1] ?? "";
    const tailLines = tailSection.trimEnd().split("\n");

    expect(tailLines).toEqual([
      "LOG: replica=https://[redacted]@example.test/path",
      "LOG: replica=https://[redacted]@example.test/path",
      "LOG: replica=https://[redacted]@example.test/path",
      "LOG: replica=https://[redacted]@example.test/path",
      "LOG: (https://[redacted]@host/p), https://[redacted]@host2",
      "LOG: (https://example.test/no-auth), https://[redacted]@host2",
      "LOG: (https://example.test), https://[redacted]@host2",
      "LOG: https://[redacted]@example.test/path",
      "LOG: 'https://noauth.example','https://[redacted]@host'",
      "LOG: 'https://noauth.example',email='a@b'",
      "LOG: https://[redacted]@host1,https://[redacted]@host2",
      "LOG: https://[redacted]@ https://[redacted]@",
    ]);

    const combined = `${result.stdout}\n${result.stderr}`;
    for (const forbidden of [
      "unit:demo",
      "demo,value",
      "demo;value",
      "demo)value",
      "demo(value",
      "u:p,1",
      "u2:p2",
      "user:p@ss",
      "p@ss",
      "u:p@host",
      "u1:p1",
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
      expect(result.stderr).not.toContain("sanitized tail");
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
env > ${JSON.stringify(delegateEnvFile)}
printf '%s\\n' "$@" > ${JSON.stringify(delegateArgsFile)}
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
