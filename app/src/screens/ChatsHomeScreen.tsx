/** Chats tab host: PayHub owns the unified Nostr + Mesh list. */

import { PayHubScreen } from "./PayHubScreen";

export function ChatsHomeScreen({ chatTabActive }: { chatTabActive: boolean }) {
  return <PayHubScreen chatTabActive={chatTabActive} />;
}
