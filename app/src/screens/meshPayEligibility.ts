/** Live Basic-pay gate for a mesh peer. Lookup errors never open Pay. */

import { fetchVerifiedKind0BasicMarker, hasFreshKind0NegativeCache } from "../chat/chatBasicPeer";
import { findContactIdByPeerPubkey } from "../chat/contactPeer";
import { resolveChatRelaySet } from "../chat/chatRelays";
import { getChatThread } from "../chat/chatStore";
import { listContacts } from "../contacts/contactStore";
import { meshBasicProofSkipKind0Fetch, meshPayEligible } from "../mesh/meshPayGate";
import { meshDmSessionUp } from "../mesh/meshDmRuntime";
import { readMeshBasicPeer, writeMeshBasicPeer } from "../mesh/meshDmStore";

export async function evaluateMeshBasicProof(
  peerIdHex: string,
  npubHex: string | null,
): Promise<{ basicProof: boolean; lookupThrew: boolean }> {
  const live = npubHex?.trim().toLowerCase() ?? "";
  let contactPinBasic = false;
  let lookupThrew = false;
  if (/^[0-9a-f]{64}$/.test(live)) {
    try {
      const contacts = listContacts();
      const contactId = findContactIdByPeerPubkey(live, contacts);
      if (contactId && getChatThread(contactId)?.peerFormat === "basic_json") {
        contactPinBasic = true;
      }
    } catch {
      lookupThrew = true;
      contactPinBasic = false;
    }
  }
  if (!lookupThrew && contactPinBasic && /^[0-9a-f]{64}$/.test(live)) {
    try {
      await writeMeshBasicPeer(peerIdHex, live, "contact_pin");
    } catch {
      /* proof row is advisory */
    }
    return { basicProof: true, lookupThrew: false };
  }
  let storedProofMatchesLiveNpub = false;
  if (/^[0-9a-f]{64}$/.test(live)) {
    try {
      const row = await readMeshBasicPeer(peerIdHex, live);
      storedProofMatchesLiveNpub = !!row && row.npub_hex === live;
    } catch {
      storedProofMatchesLiveNpub = false;
    }
  }
  if (storedProofMatchesLiveNpub) {
    return { basicProof: true, lookupThrew };
  }
  const kind0NegativeCacheFresh = /^[0-9a-f]{64}$/.test(live) && hasFreshKind0NegativeCache(live);
  let kind0Basic = false;
  if (
    /^[0-9a-f]{64}$/.test(live) &&
    !meshBasicProofSkipKind0Fetch({
      contactPinBasic,
      storedProofMatchesLiveNpub,
      kind0NegativeCacheFresh,
    })
  ) {
    try {
      const relays = await resolveChatRelaySet();
      kind0Basic = await fetchVerifiedKind0BasicMarker(live, relays);
    } catch {
      kind0Basic = false;
    }
  }
  const contactProof = lookupThrew ? false : contactPinBasic;
  const basicProof = contactProof || kind0Basic || storedProofMatchesLiveNpub;
  if (basicProof && kind0Basic && /^[0-9a-f]{64}$/.test(live)) {
    try {
      await writeMeshBasicPeer(peerIdHex, live, "kind0");
    } catch {
      /* proof row is advisory */
    }
  }
  return { basicProof, lookupThrew };
}

export async function evaluateMeshPayGate(
  peerIdHex: string,
  npubHex: string | null,
): Promise<{ eligible: boolean; lookupThrew: boolean }> {
  const sessionUp = meshDmSessionUp(peerIdHex);
  const live = npubHex?.trim().toLowerCase() ?? "";
  const proof = await evaluateMeshBasicProof(peerIdHex, npubHex);
  const eligible = meshPayEligible({
    sessionUp,
    npubHex: live || null,
    contactPinBasic: proof.basicProof,
    kind0Basic: false,
    storedProofMatchesLiveNpub: false,
    contactLookupThrew: proof.lookupThrew && !proof.basicProof,
  });
  return { eligible, lookupThrew: proof.lookupThrew };
}
