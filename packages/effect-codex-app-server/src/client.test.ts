import * as Deferred from "effect/Deferred";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";

import * as CodexClient from "./client.ts";
import { makeInMemoryStdio } from "./_internal/stdio.ts";
import * as CodexError from "./errors.ts";
import * as CodexSchema from "./schema.ts";

const mockPeerPath = Effect.map(Effect.service(Path.Path), (path) =>
  path.join(import.meta.dirname, "../test/fixtures/codex-app-server-mock-peer.ts"),
);
const mockPeerArgs = (path: string) => [path];
const isTurnCompletedNotification = Schema.is(CodexSchema.V2TurnCompletedNotification);
const isErrorNotification = Schema.is(CodexSchema.V2ErrorNotification);

it.layer(NodeServices.layer)("effect-codex-app-server client", (it) => {
  const makeHandle = (env?: Record<string, string>) =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const peerCwd = path.join(import.meta.dirname, "..");
      const command = ChildProcess.make(process.execPath, mockPeerArgs(yield* mockPeerPath), {
        cwd: peerCwd,
        ...(env ? { env: { ...process.env, ...env } } : {}),
      });
      return yield* spawner.spawn(command);
    });

  it.effect("initializes, handles typed server requests, and reads account and skills data", () =>
    Effect.gen(function* () {
      const userInputRequests = yield* Ref.make<Array<unknown>>([]);
      const messageDeltas = yield* Ref.make<Array<unknown>>([]);
      const handle = yield* makeHandle();
      const scope = yield* Scope.make();
      const layerClient = CodexClient.layerChildProcess(handle);
      const context = yield* Layer.buildWithScope(layerClient, scope);

      const result = yield* Effect.gen(function* () {
        const client = yield* CodexClient.CodexAppServerClient;

        yield* client.handleServerRequest("item/tool/requestUserInput", (payload) =>
          Ref.update(userInputRequests, (current) => [...current, payload]).pipe(
            Effect.as({
              answers: {
                approved: {
                  answers: ["yes"],
                },
              },
            }),
          ),
        );

        yield* client.handleServerNotification("item/agentMessage/delta", (payload) =>
          Ref.update(messageDeltas, (current) => [...current, payload]),
        );

        const initialized = yield* client.request("initialize", {
          clientInfo: {
            name: "effect-codex-app-server-test",
            title: "Effect Codex App Server Test",
            version: "0.0.0",
          },
          capabilities: {
            experimentalApi: true,
            optOutNotificationMethods: null,
          },
        });
        assert.equal(initialized.userAgent, "mock-codex-app-server");

        yield* client.notify("initialized", undefined);

        const account = yield* client.request("account/read", {});
        assert.equal(account.requiresOpenaiAuth, false);
        assert.deepEqual(account.account, {
          type: "chatgpt",
          email: "mock@example.com",
          planType: "plus",
        });

        const path = yield* Path.Path;
        const peerCwd = path.join(import.meta.dirname, "..");
        const skills = yield* client.request("skills/list", { cwds: [peerCwd] });
        assert.equal(skills.data.length, 1);
        assert.equal(skills.data[0]?.cwd, peerCwd);

        return {
          account,
          skills,
        };
      }).pipe(Effect.provide(context), Effect.ensuring(Scope.close(scope, Exit.void)));

      assert.equal(result.skills.data[0]?.skills.length, 0);
      assert.deepEqual(yield* Ref.get(userInputRequests), [
        {
          isBlocking: true,
          itemId: "item-approval-1",
          threadId: "thread-1",
          turnId: "turn-1",
          questions: [
            {
              id: "approved",
              header: "Approve",
              question: "Continue with the mock skills request?",
              options: [
                {
                  label: "yes",
                  description: "Approve the request",
                },
              ],
            },
          ],
        },
      ]);
      assert.deepEqual(yield* Ref.get(messageDeltas), [
        {
          delta: "Mock server is ready.",
          itemId: "item-1",
          threadId: "thread-1",
          turnId: "turn-1",
        },
      ]);
    }),
  );
  it.effect("drains child stderr so large diagnostics cannot block protocol responses", () =>
    Effect.gen(function* () {
      const handle = yield* makeHandle({
        CODEX_APP_SERVER_TEST_STDERR_BYTES: String(512 * 1024),
      });
      const scope = yield* Scope.make();
      const layerClient = CodexClient.layerChildProcess(handle);
      const context = yield* Layer.buildWithScope(layerClient, scope);

      const initialized = yield* Effect.gen(function* () {
        const client = yield* CodexClient.CodexAppServerClient;
        return yield* client.request("initialize", {
          clientInfo: {
            name: "effect-codex-app-server-test",
            title: "Effect Codex App Server Test",
            version: "0.0.0",
          },
          capabilities: {
            experimentalApi: true,
            optOutNotificationMethods: null,
          },
        });
      }).pipe(
        Effect.timeout("5 seconds"),
        Effect.provide(context),
        Effect.ensuring(Scope.close(scope, Exit.void)),
      );

      assert.equal(initialized.userAgent, "mock-codex-app-server");
    }),
  );

  it.effect("warns once about a notification that fails to decode and keeps dispatching", () =>
    Effect.gen(function* () {
      const secret = "codex-notification-secret-sentinel";
      const { stdio, input } = yield* makeInMemoryStdio();
      const warnings: Array<unknown> = [];
      const client = yield* CodexClient.make(stdio).pipe(
        Effect.provide(
          Logger.layer([
            Logger.make(({ logLevel, fiber }) => {
              if (logLevel === "Warn")
                warnings.push(fiber.getRef(References.CurrentLogAnnotations));
            }),
          ]),
        ),
      );
      const delivered = yield* Deferred.make<unknown>();
      yield* client.handleServerNotification("item/agentMessage/delta", (payload) =>
        Deferred.succeed(delivered, payload).pipe(Effect.asVoid),
      );

      const send = (params: unknown) =>
        Queue.offer(
          input,
          new TextEncoder().encode(
            `${JSON.stringify({ method: "item/agentMessage/delta", params })}\n`,
          ),
        );
      const malformed = { itemId: "item-1", threadId: "thread-1", turnId: secret };
      yield* send(malformed);
      yield* send(malformed);
      yield* send({ delta: "ok", itemId: "item-1", threadId: "thread-1", turnId: "turn-1" });

      assert.deepEqual(yield* Deferred.await(delivered), {
        delta: "ok",
        itemId: "item-1",
        threadId: "thread-1",
        turnId: "turn-1",
      });
      assert.lengthOf(warnings, 1);
      expect(warnings[0]).toMatchObject({
        operation: "decode-notification-payload",
        method: "item/agentMessage/delta",
        issueKinds: expect.arrayContaining(["MissingKey"]),
      });
      assert.notInclude(JSON.stringify(warnings), secret);
    }),
  );

  it.effect(
    "recovers turn/completed notifications with unknown status, item types, phases, or error variants",
    () =>
      Effect.gen(function* () {
        const secret = "codex-turn-completed-secret-sentinel";
        const { stdio, input } = yield* makeInMemoryStdio();
        const warnings: Array<unknown> = [];
        const client = yield* CodexClient.make(stdio).pipe(
          Effect.provide(
            Logger.layer([
              Logger.make(({ logLevel, fiber }) => {
                if (logLevel === "Warn") {
                  warnings.push(fiber.getRef(References.CurrentLogAnnotations));
                }
              }),
            ]),
          ),
        );

        const received = yield* Queue.unbounded<CodexSchema.V2TurnCompletedNotification>();
        yield* client.handleServerNotification("turn/completed", (payload) =>
          Queue.offer(received, payload).pipe(Effect.asVoid),
        );

        const send = (params: unknown) =>
          Queue.offer(
            input,
            new TextEncoder().encode(`${JSON.stringify({ method: "turn/completed", params })}\n`),
          );

        const unknownStatusPayload = {
          threadId: "thread-1",
          turn: {
            id: "turn-unknown-status",
            status: "futureTerminalStatus",
            items: [],
            completedAt: 1_700_000_000,
          },
        };
        const unknownItemsAndPhasePayload = {
          threadId: "thread-1",
          turn: {
            id: "turn-unknown-items",
            status: "completed",
            items: [
              {
                type: "userMessage",
                id: "user-1",
                content: [{ type: "text", text: "Hello" }],
              },
              {
                type: "agentMessage",
                id: "agent-1",
                text: `Final reply ${secret}`,
                phase: "future_phase_variant",
              },
              {
                type: "futureToolCard",
                id: "future-1",
                detail: secret,
              },
            ],
          },
        };
        const unknownErrorVariantPayload = {
          threadId: "thread-1",
          turn: {
            id: "turn-unknown-error",
            status: "futureFailureStatus",
            items: [],
            error: {
              message: `Turn failed: ${secret}`,
              codexErrorInfo: { futureQuotaVariant: { retryAfterSeconds: 60 } },
              additionalDetails: "Upstream quota reached",
            },
          },
        };

        // Strict schema remains strict even though client.ts falls back for lifecycle delivery.
        assert.equal(isTurnCompletedNotification(unknownStatusPayload), false);
        assert.equal(isTurnCompletedNotification(unknownItemsAndPhasePayload), false);
        assert.equal(isTurnCompletedNotification(unknownErrorVariantPayload), false);

        yield* send(unknownStatusPayload);
        yield* send(unknownItemsAndPhasePayload);
        yield* send(unknownErrorVariantPayload);

        assert.deepEqual(yield* Queue.take(received), {
          threadId: "thread-1",
          turn: {
            id: "turn-unknown-status",
            status: "completed",
            items: [],
            completedAt: 1_700_000_000,
          },
        });
        assert.deepEqual(yield* Queue.take(received), {
          threadId: "thread-1",
          turn: {
            id: "turn-unknown-items",
            status: "completed",
            items: [
              {
                type: "userMessage",
                id: "user-1",
                content: [{ type: "text", text: "Hello" }],
              },
              {
                type: "agentMessage",
                id: "agent-1",
                text: `Final reply ${secret}`,
              },
            ],
          },
        });
        assert.deepEqual(yield* Queue.take(received), {
          threadId: "thread-1",
          turn: {
            id: "turn-unknown-error",
            status: "failed",
            items: [],
            error: {
              message: `Turn failed: ${secret}`,
              codexErrorInfo: "futureQuotaVariant",
              additionalDetails: "Upstream quota reached",
            },
          },
        });

        assert.isAtLeast(warnings.length, 1);
        for (const warning of warnings) {
          expect(warning).toMatchObject({
            operation: "decode-notification-payload",
            method: "turn/completed",
            fallback: true,
          });
        }
        assert.notInclude(JSON.stringify(warnings), secret);
      }),
  );

  it.effect("recovers error notifications with unknown error variants", () =>
    Effect.gen(function* () {
      const secret = "codex-error-notification-secret-sentinel";
      const { stdio, input } = yield* makeInMemoryStdio();
      const warnings: Array<unknown> = [];
      const client = yield* CodexClient.make(stdio).pipe(
        Effect.provide(
          Logger.layer([
            Logger.make(({ logLevel, fiber }) => {
              if (logLevel === "Warn") {
                warnings.push(fiber.getRef(References.CurrentLogAnnotations));
              }
            }),
          ]),
        ),
      );

      const received = yield* Queue.unbounded<CodexSchema.V2ErrorNotification>();
      yield* client.handleServerNotification("error", (payload) =>
        Queue.offer(received, payload).pipe(Effect.asVoid),
      );

      const send = (params: unknown) =>
        Queue.offer(
          input,
          new TextEncoder().encode(`${JSON.stringify({ method: "error", params })}\n`),
        );

      const unknownVariantError = {
        threadId: "thread-1",
        turnId: "turn-1",
        willRetry: false,
        error: {
          message: `Provider rejected request: ${secret}`,
          codexErrorInfo: { futureQuotaExceeded: { retryAfterMs: 5_000 } },
          additionalDetails: "Workspace quota exceeded",
        },
      };
      const driftedHttpError = {
        threadId: "thread-1",
        turnId: "turn-2",
        willRetry: true,
        error: {
          message: "Reconnecting... 1/5",
          codexErrorInfo: { httpConnectionFailed: { httpStatusCode: "503" } },
          misalignment: { detailedExplanation: 12345 },
        },
      };

      assert.equal(isErrorNotification(unknownVariantError), false);
      assert.equal(isErrorNotification(driftedHttpError), false);

      yield* send(unknownVariantError);
      yield* send(driftedHttpError);

      assert.deepEqual(yield* Queue.take(received), {
        threadId: "thread-1",
        turnId: "turn-1",
        willRetry: false,
        error: {
          message: `Provider rejected request: ${secret}`,
          codexErrorInfo: "futureQuotaExceeded",
          additionalDetails: "Workspace quota exceeded",
        },
      });
      assert.deepEqual(yield* Queue.take(received), {
        threadId: "thread-1",
        turnId: "turn-2",
        willRetry: true,
        error: {
          message: "Reconnecting... 1/5",
          codexErrorInfo: "httpConnectionFailed",
        },
      });

      assert.isAtLeast(warnings.length, 1);
      for (const warning of warnings) {
        expect(warning).toMatchObject({
          operation: "decode-notification-payload",
          method: "error",
          fallback: true,
        });
      }
      assert.notInclude(JSON.stringify(warnings), secret);
    }),
  );

  it.effect(
    "drops unrecoverable malformed lifecycle notifications and non-lifecycle unknown variants safely",
    () =>
      Effect.gen(function* () {
        const { stdio, input } = yield* makeInMemoryStdio();
        const warnings: Array<Record<string, unknown>> = [];
        const client = yield* CodexClient.make(stdio).pipe(
          Effect.provide(
            Logger.layer([
              Logger.make(({ logLevel, fiber }) => {
                if (logLevel === "Warn") {
                  warnings.push(
                    fiber.getRef(References.CurrentLogAnnotations) as Record<string, unknown>,
                  );
                }
              }),
            ]),
          ),
        );

        const completedTurns = yield* Ref.make<Array<CodexSchema.V2TurnCompletedNotification>>([]);
        const errorNotifications = yield* Ref.make<Array<CodexSchema.V2ErrorNotification>>([]);
        const completedItems = yield* Ref.make<Array<CodexSchema.V2ItemCompletedNotification>>([]);
        const sentinelDelivered =
          yield* Deferred.make<CodexSchema.V2AgentMessageDeltaNotification>();

        yield* client.handleServerNotification("turn/completed", (payload) =>
          Ref.update(completedTurns, (current) => [...current, payload]),
        );
        yield* client.handleServerNotification("error", (payload) =>
          Ref.update(errorNotifications, (current) => [...current, payload]),
        );
        yield* client.handleServerNotification("item/completed", (payload) =>
          Ref.update(completedItems, (current) => [...current, payload]),
        );
        yield* client.handleServerNotification("item/agentMessage/delta", (payload) =>
          Deferred.succeed(sentinelDelivered, payload).pipe(Effect.asVoid),
        );

        const send = (method: string, params: unknown) =>
          Queue.offer(input, new TextEncoder().encode(`${JSON.stringify({ method, params })}\n`));

        // Missing turn.id cannot match any active turn, so turn/completed must stay dropped.
        yield* send("turn/completed", {
          threadId: "thread-1",
          turn: { status: "completed", items: [] },
        });
        // Empty error object without message/code and missing turnId must stay dropped.
        yield* send("error", {
          threadId: "thread-1",
          error: {},
        });
        // Non-lifecycle notifications with unknown item variants remain strictly dropped.
        yield* send("item/completed", {
          threadId: "thread-1",
          turnId: "turn-1",
          item: { type: "futureUnknownItem", id: "item-1" },
        });
        // Sentinel confirms the notification loop stayed healthy and processed all prior frames.
        yield* send("item/agentMessage/delta", {
          delta: "still-alive",
          itemId: "item-1",
          threadId: "thread-1",
          turnId: "turn-1",
        });

        assert.deepEqual(yield* Deferred.await(sentinelDelivered), {
          delta: "still-alive",
          itemId: "item-1",
          threadId: "thread-1",
          turnId: "turn-1",
        });
        assert.deepEqual(yield* Ref.get(completedTurns), []);
        assert.deepEqual(yield* Ref.get(errorNotifications), []);
        assert.deepEqual(yield* Ref.get(completedItems), []);
        assert.deepEqual(
          warnings.map((warning) => warning.method),
          ["turn/completed", "error", "item/completed"],
        );
        for (const warning of warnings) {
          assert.equal("fallback" in warning, false);
        }
      }),
  );

  it.effect("a dying notification handler leaves no request waiting on a live app-server", () =>
    Effect.gen(function* () {
      const handle = yield* makeHandle();
      const client = yield* Layer.build(CodexClient.layerChildProcess(handle)).pipe(
        Effect.flatMap((context) =>
          Effect.service(CodexClient.CodexAppServerClient).pipe(Effect.provide(context)),
        ),
      );
      // A Codex error type must still surface as a transport failure, not as Codex's answer.
      const handlerFailure = CodexError.CodexAppServerRequestError.internalError("Injected");
      yield* client.handleServerNotification("error", () =>
        Effect.fail(handlerFailure).pipe(Effect.orDie),
      );
      const termination = yield* client.awaitTermination.pipe(Effect.flip, Effect.forkScoped);

      // The peer answers right after this notification and stays alive, so only the reader's
      // own termination can settle the request.
      const failure = yield* client.raw
        .request("mock/notifyThenRespond", {
          notification: {
            method: "error",
            params: {
              error: {
                message: "Fatal error: application network permission was revoked",
                codexErrorInfo: "other",
                additionalDetails: null,
              },
              willRetry: false,
              threadId: "thread-1",
              turnId: "turn-1",
            },
          },
        })
        .pipe(
          Effect.match({
            onFailure: (error) => error,
            onSuccess: () => assert.fail("Expected the dead reader to fail the request"),
          }),
        );

      assert.instanceOf(failure, CodexError.CodexAppServerTransportError);
      assert.equal(failure.operation, "read-input-stream");
      assert.strictEqual(failure.cause, handlerFailure);
      assert.strictEqual(yield* Fiber.join(termination), failure);
      assert.strictEqual(
        yield* client.raw.request("thread/read", {}).pipe(
          Effect.match({
            onFailure: (error) => error,
            onSuccess: () => assert.fail("Expected the retired transport to reject requests"),
          }),
        ),
        failure,
      );
      // Retiring the transport closes the app-server's stdin, so it does not live on unread.
      assert.equal(yield* handle.exitCode, 0);
    }),
  );
});

it.live("reports the stderr error when the process exits before initialize", () =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const handle = yield* spawner.spawn(
      ChildProcess.make(process.execPath, [
        "-e",
        'throw new Error("Missing optional dependency @openai/codex-darwin-arm64. Reinstall Codex: npm install -g @openai/codex@latest")',
      ]),
    );
    const scope = yield* Scope.make();
    const context = yield* Layer.buildWithScope(CodexClient.layerChildProcess(handle), scope);

    const error = yield* Effect.gen(function* () {
      const client = yield* CodexClient.CodexAppServerClient;
      return yield* client.request("initialize", {
        clientInfo: {
          name: "effect-codex-app-server-test",
          title: "Effect Codex App Server Test",
          version: "0.0.0",
        },
        capabilities: {
          experimentalApi: true,
          optOutNotificationMethods: null,
        },
      });
    }).pipe(Effect.flip, Effect.provide(context), Effect.ensuring(Scope.close(scope, Exit.void)));

    assert.instanceOf(error, CodexError.CodexAppServerProcessExitedError);
    assert.equal(
      error.message,
      "Codex App Server process exited with code 1: Error: Missing optional dependency @openai/codex-darwin-arm64. Reinstall Codex: npm install -g @openai/codex@latest",
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
