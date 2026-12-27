use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use qrcode::{render::svg, QrCode};
use rand_core::OsRng;
use serde::{Deserialize, Serialize};
use x25519_dalek::{PublicKey as X25519PublicKey, StaticSecret as X25519StaticSecret};
use zeroize::{Zeroize, ZeroizeOnDrop};

use crate::error::{CoreError, CoreResult};

/// Publicly shareable identity bundle. Never contains secret keys.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PublicIdentity {
    /// BLAKE3 hex fingerprint of the Ed25519 verifying key (short human ID prefix = first 12 chars).
    pub user_id: String,
    /// Optional local display alias chosen by user (never required).
    pub label: String,
    /// Base64url-encoded 32-byte Ed25519 verifying key.
    pub sign_pub_b64: String,
    /// Base64url-encoded 32-byte X25519 public key.
    pub dh_pub_b64: String,
    /// True if generated as a single-use ephemeral session identity.
    pub ephemeral: bool,
}

impl PublicIdentity {
    pub fn short_id(&self) -> String {
        self.user_id.chars().take(12).collect()
    }

    pub fn sign_public_key(&self) -> CoreResult<VerifyingKey> {
        let raw = URL_SAFE_NO_PAD
            .decode(&self.sign_pub_b64)
            .map_err(|_| CoreError::InvalidInput("invalid signing public key encoding".into()))?;
        let arr: [u8; 32] = raw
            .try_into()
            .map_err(|_| CoreError::InvalidInput("signing public key must be 32 bytes".into()))?;
        VerifyingKey::from_bytes(&arr).map_err(|_| CoreError::CryptoFailure)
    }

    pub fn dh_public_key(&self) -> CoreResult<X25519PublicKey> {
        let raw = URL_SAFE_NO_PAD
            .decode(&self.dh_pub_b64)
            .map_err(|_| CoreError::InvalidInput("invalid DH public key encoding".into()))?;
        let arr: [u8; 32] = raw
            .try_into()
            .map_err(|_| CoreError::InvalidInput("DH public key must be 32 bytes".into()))?;
        Ok(X25519PublicKey::from(arr))
    }

    pub fn verify_signature(&self, message: &[u8], signature_b64: &str) -> CoreResult<()> {
        let vk = self.sign_public_key()?;
        let sig_bytes = URL_SAFE_NO_PAD
            .decode(signature_b64)
            .map_err(|_| CoreError::CryptoFailure)?;
        let sig_arr: [u8; 64] = sig_bytes
            .try_into()
            .map_err(|_| CoreError::CryptoFailure)?;
        let sig = Signature::from_bytes(&sig_arr);
        vk.verify(message, &sig)
            .map_err(|_| CoreError::CryptoFailure)
    }
}

/// Device-local cryptographic identity kept strictly in RAM by default.
/// Secret material is zeroized automatically on drop or explicit reset.
#[derive(ZeroizeOnDrop)]
pub struct LocalIdentity {
    #[zeroize(skip)]
    public: PublicIdentity,
    sign_secret_bytes: [u8; 32],
    dh_secret_bytes: [u8; 32],
}

impl LocalIdentity {
    /// Generate a fresh cryptographic identity locally without network access.
    pub fn generate(label: impl Into<String>, ephemeral: bool) -> Self {
        let mut sign_secret_bytes = [0u8; 32];
        let mut dh_secret_bytes = [0u8; 32];
        getrandom::getrandom(&mut sign_secret_bytes).expect("OS CSPRNG unavailable");
        getrandom::getrandom(&mut dh_secret_bytes).expect("OS CSPRNG unavailable");

        // Ensure valid X25519 scalar bytes by going through StaticSecret.
        let dh_secret = X25519StaticSecret::from(dh_secret_bytes);
        let dh_pub = X25519PublicKey::from(&dh_secret);
        let dh_bytes_final = dh_secret.to_bytes();

        let sign_key = SigningKey::from_bytes(&sign_secret_bytes);
        let sign_pub = sign_key.verifying_key();
        let user_id = derive_user_id(sign_pub.as_bytes());

        let clean_label = sanitize_label(label.into());
        let label = if clean_label.is_empty() {
            if ephemeral {
                format!("ephemeral-{}", &user_id[..6])
            } else {
                format!("peer-{}", &user_id[..6])
            }
        } else {
            clean_label
        };

        dh_secret_bytes.zeroize();

        Self {
            public: PublicIdentity {
                user_id,
                label,
                sign_pub_b64: URL_SAFE_NO_PAD.encode(sign_pub.as_bytes()),
                dh_pub_b64: URL_SAFE_NO_PAD.encode(dh_pub.as_bytes()),
                ephemeral,
            },
            sign_secret_bytes,
            dh_secret_bytes: dh_bytes_final,
        }
    }

    pub fn public_identity(&self) -> &PublicIdentity {
        &self.public
    }

    pub fn set_label(&mut self, label: impl Into<String>) {
        let cleaned = sanitize_label(label.into());
        if !cleaned.is_empty() {
            self.public.label = cleaned;
        }
    }

    pub fn sign_base64(&self, message: &[u8]) -> String {
        let key = SigningKey::from_bytes(&self.sign_secret_bytes);
        let sig = key.sign(message);
        URL_SAFE_NO_PAD.encode(sig.to_bytes())
    }

    pub fn diffie_hellman(&self, peer_pub: &X25519PublicKey) -> [u8; 32] {
        let secret = X25519StaticSecret::from(self.dh_secret_bytes);
        let shared = secret.diffie_hellman(peer_pub);
        *shared.as_bytes()
    }

    /// Generate an ephemeral X25519 keypair for a single session handshake.
    /// Returns `(secret_bytes, public_b64)`.
    pub fn generate_ephemeral_dh() -> ([u8; 32], String) {
        let secret = X25519StaticSecret::random_from_rng(OsRng);
        let pub_key = X25519PublicKey::from(&secret);
        (secret.to_bytes(), URL_SAFE_NO_PAD.encode(pub_key.as_bytes()))
    }
}

pub fn derive_user_id(sign_pub_bytes: &[u8; 32]) -> String {
    let mut hasher = blake3::Hasher::new_derive_key("hidetalk v1 user-id");
    hasher.update(sign_pub_bytes);
    hex::encode(hasher.finalize().as_bytes())
}

pub fn render_qr_svg(content: &str) -> CoreResult<String> {
    let code = QrCode::new(content.as_bytes())
        .map_err(|_| CoreError::InvalidInput("invite payload too large for QR code".into()))?;
    let svg_xml = code
        .render::<svg::Color>()
        .min_dimensions(220, 220)
        .dark_color(svg::Color("#0f172a"))
        .light_color(svg::Color("#f8fafc"))
        .build();
    Ok(svg_xml)
}

fn sanitize_label(input: String) -> String {
    input
        .trim()
        .chars()
        .filter(|c| !c.is_control())
        .take(32)
        .collect()
}
