/**
 * 开发与测试用 PostgreSQL CLI 入口，承载 `postgres:start/status/check`、默认开发启动及真实 PostgreSQL 测试清单执行。
 * 仅向子进程注入测试连接串且不打印凭据，退出时转发信号而不停止或删除托管容器与数据卷。
 */
import { spawn } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { ConfigError } from "@kaguya/config";

import {
  readServerBootstrapConfig,
  ServerRuntimeConfigurationError,
} from "./config.js";
import {
  checkDevelopmentPostgres,
  checkManagedPostgresDatabase,
  checkPostgresTestDatabase,
  ensureDevelopmentPostgres,
  ensureManagedPostgres,
  PostgresDevelopmentError,
  readDevelopmentPostgresStatus,
} from "./postgres-development.js";

const serverRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repositoryRoot = resolve(serverRoot, "../..");
export const POSTGRES_TEST_FILES = [
  "packages/database/src/postgres-testing-isolation.test.ts",
  "packages/database/src/continuity-store.test.ts",
  "packages/composition/src/continuity.test.ts",
  "packages/composition/src/continuity-delivery.test.ts",
  "packages/modules/src/first-party/heavy/frozen-context-persistence.test.ts",
  "packages/database/src/reliable-runner.test.ts",
  "packages/modules/src/first-party/router/index.test.ts",
  "apps/server/src/mcp-host.test.ts",
  "apps/server/src/inspection-domain.test.ts",
  "apps/server/src/issue279-replay.test.ts",
  "packages/database/src/observation-store.test.ts",
  "packages/runtime/src/action.test.ts",
  "packages/runtime/src/media-input.test.ts",
  "apps/server/src/media-output.test.ts",
  "packages/runtime/src/media-resource-retention.test.ts",
  "packages/runtime/src/media-vision.test.ts",
  "packages/modules/src/first-party/identity/durable.test.ts",
  "packages/modules/src/first-party/memory-native/experience-operations.test.ts",
  "packages/runtime/src/native-tool-loop.test.ts",
  "packages/runtime/src/observation-runtime.test.ts",
  "packages/runtime/src/observed-message.test.ts",
  "packages/modules/src/first-party/lifecycle/index.test.ts",
  "packages/database/src/postgres-information-ledger.test.ts",
  "packages/database/src/postgres-index.test.ts",
  "packages/database/src/postgres-reliable.test.ts",
  "packages/database/src/memory-graph.test.ts",
  "packages/database/src/media-resource-store.test.ts",
  "packages/database/src/native-memory.test.ts",
  "packages/database/src/native-memory-revisions.test.ts",
  "packages/database/src/web-conversation-storage.test.ts",
  "packages/database/src/one-shot-schedule-repository.test.ts",
  "packages/database/src/model-request-metrics.test.ts",
  "packages/runtime/src/model-task-persistence.test.ts",
] as const;

export async function runPostgresCli(
  args: readonly string[] = process.argv.slice(2),
): Promise<number> {
  const command = args[0];
  const port = parsePostgresPort(args.slice(1));
  const bootstrap = readServerBootstrapConfig(process.env);
  const developmentOptions = {
    configRoot: bootstrap.configRoot,
    ...(port === undefined ? {} : { port }),
  };
  if (command === "start") {
    const result = await ensureDevelopmentPostgres(developmentOptions);
    process.stdout.write(`PostgreSQL ready (${result.mode})\n`);
    return 0;
  }
  if (command === "status") {
    const result = await readDevelopmentPostgresStatus({
      configRoot: bootstrap.configRoot,
    });
    const portText =
      result.status.port === undefined ? "" : ` port=${result.status.port}`;
    const versionText =
      result.status.postgresMajor === undefined
        ? " version=unknown"
        : ` version=${result.status.postgresMajor}`;
    process.stdout.write(
      `PostgreSQL mode=${result.mode} state=${result.status.state} healthy=${String(result.status.healthy)}${versionText}${portText}\n`,
    );
    return result.status.healthy ? 0 : 1;
  }
  if (command === "check") {
    const result = await checkDevelopmentPostgres({
      configRoot: bootstrap.configRoot,
    });
    process.stdout.write(`PostgreSQL check passed (${result.mode})\n`);
    return 0;
  }
  if (command === "dev") {
    try {
      await ensureDevelopmentPostgres(developmentOptions);
    } catch (error) {
      if (!(error instanceof PostgresDevelopmentError)) {
        writePreparationFailure(error);
        return 1;
      }
      process.stderr.write(
        `Database preparation unavailable [${error.name}]: ${error.message}; Server will inspect configuration and start in degraded mode when possible.\n请先启动 Docker Desktop（macOS: open -a Docker），等待 docker info 成功后，在仓库根目录重新运行 pnpm dev。\n`,
      );
    }
    return runNodeCli(
      fileURLToPath(import.meta.resolve("tsx/cli")),
      ["src/server.ts"],
      serverRoot,
      { ...process.env, NODE_ENV: "development" },
    );
  }
  if (command === "test") {
    const explicitTestUrl = process.env.KAGUYA_TEST_DATABASE_URL?.trim();
    const databaseUrl =
      explicitTestUrl && explicitTestUrl.length > 0
        ? explicitTestUrl
        : (
            await ensureManagedPostgres({
              ...(port === undefined ? {} : { port }),
            })
          ).databaseUrl;
    if (explicitTestUrl) {
      await checkPostgresTestDatabase(databaseUrl);
    } else {
      await checkManagedPostgresDatabase(databaseUrl, { prepareSchema: false });
    }
    await assertPostgresTestManifestComplete(repositoryRoot);
    return runNodeCli(
      fileURLToPath(
        new URL("./vitest.mjs", import.meta.resolve("vitest/package.json")),
      ),
      ["run", "--maxWorkers=1", ...POSTGRES_TEST_FILES],
      repositoryRoot,
      {
        ...process.env,
        KAGUYA_REQUIRE_POSTGRES_TESTS: "1",
        KAGUYA_TEST_DATABASE_URL: databaseUrl,
      },
    );
  }
  throw new PostgresDevelopmentError(
    "Expected one of: start, status, check, dev, test",
  );
}

export async function assertPostgresTestManifestComplete(
  root: string,
): Promise<void> {
  const sources = (
    await Promise.all(
      ["packages", "apps"].map((directory) =>
        collectTestSources(resolve(root, directory)),
      ),
    )
  ).flat();
  const consumers: string[] = [];
  for (const source of sources) {
    if ((await readFile(source, "utf8")).includes("KAGUYA_TEST_DATABASE_URL")) {
      consumers.push(relative(root, source).replaceAll("\\", "/"));
    }
  }
  const registered = new Set<string>(POSTGRES_TEST_FILES);
  const missing = consumers.filter((source) => !registered.has(source));
  if (missing.length > 0) {
    throw new PostgresDevelopmentError(
      `PostgreSQL test manifest is incomplete: ${missing.join(", ")}`,
    );
  }
}

async function collectTestSources(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const sources: string[] = [];
  for (const entry of entries) {
    if (entry.name === "dist" || entry.name === "node_modules") continue;
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) sources.push(...(await collectTestSources(path)));
    else if (entry.name.endsWith(".test.ts")) sources.push(path);
  }
  return sources;
}

export function parsePostgresPort(args: readonly string[]): number | undefined {
  const normalized = args[0] === "--" ? args.slice(1) : args;
  if (normalized.length === 0) return undefined;
  if (normalized.length !== 2 || normalized[0] !== "--port") {
    throw new PostgresDevelopmentError("Expected optional --port <number>");
  }
  const port = Number(normalized[1]);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new PostgresDevelopmentError(
      "PostgreSQL port must be an integer from 1 to 65535",
    );
  }
  return port;
}

// Run the installed JavaScript entrypoint with Node, without Windows .cmd shims or a shell.
export function runNodeCli(
  entrypoint: string,
  args: readonly string[],
  cwd: string,
  environment: NodeJS.ProcessEnv,
): Promise<number> {
  return new Promise((resolve, reject) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(process.execPath, [entrypoint, ...args], {
        cwd,
        env: environment,
        stdio: "inherit",
      });
    } catch {
      reject(
        new PostgresDevelopmentError("Child process could not be started"),
      );
      return;
    }
    const forwardSignal = (signal: NodeJS.Signals) => child.kill(signal);
    const interrupt = () => forwardSignal("SIGINT");
    const terminate = () => forwardSignal("SIGTERM");
    process.once("SIGINT", interrupt);
    process.once("SIGTERM", terminate);
    child.on("error", () => {
      removeHandlers();
      reject(
        new PostgresDevelopmentError("Child process could not be started"),
      );
    });
    child.on("close", (code) => {
      removeHandlers();
      resolve(code ?? 1);
    });
    function removeHandlers() {
      process.off("SIGINT", interrupt);
      process.off("SIGTERM", terminate);
    }
  });
}

if (process.argv[1] !== undefined) {
  const entrypointUrl = pathToFileURL(resolve(process.argv[1])).href;
  if (import.meta.url === entrypointUrl) {
    try {
      process.exitCode = await runPostgresCli();
    } catch (error) {
      writePreparationFailure(error);
      process.exitCode = 1;
    }
  }
}

function writePreparationFailure(error: unknown): void {
  if (error instanceof ConfigError) {
    process.stderr.write(
      `Configuration preparation failed [${error.code}]: ${error.message}\n`,
    );
    for (const issue of error.validationIssues ?? []) {
      process.stderr.write(
        `- ${issue.path} [${issue.code}]: ${issue.message}${issue.hint === undefined ? "" : ` Hint: ${issue.hint}`}\n`,
      );
    }
    return;
  }
  if (error instanceof ServerRuntimeConfigurationError) {
    process.stderr.write(
      `Configuration preparation failed [${error.code}]: ${error.message}\n`,
    );
    return;
  }
  if (error instanceof PostgresDevelopmentError) {
    process.stderr.write(
      `Database preparation failed [${error.name}]: ${error.message}\n`,
    );
    return;
  }
  process.stderr.write(
    "Development preparation failed [UnknownError]. Check configuration files and required local services.\n",
  );
}
