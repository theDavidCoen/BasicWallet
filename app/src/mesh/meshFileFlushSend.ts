/** Flush send for a persisted mesh file. Node-safe. */

export async function sendMeshFlushPrivateFile(
  sendPrivateFile: (
    peerIdHex: string,
    messageId: string,
    path: string,
    fileName: string,
    mime: string,
    plaintextConsent: boolean,
    basicPeer: boolean,
  ) => Promise<{ transferId: string }>,
  input: {
    peerIdHex: string;
    messageId: string;
    path: string;
    fileName: string;
    mime: string;
    plaintextConsent: boolean;
  },
): Promise<{ transferId: string }> {
  return sendPrivateFile(
    input.peerIdHex,
    input.messageId,
    input.path,
    input.fileName,
    input.mime,
    input.plaintextConsent,
    false,
  );
}
