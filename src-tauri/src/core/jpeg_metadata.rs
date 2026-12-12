//! EXIF + XMP writer for stitched panoramas.
//!
//! Layout recovered from the reference output JPEG (`analysis/out/pano (2).jpg`):
//!   - container order: SOI, APP1 XMP, APP1 Exif, then the encoder's segments
//!   - XMP: `<?xpacket begin="\u{FEFF}" id="…"?>` + `x:xmpmeta` with GPano
//!     FullPanoHeightPixels/FullPanoWidthPixels/ProjectionType/UsePanoramaViewer
//!   - Exif: big-endian TIFF (MM), IFD0 with tags 11/305/32781/33432/37393 and
//!     the ExifTag pointer 34665 appended last; sub-IFD contains only
//!     UserComment (37510) and deliberately has no next-IFD pointer.
//!
//! The tag layout, offsets and XMP packet stay byte-identical to that reference;
//! the identity strings carry PanoOne branding instead of the upstream tool's.

use serde::{Deserialize, Serialize};

/// Panorama metadata switches, mirroring the legacy `savingPanoramas.metadata`
/// settings. The legacy app also wrote geoLocation/elevation/dateTaken/
/// northRotation; PanoOne emits none of those tags yet, so only the four it can
/// honour are exposed. Defaults match the legacy app (all on).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PanoramaMetadataOptions {
    /// GPano XMP packet (`savingPanoramas.metadata.xmp360`).
    pub xmp360: bool,
    /// Panorama ID in EXIF ImageID (`...metadata.panoId`).
    pub pano_id: bool,
    /// EXIF Copyright (`...metadata.copyright`).
    pub copyright: bool,
    /// EXIF Software/ProcessingSoftware and the downloader comment
    /// (`...metadata.software`).
    pub software: bool,
}

impl Default for PanoramaMetadataOptions {
    fn default() -> Self {
        Self {
            xmp360: true,
            pano_id: true,
            copyright: true,
            software: true,
        }
    }
}

impl PanoramaMetadataOptions {
    /// True when no EXIF tag would be written.
    pub fn exif_is_empty(&self) -> bool {
        !self.pano_id && !self.copyright && !self.software
    }

    /// True when neither an EXIF nor an XMP segment would be written.
    pub fn is_empty(&self) -> bool {
        self.exif_is_empty() && !self.xmp360
    }
}

/// Append an APP<marker> segment (JPEG marker 0xE1 for APP1).
fn app1_segment(payload: &[u8]) -> Vec<u8> {
    let mut segment = Vec::with_capacity(payload.len() + 4);
    segment.push(0xFF);
    segment.push(0xE1);
    segment.extend_from_slice(&((payload.len() + 2) as u16).to_be_bytes());
    segment.extend_from_slice(payload);
    segment
}

fn push_ascii_entry(entries: &mut Vec<u8>, tag: u16, text: &[u8], value_offset: u32) {
    entries.extend_from_slice(&tag.to_be_bytes());
    entries.extend_from_slice(&2u16.to_be_bytes());
    entries.extend_from_slice(&(text.len() as u32).to_be_bytes());
    entries.extend_from_slice(&value_offset.to_be_bytes());
}

fn push_long_entry(entries: &mut Vec<u8>, tag: u16, value: u32) {
    entries.extend_from_slice(&tag.to_be_bytes());
    entries.extend_from_slice(&4u16.to_be_bytes());
    entries.extend_from_slice(&1u32.to_be_bytes());
    entries.extend_from_slice(&value.to_be_bytes());
}

/// Build the `Exif\0\0` + TIFF payload exactly like the shipped writer, honouring
/// the metadata switches. With every switch on the bytes match the 4.2.2 output.
pub fn build_exif_payload(
    panoid: &str,
    creator: &str,
    image_number: u32,
    options: &PanoramaMetadataOptions,
) -> Vec<u8> {
    let processing_software: &[u8] = concat!("PanoOne ", env!("CARGO_PKG_VERSION"), "\0").as_bytes();
    let software: &[u8] = b"PanoOne\0";
    let mut image_id = panoid.as_bytes().to_vec();
    image_id.push(0);
    let mut copyright = creator.as_bytes().to_vec();
    copyright.push(0);
    let mut user_comment =
        format!("Downloaded with PanoOne. Panorama ID: {panoid}").into_bytes();
    user_comment.push(0);

    // IFD0: sorted ASCII tags, then the inline LONG ImageNumber, then the ExifTag
    // pointer appended last (the official writer's quirk).
    let mut ascii: Vec<(u16, &[u8])> = Vec::with_capacity(4);
    if options.software {
        ascii.push((11, processing_software));
        ascii.push((305, software));
    }
    if options.pano_id {
        ascii.push((32781, &image_id));
    }
    if options.copyright {
        ascii.push((33432, &copyright));
    }
    let include_exif_ifd = options.software;

    let ifd0_entries = ascii.len() + 1 + usize::from(include_exif_ifd);
    let ifd0_value_bytes: usize = ascii.iter().map(|(_, value)| value.len()).sum();
    let ifd0_end = 8 + 2 + ifd0_entries * 12 + 4;
    let exif_ifd_offset = (ifd0_end + ifd0_value_bytes) as u32;
    let sub_ifd_bytes = if include_exif_ifd { 2 + 12 + user_comment.len() } else { 0 };

    let mut payload = Vec::with_capacity(ifd0_end + ifd0_value_bytes + sub_ifd_bytes);
    payload.extend_from_slice(b"Exif\0\0");
    payload.extend_from_slice(b"MM\0\x2a\0\0\0\x08");

    let mut entries = Vec::with_capacity(ifd0_entries * 12);
    // Offsets are relative to the TIFF header (after "Exif\0\0").
    let mut value_offset = ifd0_end as u32;
    for (tag, value) in &ascii {
        push_ascii_entry(&mut entries, *tag, value, value_offset);
        value_offset += value.len() as u32;
    }
    push_long_entry(&mut entries, 37393, image_number);
    if include_exif_ifd {
        push_long_entry(&mut entries, 34665, exif_ifd_offset);
    }

    payload.extend_from_slice(&(ifd0_entries as u16).to_be_bytes());
    payload.extend_from_slice(&entries);
    payload.extend_from_slice(&0u32.to_be_bytes()); // next IFD

    for (_, value) in &ascii {
        payload.extend_from_slice(value);
    }

    if include_exif_ifd {
        // Exif sub-IFD: one UserComment entry, data immediately after the entry
        // (the shipped writer emits no next-IFD pointer for sub-IFDs).
        payload.extend_from_slice(&1u16.to_be_bytes());
        payload.extend_from_slice(&37510u16.to_be_bytes());
        payload.extend_from_slice(&2u16.to_be_bytes());
        payload.extend_from_slice(&(user_comment.len() as u32).to_be_bytes());
        payload.extend_from_slice(&(exif_ifd_offset + 2 + 12).to_be_bytes());
        payload.extend_from_slice(&user_comment);
    }
    payload
}

/// Build the XMP APP1 payload (header + GPano packet) for a stitched panorama.
pub fn build_xmp_payload(width: u32, height: u32) -> Vec<u8> {
    let packet = format!(
        "<?xpacket begin=\"\u{FEFF}\" id=\"W5M0MpCehiHzreSzNTczkc9d\"?>\n<x:xmpmeta xmlns:x=\"adobe:ns:meta/\">\n  <rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\n    <rdf:Description rdf:about=\"\"\n      xmlns:GPano=\"http://ns.google.com/photos/1.0/panorama/\"\n      GPano:FullPanoHeightPixels=\"{height}\"\n      GPano:FullPanoWidthPixels=\"{width}\"\n      GPano:ProjectionType=\"equirectangular\"\n      GPano:UsePanoramaViewer=\"True\" />\n  </rdf:RDF>\n</x:xmpmeta>\n<?xpacket end=\"w\"?>"
    );
    let mut payload = Vec::with_capacity(packet.len() + 30);
    payload.extend_from_slice(b"http://ns.adobe.com/xap/1.0/\0");
    payload.extend_from_slice(packet.as_bytes());
    payload
}

/// Insert XMP + Exif APP1 segments the same way the shipped app does.
pub fn inject_panorama_metadata(
    jpeg: &[u8],
    panoid: &str,
    creator: &str,
    image_number: u32,
    width: u32,
    height: u32,
    options: &PanoramaMetadataOptions,
) -> Option<Vec<u8>> {
    if options.is_empty() || jpeg.len() < 2 || jpeg[0] != 0xFF || jpeg[1] != 0xD8 {
        return None;
    }
    let xmp = if options.xmp360 {
        app1_segment(&build_xmp_payload(width, height))
    } else {
        Vec::new()
    };
    let exif = if options.exif_is_empty() {
        Vec::new()
    } else {
        app1_segment(&build_exif_payload(panoid, creator, image_number, options))
    };
    let mut output = Vec::with_capacity(jpeg.len() + xmp.len() + exif.len());
    output.extend_from_slice(&jpeg[..2]);
    output.extend_from_slice(&xmp);
    output.extend_from_slice(&exif);
    output.extend_from_slice(&jpeg[2..]);
    Some(output)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn unhex(text: &str) -> Vec<u8> {
        let cleaned: String = text.chars().filter(|character| character.is_ascii_hexdigit()).collect();
        (0..cleaned.len() / 2)
            .map(|index| u8::from_str_radix(&cleaned[index * 2..index * 2 + 2], 16).unwrap())
            .collect()
    }

    #[test]
    fn exif_payload_keeps_the_reference_layout_with_panoone_branding() {
        let payload = build_exif_payload("PvLFlhzF74MxJiSBxPUXKA", "Google", 0, &PanoramaMetadataOptions::default());
        // TIFF header: "Exif\0\0" + big-endian MM + 0x002a + IFD0 offset 8.
        assert_eq!(&payload[0..10], b"Exif\0\0MM\0\x2a");
        assert_eq!(u32::from_be_bytes([payload[10], payload[11], payload[12], payload[13]]), 8);
        // Six IFD0 entries in the reference tag order.
        assert_eq!(ifd0_tags(&payload), vec![11, 305, 32781, 33432, 37393, 34665]);
        // The first value starts right after IFD0 (8 + 2 + 6*12 + 4 = 86).
        assert_eq!(u32::from_be_bytes([payload[24], payload[25], payload[26], payload[27]]), 86);
        // The ExifTag pointer leads to a one-entry sub-IFD holding UserComment.
        let exif_pointer = u32::from_be_bytes([payload[84], payload[85], payload[86], payload[87]]) as usize;
        assert!(exif_pointer > 86, "ExifTag pointer should point past IFD0: {exif_pointer}");
        let sub_ifd = 6 + exif_pointer;
        assert_eq!(u16::from_be_bytes([payload[sub_ifd], payload[sub_ifd + 1]]), 1);
        assert_eq!(u16::from_be_bytes([payload[sub_ifd + 2], payload[sub_ifd + 3]]), 37510);
        // Branding is PanoOne, not the upstream tool.
        let text = String::from_utf8_lossy(&payload);
        assert!(text.contains(concat!("PanoOne ", env!("CARGO_PKG_VERSION"))));
        assert!(text.contains("Downloaded with PanoOne. Panorama ID: PvLFlhzF74MxJiSBxPUXKA"));
        assert!(!text.contains("svd360"));
        assert!(!text.contains("Street View Download 360"));
    }

    #[test]
    fn xmp_payload_matches_official_sample() {
        let expected = unhex(concat!(
            "687474703a2f2f6e732e61646f62652e636f6d2f7861702f312e302f003c3f787061636b657420626567",
            "696e3d22efbbbf222069643d2257354d304d7043656869487a7265537a4e54637a6b633964223f3e0a3c",
            "783a786d706d65746120786d6c6e733a783d2261646f62653a6e733a6d6574612f223e0a20203c726466",
            "3a52444620786d6c6e733a7264663d22687474703a2f2f7777772e77332e6f72672f313939392f3032",
            "2f32322d7264662d73796e7461782d6e7323223e0a202020203c7264663a4465736372697074696f6e20",
            "7264663a61626f75743d22220a202020202020786d6c6e733a4750616e6f3d22687474703a2f2f6e732e",
            "676f6f676c652e636f6d2f70686f746f732f312e302f70616e6f72616d612f220a202020202020475061",
            "6e6f3a46756c6c50616e6f486569676874506978656c733d2231363634220a2020202020204750616e6f",
            "3a46756c6c50616e6f5769647468506978656c733d2233333238220a2020202020204750616e6f3a5072",
            "6f6a656374696f6e547970653d226571756972656374616e67756c6172220a2020202020204750616e6f",
            "3a55736550616e6f72616d615669657765723d225472756522202f3e0a20203c2f7264663a5244463e0a",
            "3c2f783a786d706d6574613e0a3c3f787061636b657420656e643d2277223f3e"
        ));
        let actual = build_xmp_payload(3328, 1664);
        if actual != expected {
            let diff = actual.iter().zip(expected.iter()).position(|(left, right)| left != right).unwrap_or(0);
            let start = diff.saturating_sub(40);
            panic!(
                "XMP mismatch: len {} vs {}, first diff at {:?}\nactual: {:?}\nexpected: {:?}",
                actual.len(),
                expected.len(),
                diff,
                String::from_utf8_lossy(&actual[start..]),
                String::from_utf8_lossy(&expected[start..])
            );
        }
    }

    #[test]
    fn injection_places_both_app1_segments_before_encoder_segments() {
        let jpeg = [0xFF, 0xD8, 0xFF, 0xDB, 0x00, 0x02, 0xFF, 0xD9];
        let injected = inject_panorama_metadata(
            &jpeg,
            "PvLFlhzF74MxJiSBxPUXKA",
            "Google",
            0,
            832,
            416,
            &PanoramaMetadataOptions::default(),
        )
        .unwrap();
        assert_eq!(&injected[0..2], &[0xFF, 0xD8]);
        assert_eq!(&injected[2..4], &[0xFF, 0xE1]);
        assert_eq!(&injected[injected.len() - jpeg.len() + 2..], &jpeg[2..]);
    }

    /// IFD0 entry count lives right after the TIFF header (6-byte "Exif\0\0",
    /// then "MM", 0x002a, the IFD0 offset and the entry count).
    fn ifd0_entry_count(payload: &[u8]) -> u16 {
        u16::from_be_bytes([payload[14], payload[15]])
    }

    /// Tags of the IFD0 entries, in file order.
    fn ifd0_tags(payload: &[u8]) -> Vec<u16> {
        let count = ifd0_entry_count(payload) as usize;
        (0..count)
            .map(|index| {
                let at = 16 + index * 12;
                u16::from_be_bytes([payload[at], payload[at + 1]])
            })
            .collect()
    }

    #[test]
    fn all_switches_off_writes_nothing() {
        let jpeg = [0xFF, 0xD8, 0xFF, 0xD9];
        let options = PanoramaMetadataOptions {
            xmp360: false,
            pano_id: false,
            copyright: false,
            software: false,
        };
        assert!(options.is_empty());
        assert_eq!(inject_panorama_metadata(&jpeg, "abc", "Google", 0, 8, 4, &options), None);
    }

    #[test]
    fn software_switch_drops_software_tags_and_the_comment_ifd() {
        let all_on = build_exif_payload("Pano0", "Google", 0, &PanoramaMetadataOptions::default());
        let off = build_exif_payload(
            "Pano0",
            "Google",
            0,
            &PanoramaMetadataOptions { software: false, ..PanoramaMetadataOptions::default() },
        );
        assert_eq!(ifd0_tags(&all_on), vec![11, 305, 32781, 33432, 37393, 34665]);
        // Software(11) + ProcessingSoftware(305) + ExifTag pointer(34665) disappear.
        assert_eq!(ifd0_tags(&off), vec![32781, 33432, 37393]);
        assert_eq!(ifd0_entry_count(&off), 3);
    }

    #[test]
    fn pano_id_and_copyright_switches_drop_only_their_tags() {
        let options = PanoramaMetadataOptions {
            pano_id: false,
            copyright: false,
            ..PanoramaMetadataOptions::default()
        };
        let payload = build_exif_payload("Pano0", "Google", 7, &options);
        assert_eq!(ifd0_tags(&payload), vec![11, 305, 37393, 34665]);
    }

    #[test]
    fn xmp_switch_only_emits_the_exif_segment() {
        let jpeg = [0xFF, 0xD8, 0xFF, 0xD9];
        let options = PanoramaMetadataOptions { xmp360: false, ..PanoramaMetadataOptions::default() };
        let injected = inject_panorama_metadata(&jpeg, "Pano0", "Google", 0, 8, 4, &options).unwrap();
        assert_eq!(&injected[0..2], &[0xFF, 0xD8]);
        assert_eq!(&injected[2..4], &[0xFF, 0xE1]);
        assert!(!injected.windows(5).any(|window| window == b"GPano".as_slice()));
        assert!(injected.windows(6).any(|window| window == b"Exif\0\0".as_slice()));
    }
}
