/**
 * Transactional local chat delete. Does not reuse Ask Cursor clear helpers.
 */

import { getAccountDb } from "../account/accountDb";
import { t } from "../i18n";
import { classifyOutboxPayload, normalizePubkeyHex } from "./chatModeration";
import {
  ChatDeleteRefusedError,
  deleteChatContentOnDb,
  hasConversationPayInFlightOnDb,
  type DeleteMode,
  type SqlAdapter,
} from "./chatModerationSql";
import { notifyChatStore } from "./chatStore";

const MAINNET = "mainnet" as const;

function adapter(): SqlAdapter {
  const database = getAccountDb(MAINNET);
  return {
    exec: (sql) => {
      database.execSync(sql);
    },
    run: (sql, params = []) => {
      database.runSync(sql, params as never);
    },
    get: (sql, params = []) =>
      database.getFirstSync(sql, params as never) as never,
    all: (sql, params = []) =>
      database.getAllSync(sql, params as never) as never,
  };
}

export function hasConversationPayInFlight(contactId: string): boolean {
  return hasConversationPayInFlightOnDb(adapter(), contactId);
}

export function deleteChatContentLocal(opts: {
  contactId: string;
  mode: DeleteMode;
  messageId?: string;
}): { deletedIds: string[]; keptPayment: boolean; threadDeleted: boolean } {
  if (hasConversationPayInFlight(opts.contactId)) {
    throw new ChatDeleteRefusedError(t("chat.deletePayInFlight"));
  }
  try {
    const result = deleteChatContentOnDb(adapter(), opts);
    notifyChatStore();
    return result;
  } catch (e) {
    if (e instanceof ChatDeleteRefusedError) {
      throw new ChatDeleteRefusedError(t("chat.deletePayInFlight"));
    }
    throw e;
  }
}

export function dropBlockedTextFileOutbox(peerPubkey: string): void {
  const peer = normalizePubkeyHex(peerPubkey);
  if (!peer) return;
  try {
    const database = getAccountDb(MAINNET);
    const rows = database.getAllSync<{ id: string; payload_json: string }>(
      `SELECT id, payload_json FROM chat_outbox WHERE lower(recipient_pubkey) = ?`,
      [peer],
    );
    for (const item of rows) {
      if (classifyOutboxPayload(item.payload_json) !== "text_or_file") continue;
      database.runSync(`DELETE FROM chat_outbox WHERE id = ?`, [item.id]);
    }
    notifyChatStore();
  } catch (e) {
    console.warn("[basic] drop blocked text outbox failed", e);
  }
}

export { ChatDeleteRefusedError };
