use crate::identity::PublicIdentity;

/// Compute a symmetric 60-digit Safety Number (12 groups of 5 digits) from both peers'
/// Ed25519 + X25519 public identity keys.
///
/// Both sides sort the two identities lexicographically before hashing, so Peer A and
/// Peer B always derive the exact same Safety Number for out-of-band MITM verification.
pub fn compute_safety_number(local: &PublicIdentity, remote: &PublicIdentity) -> String {
    let a = format!("{}|{}", local.sign_pub_b64, local.dh_pub_b64);
    let b = format!("{}|{}", remote.sign_pub_b64, remote.dh_pub_b64);

    let (first, second) = if a <= b { (a, b) } else { (b, a) };

    let mut hasher = blake3::Hasher::new_derive_key("hidetalk v1 safety-number");
    hasher.update(first.as_bytes());
    hasher.update(&[0u8]);
    hasher.update(second.as_bytes());

    let mut out = [0u8; 60];
    hasher.finalize_xof().fill(&mut out);

    // Map 12 five-byte chunks into 5-digit decimal groups (00000..99999).
    let mut groups = Vec::with_capacity(12);
    for chunk in out.chunks_exact(5) {
        let mut num: u64 = 0;
        for &byte in chunk {
            num = (num << 8) | u64::from(byte);
        }
        groups.push(format!("{:05}", num % 100_000));
    }

    groups.join(" ")
}

/// Short 12-character verification code for quick glance checks alongside full Safety Number.
pub fn short_fingerprint(safety_number: &str) -> String {
    safety_number
        .split_whitespace()
        .take(3)
        .collect::<Vec<_>>()
        .join(" ")
}
