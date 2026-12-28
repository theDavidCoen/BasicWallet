/** Node-safe Basic mesh pay gate. Proof comes from the caller. Inbound JSON is not proof. */

export type MeshPayGateInput = {
  sessionUp: boolean;
  npubHex: string | null;
  contactPinBasic: boolean;
  kind0Basic: boolean;
  storedProofMatchesLiveNpub: boolean;
  contactLookupThrew: boolean;
};

export function meshPayEligible(input: MeshPayGateInput): boolean {
  if (!input.sessionUp) return false;
  const npub = input.npubHex?.trim().toLowerCase() ?? "";
  if (!/^[0-9a-f]{64}$/.test(npub)) return false;
  const contactProof = input.contactLookupThrew ? false : input.contactPinBasic;
  return contactProof || input.kind0Basic || input.storedProofMatchesLiveNpub;
}

export function meshBasicPeerSourceAllowed(source: string): boolean {
  return source === "kind0" || source === "contact_pin";
}

export function meshPeerDisplayBadge(input: {
  basicProof: boolean;
  sonarVerified: boolean;
}): "basic" | "sonar" | "bitchat" {
  if (input.basicProof) return "basic";
  if (input.sonarVerified) return "sonar";
  return "bitchat";
}

export function meshBasicProofSkipKind0Fetch(input: {
  contactPinBasic: boolean;
  storedProofMatchesLiveNpub: boolean;
  kind0NegativeCacheFresh: boolean;
}): boolean {
  return input.contactPinBasic || input.storedProofMatchesLiveNpub || input.kind0NegativeCacheFresh;
}
