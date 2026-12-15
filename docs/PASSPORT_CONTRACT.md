# Passport contract (draft, v1)

Status: **draft**. This is the first part of the spec, implemented in `src/utils/passportContract.ts`.

A Passport contract is one signed Fabric chain per seed, kept on the device that holds the seed. It is Passport's local **Statechain**, and the **Messages** view (Settings page → Fabric → Contracts; not in the popup) shows it as an audit trail. The same section lists the other contracts Passport has a part in: federations it was invited to and application contracts its held messages name (`src/utils/contractIndex.ts`). It records:

- which accounts the seed has opened;
- what each account is called;
- which messages Passport created;
- which messages the user adopted, and which they removed.

It uses only existing Fabric types:

- `CONTRACT_PUBLISH` for the genesis and `CONTRACT_MESSAGE` for entries. Both have typed-field bodies (`Message.fromLegacyBody`).
- Core `Chain.sidechain` for the state: RFC6902 patches, a clock, and `stateDigest`.
- Core `P2P_PEER_ALIAS` for nicknames.

## Keys

| Role | Path | Signs |
|---|---|---|
| Master | `m` | nothing |
| Default identity (account 0, mainnet) | `m/7777'/7777'/0'/0/0` | the genesis and every entry |
| Account identity (`n`, network) | `m/7777'/F'/n'/0/0` | that account's `P2P_PEER_ALIAS` frames and Create Message frames |

Nothing signs with the master itself, as elsewhere in the Fabric suite. The genesis commits to the master public key. Because every path is hardened, only someone who holds the master can check that the default identity derives from it. Passport runs that check each time it unlocks.

## Genesis

The genesis is a `CONTRACT_PUBLISH` frame whose body is the definition:

```json
{
  "type": "PassportContract",
  "v": 1,
  "name": "Passport",
  "master": { "pubkey": "<33-byte hex>", "fingerprint": "<8 hex>" },
  "identity": {
    "pubkey": "<33-byte hex>", "id": "id1…", "path": "m/7777'/7777'/0'/0/0",
    "account": 0, "network": "mainnet", "cosigner": "<33-byte hex>"
  },
  "members": { "signers": ["<x-only identity>"], "threshold": 1 },
  "primitives": { "messageTypes": ["REGISTER_ACCOUNT", "SET_ALIAS", "CREATE_MESSAGE", "ADOPT_MESSAGE", "REMOVE_MESSAGE", "LINK_PEER", "UNLINK_PEER"] },
  "created": "<ISO time>",
  "nonce": "<32 hex>"
}
```

- **Contract id:** `new Actor(definition).id`. This is the same rule core uses for document contracts (`documentContractId`).
- **Signer:** the default identity.
- **Initial state:** `content.passport`, `content.accounts["mainnet:0"]`, and empty `messages` and `created` maps.

## Entries

Every entry is a `CONTRACT_MESSAGE` with these properties:

- It is signed by the default identity.
- Its header `parent` is the previous frame id (SHA-256 of the frame bytes).
- Its body is:

```json
{ "contract": "<id>", "type": "<entry type>", "v": 1, "at": "<ISO time>",
  "clock": <state clock after>, "basis": "<digest before>", "digest": "<digest after>", …fields }
```

| Type | Fields | Patch |
|---|---|---|
| `REGISTER_ACCOUNT` | `account: { account, network, identity, cosigner }` | add `/accounts/<network>:<n>` (refused when present) |
| `SET_ALIAS` | `alias: { account, network, name, frame }` | add `/accounts/<network>:<n>/alias` |
| `CREATE_MESSAGE` | `message: { id, uri, type, by }` | add `/created/<id>` |
| `ADOPT_MESSAGE` | `message: { id, uri, kind, label, title, type, author, hash, created, adoptedAt }` | add `/messages/<id>` (only verified, unexpired messages) |
| `REMOVE_MESSAGE` | `message: { id }` | remove `/messages/<id>` |
| `LINK_PEER` | `peer: { id, key, kind, origin, account, network, identity, pubkey }` | add `/peers/<id>` with its first link, or add `/peers/<id>/links/<link id>` (refused when present); `/peers` is added on first use |
| `UNLINK_PEER` | `peer: { id }` | remove `/peers/<id>` |

`patchesFor(content, body)` is the one transition function. Appending and verifying both use it.

## Nicknames and gossip

`SET_ALIAS.frame` is a complete core `P2P_PEER_ALIAS` frame:

- Its body is the raw UTF-8 nickname, not JSON.
- It is trimmed, 1 to 64 characters long, and cannot start with `{` or `[`.
- It is signed by that account's own identity key.

The frame names no master and no contract, so it is safe to share. A core `Peer` that receives it binds the nickname to the signer and relays it. The Messages view offers **Copy nickname for peers**, and Import Message shows such a frame as a *Nickname*.

Passport's mesh peer (`src/fabric/passportMeshPeer.ts`) sends this same frame to each WebRTC peer whose data channel opens, but only when the user turns on **Share my nickname with connected peers** (Settings → Fabric). The peer holds only a summary of the contract (id, clock, digest, default identity, and the alias frame), never the contract itself, and drops it when Passport locks. A `P2P_PEER_ALIAS` frame from a peer is recorded only when it verifies and its body is a valid nickname, bound to the frame's signer.

## Peers

A peer is anything an identity of this Passport was shown to, with **one public key per peer**:

- a site Passport signed in to (`kind: site`);
- a peer it signed in to by session (`peer`);
- a Fabric node it registered with through Connect & register (`relay`).

The peer id is the peer's x-only public key. A site's key is the one that signed its sign-in challenge. A site that never signed one (the legacy web) has no key, and its id is `web:<origin>`. Path segments use RFC 6901 escaping, because such ids hold `/`.

Each link records which of our identities the peer saw:
- `account` and `network`;
- `identity`: `main`, `pairwise` (one made for that peer), or `linked` (a linked signer answered);
- `pubkey`.

The link id is the first 16 bytes of SHA-256 over `kind`, `origin`, the account, `identity`, and `pubkey`. So a repeated sign-in adds nothing, while a new account, identity, or page adds one link.

`UNLINK_PEER` is what **Forget** on the Peers page records. Forgetting also:
- deletes Passport's sign-in records for that peer, so its next sign-in is treated as new;
- ends its open sessions.

The earlier `LINK_PEER` entries stay in the audit trail. The peer keeps what it saw.

The Peers page (`src/utils/peerBook.ts`) also shows peers the contract does not record, because no identity was shown to them: trusted Hubs, the Fabric Relay, and linked signers. It merges them with the contract's peers by key, or by origin when there is no key.

## Accounts

Passport reconciles the contract with the vault whenever both are open:

- Every vault account (network and account number) missing from the contract gets a `REGISTER_ACCOUNT` entry.
- Every account whose name differs from its recorded alias gets a `SET_ALIAS` entry.
- A default name (`Account n`) is not a nickname.

Opening or renaming an account therefore adds its entry without any extra step.

## Verification

`verifyPassportContract(chain, master?)` replays the chain from the genesis. It checks:

- the genesis signature, type, contract id, and master;
- for each entry: its signature by the default identity, its parent link, its contract, and that its `basis` and `digest` match the replayed state;
- for each `SET_ALIAS`: the alias frame;
- the final state against the stored state.

A chain that fails is shown in the Messages view but is never extended.

## Storage and privacy

- **Where:** the contract lives in the extension-origin IndexedDB under `passport.contract.<master pubkey>`. Pages and content scripts cannot read it.
- **Another seed:** a Passport restored from another seed starts its own contract.
- **Do not share it:** the genesis links every account to one master key. Share only alias frames and created messages.
- **Limits:** up to 500 adopted messages and 5000 entries. An audit trail drops nothing, so Passport refuses new entries once either limit is reached.

## Open questions

- Export the contract as a `FabricMessageCollection` and back it up alongside the vault.
- Settle the entry type names before core adopts them. They are UPPER_SNAKE here to match the wire style, and none is a core opcode yet.
