//! Independent Rust signer for the account authorisation seam, both arms.
//!
//! Demonstrates the AUTH-4 boundary and conformance test 7 against the two
//! co-resident arms of account.compact: a signer that reproduces each arm's
//! challenge construction with its own hash and curve stack — the ledger's
//! Rust crates for the encoding; midnight-curves for JubJub, the k256 crate
//! for secp256k1 — and no TypeScript, WASM, npm, node, indexer, prover, or
//! contract runtime.
//!
//! Schema 8 owner calls use the selected enrolment's signing position as
//! auth_nonce. In the hashes below, domain commits to the network, account,
//! epoch and operation-specific revisions. Bind the device ID to the inner
//! hash before JubJub grinding or k256 hashing. See
//! `device_approval_domain` and `bind_device_challenge`.
//!
//! Arm jubjub (MIP-0013 §5). Challenge preimage (§5.1), for a gated
//! circuit:
//!
//!   persistentHash([DST_CIRCUIT, domain, sig_r, pk, ...args, auth_nonce, grind_nonce])
//!
//! with DST_CIRCUIT = persistentHash of the tag
//! "midnight:account:auth:v1:<circuit>" zero-padded to 64 bytes (the hashed
//! arm of the #249 derivation). The signer grinds grind_nonce until the
//! hash, read little-endian, is strictly below the JubJub subgroup order
//! (§5.2), then emits (R, s, grind_nonce) with s = r + c·sk.
//!
//! Arm k256. Challenge preimage, for a gated circuit:
//!
//!   persistentHash([DST_CIRCUIT, domain, pk_x, pk_y, ...args, auth_nonce])
//!
//! with DST_CIRCUIT over the arm-marked tag
//! "midnight:account:auth:k1:v1:<circuit>". There is no signature term (an
//! ECDSA message must not depend on its own signature) and no grinding
//! nonce (secp256k1EcdsaVerify reduces the 32-byte challenge mod the curve
//! order natively). The signature is ECDSA over SHA-256(challenge)
//! (envelope 0), never the challenge itself, passed to k256 as a prehash;
//! k256 emits the low-S normalised form by default and the contract accepts
//! both S forms (see the malleability note in account.compact).
//! `envelope_digest` below also reproduces the dApp-connector `signData`
//! digest (envelope 1), which only read-only grantees use.
//!
//! persistentHash is SHA-256 over the compiler's field-aligned binary
//! encoding: this binary reproduces that encoding with the ledger's own fab
//! machinery (`AlignedValue` → `binary_repr` → `PersistentHashWriter`),
//! mirroring the element encodings the compiled contract uses:
//!
//!   Bytes<n>        → one bytes(n) atom, trailing zeros stripped
//!   ContractAddress → Bytes<32>
//!   UserAddress     → Bytes<32>
//!   JubjubPoint     → two field atoms (x, y), minimal little-endian
//!   k256 coordinate → Bytes<32>, the little-endian encoding of the affine
//!                     coordinate (secp256k1PointX/Y(pk) as Bytes<32>) —
//!                     the byte-reverse of its SEC1 big-endian form
//!   Uint<n>         → one bytes(n/8) atom, minimal little-endian
//!
//! Protocol: one JSON request on stdin, one JSON response on stdout. Every
//! request carries the arm.
//!
//!   {"cmd":"keygen","arm":"jubjub"}
//!     → {"sk":"0x…","pk":{"x":"0x…","y":"0x…"}}
//!   {"cmd":"sign","arm":"jubjub","circuit":"withdraw_unshielded","sk":"0x…",
//!    "contract_address":"…64 hex…","color":"…64 hex…","amount":"500",
//!    "recipient":"…64 hex…","auth_nonce":"3","device_id":1,
//!    "network_context":"…64 hex…","device_epoch":0}
//!     → {"pk":{…},"sig_r":{…},"sig_s":"0x…","grind_nonce":"17",
//!        "challenge":"…64 hex…","attempts":18}
//!   {"cmd":"sign","arm":"k256",…same fields…}
//!     → {"pk":{…},"sig":{"r":"0x…","s":"0x…"},"challenge":"…64 hex…"}
//!   {"cmd":"sign_grant","arm":"k256","circuit":"withdraw_unshielded",
//!    "sk":"0x…","envelope":0,"contract_address":"…64 hex…",
//!    "client_id":"https://bank.example","slot":0,"issued_at":"7",
//!    "grant_nonce":"1","color":"…64 hex…","amount":"500",
//!    "recipient":"…64 hex…"}
//!     → {"pk":{…},"grant_id":"…","challenge":"…","digest":"…",
//!        "sig":{"r":"0x…","s":"0x…"},"origin_hash":"…"}
//!   {"cmd":"sign_grant","arm":"jubjub","circuit":"withdraw_shielded",
//!    "sk":"0x…","contract_address":"…64 hex…","client_id":"…","slot":0,
//!    "issued_at":"7","grant_nonce":"1","color":"…64 hex…","amount":"500",
//!    "recipient":"…64 hex…","change_entry":"…384 hex…",
//!    "enc_pk":"…64 hex…","coin":{"nonce":"…","color":"…","value":"…",
//!    "mt_index":"…"}}
//!     → {"arm":"jubjub","circuit":"…","pk":{…},"origin_hash":"…",
//!        "grant_id":"…","challenge":"…","sig_r":{…},"sig_s":"0x…",
//!        "grind_nonce":"3","attempts":4}
//!   {"cmd":"derive_grant","arm":"k256"|"jubjub","sk":"0x…","envelope":0,
//!    "contract_address":"…","client_id":"…","slot":0,"scope_salt":"…",
//!    "scope":{…the plaintext scope…},"spent":"200",
//!    "device":{"sk":"0x…","auth_nonce":"7","device_id":1,
//!              "network_context":"…64 hex…","device_epoch":0,
//!              "grant_generation":0,"prior_issued_at":"0","view_revision":"0"}}
//!     → {"pk":{…},"origin_hash":"…","grant_id":"…","object_commit":"…",
//!        "spent_commit_at_issue":"…","spent_commit":"…","rp_commit":"…",
//!        "scope_digest":"…","grant_dsts":{…},"device_pk":{…},
//!        "lifecycle_challenges":{"issue_grant":"…","revoke_grant":"…",
//!                                "revoke_all_grants":"…"}}
//!     with, on the jubjub arm, `lifecycle_signatures` in place of
//!     `lifecycle_challenges`: one {"sig_r":{…},"sig_s":"0x…",
//!     "grind_nonce":"…","challenge":"…","attempts":n} per circuit,
//!     because a JubJub challenge commits to its own nonce point and to
//!     the grinding nonce and so cannot be published before it is signed.
//!     Device signatures require an explicit device_id, including 0.
//!     Lifecycle challenges already bind the device ID. On the k256 arm,
//!     sign SHA-256 of the returned bytes.
//!
//! The grant seam is the `grants` module: the identity, commitment, scope
//! digest, and challenge recipes of the scoped-grants MIP, built from the
//! published byte recipes rather than from the compiled contract. Both
//! grantee arms are implemented there: k256 (ECDSA over the envelope
//! digest) and jubjub (ground Schnorr over the challenge itself).
//!
//! All bigint fields are 0x-prefixed big-endian hex; raw byte strings are
//! plain hex.

mod grants;

use std::io::Read;

use anyhow::{anyhow, bail, Context, Result};
use ff::Field as _;
use group::Group as _;
use k256::ecdsa::signature::hazmat::{PrehashSigner, PrehashVerifier};
use k256::ecdsa::{Signature, SigningKey, VerifyingKey};
use midnight_base_crypto::fab::{
    AlignedValue, Alignment, AlignmentAtom, AlignmentSegment, Value, ValueAtom,
};
use midnight_base_crypto::hash::PersistentHashWriter;
use midnight_base_crypto::repr::BinaryHashRepr;
use midnight_curves::{Fr as JubjubScalar, JubjubSubgroup};
use midnight_transient_crypto::curve::EmbeddedGroupAffine;
use midnight_transient_crypto::fab::ValueReprAlignedValue;
use serde::Deserialize;
use serde_json::json;

/// JubJub prime-order subgroup order r_J, little-endian (MIP-0013 §2).
const JUBJUB_R_LE: [u8; 32] = [
    0xb7, 0x2c, 0xf7, 0xd6, 0x5e, 0x0e, 0x97, 0xd0, 0x82, 0x10, 0xc8, 0xcc, 0x93, 0x20, 0x68, 0xa6,
    0x00, 0x3b, 0x34, 0x01, 0x01, 0x3b, 0x67, 0x06, 0xa9, 0xaf, 0x33, 0x65, 0xea, 0xb4, 0x7d, 0x0e,
];

// ── Field-aligned encoding elements (mirror of the compact-runtime types) ───

struct Element {
    atoms: Vec<ValueAtom>,
    alignment: Vec<AlignmentSegment>,
}

fn strip_trailing_zeros(mut v: Vec<u8>) -> Vec<u8> {
    while v.last() == Some(&0) {
        v.pop();
    }
    v
}

/// Bytes<N>: one bytes(N) atom, trailing zeros stripped (CompactTypeBytes).
fn el_bytes(length: u32, data: &[u8]) -> Element {
    Element {
        atoms: vec![ValueAtom(strip_trailing_zeros(data.to_vec()))],
        alignment: vec![AlignmentSegment::Atom(AlignmentAtom::Bytes { length })],
    }
}

/// Uint<8·N>: one bytes(N) atom, minimal little-endian
/// (CompactTypeUnsignedInteger's toValue is the field encoding).
fn el_uint(byte_length: u32, value: u128) -> Element {
    Element {
        atoms: vec![ValueAtom(strip_trailing_zeros(
            value.to_le_bytes().to_vec(),
        ))],
        alignment: vec![AlignmentSegment::Atom(AlignmentAtom::Bytes {
            length: byte_length,
        })],
    }
}

/// JubjubPoint: two field atoms (x, y), minimal little-endian
/// (CompactTypeJubjubPoint).
fn el_point(p: &EmbeddedGroupAffine) -> Result<Element> {
    let x = p.x().ok_or_else(|| anyhow!("point at infinity"))?;
    let y = p.y().ok_or_else(|| anyhow!("point at infinity"))?;
    Ok(Element {
        atoms: vec![
            ValueAtom(strip_trailing_zeros(x.as_le_bytes())),
            ValueAtom(strip_trailing_zeros(y.as_le_bytes())),
        ],
        alignment: vec![
            AlignmentSegment::Atom(AlignmentAtom::Field),
            AlignmentSegment::Atom(AlignmentAtom::Field),
        ],
    })
}

/// persistentHash over a tuple of elements: SHA-256 of the field-aligned
/// binary encoding — the exact code path of onchain-runtime's
/// `persistentHash(alignment, value)`.
fn persistent_hash(elements: &[Element]) -> Result<[u8; 32]> {
    let value = Value(elements.iter().flat_map(|e| e.atoms.clone()).collect());
    let alignment = Alignment(elements.iter().flat_map(|e| e.alignment.clone()).collect());
    let aligned =
        AlignedValue::new(value, alignment).ok_or_else(|| anyhow!("invalid alignment"))?;
    let mut hasher = PersistentHashWriter::default();
    ValueReprAlignedValue(aligned).binary_repr(&mut hasher);
    Ok(hasher.finalize().0)
}

/// DST_CIRCUIT: persistentHash of the arm's tag zero-padded to 64 bytes.
fn circuit_dst(arm: &Arm, circuit: &str) -> Result<[u8; 32]> {
    let tag = match arm {
        Arm::Jubjub => format!("midnight:account:auth:v1:{circuit}"),
        Arm::K256 => format!("midnight:account:auth:k1:v1:{circuit}"),
    };
    if tag.len() > 64 {
        bail!("circuit tag longer than 64 bytes: {tag}");
    }
    let mut padded = [0u8; 64];
    padded[..tag.len()].copy_from_slice(tag.as_bytes());
    persistent_hash(&[el_bytes(64, &padded)])
}

// ── Arm jubjub: scalars and points ──────────────────────────────────────────

fn hash_below_r(hash_le: &[u8; 32]) -> bool {
    for i in (0..32).rev() {
        match hash_le[i].cmp(&JUBJUB_R_LE[i]) {
            std::cmp::Ordering::Less => return true,
            std::cmp::Ordering::Greater => return false,
            std::cmp::Ordering::Equal => continue,
        }
    }
    false
}

fn jubjub_scalar_from_hex(hex_be: &str) -> Result<JubjubScalar> {
    let clean = hex_be.trim_start_matches("0x");
    let bytes = hex::decode(format!("{:0>64}", clean)).context("bad scalar hex")?;
    let mut le: [u8; 32] = bytes.as_slice().try_into().context("scalar not 32 bytes")?;
    le.reverse();
    let scalar: Option<JubjubScalar> = JubjubScalar::from_bytes(&le).into();
    scalar.ok_or_else(|| anyhow!("scalar out of range"))
}

fn validated_secret_hex(hex_be: &str) -> Result<&str> {
    let clean = hex_be.strip_prefix("0x").unwrap_or(hex_be);
    anyhow::ensure!(!clean.is_empty(), "empty signing secret");
    anyhow::ensure!(
        clean.len() <= 64 && clean.bytes().all(|b| b.is_ascii_hexdigit()),
        "invalid signing secret hex"
    );
    Ok(clean)
}

/// Signing keys must be nonzero; response scalars may legitimately be zero.
fn jubjub_secret_from_hex(hex_be: &str) -> Result<JubjubScalar> {
    let clean = validated_secret_hex(hex_be)?;
    let scalar = jubjub_scalar_from_hex(clean)?;
    anyhow::ensure!(
        !bool::from(scalar.is_zero()),
        "signing secret must be nonzero"
    );
    Ok(scalar)
}

/// A zero key is unusable; a zero Schnorr nonce reveals the signing key.
fn random_nonzero_jubjub_scalar(rng: &mut (impl rand::RngCore + rand::CryptoRng)) -> JubjubScalar {
    loop {
        let scalar = JubjubScalar::random(&mut *rng);
        if !bool::from(scalar.is_zero()) {
            return scalar;
        }
    }
}

fn jubjub_scalar_to_hex(s: &JubjubScalar) -> String {
    let mut b = s.to_bytes();
    b.reverse();
    format!("0x{}", hex::encode(b))
}

fn jubjub_point_json(p: &EmbeddedGroupAffine) -> Result<serde_json::Value> {
    let x = p.x().ok_or_else(|| anyhow!("point at infinity"))?;
    let y = p.y().ok_or_else(|| anyhow!("point at infinity"))?;
    let to_hex = |f: midnight_transient_crypto::curve::Fr| {
        let mut b = f.as_le_bytes();
        b.reverse();
        format!("0x{}", hex::encode(b))
    };
    Ok(json!({ "x": to_hex(x), "y": to_hex(y) }))
}

// ── Arm k256: keys and coordinates ──────────────────────────────────────────

/// The two Bytes<32> coordinate encodings the contract binds the key as:
/// little-endian affine x and y, i.e. the byte-reverse of the SEC1
/// big-endian coordinates (in-circuit: secp256k1PointX/Y(pk) as Bytes<32>).
fn pk_coords_le(vk: &VerifyingKey) -> Result<([u8; 32], [u8; 32])> {
    let point = vk.to_encoded_point(false);
    let x = point.x().ok_or_else(|| anyhow!("point at infinity"))?;
    let y = point.y().ok_or_else(|| anyhow!("point at infinity"))?;
    let mut x_le: [u8; 32] = (*x).into();
    let mut y_le: [u8; 32] = (*y).into();
    x_le.reverse();
    y_le.reverse();
    Ok((x_le, y_le))
}

fn k256_signing_key_from_hex(hex_be: &str) -> Result<SigningKey> {
    let clean = validated_secret_hex(hex_be)?;
    let bytes = hex::decode(format!("{:0>64}", clean)).context("bad scalar hex")?;
    SigningKey::from_slice(&bytes).map_err(|_| anyhow!("scalar out of range"))
}

fn k256_point_json(vk: &VerifyingKey) -> Result<serde_json::Value> {
    let point = vk.to_encoded_point(false);
    let x = point.x().ok_or_else(|| anyhow!("point at infinity"))?;
    let y = point.y().ok_or_else(|| anyhow!("point at infinity"))?;
    Ok(json!({
        "x": format!("0x{}", hex::encode(x)),
        "y": format!("0x{}", hex::encode(y)),
    }))
}

fn bytes32_from_hex(s: &str) -> Result<[u8; 32]> {
    let bytes = hex::decode(s.trim_start_matches("0x")).context("bad hex")?;
    bytes.as_slice().try_into().context("expected 32 bytes")
}

// ── Requests ────────────────────────────────────────────────────────────────

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Arm {
    Jubjub,
    K256,
}

#[derive(Deserialize)]
#[serde(tag = "cmd", rename_all = "snake_case")]
enum Request {
    Keygen { arm: Arm },
    Sign(SignRequest),
    /// A grant call signed by a grantee key (scoped-grants MIP section 6.3),
    /// on either grantee arm.
    SignGrant(grants::GrantSignRequest),
    /// The issuance-side derivations of scoped-grants MIP sections 4.3 to
    /// 4.5 over one plaintext scope, on either grantee arm.
    DeriveGrant(grants::DeriveGrantRequest),
}

#[derive(Deserialize)]
struct SignRequest {
    arm: Arm,
    circuit: String,
    sk: String,
    contract_address: String,
    color: String,
    amount: String,
    recipient: String,
    auth_nonce: String,
    network_context: String,
    device_epoch: u32,
    /// Enrolment whose signing position is supplied in auth_nonce.
    device_id: u16,
    /// Reserved k256 selector. A device signs under 0 only. Ignored by the
    /// jubjub arm.
    #[serde(default)]
    envelope: u8,
}

/// The connector's mandatory signing prefix for a 32-byte payload
/// (connector specification, section "Signing").
const CONNECTOR_ENVELOPE_PREFIX: &[u8; 27] = b"midnight_signed_message:32:";

/// The digest a k256 signer covers for a challenge, by envelope id. Mirrors
/// the contract's exported `envelope_digest` pure circuit:
///   0  SHA-256(challenge)
///   1  SHA-256("midnight_signed_message:32:" || challenge)
/// persistentHash over Bytes is SHA-256 of the raw concatenation, so both
/// are plain SHA-256 and bit-equal to the circuit's output.
fn envelope_digest(envelope: u8, challenge: &[u8; 32]) -> Result<[u8; 32]> {
    match envelope {
        0 => persistent_hash(&[el_bytes(32, challenge)]),
        1 => persistent_hash(&[
            el_bytes(27, CONNECTOR_ENVELOPE_PREFIX),
            el_bytes(32, challenge),
        ]),
        other => bail!("unknown k256 envelope id {other}"),
    }
}

fn main() -> Result<()> {
    let mut input = String::new();
    std::io::stdin().read_to_string(&mut input)?;
    let request: Request = serde_json::from_str(&input).context("invalid request JSON")?;

    let response = match request {
        Request::Keygen { arm: Arm::Jubjub } => {
            let sk = random_nonzero_jubjub_scalar(&mut rand::rngs::OsRng);
            let pk = EmbeddedGroupAffine(JubjubSubgroup::generator() * sk);
            json!({ "sk": jubjub_scalar_to_hex(&sk), "pk": jubjub_point_json(&pk)? })
        }
        Request::Keygen { arm: Arm::K256 } => {
            let sk = SigningKey::random(&mut rand::rngs::OsRng);
            json!({
                "sk": format!("0x{}", hex::encode(sk.to_bytes())),
                "pk": k256_point_json(sk.verifying_key())?,
            })
        }
        Request::Sign(req) => match req.arm {
            Arm::Jubjub => sign_jubjub(&req)?,
            Arm::K256 => sign_k256(&req)?,
        },
        Request::SignGrant(req) => grants::sign_grant(&req)?,
        Request::DeriveGrant(req) => grants::derive_grant(&req)?,
    };
    println!("{response}");
    Ok(())
}

struct CallParams {
    approval_domain: [u8; 32],
    color: [u8; 32],
    recipient: [u8; 32],
    amount: u128,
    auth_nonce: u64,
}

const CONTRACT_PAYMENT: &str = "withdraw_unshielded_to_contract";

fn is_unshielded_withdrawal(circuit: &str) -> bool {
    matches!(circuit, "withdraw_unshielded" | CONTRACT_PAYMENT)
}

fn call_params(req: &SignRequest) -> Result<CallParams> {
    if !is_unshielded_withdrawal(&req.circuit) {
        bail!("this reference signer implements unshielded withdrawals only");
    }
    Ok(CallParams {
        approval_domain: device_approval_domain(
            &bytes32_from_hex(&req.network_context)?,
            &bytes32_from_hex(&req.contract_address)?,
            req.device_epoch,
            0,
            0,
            0,
        )?,
        color: bytes32_from_hex(&req.color)?,
        recipient: bytes32_from_hex(&req.recipient)?,
        amount: req.amount.parse().context("bad amount")?,
        auth_nonce: req.auth_nonce.parse().context("bad auth_nonce")?,
    })
}

fn jubjub_payment_challenge(
    dst: &[u8; 32],
    p: &CallParams,
    sig_r: &EmbeddedGroupAffine,
    pk: &EmbeddedGroupAffine,
    grind_nonce: u64,
) -> Result<[u8; 32]> {
    persistent_hash(&[
        el_bytes(32, dst),
        el_bytes(32, &p.approval_domain),
        el_point(sig_r)?,
        el_point(pk)?,
        el_bytes(32, &p.color),
        el_uint(16, p.amount),
        el_bytes(32, &p.recipient),
        el_uint(8, u128::from(p.auth_nonce)),
        el_uint(8, u128::from(grind_nonce)),
    ])
}

// Compact device_approval_domain. This replaces the account address in the
// owner challenge only. Grant IDs and grantee signatures keep the raw address.
fn device_approval_domain(
    network: &[u8; 32],
    account: &[u8; 32],
    epoch: u32,
    generation: u32,
    revision: u64,
    viewing: u64,
) -> Result<[u8; 32]> {
    let mut domain = [0u8; 32];
    let tag = b"passport:device:domain:v8";
    domain[..tag.len()].copy_from_slice(tag);
    persistent_hash(&[
        el_bytes(32, &domain),
        el_bytes(32, network),
        el_bytes(32, account),
        el_uint(4, u128::from(epoch)),
        el_uint(4, u128::from(generation)),
        el_uint(8, u128::from(revision)),
        el_uint(8, u128::from(viewing)),
    ])
}

fn bind_device_challenge(id: u16, inner: [u8; 32]) -> Result<[u8; 32]> {
    if id == 0 {
        return Ok(inner);
    }
    let mut domain = [0u8; 32];
    let tag = b"passport:device:approval:v7";
    domain[..tag.len()].copy_from_slice(tag);
    persistent_hash(&[
        el_bytes(32, &domain),
        el_uint(2, u128::from(id)),
        el_bytes(32, &inner),
    ])
}

fn sign_jubjub(req: &SignRequest) -> Result<serde_json::Value> {
    let p = call_params(req)?;
    let sk = jubjub_secret_from_hex(&req.sk)?;
    let pk = EmbeddedGroupAffine(JubjubSubgroup::generator() * sk);
    let dst = circuit_dst(&Arm::Jubjub, &req.circuit)?;

    // §5.3: fresh nonce scalar, R = r·G, then grind the challenge (§5.2).
    let r = random_nonzero_jubjub_scalar(&mut rand::rngs::OsRng);
    let sig_r = EmbeddedGroupAffine(JubjubSubgroup::generator() * r);

    let mut grind_nonce: u64 = 0;
    let challenge_bytes = loop {
        let inner = jubjub_payment_challenge(&dst, &p, &sig_r, &pk, grind_nonce)?;
        let h = bind_device_challenge(req.device_id, inner)?;
        if hash_below_r(&h) {
            break h;
        }
        grind_nonce += 1;
        anyhow::ensure!(grind_nonce < 10_000, "grinding did not converge");
    };

    let c: Option<JubjubScalar> = JubjubScalar::from_bytes(&challenge_bytes).into();
    let c = c.ok_or_else(|| anyhow!("ground challenge not a scalar"))?;
    let s = r + c * sk;

    // Local verification of the §4 equation before emitting.
    let lhs = JubjubSubgroup::generator() * s;
    let pk_sub: JubjubSubgroup = pk.0;
    let rhs = sig_r.0 + pk_sub * c;
    anyhow::ensure!(lhs == rhs, "self-verification failed");

    Ok(json!({
        "pk": jubjub_point_json(&pk)?,
        "sig_r": jubjub_point_json(&sig_r)?,
        "sig_s": jubjub_scalar_to_hex(&s),
        "grind_nonce": grind_nonce.to_string(),
        "challenge": hex::encode(challenge_bytes),
        "attempts": grind_nonce + 1,
    }))
}

fn sign_k256(req: &SignRequest) -> Result<serde_json::Value> {
    sign_k256_payment(req, &call_params(req)?)
}

fn sign_k256_payment(req: &SignRequest, p: &CallParams) -> Result<serde_json::Value> {
    if req.circuit == CONTRACT_PAYMENT && req.envelope != 0 {
        bail!("K256 contract payment requires envelope 0");
    }
    if req.envelope != 0 {
        bail!("K256 device requires envelope 0");
    }
    let sk = k256_signing_key_from_hex(&req.sk)?;
    let vk = sk.verifying_key();
    let (pk_x, pk_y) = pk_coords_le(vk)?;
    let dst = circuit_dst(&Arm::K256, &req.circuit)?;

    // The challenge is a plain digest: no signature commitment, no
    // grinding. The key is bound as its little-endian coordinate bytes and
    // auth_nonce comes last.
    let challenge = persistent_hash(&[
        el_bytes(32, &dst),
        el_bytes(32, &p.approval_domain),
        el_bytes(32, &pk_x),
        el_bytes(32, &pk_y),
        el_bytes(32, &p.color),
        el_uint(16, p.amount),
        el_bytes(32, &p.recipient),
        el_uint(8, u128::from(p.auth_nonce)),
    ])?;

    let challenge = bind_device_challenge(req.device_id, challenge)?;
    // The signature covers SHA-256(challenge), never the challenge itself.
    let digest = envelope_digest(0, &challenge)?;

    // ECDSA over the digest as a prehash (RFC 6979 deterministic nonce).
    // k256 emits the low-S normalised form; the contract's verifier accepts
    // either form, so the signature travels as produced.
    let sig: Signature = sk
        .sign_prehash(&digest)
        .map_err(|_| anyhow!("signing failed"))?;

    // Local verification before emitting (k256's verifier, which insists on
    // the low-S form its signer produces).
    vk.verify_prehash(&digest, &sig)
        .map_err(|_| anyhow!("self-verification failed"))?;

    let (sig_r, sig_s) = sig.split_bytes();
    Ok(json!({
        "pk": k256_point_json(vk)?,
        "sig": {
            "r": format!("0x{}", hex::encode(sig_r)),
            "s": format!("0x{}", hex::encode(sig_s)),
        },
        "challenge": hex::encode(challenge),
        "digest": hex::encode(digest),
        "envelope": req.envelope,
    }))
}

// ── By-hand oracle checks ───────────────────────────────────────────────────
//
// Every preimage of the k256 arm is a tuple of Bytes atoms (the key is
// bound as coordinate bytes, so no Field atoms appear). For such tuples the
// field-aligned binary encoding reduces to each element zero-padded to its
// declared length, concatenated in order — so the tests recompute the DST,
// the device entry, and the challenge as plain SHA-256 over that
// concatenation, independently of the fab machinery, and pin the sk = 1
// public key against the SEC1 generator constants. The jubjub arm's
// preimages carry Field atoms (point coordinates), so only its DST (a pure
// Bytes tuple) has a by-hand oracle; its end-to-end challenge equality is
// covered by crossimpl-offline against the compiled contract.

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};

    #[test]
    fn withdrawal_requires_an_explicit_device_id() {
        let mut req = json!({
            "arm": "jubjub", "circuit": "withdraw_unshielded", "sk": "0x05",
            "contract_address": hex::encode([0x22; 32]), "color": hex::encode([0; 32]),
            "amount": "500", "recipient": hex::encode([0x33; 32]), "auth_nonce": "3",
            "network_context": hex::encode([1; 32]), "device_epoch": 0
        });
        let parse = |v| serde_json::from_value::<SignRequest>(v).map(|r| r.device_id);
        let missing = parse(req.clone()).unwrap_err();
        assert!(missing.to_string().contains("device_id"));
        req["device_id"] = json!(0);
        assert_eq!(parse(req.clone()).unwrap(), 0);
        req["device_id"] = json!(65535);
        assert_eq!(parse(req.clone()).unwrap(), u16::MAX);
        req["device_id"] = json!(65536);
        assert!(parse(req).is_err());
    }

    #[test]
    fn jubjub_secret_import_rejects_empty_zero_and_malformed_inputs() {
        for encoded in ["", "0x", "0", "0x00", "-1", "zz", "0x0x01", " 1", "1 "] {
            assert!(
                jubjub_secret_from_hex(encoded).is_err(),
                "accepted {encoded:?}"
            );
        }
        assert!(jubjub_secret_from_hex(&"1".repeat(65)).is_err());
        // Signature response scalars use the generic parser, not the key policy.
        assert_eq!(jubjub_scalar_from_hex("0x00").unwrap(), JubjubScalar::ZERO);
    }

    #[test]
    fn jubjub_secret_import_rejects_the_subgroup_order() {
        let mut order = JUBJUB_R_LE;
        order.reverse();
        assert!(jubjub_secret_from_hex(&hex::encode(order)).is_err());
        assert_eq!(jubjub_secret_from_hex("1").unwrap(), JubjubScalar::ONE);
        assert_eq!(jubjub_secret_from_hex("0x01").unwrap(), JubjubScalar::ONE);
        let largest = -JubjubScalar::ONE;
        assert_eq!(
            jubjub_secret_from_hex(&jubjub_scalar_to_hex(&largest)).unwrap(),
            largest
        );
    }

    #[test]
    fn k256_secret_import_rejects_empty_zero_and_malformed_inputs() {
        for encoded in ["", "0x", "0", "0x00", "-1", "zz", "0x0x01", " 1", "1 "] {
            assert!(
                k256_signing_key_from_hex(encoded).is_err(),
                "accepted {encoded:?}"
            );
        }
        assert!(k256_signing_key_from_hex(&"1".repeat(65)).is_err());
    }

    #[test]
    fn k256_secret_import_rejects_the_subgroup_order() {
        let order = "fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141";
        assert!(k256_signing_key_from_hex(order).is_err());
        assert!(k256_signing_key_from_hex(&"f".repeat(64)).is_err());
        let mut one = [0u8; 32];
        one[31] = 1;
        for encoded in ["1", "0x01"] {
            let actual: [u8; 32] = k256_signing_key_from_hex(encoded).unwrap().to_bytes().into();
            assert_eq!(actual, one);
        }
        let largest = "fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364140";
        assert_eq!(
            hex::encode(k256_signing_key_from_hex(largest).unwrap().to_bytes()),
            largest
        );
    }

    #[test]
    fn jubjub_sampling_retries_zero_before_returning_a_nonzero_scalar() {
        // The pinned field sampler consumes complete 64-byte buffers. Script
        // both samples explicitly and fail if its RNG access pattern changes.
        struct ScriptedRng {
            buffers: std::array::IntoIter<[u8; 64], 2>,
        }
        impl rand::RngCore for ScriptedRng {
            fn next_u32(&mut self) -> u32 {
                panic!("unexpected next_u32: field sampler must request a complete buffer");
            }
            fn next_u64(&mut self) -> u64 {
                panic!("unexpected next_u64: field sampler must request a complete buffer");
            }
            fn fill_bytes(&mut self, dest: &mut [u8]) {
                assert_eq!(dest.len(), 64, "unexpected field-sampler buffer size");
                let buffer = self.buffers.next().expect("scripted RNG buffers exhausted");
                dest.copy_from_slice(&buffer);
            }
            fn try_fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), rand::Error> {
                self.fill_bytes(dest);
                Ok(())
            }
        }
        impl rand::CryptoRng for ScriptedRng {}

        let mut one = [0; 64];
        one[0] = 1;
        let mut rng = ScriptedRng {
            buffers: [[0; 64], one].into_iter(),
        };
        let scalar = random_nonzero_jubjub_scalar(&mut rng);
        assert_eq!(
            rng.buffers.len(), 0,
            "nonzero retry did not consume both samples"
        );
        assert_eq!(scalar, JubjubScalar::ONE);
        assert_ne!(
            JubjubSubgroup::generator() * scalar,
            JubjubSubgroup::identity()
        );
    }

    const GX_BE: &str = "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
    const GY_BE: &str = "483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8";

    fn pad_to(length: usize, data: &[u8]) -> Vec<u8> {
        let mut v = data.to_vec();
        assert!(v.len() <= length);
        v.resize(length, 0);
        v
    }

    fn sha256_concat(parts: &[Vec<u8>]) -> [u8; 32] {
        let mut hasher = Sha256::new();
        for part in parts {
            hasher.update(part);
        }
        hasher.finalize().into()
    }

    fn coord_le(hex_be: &str) -> [u8; 32] {
        let mut b: [u8; 32] = hex::decode(hex_be).unwrap().try_into().unwrap();
        b.reverse();
        b
    }

    #[test]
    fn generator_coordinates_for_sk_one() {
        let sk = k256_signing_key_from_hex("0x01").unwrap();
        let (x_le, y_le) = pk_coords_le(sk.verifying_key()).unwrap();
        assert_eq!(x_le, coord_le(GX_BE));
        assert_eq!(y_le, coord_le(GY_BE));
    }

    #[test]
    fn dst_is_sha256_of_the_padded_tag_for_both_arms() {
        let k256_by_hand = sha256_concat(&[pad_to(
            64,
            b"midnight:account:auth:k1:v1:withdraw_unshielded",
        )]);
        assert_eq!(
            circuit_dst(&Arm::K256, "withdraw_unshielded").unwrap(),
            k256_by_hand
        );
        let jubjub_by_hand =
            sha256_concat(&[pad_to(64, b"midnight:account:auth:v1:withdraw_unshielded")]);
        assert_eq!(
            circuit_dst(&Arm::Jubjub, "withdraw_unshielded").unwrap(),
            jubjub_by_hand
        );
    }

    #[test]
    fn k256_device_entry_v2_matches_the_by_hand_derivation_for_both_envelopes() {
        // derive_device_entry_with_k256(self, pk, envelope, epoch, counter)
        // for the sk = 1 key:
        // [DST_DEVICE(32), self(32), x_le(32), y_le(32), envelope(1), epoch(4), counter(8)].
        // Vectors recomputed externally (Python hashlib over the same
        // concatenation) and asserted against the compiled circuit in
        // unit-offline.ts, pinning the encoding against joint drift.
        let self_addr = [0x11u8; 32];
        let (x_le, y_le) = (coord_le(GX_BE), coord_le(GY_BE));
        for (envelope, pinned) in [
            (0u8, "f88e6a3085478879ae9e3859c59493a60b2d443c1608f6bcedbdb7ee1a8f5d66"),
            (1u8, "ae28feb6281f2e2f9d9a0fcda699bb2b3e349d1f20eff7b578afb489b3115d51"),
        ] {
            let via_fab = persistent_hash(&[
                el_bytes(32, &pad_to(32, b"midnight:account:device:k1:v2")),
                el_bytes(32, &self_addr),
                el_bytes(32, &x_le),
                el_bytes(32, &y_le),
                el_uint(1, u128::from(envelope)),
                el_uint(4, 0),
                el_uint(8, 0),
            ])
            .unwrap();
            let by_hand = sha256_concat(&[
                pad_to(32, b"midnight:account:device:k1:v2"),
                self_addr.to_vec(),
                x_le.to_vec(),
                y_le.to_vec(),
                vec![envelope],
                vec![0u8; 4],
                vec![0u8; 8],
            ]);
            assert_eq!(via_fab, by_hand);
            assert_eq!(hex::encode(via_fab), pinned, "envelope {envelope}");
        }
    }

    #[test]
    fn k256_boot_commitment_v2_matches_the_by_hand_derivation_for_both_envelopes() {
        // derive_boot_commitment_with_k256(salt, pk, envelope) for sk = 1:
        // [DST_BOOT(32), salt(32), x_le(32), y_le(32), envelope(1)].
        let salt = [0x22u8; 32];
        let (x_le, y_le) = (coord_le(GX_BE), coord_le(GY_BE));
        for (envelope, pinned) in [
            (0u8, "bec19e88c6ea0afb279841ca7bfca1aa50a0c046cfff30ea29c819b41d564e63"),
            (1u8, "14697f9fb98a39cf19fae28e53dd556109237ae719599198937988939f75463b"),
        ] {
            let via_fab = persistent_hash(&[
                el_bytes(32, &pad_to(32, b"midnight:account:boot:k1:v2")),
                el_bytes(32, &salt),
                el_bytes(32, &x_le),
                el_bytes(32, &y_le),
                el_uint(1, u128::from(envelope)),
            ])
            .unwrap();
            let by_hand = sha256_concat(&[
                pad_to(32, b"midnight:account:boot:k1:v2"),
                salt.to_vec(),
                x_le.to_vec(),
                y_le.to_vec(),
                vec![envelope],
            ]);
            assert_eq!(via_fab, by_hand);
            assert_eq!(hex::encode(via_fab), pinned, "envelope {envelope}");
        }
    }

    #[test]
    fn envelope_digests_match_by_hand_and_the_runtime() {
        // Both envelope digests are plain SHA-256 of the raw concatenation
        // (a Bytes atom carries no framing). Pinned vectors are recomputed
        // externally (Python hashlib) and match the compiled circuit's
        // `envelope_digest`, asserted in unit-offline.ts.
        let challenge = [0xc7u8; 32];
        let none = envelope_digest(0, &challenge).unwrap();
        assert_eq!(none, sha256_concat(&[challenge.to_vec()]));
        assert_eq!(
            hex::encode(none),
            "fdd64f7423a9bc064e56a085573bf51ff5ea77e8d99322ca7afb7bb58c2b72c1"
        );
        let connector = envelope_digest(1, &challenge).unwrap();
        assert_eq!(
            connector,
            sha256_concat(&[CONNECTOR_ENVELOPE_PREFIX.to_vec(), challenge.to_vec()])
        );
        assert_eq!(
            hex::encode(connector),
            "0b389c2c1700fac274dc17f4ec007f807238d66600d14333e6f2f21ae3695364"
        );
        assert!(envelope_digest(2, &challenge).is_err());
    }

    #[test]
    fn k256_challenge_matches_the_by_hand_derivation_and_the_signature_verifies() {
        let sk = k256_signing_key_from_hex("0x01").unwrap();
        let vk = sk.verifying_key();
        let (x_le, y_le) = pk_coords_le(vk).unwrap();
        let contract_address = [0x22u8; 32];
        let color = [0u8; 32];
        let recipient = [0x33u8; 32];
        let amount: u128 = 500;
        let auth_nonce: u64 = 3;

        let dst = circuit_dst(&Arm::K256, "withdraw_unshielded").unwrap();
        let via_fab = persistent_hash(&[
            el_bytes(32, &dst),
            el_bytes(32, &contract_address),
            el_bytes(32, &x_le),
            el_bytes(32, &y_le),
            el_bytes(32, &color),
            el_uint(16, amount),
            el_bytes(32, &recipient),
            el_uint(8, u128::from(auth_nonce)),
        ])
        .unwrap();
        let by_hand = sha256_concat(&[
            dst.to_vec(),
            contract_address.to_vec(),
            x_le.to_vec(),
            y_le.to_vec(),
            color.to_vec(),
            amount.to_le_bytes().to_vec(),
            recipient.to_vec(),
            auth_nonce.to_le_bytes().to_vec(),
        ]);
        assert_eq!(via_fab, by_hand);
        // Vector recomputed externally (Python hashlib over the same
        // concatenation), pinning the encoding against joint drift.
        assert_eq!(
            hex::encode(via_fab),
            "c2f2a3cdfd003b74b8f9aae21018d3d0a6a0abfd5a2eb5bc070c45b8b521d7b8"
        );

        let sig: Signature = sk.sign_prehash(&via_fab).unwrap();
        assert!(vk.verify_prehash(&via_fab, &sig).is_ok());
    }

    #[test]
    fn k256_device_signing_refuses_a_nonzero_envelope() {
        let request = |circuit: &str, envelope: u8| SignRequest {
            arm: Arm::K256,
            circuit: circuit.into(),
            sk: "0x05".into(),
            contract_address: hex::encode([0x22u8; 32]),
            color: hex::encode([0u8; 32]),
            amount: "500".into(),
            recipient: hex::encode([0x33u8; 32]),
            auth_nonce: "3".into(),
            network_context: hex::encode([1; 32]),
            device_epoch: 0,
            device_id: 1,
            envelope,
        };
        for circuit in ["withdraw_unshielded", CONTRACT_PAYMENT] {
            let signed = sign_k256(&request(circuit, 0)).unwrap();
            assert_eq!(signed["envelope"], 0, "{circuit}");
        }
        for envelope in [1, 2, 255] {
            let refused = sign_k256(&request("withdraw_unshielded", envelope)).unwrap_err();
            assert_eq!(
                refused.to_string(),
                "K256 device requires envelope 0",
                "envelope {envelope}"
            );
        }
        assert_eq!(
            sign_k256(&request(CONTRACT_PAYMENT, 1))
                .unwrap_err()
                .to_string(),
            "K256 contract payment requires envelope 0"
        );
    }

    #[test]
    fn jubjub_signature_selfverifies_over_a_ground_challenge() {
        // End-to-end sanity of the jubjub signing flow with a fixed sk;
        // challenge bit-exactness against the compiled contract is
        // crossimpl-offline's job.
        let mut req = SignRequest {
            arm: Arm::Jubjub,
            circuit: "withdraw_unshielded".into(),
            sk: "0x05".into(),
            contract_address: hex::encode([0x22u8; 32]),
            color: hex::encode([0u8; 32]),
            amount: "500".into(),
            recipient: hex::encode([0x33u8; 32]),
            auth_nonce: "3".into(),
            network_context: hex::encode([1; 32]),
            device_epoch: 0,
            device_id: 0,
            envelope: 0,
        };
        let out = sign_jubjub(&req).unwrap();
        assert!(out.get("sig_s").is_some());
        assert!(out.get("grind_nonce").is_some());
        let challenge = out.get("challenge").unwrap().as_str().unwrap();
        let challenge_bytes: [u8; 32] = hex::decode(challenge).unwrap().try_into().unwrap();
        assert!(hash_below_r(&challenge_bytes));
        // Sampling check, not an RNG-quality proof. Exercise the real signer
        // repeatedly with identical inputs to detect accidental nonce reuse.
        let mut announcements = std::collections::HashSet::new();
        for _ in 0..64 {
            let signed = sign_jubjub(&req).unwrap();
            assert!(announcements.insert(signed["sig_r"].to_string()), "repeated nonce announcement");
        }
        for invalid in ["", "0x", "0", "0x00"] {
            req.sk = invalid.into();
            assert!(sign_jubjub(&req).is_err(), "signed with {invalid:?}");
        }
    }
}
