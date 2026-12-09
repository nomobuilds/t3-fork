import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stdio from "effect/Stdio";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as CodexRpc from "./_generated/meta.gen.ts";
import * as CodexSchema from "./_generated/schema.gen.ts";
import * as CodexError from "./errors.ts";
import * as CodexProtocol from "./protocol.ts";
import {
  decodeNotificationPayload,
  decodeOptionalPayload,
  encodeOptionalPayload,
  runHandler,
} from "./_internal/shared.ts";
import { makeChildStdio, makeStderrTail, makeTerminationError } from "./_internal/stdio.ts";

export interface CodexAppServerClientOptions {
  readonly logIncoming?: boolean;
  readonly logOutgoing?: boolean;
  readonly logger?: (
    event: CodexProtocol.CodexAppServerProtocolLogEvent,
  ) => Effect.Effect<void, never>;
}

interface CodexAppServerClientRaw {
  readonly notifications: CodexProtocol.CodexAppServerPatchedProtocol["incomingNotifications"];
  readonly requests: CodexProtocol.CodexAppServerPatchedProtocol["incomingRequests"];
  readonly request: CodexProtocol.CodexAppServerPatchedProtocol["request"];
  readonly notify: CodexProtocol.CodexAppServerPatchedProtocol["notify"];
  readonly respond: CodexProtocol.CodexAppServerPatchedProtocol["respond"];
  readonly respondError: CodexProtocol.CodexAppServerPatchedProtocol["respondError"];
}

export class CodexAppServerClient extends Context.Service<
  CodexAppServerClient,
  {
    readonly raw: CodexAppServerClientRaw;
    readonly awaitTermination: Effect.Effect<never, CodexError.CodexAppServerError>;
    readonly request: <M extends CodexRpc.ClientRequestMethod>(
      method: M,
      payload: CodexRpc.ClientRequestParamsByMethod[M],
    ) => Effect.Effect<CodexRpc.ClientRequestResponsesByMethod[M], CodexError.CodexAppServerError>;
    readonly notify: <M extends CodexRpc.ClientNotificationMethod>(
      method: M,
      payload: CodexRpc.ClientNotificationParamsByMethod[M],
    ) => Effect.Effect<void, CodexError.CodexAppServerError>;
    readonly handleServerRequest: <M extends CodexRpc.ServerRequestMethod>(
      method: M,
      handler: (
        payload: CodexRpc.ServerRequestParamsByMethod[M],
      ) => Effect.Effect<
        CodexRpc.ServerRequestResponsesByMethod[M],
        CodexError.CodexAppServerError
      >,
    ) => Effect.Effect<void>;
    readonly handleServerNotification: <M extends CodexRpc.ServerNotificationMethod>(
      method: M,
      handler: (
        payload: CodexRpc.ServerNotificationParamsByMethod[M],
      ) => Effect.Effect<void, CodexError.CodexAppServerError>,
    ) => Effect.Effect<void>;
    readonly handleUnknownServerRequest: (
      handler: (
        method: string,
        params: unknown,
      ) => Effect.Effect<unknown, CodexError.CodexAppServerError>,
    ) => Effect.Effect<void>;
    readonly handleUnknownServerNotification: (
      handler: (
        method: string,
        params: unknown,
      ) => Effect.Effect<void, CodexError.CodexAppServerError>,
    ) => Effect.Effect<void>;
  }
>()("effect-codex-app-server/client/CodexAppServerClient") {}

type ServerRequestHandler = (
  payload: unknown,
) => Effect.Effect<unknown, CodexError.CodexAppServerError>;
type ServerNotificationHandler = (
  payload: unknown,
) => Effect.Effect<void, CodexError.CodexAppServerError>;

/** The generated `turn/start` schema omits these fields; this is what the wire accepts. */
export const V2TurnStartParams = CodexSchema.V2TurnStartParams.pipe(
  Schema.fieldsAssign({
    collaborationMode: Schema.optionalKey(CodexSchema.ClientRequest__CollaborationMode),
    additionalContext: Schema.optionalKey(
      Schema.Record(Schema.String, CodexSchema.V2TurnStartParams__AdditionalContextEntry),
    ),
    cyberAccessProgram: Schema.optionalKey(CodexSchema.V2TurnStartParams__CyberAccessProgram),
  }),
);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const decodeTurnCompletedStatus = Schema.decodeUnknownOption(
  CodexSchema.V2TurnCompletedNotification__TurnStatus,
);
const decodeTurnCompletedItem = Schema.decodeUnknownOption(
  CodexSchema.V2TurnCompletedNotification__ThreadItem,
);
const decodeTurnCompletedUserInput = Schema.decodeUnknownOption(
  CodexSchema.V2TurnCompletedNotification__UserInput,
);
const decodeTurnCompletedMessagePhase = Schema.decodeUnknownOption(
  CodexSchema.V2TurnCompletedNotification__MessagePhase,
);
const decodeTurnCompletedError = Schema.decodeUnknownOption(
  CodexSchema.V2TurnCompletedNotification__TurnError,
);
const decodeTurnCompletedErrorInfo = Schema.decodeUnknownOption(
  CodexSchema.V2TurnCompletedNotification__CodexErrorInfo,
);
const decodeTurnCompletedMisalignment = Schema.decodeUnknownOption(
  CodexSchema.V2TurnCompletedNotification__MisalignmentErrorDetails,
);
const decodeTurnCompletedItemsView = Schema.decodeUnknownOption(
  CodexSchema.V2TurnCompletedNotification__TurnItemsView,
);
const decodeErrorNotificationTurnError = Schema.decodeUnknownOption(
  CodexSchema.V2ErrorNotification__TurnError,
);
const decodeErrorNotificationErrorInfo = Schema.decodeUnknownOption(
  CodexSchema.V2ErrorNotification__CodexErrorInfo,
);
const decodeErrorNotificationMisalignment = Schema.decodeUnknownOption(
  CodexSchema.V2ErrorNotification__MisalignmentErrorDetails,
);

const decodeOptionalFiniteInt = (value: unknown): number | null | undefined => {
  if (value === null) return null;
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
  return undefined;
};

const extractErrorInfoFallbackKey = (value: unknown): string | undefined => {
  if (typeof value === "string") return value;
  if (isRecord(value)) {
    const variantKey = Object.keys(value)[0];
    return variantKey !== undefined && variantKey.length > 0 ? variantKey : undefined;
  }
  return undefined;
};

const normalizeLenientTurnStatus = (
  rawStatus: unknown,
  hasError: boolean,
): CodexSchema.V2TurnCompletedNotification__TurnStatus => {
  const strict = decodeTurnCompletedStatus(rawStatus);
  if (Option.isSome(strict)) return strict.value;
  if (isRecord(rawStatus)) {
    const nested = decodeTurnCompletedStatus(rawStatus.type);
    if (Option.isSome(nested)) return nested.value;
  }
  return hasError ? "failed" : "completed";
};

const decodeLenientTurnCompletedError = (
  raw: unknown,
): CodexSchema.V2TurnCompletedNotification__TurnError | null | undefined => {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  const strict = decodeTurnCompletedError(raw);
  if (Option.isSome(strict)) return strict.value;
  if (!isRecord(raw)) return undefined;

  const additionalDetails =
    typeof raw.additionalDetails === "string" || raw.additionalDetails === null
      ? raw.additionalDetails
      : undefined;

  const strictInfo = decodeTurnCompletedErrorInfo(raw.codexErrorInfo);
  const codexErrorInfo: CodexSchema.V2TurnCompletedNotification__CodexErrorInfo | null | undefined =
    raw.codexErrorInfo === null
      ? null
      : Option.isSome(strictInfo)
        ? strictInfo.value
        : extractErrorInfoFallbackKey(raw.codexErrorInfo);

  const strictMisalignment = decodeTurnCompletedMisalignment(raw.misalignment);
  const misalignment =
    raw.misalignment === null
      ? null
      : Option.isSome(strictMisalignment)
        ? strictMisalignment.value
        : undefined;

  const message =
    typeof raw.message === "string"
      ? raw.message
      : typeof additionalDetails === "string" && additionalDetails.length > 0
        ? additionalDetails
        : typeof codexErrorInfo === "string" && codexErrorInfo.length > 0
          ? codexErrorInfo
          : "Unknown Codex turn error";

  return {
    message,
    ...(additionalDetails === undefined ? {} : { additionalDetails }),
    ...(codexErrorInfo === undefined ? {} : { codexErrorInfo }),
    ...(misalignment === undefined ? {} : { misalignment }),
  };
};

const decodeLenientTurnCompletedItem = (
  raw: unknown,
): CodexSchema.V2TurnCompletedNotification__ThreadItem | undefined => {
  const strict = decodeTurnCompletedItem(raw);
  if (Option.isSome(strict)) return strict.value;
  if (!isRecord(raw) || typeof raw.id !== "string") return undefined;

  if (raw.type === "agentMessage" && typeof raw.text === "string") {
    const strictPhase = decodeTurnCompletedMessagePhase(raw.phase);
    const phase =
      raw.phase === null ? null : Option.isSome(strictPhase) ? strictPhase.value : undefined;
    return {
      type: "agentMessage",
      id: raw.id,
      text: raw.text,
      ...(phase === undefined ? {} : { phase }),
    };
  }

  if (raw.type === "userMessage") {
    const content: Array<CodexSchema.V2TurnCompletedNotification__UserInput> = [];
    if (Array.isArray(raw.content)) {
      for (const entry of raw.content) {
        const decoded = decodeTurnCompletedUserInput(entry);
        if (Option.isSome(decoded)) content.push(decoded.value);
      }
    }
    return {
      type: "userMessage",
      id: raw.id,
      content,
    };
  }

  return undefined;
};

const decodeLenientTurnCompletedNotification = (
  raw: unknown,
): CodexSchema.V2TurnCompletedNotification | undefined => {
  if (!isRecord(raw) || typeof raw.threadId !== "string" || !isRecord(raw.turn)) {
    return undefined;
  }
  const rawTurn = raw.turn;
  if (typeof rawTurn.id !== "string") {
    return undefined;
  }

  const error = decodeLenientTurnCompletedError(rawTurn.error);
  const status = normalizeLenientTurnStatus(rawTurn.status, error != null);
  const items: Array<CodexSchema.V2TurnCompletedNotification__ThreadItem> = [];
  if (Array.isArray(rawTurn.items)) {
    for (const rawItem of rawTurn.items) {
      const item = decodeLenientTurnCompletedItem(rawItem);
      if (item !== undefined) items.push(item);
    }
  }

  const completedAt = decodeOptionalFiniteInt(rawTurn.completedAt);
  const startedAt = decodeOptionalFiniteInt(rawTurn.startedAt);
  const durationMs = decodeOptionalFiniteInt(rawTurn.durationMs);
  const strictItemsView = decodeTurnCompletedItemsView(rawTurn.itemsView);

  return {
    threadId: raw.threadId,
    turn: {
      id: rawTurn.id,
      status,
      items,
      ...(error === undefined ? {} : { error }),
      ...(completedAt === undefined ? {} : { completedAt }),
      ...(startedAt === undefined ? {} : { startedAt }),
      ...(durationMs === undefined ? {} : { durationMs }),
      ...(Option.isSome(strictItemsView) ? { itemsView: strictItemsView.value } : {}),
    },
  };
};

const decodeLenientErrorNotification = (
  raw: unknown,
): CodexSchema.V2ErrorNotification | undefined => {
  if (
    !isRecord(raw) ||
    typeof raw.threadId !== "string" ||
    typeof raw.turnId !== "string" ||
    !isRecord(raw.error)
  ) {
    return undefined;
  }

  const rawError = raw.error;
  const strictError = decodeErrorNotificationTurnError(rawError);
  let error: CodexSchema.V2ErrorNotification__TurnError;

  if (Option.isSome(strictError)) {
    error = strictError.value;
  } else {
    const additionalDetails =
      typeof rawError.additionalDetails === "string" || rawError.additionalDetails === null
        ? rawError.additionalDetails
        : undefined;

    const strictInfo = decodeErrorNotificationErrorInfo(rawError.codexErrorInfo);
    const codexErrorInfo: CodexSchema.V2ErrorNotification__CodexErrorInfo | null | undefined =
      rawError.codexErrorInfo === null
        ? null
        : Option.isSome(strictInfo)
          ? strictInfo.value
          : extractErrorInfoFallbackKey(rawError.codexErrorInfo);

    const strictMisalignment = decodeErrorNotificationMisalignment(rawError.misalignment);
    const misalignment =
      rawError.misalignment === null
        ? null
        : Option.isSome(strictMisalignment)
          ? strictMisalignment.value
          : undefined;

    const message =
      typeof rawError.message === "string"
        ? rawError.message
        : typeof additionalDetails === "string" && additionalDetails.length > 0
          ? additionalDetails
          : typeof codexErrorInfo === "string" && codexErrorInfo.length > 0
            ? codexErrorInfo
            : undefined;

    if (message === undefined) {
      return undefined;
    }

    error = {
      message,
      ...(additionalDetails === undefined ? {} : { additionalDetails }),
      ...(codexErrorInfo === undefined ? {} : { codexErrorInfo }),
      ...(misalignment === undefined ? {} : { misalignment }),
    };
  }

  return {
    threadId: raw.threadId,
    turnId: raw.turnId,
    willRetry: typeof raw.willRetry === "boolean" ? raw.willRetry : false,
    error,
  };
};

const decodeLenientLifecycleNotification = (method: string, raw: unknown): unknown => {
  switch (method) {
    case "turn/completed":
      return decodeLenientTurnCompletedNotification(raw);
    case "error":
      return decodeLenientErrorNotification(raw);
    default:
      return undefined;
  }
};

export const make = Effect.fn("effect-codex-app-server/CodexAppServerClient.make")(function* (
  stdio: Stdio.Stdio,
  options: CodexAppServerClientOptions = {},
  terminationError?: Effect.Effect<CodexError.CodexAppServerError>,
): Effect.fn.Return<CodexAppServerClient["Service"], never, Scope.Scope> {
  const requestHandlers = new Map<string, ServerRequestHandler>();
  const termination = yield* Deferred.make<never, CodexError.CodexAppServerError>();
  const notificationHandlers = new Map<string, Array<ServerNotificationHandler>>();
  let unknownRequestHandler:
    | ((method: string, params: unknown) => Effect.Effect<unknown, CodexError.CodexAppServerError>)
    | undefined;
  let unknownNotificationHandler:
    | ((method: string, params: unknown) => Effect.Effect<void, CodexError.CodexAppServerError>)
    | undefined;

  const getServerRequestParamSchema = <M extends CodexRpc.ServerRequestMethod>(
    method: M,
  ):
    | Schema.Codec<CodexRpc.ServerRequestParamsByMethod[M], CodexRpc.ServerRequestParamsByMethod[M]>
    | undefined => CodexRpc.SERVER_REQUEST_PARAMS[method] as never;

  const getServerRequestResponseSchema = <M extends CodexRpc.ServerRequestMethod>(
    method: M,
  ):
    | Schema.Codec<
        CodexRpc.ServerRequestResponsesByMethod[M],
        CodexRpc.ServerRequestResponsesByMethod[M]
      >
    | undefined => CodexRpc.SERVER_REQUEST_RESPONSES[method] as never;

  const getClientRequestParamSchema = <M extends CodexRpc.ClientRequestMethod>(
    method: M,
  ):
    | Schema.Codec<CodexRpc.ClientRequestParamsByMethod[M], CodexRpc.ClientRequestParamsByMethod[M]>
    | undefined =>
    method === "turn/start"
      ? (V2TurnStartParams as never)
      : (CodexRpc.CLIENT_REQUEST_PARAMS[method] as never);

  const getClientRequestResponseSchema = <M extends CodexRpc.ClientRequestMethod>(
    method: M,
  ):
    | Schema.Codec<
        CodexRpc.ClientRequestResponsesByMethod[M],
        CodexRpc.ClientRequestResponsesByMethod[M]
      >
    | undefined => CodexRpc.CLIENT_REQUEST_RESPONSES[method] as never;

  const getClientNotificationParamSchema = <M extends CodexRpc.ClientNotificationMethod>(
    method: M,
  ):
    | Schema.Codec<
        CodexRpc.ClientNotificationParamsByMethod[M],
        CodexRpc.ClientNotificationParamsByMethod[M]
      >
    | undefined => CodexRpc.CLIENT_NOTIFICATION_PARAMS[method] as never;

  // Notifications rejected by the schema have no reply to fail; only lifecycle
  // notifications (`turn/completed`, `error`) fall back to lenient extraction.
  // Each distinct decode failure is warned about once per client.
  const warnedDecodeFailures = new Set<string>();
  const warnUndecodableNotification = (
    error: CodexError.CodexAppServerProtocolParseError,
    recovered = false,
  ) => {
    const key = `${error.method}\n${error.issueKinds?.join(",")}\n${recovered}`;
    if (warnedDecodeFailures.has(key)) {
      return Effect.void;
    }
    warnedDecodeFailures.add(key);
    return Effect.logWarning(
      recovered
        ? "Decoded a Codex App Server lifecycle notification using lenient fallback after strict schema decode failed"
        : "Dropped a Codex App Server notification that failed to decode",
    ).pipe(
      Effect.annotateLogs({
        operation: error.operation,
        ...(error.method === undefined ? {} : { method: error.method }),
        ...(error.issueCount === undefined ? {} : { issueCount: error.issueCount }),
        ...(error.issueKinds === undefined ? {} : { issueKinds: error.issueKinds }),
        ...(error.maximumPathDepth === undefined
          ? {}
          : { maximumPathDepth: error.maximumPathDepth }),
        ...(recovered ? { fallback: true } : {}),
      }),
    );
  };

  const dispatchNotification = (
    notification: CodexProtocol.CodexAppServerIncomingNotification,
  ): Effect.Effect<void, never> => {
    const schema =
      notification.method in CodexRpc.SERVER_NOTIFICATION_PARAMS
        ? CodexRpc.SERVER_NOTIFICATION_PARAMS[
            notification.method as CodexRpc.ServerNotificationMethod
          ]
        : undefined;
    const handlers = notificationHandlers.get(notification.method) ?? [];

    if (schema) {
      return decodeNotificationPayload(notification.method, schema, notification.params).pipe(
        Effect.catch((error) => {
          const fallback = decodeLenientLifecycleNotification(
            notification.method,
            notification.params,
          );
          if (fallback !== undefined) {
            return warnUndecodableNotification(error, true).pipe(Effect.as(fallback));
          }
          return warnUndecodableNotification(error, false).pipe(Effect.andThen(Effect.fail(error)));
        }),
        Effect.flatMap((decoded) =>
          Effect.forEach(handlers, (handler) => handler(decoded), { discard: true }),
        ),
        Effect.ignore,
      );
    }

    return unknownNotificationHandler
      ? unknownNotificationHandler(notification.method, notification.params).pipe(Effect.ignore)
      : Effect.void;
  };

  const dispatchRequest = (
    request: CodexProtocol.CodexAppServerIncomingRequest,
  ): Effect.Effect<unknown, CodexError.CodexAppServerError> => {
    if (request.method in CodexRpc.SERVER_REQUEST_PARAMS) {
      const method = request.method as CodexRpc.ServerRequestMethod;
      const payloadSchema = getServerRequestParamSchema(method);
      const responseSchema = getServerRequestResponseSchema(method);
      const handler = requestHandlers.get(method);

      return decodeOptionalPayload(method, payloadSchema, request.params).pipe(
        Effect.flatMap((decoded) => runHandler(handler, decoded, method)),
        Effect.flatMap((result) => encodeOptionalPayload(method, responseSchema, result)),
      );
    }

    return unknownRequestHandler
      ? unknownRequestHandler(request.method, request.params)
      : Effect.fail(CodexError.CodexAppServerRequestError.methodNotFound(request.method));
  };

  const transport = yield* CodexProtocol.makeCodexAppServerPatchedProtocol({
    stdio,
    ...(terminationError ? { terminationError } : {}),
    ...(options.logIncoming !== undefined ? { logIncoming: options.logIncoming } : {}),
    ...(options.logOutgoing !== undefined ? { logOutgoing: options.logOutgoing } : {}),
    ...(options.logger ? { logger: options.logger } : {}),
    onNotification: dispatchNotification,
    onRequest: dispatchRequest,
    onTermination: (error) => Deferred.fail(termination, error).pipe(Effect.asVoid),
  });

  const request = <M extends CodexRpc.ClientRequestMethod>(
    method: M,
    payload: CodexRpc.ClientRequestParamsByMethod[M],
  ): Effect.Effect<CodexRpc.ClientRequestResponsesByMethod[M], CodexError.CodexAppServerError> =>
    encodeOptionalPayload(method, getClientRequestParamSchema(method), payload).pipe(
      Effect.flatMap((encoded) => transport.request(method, encoded)),
      Effect.flatMap(
        (
          raw,
        ): Effect.Effect<
          CodexRpc.ClientRequestResponsesByMethod[M],
          CodexError.CodexAppServerError
        > => decodeOptionalPayload(method, getClientRequestResponseSchema(method), raw),
      ),
    );

  const notify = <M extends CodexRpc.ClientNotificationMethod>(
    method: M,
    payload: CodexRpc.ClientNotificationParamsByMethod[M],
  ) =>
    encodeOptionalPayload(method, getClientNotificationParamSchema(method), payload).pipe(
      Effect.flatMap((encoded) => transport.notify(method, encoded)),
    );

  return CodexAppServerClient.of({
    awaitTermination: Deferred.await(termination),
    raw: {
      notifications: transport.incomingNotifications,
      requests: transport.incomingRequests,
      request: transport.request,
      notify: transport.notify,
      respond: transport.respond,
      respondError: transport.respondError,
    },
    request,
    notify,
    handleServerRequest: Effect.fn("CodexAppServerClient.handleServerRequest")(
      function (method, handler) {
        return Effect.sync(() => {
          requestHandlers.set(method, handler as ServerRequestHandler);
        });
      },
    ),
    handleServerNotification: Effect.fn("CodexAppServerClient.handleServerNotification")(
      function (method, handler) {
        return Effect.sync(() => {
          const current = notificationHandlers.get(method) ?? [];
          current.push(handler as ServerNotificationHandler);
          notificationHandlers.set(method, current);
        });
      },
    ),
    handleUnknownServerRequest: Effect.fn("CodexAppServerClient.handleUnknownServerRequest")(
      function (handler) {
        return Effect.sync(() => {
          unknownRequestHandler = handler;
        });
      },
    ),
    handleUnknownServerNotification: Effect.fn(
      "CodexAppServerClient.handleUnknownServerNotification",
    )(function (handler) {
      return Effect.sync(() => {
        unknownNotificationHandler = handler;
      });
    }),
  });
});

export const layerChildProcess = (
  handle: ChildProcessSpawner.ChildProcessHandle,
  options: CodexAppServerClientOptions = {},
): Layer.Layer<CodexAppServerClient> =>
  Layer.effect(CodexAppServerClient, makeChildProcessClient(handle, options));

const makeChildProcessClient = Effect.fn(
  "effect-codex-app-server/CodexAppServerClient.makeChildProcessClient",
)(function* (handle: ChildProcessSpawner.ChildProcessHandle, options: CodexAppServerClientOptions) {
  const stderrTail = yield* makeStderrTail(handle.stderr);
  return yield* make(
    makeChildStdio(handle, stderrTail.awaitDrained),
    options,
    makeTerminationError(handle, stderrTail.read),
  );
});
