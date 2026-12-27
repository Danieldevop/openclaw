import { readSessionMessageIdentity } from "@openclaw/gateway-client/browser";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import type { ChatPendingInputsPage } from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import type { ChatQueueDisplayItem, ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { findChatSubmissionMessage } from "../../lib/chat/history-message-identity.ts";
import { isRealUserInput } from "../../lib/chat/message-normalizer.ts";
import { isSteeringPendingInput } from "./chat-pending-input-display.ts";
import {
  buildSentQueueItem,
  buildPendingInputQueueItems,
} from "./chat-pending-input-presentation.ts";
import { shouldRenderQueuedSendInThread } from "./chat-progress.ts";
import { isPendingSendMessage } from "./chat-thread-item-identity.ts";
import { readPendingSendStatus } from "./chat-thread-items.ts";
import { readChatUserIdentities, selectChatInputDisplay } from "./history-merge.ts";
import { steerTargetRunId } from "./stream-causal-boundary.ts";

type PendingInput = ChatPendingInputsPage["items"][number];

type ChatInputProjectionSource = {
  messages: readonly unknown[];
  queue: readonly ChatQueueItem[];
  pendingInputs?: readonly PendingInput[];
  savedInputs?: readonly PendingInput[];
  runId?: string | null;
  activeRunIds?: readonly string[];
  runActive?: boolean;
  runFinishing?: boolean;
  initialTurnId?: string;
  cancelling?: ReadonlySet<string>;
};

const filteredLists = new WeakMap<readonly unknown[], unknown[]>();

function stableFilter<T>(source: readonly T[], keep: (item: T) => boolean): T[] {
  const next = source.filter(keep);
  if (next.length === source.length) {
    return source as T[];
  }
  const previous = filteredLists.get(source) as T[] | undefined;
  if (previous?.length === next.length && previous.every((item, index) => item === next[index])) {
    return previous;
  }
  filteredLists.set(source, next);
  return next;
}

function opensOwnTurn(message: unknown): boolean {
  return asNullableRecord(asNullableRecord(message)?.["__openclaw"])?.opensTurn === true;
}

type UnsavedTail = {
  runIds: readonly string[];
  openers: ReadonlySet<string>;
  answered: ReadonlySet<string>;
};
const unsavedTails = new WeakMap<readonly unknown[], UnsavedTail>();

function readUnsavedTail(messages: readonly unknown[]): UnsavedTail {
  let tail = unsavedTails.get(messages);
  if (!tail) {
    const runIds: string[] = [];
    const openers = new Set<string>();
    const answered = new Set<string>();
    let replied = false;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      const identity = readSessionMessageIdentity(message);
      if (!identity || identity.isImported) {
        continue;
      }
      if (identity.role !== "user") {
        replied = true;
        if (identity.runId) {
          answered.add(identity.runId);
        }
        continue;
      }
      if (identity.id !== null || identity.sequence !== null) {
        if (replied) {
          break;
        }
        continue;
      }
      if (
        identity.sendId &&
        !replied &&
        !readPendingSendStatus(message)?.awaitingInjection &&
        !steerTargetRunId(message)
      ) {
        runIds.unshift(identity.sendId);
        if (isPendingSendMessage(message) || opensOwnTurn(message)) {
          openers.add(identity.sendId);
        }
      }
    }
    tail = { runIds, openers, answered };
    unsavedTails.set(messages, tail);
  }
  return tail;
}

export function projectChatInputs(source: ChatInputProjectionSource) {
  const { activeRunIds = [] } = source;
  const currentRunId = source.runId ?? (activeRunIds.length === 1 ? activeRunIds[0] : undefined);
  const { runIds: unsaved, openers, answered } = readUnsavedTail(source.messages);
  const steersRun =
    !source.runFinishing && Boolean(source.runActive || currentRunId || activeRunIds.length);
  const joinsActiveRun = (item: ChatQueueItem) =>
    Boolean(
      item.waitingForInjection ||
      item.displayTargetRunId ||
      (item.queueMode === "steer" &&
        item.displayTargetRunId === undefined &&
        !item.sendAttempts &&
        (steersRun || item.sendState === "failed")),
    );
  const opensTurn = (item: ChatQueueItem) =>
    !joinsActiveRun(item) &&
    (item.queueMode === "steer" ||
      item.queueMode === "interrupt" ||
      (!item.queueMode &&
        (item.displayTargetRunId === null ||
          (item.displayTargetRunId === undefined && Boolean(item.sendAttempts)))));
  const openingRunIds = new Set(openers);
  for (const item of source.queue) {
    if (item.sendRunId && opensTurn(item)) {
      openingRunIds.add(item.sendRunId);
    }
  }
  const waitsForAnotherRun = (runId: string | null | undefined) =>
    currentRunId
      ? runId !== currentRunId
      : activeRunIds.length > 1 || Boolean(unsaved.length && unsaved[0] !== runId);
  const { userIds } = readChatUserIdentities(source.messages);
  const isSaved = ({ id, runId }: PendingInput) => {
    if (userIds.has(id)) {
      return true;
    }
    const saved = runId && findChatSubmissionMessage(source.messages, runId, true);
    return Boolean(saved && (saved.id !== null || saved.sequence !== null));
  };
  const accepted = source.pendingInputs ?? [];
  const waitingIds = new Set<string>();
  const waitingRunIds = new Set<string>();
  let followUpWaits = false;
  for (const input of accepted.toSorted((left, right) => left.acceptedAt - right.acceptedAt)) {
    if (input.state !== "queued" || !isRealUserInput(input.message) || isSaved(input)) {
      continue;
    }
    if (
      input.steerNow ||
      input.queued ||
      (!(input.runId && openingRunIds.has(input.runId)) &&
        (followUpWaits || waitsForAnotherRun(input.runId)))
    ) {
      waitingIds.add(input.id);
      if (input.runId) {
        waitingRunIds.add(input.runId);
      }
      followUpWaits ||= !isSteeringPendingInput(input);
    }
  }
  const isCurrentRun = (runId: string | null | undefined) =>
    Boolean(runId && runId === currentRunId && !waitingRunIds.has(runId));
  const messageWaits = (message: unknown) => {
    const pending = isPendingSendMessage(message);
    if (!pending && !unsaved.length) {
      return false;
    }
    const runId = readSessionMessageIdentity(message)?.sendId;
    if (pending) {
      const status = readPendingSendStatus(message);
      return (
        status?.state === "sending" &&
        Boolean(status.awaitingInjection || (runId && waitingRunIds.has(runId))) &&
        !isCurrentRun(runId) &&
        !(runId && answered.has(runId))
      );
    }
    return Boolean(
      runId &&
      unsaved.includes(runId) &&
      !isCurrentRun(runId) &&
      (openers.has(runId) ? waitingRunIds.has(runId) : followUpWaits || waitsForAnotherRun(runId)),
    );
  };
  const queueWaits = (item: ChatQueueItem) => {
    if (item.id === source.initialTurnId) {
      return false;
    }
    if (!shouldRenderQueuedSendInThread(item)) {
      return item.sendState !== "submitting" && item.sendState !== "sending";
    }
    const runId = item.sendRunId ?? item.pendingRunId;
    return (
      !isCurrentRun(runId) &&
      !opensTurn(item) &&
      (joinsActiveRun(item) ||
        (item.sendState !== "failed" &&
          item.sendState !== "held" &&
          (followUpWaits || waitsForAnotherRun(runId))))
    );
  };

  const display = selectChatInputDisplay(
    source.messages,
    source.queue,
    [...accepted],
    messageWaits,
  );
  const waitingInputs = accepted.filter((input) => waitingIds.has(input.id));
  const waitingMessages = source.messages.filter(messageWaits);
  const localRowsByRun = new Map(
    waitingMessages.flatMap((message) => {
      const row = buildSentQueueItem(message);
      return row?.pendingRunId ? [[row.pendingRunId, row] as const] : [];
    }),
  );
  const sentOrder = new Map([...localRowsByRun.keys()].map((runId, index) => [runId, index]));
  const serverRows = buildPendingInputQueueItems(
    [
      ...waitingInputs,
      ...accepted.filter((input) => input.state === "cancelled" && input.endCause === "revoked"),
    ],
    source.cancelling,
  );
  for (const row of serverRows) {
    const local = row.pendingRunId ? localRowsByRun.get(row.pendingRunId) : undefined;
    if (local) {
      row.attachments = local.attachments;
      if (row.settling && local.steering) {
        row.steering = true;
      }
      localRowsByRun.delete(row.pendingRunId!);
    }
  }
  const localRows: ChatQueueDisplayItem[] = [];
  for (const item of display.queue) {
    if (queueWaits(item)) {
      localRows.push(
        joinsActiveRun(item) && item.sendAttempts ? { ...item, steering: true } : item,
      );
    }
  }
  const localRunIds = new Set(source.queue.map((item) => item.sendRunId ?? item.pendingRunId));
  const savedRows = buildPendingInputQueueItems(
    (source.savedInputs ?? []).filter(
      (input) =>
        input.state === "queued" &&
        (input.queued || input.steerNow) &&
        !localRunIds.has(input.runId) &&
        !(input.runId && findChatSubmissionMessage(source.messages, input.runId, true)),
    ),
  ).toSorted((left, right) => Number(right.steering ?? false) - Number(left.steering ?? false));
  for (const row of savedRows) {
    row.settling = true;
    row.unconfirmed = true;
    row.steerable = undefined;
    row.steering = undefined;
    row.sendNow = undefined;
    row.waitingFor = undefined;
    row.sendError = undefined;
  }
  const rows = [...serverRows, ...savedRows];
  for (const [runId, row] of localRowsByRun) {
    const sent = sentOrder.get(runId)!;
    const later = rows.findIndex(
      ({ pendingRunId }) => pendingRunId && (sentOrder.get(pendingRunId) ?? -1) > sent,
    );
    rows.splice(later < 0 ? rows.length : later, 0, row);
  }
  rows.push(...localRows);

  return {
    messages: stableFilter(source.messages, (message) => !messageWaits(message)),
    queue: stableFilter(source.queue, (item) => !queueWaits(item)),
    pendingInputs: source.pendingInputs?.filter((input) => !waitingIds.has(input.id)),
    waiting: [...rows.filter((row) => row.steering), ...rows.filter((row) => !row.steering)],
  };
}
