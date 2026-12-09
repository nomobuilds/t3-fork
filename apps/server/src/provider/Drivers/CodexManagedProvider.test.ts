import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { CodexSettings, EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as CodexAdapterV2 from "../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as PortScanner from "../../preview/PortScanner.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as CodexInstallation from "../CodexInstallation.ts";
import * as CodexManagedTokenBroker from "../CodexManagedTokenBroker.ts";
import { ProviderDriverError } from "../Errors.ts";
import * as ModelManifest from "../ModelManifest.ts";
import * as ProviderCredentialStore from "../ProviderCredentialStore.ts";
import * as ProviderHostLive from "../ProviderHostLive.ts";
import { makeManagedCodexProvider } from "./CodexManagedProvider.ts";

const decodeCodexSettings = Schema.decodeSync(CodexSettings);
const encodeCredentials = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const layerDeps = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-codex-managed-provider-",
}).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provideMerge(PortScanner.layerTest),
  Layer.provideMerge(
    Layer.mock(CodexAdapterV2.CodexAppServerClientFactory)({
      open: () => Effect.die("Skills probe test must not open a Codex session"),
    }),
  ),
  Layer.provideMerge(
    Layer.mock(CodexInstallation.CodexInstallation)({
      managedDirectory: "unused-managed-installation",
    }),
  ),
  Layer.provideMerge(Layer.mock(ServerSecretStore.ServerSecretStore)({})),
  Layer.provideMerge(
    Layer.mock(CodexManagedTokenBroker.CodexManagedTokenBroker)({
      endpoint: Effect.succeed("unused-private-pipe"),
      awaitIdle: Effect.void,
    }),
  ),
  Layer.provideMerge(
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(EnvironmentId.make("00000000-0000-4000-8000-000000000001")),
    }),
  ),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(ModelManifest.layerTest),
  Layer.provideMerge(
    Layer.mock(BackgroundPolicy.BackgroundPolicy)({
      shouldRunScopeWork: () => Effect.succeed(false),
    }),
  ),
  Layer.provideMerge(
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  ),
  Layer.provideMerge(ProviderLatestVersions.layer),
  Layer.provideMerge(
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.sync(() =>
          HttpClientResponse.fromWeb(
            request,
            request.url.endsWith("/models")
              ? Response.json({ models: [] })
              : Response.json({
                  issuer: "https://auth.openai.com",
                  authorization_endpoint: "https://auth.openai.com/api/accounts/authorize",
                  token_endpoint: "https://auth.openai.com/api/accounts/oauth/token",
                  jwks_uri: "https://auth.openai.com/jwks",
                  revocation_endpoint: "https://auth.openai.com/revoke",
                }),
          ),
        ),
      ),
    ),
  ),
);

const layerTest = ProviderHostLive.layer.pipe(Layer.provideMerge(layerDeps));

const runManagedSkillsTimeoutScenario = Effect.fn("test.runManagedSkillsTimeoutScenario")(
  function* (input: {
    readonly scenario: string;
    readonly environment?: Parameters<typeof makeManagedCodexProvider>[0]["environment"];
    readonly waitBeforeTimeout: Duration.Input;
    readonly finishTimeout: Duration.Input;
  }) {
    const instanceId = ProviderInstanceId.make("codex");
    const credentials = new Map<string, Uint8Array>();
    const secrets = ServerSecretStore.ServerSecretStore.of({
      get: (key) => Effect.sync(() => Option.fromUndefinedOr(credentials.get(key))),
      set: (key, value) =>
        Effect.sync(() => {
          credentials.set(key, value);
        }),
      remove: (key) =>
        Effect.sync(() => {
          credentials.delete(key);
        }),
      create: () => Effect.die("unused"),
      getOrCreateRandom: () => Effect.die("unused"),
    });

    const skillsProbeSpawned = yield* Deferred.make<void>();
    const skillsProbeClosed = yield* Deferred.make<void>();

    const executable = {
      executablePath: "/user/bin/codex",
      managedVersionDirectory: null,
      source: "local" as const,
      version: "0.156.1",
    };

    const path = yield* Path.Path;
    const serverConfig = yield* ServerConfig.ServerConfig;
    const fakeHomeDir = path.join(serverConfig.stateDir, "home", input.scenario);
    const codexHomePath = path.join(fakeHomeDir, ".codex");
    const skillsCwd = path.join(serverConfig.stateDir, "workspace", input.scenario);

    return yield* Effect.gen(function* () {
      const store = yield* ProviderCredentialStore.make("codex-chatgpt", instanceId);
      const json = yield* encodeCredentials({
        clientId: "oaiapp_test",
        accessToken: "dummy-owned-access",
        refreshToken: "dummy-refresh",
        expiresAt: Number.MAX_SAFE_INTEGER,
        earliestRefreshAt: null,
        scopes: ["chatgpt.tokens.use.direct"],
        subject: "test-user",
        email: "account@example.test",
      });
      yield* store.set(new TextEncoder().encode(json));

      const installation = yield* CodexInstallation.CodexInstallation;
      const instance = yield* makeManagedCodexProvider({
        instanceId,
        displayName: "Managed Codex",
        enabled: true,
        environment: input.environment ?? [],
        config: decodeCodexSettings({ setupMode: "managed", homePath: codexHomePath }),
      }).pipe(
        Effect.provideService(
          CodexInstallation.CodexInstallation,
          CodexInstallation.CodexInstallation.of({
            ...installation,
            managedDirectory: "unused-managed-installation",
            resolve: () => Effect.succeed(executable),
            acquire: () => Effect.succeed(executable),
          }),
        ),
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make((command) =>
            Effect.gen(function* () {
              if (!ChildProcess.isStandardCommand(command) || command.options.cwd !== skillsCwd) {
                return yield* PlatformError.badArgument({
                  module: "ChildProcessSpawner",
                  method: "spawn",
                  description: "Startup probe does not run in skills timeout test",
                });
              }
              yield* Deferred.succeed(skillsProbeSpawned, undefined);
              yield* Effect.addFinalizer(() =>
                Deferred.succeed(skillsProbeClosed, undefined).pipe(Effect.asVoid),
              );
              return ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(555_555),
                stdin: Sink.drain,
                stdout: Stream.never,
                stderr: Stream.empty,
                all: Stream.empty,
                exitCode: Effect.never,
                exitStatus: Effect.never,
                isRunning: Effect.succeed(true),
                kill: () => Deferred.succeed(skillsProbeClosed, undefined).pipe(Effect.asVoid),
                unref: Effect.succeed(Effect.void),
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
              });
            }),
          ),
        ),
      );

      const probeFiber = yield* instance.snapshotForCwd!(skillsCwd).pipe(
        Effect.exit,
        Effect.forkChild,
      );
      yield* Deferred.await(skillsProbeSpawned);

      yield* TestClock.adjust(input.waitBeforeTimeout);
      expect(probeFiber.pollUnsafe()).toBeUndefined();
      expect(yield* Deferred.isDone(skillsProbeClosed)).toBe(false);

      yield* TestClock.adjust(input.finishTimeout);
      const exit = yield* Fiber.join(probeFiber);
      expect(Exit.isFailure(exit)).toBe(true);
      expect(yield* Deferred.isDone(skillsProbeClosed)).toBe(true);
      if (!Exit.isFailure(exit)) return;

      const error = Option.getOrThrow(Cause.findErrorOption(exit.cause));
      expect(error).toBeInstanceOf(ProviderDriverError);
      expect(error.detail).toContain(`Failed to probe Codex skills for '${skillsCwd}'`);
    }).pipe(
      Effect.provideService(HostProcess.HomeDirectory, fakeHomeDir),
      Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
      Effect.scoped,
    );
  },
);

it.layer(layerTest)("CodexManagedProvider", (it) => {
  it.effect("times out a hung managed skills probe after the default 20-second budget", () =>
    runManagedSkillsTimeoutScenario({
      scenario: "default",
      waitBeforeTimeout: "19 seconds",
      finishTimeout: "1 second",
    }),
  );

  it.effect("honors T3CODE_CODEX_PROBE_TIMEOUT_MS for managed skills probes", () =>
    runManagedSkillsTimeoutScenario({
      scenario: "override",
      environment: [{ name: "T3CODE_CODEX_PROBE_TIMEOUT_MS", value: "30000", sensitive: false }],
      waitBeforeTimeout: "29 seconds",
      finishTimeout: "1 second",
    }),
  );
});
