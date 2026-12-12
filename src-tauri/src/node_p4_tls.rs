//! Self-signed ECDSA identity for a p4 controller.

use anyhow::{ensure, Result};
use aws_lc_sys as ffi;
use base64::{engine::general_purpose::STANDARD, Engine};
use rand::{rngs::OsRng, Rng};
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::{self, WebPkiSupportedAlgorithms};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{CertificateError, ClientConfig, DigitallySignedStruct, Error, SignatureScheme};
use sha2::{Digest, Sha256};
use std::ptr;
use std::sync::Arc;
use zeroize::Zeroizing;

#[derive(Debug)]
struct ControllerPin {
    fingerprint: [u8; 32],
    algorithms: WebPkiSupportedAlgorithms,
}

impl ServerCertVerifier for ControllerPin {
    fn verify_server_cert(
        &self,
        certificate: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp: &[u8],
        _now: UnixTime,
    ) -> std::result::Result<ServerCertVerified, Error> {
        let fingerprint: [u8; 32] = Sha256::digest(certificate.as_ref()).into();
        if fingerprint != self.fingerprint {
            return Err(Error::InvalidCertificate(
                CertificateError::ApplicationVerificationFailure,
            ));
        }
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        certificate: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> std::result::Result<HandshakeSignatureValid, Error> {
        crypto::verify_tls12_signature(message, certificate, signature, &self.algorithms)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        certificate: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> std::result::Result<HandshakeSignatureValid, Error> {
        crypto::verify_tls13_signature(message, certificate, signature, &self.algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.algorithms.supported_schemes()
    }
}

pub(crate) fn pinned_controller_config(fingerprint: [u8; 32]) -> Result<ClientConfig> {
    let provider = Arc::new(crypto::ring::default_provider());
    let verifier = ControllerPin {
        fingerprint,
        algorithms: provider.signature_verification_algorithms,
    };
    // Pairing authenticated the DER fingerprint. Rustls still verifies proof
    // of possession of the certificate's private key before sending HTTP.
    Ok(ClientConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&rustls::version::TLS13])?
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(verifier))
        .with_no_client_auth())
}

pub struct ControllerIdentity {
    pub certificate: String,
    pub private_key: Zeroizing<String>,
    pub fingerprint: [u8; 32],
}

struct Objects {
    ec: *mut ffi::EC_KEY,
    key: *mut ffi::EVP_PKEY,
    certificate: *mut ffi::X509,
    private_key_info: *mut ffi::PKCS8_PRIV_KEY_INFO,
}

impl Drop for Objects {
    fn drop(&mut self) {
        // Each allocation has a single owner. The AWS-LC free functions accept NULL.
        unsafe {
            ffi::PKCS8_PRIV_KEY_INFO_free(self.private_key_info);
            ffi::X509_free(self.certificate);
            ffi::EVP_PKEY_free(self.key);
            ffi::EC_KEY_free(self.ec);
        }
    }
}

fn pem(label: &str, bytes: &[u8]) -> Zeroizing<String> {
    let encoded = Zeroizing::new(STANDARD.encode(bytes));
    let mut result = Zeroizing::new(format!("-----BEGIN {label}-----\n"));
    for line in encoded.as_bytes().chunks(64) {
        result.push_str(std::str::from_utf8(line).expect("base64 is ASCII"));
        result.push('\n');
    }
    result.push_str(&format!("-----END {label}-----\n"));
    result
}

pub fn create_controller_identity() -> Result<ControllerIdentity> {
    // Objects owns all pointers. AWS-LC takes its own reference when a key is
    // attached to an EVP_PKEY or certificate. The DER buffers remain live until
    // the encoders have completed.
    unsafe {
        let mut objects = Objects {
            ec: ffi::EC_KEY_new_by_curve_name(ffi::NID_X9_62_prime256v1),
            key: ffi::EVP_PKEY_new(),
            certificate: ffi::X509_new(),
            private_key_info: ptr::null_mut(),
        };
        ensure!(
            !objects.ec.is_null() && !objects.key.is_null() && !objects.certificate.is_null(),
            "could not allocate TLS identity"
        );
        ensure!(
            ffi::EC_KEY_generate_key(objects.ec) == 1
                && ffi::EVP_PKEY_set1_EC_KEY(objects.key, objects.ec) == 1,
            "could not generate controller key"
        );
        let certificate = objects.certificate;
        ensure!(
            ffi::X509_set_version(certificate, 2) == 1
                && ffi::ASN1_INTEGER_set(
                    ffi::X509_get_serialNumber(certificate),
                    OsRng.gen_range(1..i32::MAX).into()
                ) == 1
                && !ffi::X509_gmtime_adj(ffi::X509_getm_notBefore(certificate), -60).is_null()
                && !ffi::X509_gmtime_adj(
                    ffi::X509_getm_notAfter(certificate),
                    10 * 365 * 24 * 60 * 60
                )
                .is_null(),
            "could not set controller certificate validity"
        );
        let subject = ffi::X509_get_subject_name(certificate);
        let name = b"PanoOne Node Controller";
        ensure!(
            !subject.is_null()
                && ffi::X509_NAME_add_entry_by_txt(
                    subject,
                    c"CN".as_ptr(),
                    ffi::MBSTRING_ASC,
                    name.as_ptr(),
                    name.len() as isize,
                    -1,
                    0
                ) == 1
                && ffi::X509_set_issuer_name(certificate, subject) == 1
                && ffi::X509_set_pubkey(certificate, objects.key) == 1
                && ffi::X509_sign(certificate, objects.key, ffi::EVP_sha256()) > 0,
            "could not sign controller certificate"
        );
        let certificate_len = ffi::i2d_X509(certificate, ptr::null_mut());
        ensure!(
            certificate_len > 0,
            "could not measure controller certificate"
        );
        let mut certificate_der = vec![0; certificate_len as usize];
        let mut certificate_out = certificate_der.as_mut_ptr();
        ensure!(
            ffi::i2d_X509(certificate, &mut certificate_out) == certificate_len,
            "could not encode controller certificate"
        );

        objects.private_key_info = ffi::EVP_PKEY2PKCS8(objects.key);
        ensure!(
            !objects.private_key_info.is_null(),
            "could not prepare controller key"
        );
        let key_len = ffi::i2d_PKCS8_PRIV_KEY_INFO(objects.private_key_info, ptr::null_mut());
        ensure!(key_len > 0, "could not measure controller key");
        let mut key_der = Zeroizing::new(vec![0; key_len as usize]);
        let mut key_out = key_der.as_mut_ptr();
        ensure!(
            ffi::i2d_PKCS8_PRIV_KEY_INFO(objects.private_key_info, &mut key_out) == key_len,
            "could not encode controller key"
        );
        let certificate = pem("CERTIFICATE", &certificate_der);
        Ok(ControllerIdentity {
            certificate: certificate.to_string(),
            private_key: pem("PRIVATE KEY", &key_der),
            fingerprint: Sha256::digest(&certificate_der).into(),
        })
    }
}
