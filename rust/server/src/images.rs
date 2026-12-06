//! JPEG/PNG/GIF/WebP and limited AVIF raster for thumbnails and previews.
//!
//! Derived WebP is lossless, so compressed bytes differ from Sharp quality 75.
//! Callers compare dimensions, orientation, and stripped metadata.
//!
//! AVIF never uses `image::codecs::avif::AvifDecoder` or `ImageReader`. Those
//! paths construct dav1d with no frame-size limit. The order here is: sniff,
//! read `ispe` ourselves, reject oversized or missing extents, then dav1d with
//! `set_frame_size_limit` and a counting picture allocator.

use std::{
    alloc::{Layout, alloc, dealloc},
    io::Cursor,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
};

use image::{
    DynamicImage, ExtendedColorType, ImageDecoder, ImageFormat,
    codecs::{
        gif::GifDecoder, jpeg::JpegDecoder, png::PngDecoder, webp::WebPDecoder, webp::WebPEncoder,
    },
};

use crate::ApiError;

pub const PIXEL_LIMIT: u64 = 67_108_864;
pub const THUMBNAIL_BYTES: usize = 1024 * 1024;
pub const RASTER_SLOTS: usize = 2;

#[derive(Debug, PartialEq, Eq)]
pub enum RasterError {
    /// Bytes do not match any recognized image container magic.
    NotAnImage,
    /// Recognized image container that the thumbnail decoder does not support.
    UnsupportedFormat { format: &'static str },
    /// Recognized image whose dimensions exceed `PIXEL_LIMIT`.
    PixelLimit {
        format: &'static str,
        width: u32,
        height: u32,
    },
    /// Recognized non-AVIF raster format that failed to decode or re-encode.
    DecodeFailed {
        format: &'static str,
        detail: String,
    },
    /// Malformed, forged, or undecodable AVIF container/frame.
    InvalidAvif { detail: String },
    /// Filesystem I/O failure reading the source file.
    Io,
}

impl RasterError {
    /// Upload paths degrade recognized images that exceed the pixel limit or use
    /// an unsupported/unrecognized codec variant to download-only files. Spoofed
    /// non-images and malformed/forged AVIF stay 415 INVALID_IMAGE.
    pub fn can_degrade_on_upload(&self) -> bool {
        matches!(
            self,
            Self::UnsupportedFormat { .. } | Self::PixelLimit { .. } | Self::DecodeFailed { .. }
        )
    }

    pub fn log(&self, action: &str, declared_mime: Option<&str>) {
        let mime = declared_mime.unwrap_or("-");
        match self {
            Self::NotAnImage => {
                eprintln!("image raster {action}: reason=not_an_image mime={mime}");
            }
            Self::UnsupportedFormat { format } => {
                eprintln!(
                    "image raster {action}: reason=unsupported_format format={format} mime={mime}"
                );
            }
            Self::PixelLimit {
                format,
                width,
                height,
            } => {
                eprintln!(
                    "image raster {action}: reason=pixel_limit format={format} width={width} height={height} limit={PIXEL_LIMIT} mime={mime}"
                );
            }
            Self::DecodeFailed { format, detail } => {
                eprintln!(
                    "image raster {action}: reason=decode_failed format={format} mime={mime} err={detail}"
                );
            }
            Self::InvalidAvif { detail } => {
                eprintln!(
                    "image raster {action}: reason=invalid_avif format=avif mime={mime} err={detail}"
                );
            }
            Self::Io => {
                eprintln!("image raster {action}: reason=io_error mime={mime}");
            }
        }
    }
}

impl From<RasterError> for ApiError {
    fn from(_: RasterError) -> Self {
        ApiError::new(415, "INVALID_IMAGE")
    }
}

fn sanitize_detail(value: impl std::fmt::Display) -> String {
    let raw = value.to_string();
    let mut out = String::with_capacity(raw.len().min(160));
    let mut last_space = false;
    for ch in raw.chars() {
        let normalized = if ch.is_control() || ch.is_whitespace() {
            ' '
        } else {
            ch
        };
        if normalized == ' ' {
            if last_space || out.is_empty() {
                continue;
            }
            last_space = true;
        } else {
            last_space = false;
        }
        if out.len() + normalized.len_utf8() > 160 {
            break;
        }
        out.push(normalized);
    }
    out.trim_end().to_owned()
}

fn decode_failed(format: &'static str, error: impl std::fmt::Display) -> RasterError {
    RasterError::DecodeFailed {
        format,
        detail: sanitize_detail(error),
    }
}

fn invalid_avif(error: impl std::fmt::Display) -> RasterError {
    RasterError::InvalidAvif {
        detail: sanitize_detail(error),
    }
}

fn format_name(format: ImageFormat) -> &'static str {
    match format {
        ImageFormat::Jpeg => "jpeg",
        ImageFormat::Png => "png",
        ImageFormat::Gif => "gif",
        ImageFormat::WebP => "webp",
        _ => "unknown",
    }
}

fn detect_supported_still(bytes: &[u8]) -> Option<ImageFormat> {
    if bytes.len() >= 8 && bytes[..8] == [137, 80, 78, 71, 13, 10, 26, 10] {
        return Some(ImageFormat::Png);
    }
    if bytes.len() >= 3 && bytes[0] == 0xff && bytes[1] == 0xd8 && bytes[2] == 0xff {
        return Some(ImageFormat::Jpeg);
    }
    if bytes.len() >= 6 && (&bytes[..6] == b"GIF87a" || &bytes[..6] == b"GIF89a") {
        return Some(ImageFormat::Gif);
    }
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some(ImageFormat::WebP);
    }
    None
}

fn detect_unsupported_image(bytes: &[u8]) -> Option<&'static str> {
    if is_heif(bytes) {
        return Some("heif");
    }
    if bytes.len() >= 14 && &bytes[..2] == b"BM" && bytes[6..10] == [0, 0, 0, 0] {
        return Some("bmp");
    }
    if bytes.len() >= 8 && matches!(&bytes[..4], b"II*\0" | b"MM\0*" | b"II+\0" | b"MM\0+") {
        return Some("tiff");
    }
    if (bytes.len() >= 2 && bytes[..2] == [0xff, 0x0a])
        || (bytes.len() >= 12
            && bytes[..12]
                == [
                    0x00, 0x00, 0x00, 0x0c, 0x4a, 0x58, 0x4c, 0x20, 0x0d, 0x0a, 0x87, 0x0a,
                ])
    {
        return Some("jxl");
    }
    None
}

/// Decode a stored image and encode one WebP fitted inside `edge`.
pub fn derive(bytes: &[u8], edge: u32) -> Result<Vec<u8>, RasterError> {
    if let Some(format) = detect_supported_still(bytes) {
        return derive_still(bytes, format, edge);
    }
    if is_avif(bytes) {
        return derive_avif(bytes, edge);
    }
    if let Some(format) = detect_unsupported_image(bytes) {
        return Err(RasterError::UnsupportedFormat { format });
    }
    Err(RasterError::NotAnImage)
}

pub fn derive_file(path: &std::path::Path, edge: u32) -> Result<Vec<u8>, RasterError> {
    let bytes = std::fs::read(path).map_err(|_| RasterError::Io)?;
    derive(&bytes, edge)
}

fn derive_still(bytes: &[u8], format: ImageFormat, edge: u32) -> Result<Vec<u8>, RasterError> {
    let name = format_name(format);
    let orientation = read_orientation(bytes);
    let image = decode_still(bytes, format)?;
    let oriented = apply_orientation(image, orientation);
    encode_fitted(&oriented, edge, name)
}

fn decode_still(bytes: &[u8], format: ImageFormat) -> Result<DynamicImage, RasterError> {
    let name = format_name(format);
    let cursor = Cursor::new(bytes);
    match format {
        ImageFormat::Jpeg => {
            let decoder = JpegDecoder::new(cursor).map_err(|err| decode_failed(name, err))?;
            finish_still(decoder, name)
        }
        ImageFormat::Png => {
            let decoder = PngDecoder::new(cursor).map_err(|err| decode_failed(name, err))?;
            finish_still(decoder, name)
        }
        ImageFormat::Gif => {
            let decoder = GifDecoder::new(cursor).map_err(|err| decode_failed(name, err))?;
            finish_still(decoder, name)
        }
        ImageFormat::WebP => {
            let decoder = WebPDecoder::new(cursor).map_err(|err| decode_failed(name, err))?;
            finish_still(decoder, name)
        }
        _ => Err(RasterError::NotAnImage),
    }
}

fn finish_still(
    decoder: impl ImageDecoder,
    format: &'static str,
) -> Result<DynamicImage, RasterError> {
    let (width, height) = decoder.dimensions();
    if width == 0 || height == 0 {
        return Err(RasterError::DecodeFailed {
            format,
            detail: "zero dimensions".into(),
        });
    }
    if u64::from(width) * u64::from(height) > PIXEL_LIMIT {
        return Err(RasterError::PixelLimit {
            format,
            width,
            height,
        });
    }
    DynamicImage::from_decoder(decoder).map_err(|err| decode_failed(format, err))
}

fn read_orientation(bytes: &[u8]) -> u32 {
    let mut cursor = Cursor::new(bytes);
    let Ok(exif) = exif::Reader::new().read_from_container(&mut cursor) else {
        return 1;
    };
    exif.get_field(exif::Tag::Orientation, exif::In::PRIMARY)
        .and_then(|field| field.value.get_uint(0))
        .filter(|value| (1..=8).contains(value))
        .unwrap_or(1)
}

fn apply_orientation(image: DynamicImage, orientation: u32) -> DynamicImage {
    match orientation {
        2 => image.fliph(),
        3 => image.rotate180(),
        4 => image.flipv(),
        5 => image.rotate90().fliph(),
        6 => image.rotate90(),
        7 => image.rotate270().fliph(),
        8 => image.rotate270(),
        _ => image,
    }
}

fn encode_fitted(
    image: &DynamicImage,
    edge: u32,
    format: &'static str,
) -> Result<Vec<u8>, RasterError> {
    let (width, height) = fit_inside(image.width(), image.height(), edge);
    let fitted = if width == image.width() && height == image.height() {
        image.clone()
    } else {
        image.resize_exact(width, height, image::imageops::FilterType::Lanczos3)
    };
    encode_webp(&fitted, format)
}

pub fn fit_inside(width: u32, height: u32, edge: u32) -> (u32, u32) {
    if width == 0 || height == 0 || edge == 0 {
        return (1, 1);
    }
    if width <= edge && height <= edge {
        return (width, height);
    }
    if width >= height {
        let out_h = (u64::from(height) * u64::from(edge) + u64::from(width) / 2) / u64::from(width);
        (edge, u32::try_from(out_h).unwrap_or(1).max(1))
    } else {
        let out_w =
            (u64::from(width) * u64::from(edge) + u64::from(height) / 2) / u64::from(height);
        (u32::try_from(out_w).unwrap_or(1).max(1), edge)
    }
}

fn encode_webp(image: &DynamicImage, format: &'static str) -> Result<Vec<u8>, RasterError> {
    let rgba = image.to_rgba8();
    let mut output = Vec::new();
    WebPEncoder::new_lossless(&mut output)
        .encode(
            rgba.as_raw(),
            rgba.width(),
            rgba.height(),
            ExtendedColorType::Rgba8,
        )
        .map_err(|err| {
            if format == "avif" {
                invalid_avif(err)
            } else {
                decode_failed(format, err)
            }
        })?;
    Ok(output)
}

fn ftyp_brands(bytes: &[u8]) -> Option<(&[u8], &[u8])> {
    if bytes.len() < 12 || &bytes[4..8] != b"ftyp" {
        return None;
    }
    let major = &bytes[8..12];
    let size = u32::from_be_bytes(bytes[0..4].try_into().unwrap_or([0; 4])) as usize;
    let end = if size == 0 {
        bytes.len()
    } else {
        size.min(bytes.len())
    };
    let compatible = if end >= 16 { &bytes[16..end] } else { &[] };
    Some((major, compatible))
}

pub fn is_avif(bytes: &[u8]) -> bool {
    let Some((major, compatible)) = ftyp_brands(bytes) else {
        return false;
    };
    if matches!(major, b"avif" | b"avis") {
        return true;
    }
    compatible
        .chunks_exact(4)
        .any(|brand| brand == b"avif" || brand == b"avis")
}

fn is_heif(bytes: &[u8]) -> bool {
    let Some((major, compatible)) = ftyp_brands(bytes) else {
        return false;
    };
    let is_brand = |brand: &[u8]| {
        matches!(
            brand,
            b"heic"
                | b"heix"
                | b"hevc"
                | b"hevx"
                | b"heim"
                | b"heis"
                | b"hevm"
                | b"hevs"
                | b"mif1"
                | b"msf1"
        )
    };
    is_brand(major) || compatible.chunks_exact(4).any(is_brand)
}

fn derive_avif(bytes: &[u8], edge: u32) -> Result<Vec<u8>, RasterError> {
    let extents = match ispe_extents(bytes) {
        Ok(extents) if !extents.is_empty() => extents,
        _ => {
            reject_avif(0, "ispe");
            return Err(invalid_avif("missing or invalid ispe"));
        }
    };
    for &(width, height) in &extents {
        if width == 0 || height == 0 {
            reject_avif(0, "ispe");
            return Err(invalid_avif("zero ispe extent"));
        }
        if u64::from(width) * u64::from(height) > PIXEL_LIMIT {
            reject_avif(0, "ispe");
            return Err(RasterError::PixelLimit {
                format: "avif",
                width,
                height,
            });
        }
    }

    let parsed = mp4parse::read_avif(&mut Cursor::new(bytes), mp4parse::ParseStrictness::Normal)
        .map_err(invalid_avif)?;
    let color = parsed
        .primary_item_coded_data()
        .ok_or_else(|| invalid_avif("missing primary item"))?
        .to_vec();
    let alpha = parsed.alpha_item_coded_data().map(|bytes| bytes.to_vec());
    let rotation = parsed
        .image_rotation()
        .unwrap_or(mp4parse::ImageRotation::D0);
    let premultiplied = parsed.premultiplied_alpha;
    drop(parsed);

    let allocations = Arc::new(AtomicUsize::new(0));
    let picture = match decode_av1(color, &allocations) {
        Ok(picture) => picture,
        Err(error) => {
            reject_avif(
                allocations.load(Ordering::SeqCst),
                &format!("dav1d {error}"),
            );
            return Err(invalid_avif(format!("dav1d {error}")));
        }
    };
    if !eight_bit(&picture) || !pixels_allowed(picture.width(), picture.height()) {
        reject_avif(allocations.load(Ordering::SeqCst), "decoded-extent");
        return Err(invalid_avif("decoded-extent"));
    }
    let alpha_picture = if let Some(alpha) = alpha {
        match decode_av1(alpha, &allocations) {
            Ok(picture) => Some(picture),
            Err(error) => {
                reject_avif(
                    allocations.load(Ordering::SeqCst),
                    &format!("alpha {error}"),
                );
                return Err(invalid_avif(format!("alpha {error}")));
            }
        }
    } else {
        None
    };
    let rgba = yuv_to_rgba(&picture, alpha_picture.as_ref(), premultiplied)?;
    let image = rotate_avif(DynamicImage::ImageRgba8(rgba), rotation);
    encode_fitted(&image, edge, "avif")
}

fn pixels_allowed(width: u32, height: u32) -> bool {
    width > 0 && height > 0 && u64::from(width) * u64::from(height) <= PIXEL_LIMIT
}

fn reject_avif(allocations: usize, reason: &str) {
    eprintln!("avif picture allocations={allocations} reason={reason}");
}

fn eight_bit<A: dav1d::PictureAllocator>(picture: &dav1d::Picture<A>) -> bool {
    picture.bits_per_component() == Some(dav1d::BitsPerComponent(8)) && picture.bit_depth() == 8
}

fn decode_av1(
    data: Vec<u8>,
    allocations: &Arc<AtomicUsize>,
) -> Result<dav1d::Picture<CountingAllocator>, dav1d::Error> {
    let mut settings = dav1d::Settings::new();
    settings.set_n_threads(1);
    settings.set_frame_size_limit(u32::try_from(PIXEL_LIMIT).unwrap_or(u32::MAX));
    let mut decoder = dav1d::Decoder::with_settings_and_allocator(
        &settings,
        CountingAllocator {
            calls: Arc::clone(allocations),
        },
    )?;
    let mut payload = Some(data);
    for _ in 0..8 {
        if let Some(buf) = payload.take() {
            match decoder.send_data(buf, None, None, None) {
                Ok(()) => {}
                Err(err) if err.is_again() => {}
                Err(err) => return Err(err),
            }
        } else {
            match decoder.send_pending_data() {
                Ok(()) => {}
                Err(err) if err.is_again() => {}
                Err(err) => return Err(err),
            }
        }
        match decoder.get_picture() {
            Ok(picture) => return Ok(picture),
            Err(err) if err.is_again() => continue,
            Err(err) => return Err(err),
        }
    }
    decoder.flush();
    decoder.get_picture()
}

#[derive(Debug)]
struct CountingAllocator {
    calls: Arc<AtomicUsize>,
}

unsafe impl dav1d::PictureAllocator for CountingAllocator {
    type AllocatorData = [Layout; 2];

    unsafe fn alloc_picture(
        &self,
        pic_params: &dav1d::PictureParameters,
    ) -> Result<dav1d::PictureAllocation<Self::AllocatorData>, dav1d::Error> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        let product = u64::from(pic_params.width()) * u64::from(pic_params.height());
        if product == 0 || product > PIXEL_LIMIT || pic_params.bit_depth() != 8 {
            return Err(dav1d::Error::InvalidArgument);
        }

        fn align(value: usize) -> usize {
            value.div_ceil(128) * 128
        }
        let stride_mult = if pic_params.bit_depth() == 8 { 1 } else { 2 };
        let (stride, height) = match pic_params.pixel_layout() {
            dav1d::PixelLayout::I400 => (
                [align(pic_params.width() as usize) * stride_mult, 0],
                [align(pic_params.height() as usize), 0],
            ),
            dav1d::PixelLayout::I420 => (
                [
                    align(pic_params.width() as usize) * stride_mult,
                    align(pic_params.width().div_ceil(2) as usize) * stride_mult,
                ],
                [
                    align(pic_params.height() as usize),
                    align(pic_params.height().div_ceil(2) as usize),
                ],
            ),
            dav1d::PixelLayout::I422 => (
                [
                    align(pic_params.width() as usize) * stride_mult,
                    align(pic_params.width().div_ceil(2) as usize) * stride_mult,
                ],
                [
                    align(pic_params.height() as usize),
                    align(pic_params.height() as usize),
                ],
            ),
            dav1d::PixelLayout::I444 => (
                [
                    align(pic_params.width() as usize) * stride_mult,
                    align(pic_params.width() as usize) * stride_mult,
                ],
                [
                    align(pic_params.height() as usize),
                    align(pic_params.height() as usize),
                ],
            ),
        };
        let layout_0 = Layout::from_size_align(height[0] * stride[0], dav1d::PICTURE_ALIGNMENT)
            .map_err(|_| dav1d::Error::InvalidArgument)?;
        let data_0 = unsafe { alloc(layout_0) };
        if data_0.is_null() {
            return Err(dav1d::Error::NotEnoughMemory);
        }
        let (layout_1, data_1, data_2) = if stride[1] > 0 {
            let layout_1 =
                match Layout::from_size_align(height[1] * stride[1], dav1d::PICTURE_ALIGNMENT) {
                    Ok(layout) => layout,
                    Err(_) => {
                        unsafe { dealloc(data_0, layout_0) };
                        return Err(dav1d::Error::InvalidArgument);
                    }
                };
            let data_1 = unsafe { alloc(layout_1) };
            let data_2 = unsafe { alloc(layout_1) };
            if data_1.is_null() || data_2.is_null() {
                unsafe {
                    dealloc(data_0, layout_0);
                    if !data_1.is_null() {
                        dealloc(data_1, layout_1);
                    }
                    if !data_2.is_null() {
                        dealloc(data_2, layout_1);
                    }
                }
                return Err(dav1d::Error::NotEnoughMemory);
            }
            (layout_1, data_1, data_2)
        } else {
            (layout_0, std::ptr::null_mut(), std::ptr::null_mut())
        };
        Ok(dav1d::PictureAllocation {
            data: [data_0, data_1, data_2],
            stride: [stride[0] as isize, stride[1] as isize],
            allocator_data: [layout_0, layout_1],
        })
    }

    unsafe fn release_picture(&self, allocation: dav1d::PictureAllocation<Self::AllocatorData>) {
        unsafe {
            dealloc(allocation.data[0], allocation.allocator_data[0]);
            if !allocation.data[1].is_null() {
                dealloc(allocation.data[1], allocation.allocator_data[1]);
                dealloc(allocation.data[2], allocation.allocator_data[1]);
            }
        }
    }
}

fn yuv_to_rgba<A: dav1d::PictureAllocator>(
    picture: &dav1d::Picture<A>,
    alpha: Option<&dav1d::Picture<A>>,
    premultiplied: bool,
) -> Result<image::RgbaImage, RasterError> {
    let width = picture.width();
    let height = picture.height();
    let layout = picture.pixel_layout();
    let matrix = picture.matrix_coefficients();
    let full = picture.color_range() == dav1d::pixel::YUVRange::Full;
    let identity = matrix == dav1d::pixel::MatrixCoefficients::Identity;
    if identity && !matches!(layout, dav1d::PixelLayout::I400 | dav1d::PixelLayout::I444) {
        eprintln!("avif unsupported identity subsampling");
        return Err(invalid_avif("unsupported identity subsampling"));
    }
    let coefficients = if identity {
        None
    } else {
        Some(matrix_coefficients(matrix).ok_or_else(|| {
            eprintln!("avif unsupported matrix {matrix:?}");
            invalid_avif(format!("unsupported matrix {matrix:?}"))
        })?)
    };

    let y = picture.plane(dav1d::PlanarImageComponent::Y);
    let y_stride = picture.stride(dav1d::PlanarImageComponent::Y);
    let (u, v, chroma_stride) = if layout == dav1d::PixelLayout::I400 {
        (None, None, 0)
    } else {
        (
            Some(picture.plane(dav1d::PlanarImageComponent::U)),
            Some(picture.plane(dav1d::PlanarImageComponent::V)),
            picture.stride(dav1d::PlanarImageComponent::U),
        )
    };
    let alpha_plane = alpha.map(|picture| picture.plane(dav1d::PlanarImageComponent::Y));
    let alpha_stride = alpha
        .map(|picture| picture.stride(dav1d::PlanarImageComponent::Y))
        .unwrap_or(0);

    let mut rgba = Vec::with_capacity((width as usize) * (height as usize) * 4);
    for row in 0..height {
        for col in 0..width {
            let luma = sample(&y, y_stride, col, row)?;
            let (r, g, b) = if layout == dav1d::PixelLayout::I400 {
                (luma, luma, luma)
            } else if identity {
                let cb = sample(u.as_deref().unwrap_or(&[]), chroma_stride, col, row)?;
                let cr = sample(v.as_deref().unwrap_or(&[]), chroma_stride, col, row)?;
                (cr, luma, cb)
            } else {
                let (cx, cy) = chroma_point(layout, col, row);
                let cb = sample(u.as_deref().unwrap_or(&[]), chroma_stride, cx, cy)?;
                let cr = sample(v.as_deref().unwrap_or(&[]), chroma_stride, cx, cy)?;
                convert_yuv(luma, cb, cr, full, coefficients.unwrap())
            };
            let mut alpha_value = if let Some(plane) = &alpha_plane {
                sample(plane, alpha_stride, col, row)?
            } else {
                255
            };
            let (mut r, mut g, mut b) = (r, g, b);
            if premultiplied && alpha_value > 0 && alpha_value < 255 {
                r = ((u16::from(r) * 255) / u16::from(alpha_value)) as u8;
                g = ((u16::from(g) * 255) / u16::from(alpha_value)) as u8;
                b = ((u16::from(b) * 255) / u16::from(alpha_value)) as u8;
            } else if premultiplied && alpha_value == 0 {
                r = 0;
                g = 0;
                b = 0;
            }
            if alpha.is_none() {
                alpha_value = 255;
            }
            rgba.extend_from_slice(&[r, g, b, alpha_value]);
        }
    }
    image::RgbaImage::from_raw(width, height, rgba)
        .ok_or_else(|| invalid_avif("invalid rgba buffer"))
}

fn chroma_point(layout: dav1d::PixelLayout, x: u32, y: u32) -> (u32, u32) {
    match layout {
        dav1d::PixelLayout::I420 => (x / 2, y / 2),
        dav1d::PixelLayout::I422 => (x / 2, y),
        dav1d::PixelLayout::I444 | dav1d::PixelLayout::I400 => (x, y),
    }
}

fn sample(plane: &[u8], stride: u32, x: u32, y: u32) -> Result<u8, RasterError> {
    let index = (y as usize)
        .checked_mul(stride as usize)
        .and_then(|index| index.checked_add(x as usize))
        .ok_or_else(|| invalid_avif("plane index overflow"))?;
    plane
        .get(index)
        .copied()
        .ok_or_else(|| invalid_avif("plane out of bounds"))
}

fn matrix_coefficients(matrix: dav1d::pixel::MatrixCoefficients) -> Option<(f32, f32)> {
    match matrix {
        dav1d::pixel::MatrixCoefficients::BT709 | dav1d::pixel::MatrixCoefficients::Unspecified => {
            Some((0.2126, 0.0722))
        }
        dav1d::pixel::MatrixCoefficients::BT470BG => Some((0.299, 0.114)),
        _ => None,
    }
}

fn convert_yuv(y: u8, cb: u8, cr: u8, full: bool, (kr, kb): (f32, f32)) -> (u8, u8, u8) {
    let (y, cb, cr) = if full {
        (f32::from(y), f32::from(cb) - 128.0, f32::from(cr) - 128.0)
    } else {
        (
            (f32::from(y) - 16.0) * (255.0 / 219.0),
            (f32::from(cb) - 128.0) * (255.0 / 224.0),
            (f32::from(cr) - 128.0) * (255.0 / 224.0),
        )
    };
    let kg = 1.0 - kr - kb;
    let r = y + 2.0 * (1.0 - kr) * cr;
    let b = y + 2.0 * (1.0 - kb) * cb;
    let g = y - (2.0 * kb * (1.0 - kb) / kg) * cb - (2.0 * kr * (1.0 - kr) / kg) * cr;
    (clamp_u8(r), clamp_u8(g), clamp_u8(b))
}

fn clamp_u8(value: f32) -> u8 {
    value.round().clamp(0.0, 255.0) as u8
}

fn rotate_avif(image: DynamicImage, rotation: mp4parse::ImageRotation) -> DynamicImage {
    match rotation {
        mp4parse::ImageRotation::D0 => image,
        mp4parse::ImageRotation::D90 => image.rotate270(),
        mp4parse::ImageRotation::D180 => image.rotate180(),
        mp4parse::ImageRotation::D270 => image.rotate90(),
    }
}

/// Local `ispe` reader. `ImageSpatialExtentsProperty` fields are private, and
/// `primary_item_coded_data` must not run before this check.
pub fn ispe_extents(bytes: &[u8]) -> Result<Vec<(u32, u32)>, ()> {
    let mut found = Vec::new();
    walk_boxes(bytes, &mut found)?;
    Ok(found)
}

fn walk_boxes(bytes: &[u8], found: &mut Vec<(u32, u32)>) -> Result<(), ()> {
    let mut offset = 0;
    while offset + 8 <= bytes.len() {
        let size32 = u32::from_be_bytes(bytes[offset..offset + 4].try_into().unwrap());
        let kind = &bytes[offset + 4..offset + 8];
        let (header, size) = if size32 == 1 {
            if offset + 16 > bytes.len() {
                return Err(());
            }
            let large = u64::from_be_bytes(bytes[offset + 8..offset + 16].try_into().unwrap());
            if large < 16 || large > (bytes.len() - offset) as u64 {
                return Err(());
            }
            (16usize, large as usize)
        } else if size32 == 0 {
            (8usize, bytes.len() - offset)
        } else {
            if size32 < 8 || size32 as usize > bytes.len() - offset {
                return Err(());
            }
            (8usize, size32 as usize)
        };
        let body = &bytes[offset + header..offset + size];
        match kind {
            b"ispe" => found.push(read_ispe(body)?),
            b"meta" => {
                if body.len() < 4 {
                    return Err(());
                }
                walk_boxes(&body[4..], found)?;
            }
            b"iprp" | b"ipco" | b"moov" | b"trak" | b"mdia" | b"minf" | b"stbl" | b"dinf"
            | b"edts" | b"udta" | b"meco" => walk_boxes(body, found)?,
            _ => {}
        }
        offset += size;
    }
    Ok(())
}

fn read_ispe(body: &[u8]) -> Result<(u32, u32), ()> {
    if body.len() < 12 || body[0] != 0 {
        return Err(());
    }
    Ok((
        u32::from_be_bytes(body[4..8].try_into().unwrap()),
        u32::from_be_bytes(body[8..12].try_into().unwrap()),
    ))
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;

    use image::{ImageFormat, RgbImage};

    use super::{PIXEL_LIMIT, RasterError, derive, fit_inside, is_avif, ispe_extents, read_ispe};

    #[test]
    fn fit_matches_reviewed_edges() {
        assert_eq!(fit_inside(500, 400, 320), (320, 256));
        assert_eq!(fit_inside(1500, 3000, 2048), (1024, 2048));
        assert_eq!(fit_inside(48, 24, 2048), (48, 24));
        assert_eq!(fit_inside(24, 48, 2048), (24, 48));
        assert_eq!(fit_inside(8, 4, 2048), (8, 4));
    }

    #[test]
    fn ispe_walker_rejects_over_limit_and_reads_nested_boxes() {
        let ispe = {
            let mut body = vec![0, 0, 0, 0];
            body.extend(8u32.to_be_bytes());
            body.extend(4u32.to_be_bytes());
            box_of(b"ispe", &body)
        };
        let nested = box_of(
            b"meta",
            &[&[0, 0, 0, 0][..], &box_of(b"iprp", &box_of(b"ipco", &ispe))].concat(),
        );
        assert_eq!(ispe_extents(&nested).unwrap(), vec![(8, 4)]);

        let mut allowed = vec![0, 0, 0, 0];
        allowed.extend(8192u32.to_be_bytes());
        allowed.extend(8192u32.to_be_bytes());
        assert_eq!(read_ispe(&allowed).unwrap(), (8192, 8192));
        assert!(u64::from(8192u32) * u64::from(8192u32) <= PIXEL_LIMIT);

        let mut huge = vec![0, 0, 0, 0];
        huge.extend(8193u32.to_be_bytes());
        huge.extend(8193u32.to_be_bytes());
        assert_eq!(read_ispe(&huge).unwrap(), (8193, 8193));
        assert!(u64::from(8193u32) * u64::from(8193u32) > PIXEL_LIMIT);
        assert!(ispe_extents(&[]).unwrap().is_empty());
        assert!(read_ispe(&[0, 0, 0, 0, 0, 0]).is_err());
    }

    #[test]
    fn derives_high_megapixel_jpeg_and_png_up_to_64mp() {
        let mut jpeg_20mp = Vec::new();
        let img = RgbImage::from_pixel(5000, 4000, image::Rgb([30, 120, 210]));
        img.write_to(&mut Cursor::new(&mut jpeg_20mp), ImageFormat::Jpeg)
            .expect("encode 20MP jpeg");
        let thumb = derive(&jpeg_20mp, 320).expect("20MP jpeg should derive thumbnail");
        assert_eq!(&thumb[..4], b"RIFF");
        assert_eq!(&thumb[8..12], b"WEBP");
        let decoded = image::load_from_memory_with_format(&thumb, ImageFormat::WebP).unwrap();
        assert_eq!((decoded.width(), decoded.height()), (320, 256));

        let mut jpeg_long = Vec::new();
        let long_img = RgbImage::from_pixel(1080, 16000, image::Rgb([10, 200, 80]));
        long_img
            .write_to(&mut Cursor::new(&mut jpeg_long), ImageFormat::Jpeg)
            .expect("encode 17.28MP scrolling screenshot");
        let thumb_long = derive(&jpeg_long, 320).expect("scrolling screenshot should derive");
        let decoded_long =
            image::load_from_memory_with_format(&thumb_long, ImageFormat::WebP).unwrap();
        assert_eq!(decoded_long.height(), 320);

        let mut png_64mp = Vec::new();
        let img_64 = image::GrayImage::from_pixel(8192, 8192, image::Luma([128]));
        img_64
            .write_to(&mut Cursor::new(&mut png_64mp), ImageFormat::Png)
            .expect("encode 64MP png");
        let thumb_64 = derive(&png_64mp, 320).expect("64MP png should derive thumbnail");
        let decoded_64 = image::load_from_memory_with_format(&thumb_64, ImageFormat::WebP).unwrap();
        assert_eq!((decoded_64.width(), decoded_64.height()), (320, 320));
    }

    #[test]
    fn classifies_over_64mp_as_degradable_pixel_limit() {
        let png_over = minimal_png_header(8193, 8193);
        let err = derive(&png_over, 320).unwrap_err();
        assert_eq!(
            err,
            RasterError::PixelLimit {
                format: "png",
                width: 8193,
                height: 8193,
            }
        );
        assert!(err.can_degrade_on_upload());

        let jpeg_over = minimal_jpeg_header(8193, 8193);
        let err = derive(&jpeg_over, 320).unwrap_err();
        assert_eq!(
            err,
            RasterError::PixelLimit {
                format: "jpeg",
                width: 8193,
                height: 8193,
            }
        );
        assert!(err.can_degrade_on_upload());

        let avif_over = avif_with_ispe(8193, 8193);
        assert!(is_avif(&avif_over));
        let err = derive(&avif_over, 320).unwrap_err();
        assert_eq!(
            err,
            RasterError::PixelLimit {
                format: "avif",
                width: 8193,
                height: 8193,
            }
        );
        assert!(err.can_degrade_on_upload());
    }

    #[test]
    fn classifies_unsupported_containers_and_undecodable_jpeg_as_degradable() {
        let heic = [
            0, 0, 0, 24, b'f', b't', b'y', b'p', b'h', b'e', b'i', b'c', 0, 0, 0, 0, b'm', b'i',
            b'f', b'1', b'h', b'e', b'i', b'c',
        ];
        let err = derive(&heic, 320).unwrap_err();
        assert_eq!(err, RasterError::UnsupportedFormat { format: "heif" });
        assert!(err.can_degrade_on_upload());

        let mif1_heic = [
            0, 0, 0, 24, b'f', b't', b'y', b'p', b'm', b'i', b'f', b'1', 0, 0, 0, 0, b'm', b'i',
            b'f', b'1', b'h', b'e', b'i', b'c',
        ];
        assert_eq!(
            derive(&mif1_heic, 320).unwrap_err(),
            RasterError::UnsupportedFormat { format: "heif" }
        );

        let bmp = [
            b'B', b'M', 54, 0, 0, 0, 0, 0, 0, 0, 54, 0, 0, 0, 40, 0, 0, 0,
        ];
        assert_eq!(
            derive(&bmp, 320).unwrap_err(),
            RasterError::UnsupportedFormat { format: "bmp" }
        );

        let tiff_le = [b'I', b'I', 42, 0, 8, 0, 0, 0];
        let tiff_be = [b'M', b'M', 0, 42, 0, 0, 0, 8];
        assert_eq!(
            derive(&tiff_le, 320).unwrap_err(),
            RasterError::UnsupportedFormat { format: "tiff" }
        );
        assert_eq!(
            derive(&tiff_be, 320).unwrap_err(),
            RasterError::UnsupportedFormat { format: "tiff" }
        );

        let jxl = [0xff, 0x0a, 0x00, 0x00];
        assert_eq!(
            derive(&jxl, 320).unwrap_err(),
            RasterError::UnsupportedFormat { format: "jxl" }
        );

        // Valid JPEG magic with lossless SOF3 marker unsupported by zune-jpeg.
        let sof3_jpeg = [
            0xff, 0xd8, 0xff, 0xc3, 0x00, 0x0b, 0x08, 0x00, 0x10, 0x00, 0x10, 0x01, 0x01, 0x11,
            0x00, 0xff, 0xd9,
        ];
        let err = derive(&sof3_jpeg, 320).unwrap_err();
        assert!(matches!(
            err,
            RasterError::DecodeFailed { format: "jpeg", .. }
        ));
        assert!(err.can_degrade_on_upload());
    }

    #[test]
    fn rejects_spoofed_non_images_and_invalid_avif_strictly() {
        for payload in [
            b"<svg xmlns=\"http://www.w3.org/2000/svg\"/>".as_slice(),
            b"<html>fake</html>".as_slice(),
            b"not-png".as_slice(),
            b"fake PNG".as_slice(),
            b"broken PNG".as_slice(),
            b"BM is plain text, not a bitmap".as_slice(),
            b"\x00\x00\x00\x14ftypisom\x00\x00\x00\x00isom".as_slice(),
        ] {
            let err = derive(payload, 320).unwrap_err();
            assert_eq!(err, RasterError::NotAnImage, "payload={payload:?}");
            assert!(!err.can_degrade_on_upload());
        }

        let avif_no_ispe = box_of(b"ftyp", b"avif\0\0\0\0mif1avif");
        let err = derive(&avif_no_ispe, 320).unwrap_err();
        assert!(matches!(err, RasterError::InvalidAvif { .. }));
        assert!(!err.can_degrade_on_upload());

        let avif_zero = avif_with_ispe(0, 10);
        let err = derive(&avif_zero, 320).unwrap_err();
        assert!(matches!(err, RasterError::InvalidAvif { .. }));
        assert!(!err.can_degrade_on_upload());
    }

    fn box_of(kind: &[u8; 4], body: &[u8]) -> Vec<u8> {
        let mut out = ((8 + body.len()) as u32).to_be_bytes().to_vec();
        out.extend_from_slice(kind);
        out.extend_from_slice(body);
        out
    }

    fn avif_with_ispe(width: u32, height: u32) -> Vec<u8> {
        let mut ispe_body = vec![0, 0, 0, 0];
        ispe_body.extend(width.to_be_bytes());
        ispe_body.extend(height.to_be_bytes());
        let ispe = box_of(b"ispe", &ispe_body);
        let meta = box_of(
            b"meta",
            &[&[0, 0, 0, 0][..], &box_of(b"iprp", &box_of(b"ipco", &ispe))].concat(),
        );
        [box_of(b"ftyp", b"avif\0\0\0\0mif1avif"), meta].concat()
    }

    fn minimal_png_header(width: u32, height: u32) -> Vec<u8> {
        let mut ihdr = Vec::with_capacity(13);
        ihdr.extend(width.to_be_bytes());
        ihdr.extend(height.to_be_bytes());
        ihdr.extend([8, 2, 0, 0, 0]); // 8-bit RGB
        let mut out = vec![137, 80, 78, 71, 13, 10, 26, 10];
        push_png_chunk(&mut out, b"IHDR", &ihdr);
        push_png_chunk(&mut out, b"IDAT", &[]);
        push_png_chunk(&mut out, b"IEND", &[]);
        out
    }

    fn push_png_chunk(out: &mut Vec<u8>, kind: &[u8; 4], data: &[u8]) {
        out.extend((data.len() as u32).to_be_bytes());
        out.extend(kind);
        out.extend(data);
        out.extend(png_crc(kind, data).to_be_bytes());
    }

    fn png_crc(kind: &[u8; 4], data: &[u8]) -> u32 {
        let mut crc = 0xffff_ffffu32;
        for &byte in kind.iter().chain(data.iter()) {
            crc ^= u32::from(byte);
            for _ in 0..8 {
                crc = if crc & 1 == 1 {
                    (crc >> 1) ^ 0xedb8_8320
                } else {
                    crc >> 1
                };
            }
        }
        !crc
    }

    fn minimal_jpeg_header(width: u16, height: u16) -> Vec<u8> {
        let mut out = Vec::new();
        RgbImage::from_pixel(1, 1, image::Rgb([0, 0, 0]))
            .write_to(&mut Cursor::new(&mut out), ImageFormat::Jpeg)
            .expect("encode 1x1 jpeg");
        // Locate SOF0 (0xFF 0xC0) and patch height/width bytes.
        let mut i = 2;
        while i + 9 < out.len() {
            if out[i] == 0xff && out[i + 1] == 0xc0 {
                out[i + 5..i + 7].copy_from_slice(&height.to_be_bytes());
                out[i + 7..i + 9].copy_from_slice(&width.to_be_bytes());
                return out;
            }
            if out[i] == 0xff && out[i + 1] != 0x00 && out[i + 1] != 0xff {
                let len = u16::from_be_bytes([out[i + 2], out[i + 3]]) as usize;
                i += 2 + len;
            } else {
                i += 1;
            }
        }
        panic!("SOF0 marker not found in encoded JPEG");
    }
}
