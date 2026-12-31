use crate::icon_style::IconStyle;
use crate::tray::IconState;
use tray_icon::Icon;

const VORTEX_GREEN: &[u8] = include_bytes!("../assets/icons/vortex-green-32.rgba");
const VORTEX_AMBER: &[u8] = include_bytes!("../assets/icons/vortex-amber-32.rgba");
const VORTEX_GRAY: &[u8] = include_bytes!("../assets/icons/vortex-gray-32.rgba");
const VORTEX_RED: &[u8] = include_bytes!("../assets/icons/vortex-red-32.rgba");
const TINT_GREEN: &[u8] = include_bytes!("../assets/icons/tint-green-32.rgba");
const TINT_AMBER: &[u8] = include_bytes!("../assets/icons/tint-amber-32.rgba");
const TINT_GRAY: &[u8] = include_bytes!("../assets/icons/tint-gray-32.rgba");
const TINT_RED: &[u8] = include_bytes!("../assets/icons/tint-red-32.rgba");
const BADGE_GREEN: &[u8] = include_bytes!("../assets/icons/badge-green-32.rgba");
const BADGE_AMBER: &[u8] = include_bytes!("../assets/icons/badge-amber-32.rgba");
const BADGE_GRAY: &[u8] = include_bytes!("../assets/icons/badge-gray-32.rgba");
const BADGE_RED: &[u8] = include_bytes!("../assets/icons/badge-red-32.rgba");
pub const ICON_SIZE: u32 = 32;
pub const PREVIEW_DARK: [u8; 3] = [0x20, 0x20, 0x20];
pub const PREVIEW_LIGHT: [u8; 3] = [0xf3, 0xf3, 0xf3];

pub fn icon_bytes(style: IconStyle, state: IconState) -> &'static [u8] {
    match (style, state) {
        (IconStyle::Vortex, IconState::Green) => VORTEX_GREEN,
        (IconStyle::Vortex, IconState::Amber) => VORTEX_AMBER,
        (IconStyle::Vortex, IconState::Gray) => VORTEX_GRAY,
        (IconStyle::Vortex, IconState::Red) => VORTEX_RED,
        (IconStyle::ColoredGlyph, IconState::Green) => TINT_GREEN,
        (IconStyle::ColoredGlyph, IconState::Amber) => TINT_AMBER,
        (IconStyle::ColoredGlyph, IconState::Gray) => TINT_GRAY,
        (IconStyle::ColoredGlyph, IconState::Red) => TINT_RED,
        (IconStyle::OriginalWithDot, IconState::Green) => BADGE_GREEN,
        (IconStyle::OriginalWithDot, IconState::Amber) => BADGE_AMBER,
        (IconStyle::OriginalWithDot, IconState::Gray) => BADGE_GRAY,
        (IconStyle::OriginalWithDot, IconState::Red) => BADGE_RED,
    }
}

pub fn icon_for(style: IconStyle, state: IconState) -> Icon {
    Icon::from_rgba(icon_bytes(style, state).to_vec(), ICON_SIZE, ICON_SIZE).expect("embedded RGBA icon")
}

pub fn scale_rgba_nearest(src: &[u8], src_w: u32, src_h: u32, out_w: u32, out_h: u32) -> Vec<u8> {
    let mut out = vec![0u8; (out_w * out_h * 4) as usize];
    if src_w == 0 || src_h == 0 || out_w == 0 || out_h == 0 { return out; }
    for y in 0..out_h {
        let sy = ((y as u64 * src_h as u64) / out_h as u64).min(src_h as u64 - 1) as u32;
        for x in 0..out_w {
            let sx = ((x as u64 * src_w as u64) / out_w as u64).min(src_w as u64 - 1) as u32;
            let s = ((sy * src_w + sx) * 4) as usize;
            let d = ((y * out_w + x) * 4) as usize;
            out[d..d + 4].copy_from_slice(&src[s..s + 4]);
        }
    }
    out
}

pub fn composite_rgba_on_surface(rgba: &[u8], src_w: u32, src_h: u32, background: [u8; 3], out_size: u32) -> Vec<u8> {
    let scaled = scale_rgba_nearest(rgba, src_w, src_h, out_size, out_size);
    let mut out = vec![0u8; (out_size * out_size * 3) as usize];
    for i in 0..(out_size * out_size) as usize {
        let a = scaled[i * 4 + 3] as u32;
        let ia = 255 - a;
        for c in 0..3 {
            let v = (scaled[i * 4 + c] as u32 * a + background[c] as u32 * ia + 127) / 255;
            out[i * 3 + c] = v as u8;
        }
    }
    out
}

pub fn preview_on_surface(style: IconStyle, state: IconState, background: [u8; 3], out_size: u32) -> Vec<u8> {
    composite_rgba_on_surface(icon_bytes(style, state), ICON_SIZE, ICON_SIZE, background, out_size)
}

#[cfg(test)]
mod tests {
    use super::*;
    const ORIGINAL: &[u8] = include_bytes!("../assets/icons/original-32.rgba");
    #[test]
    fn style_a_and_b_map_to_distinct_assets_for_every_state_and_preserve_alpha() {
        for state in [IconState::Green, IconState::Amber, IconState::Gray, IconState::Red] {
            let a = icon_bytes(IconStyle::ColoredGlyph, state);
            let b = icon_bytes(IconStyle::OriginalWithDot, state);
            assert_eq!(a.len(), 4096); assert_eq!(b.len(), 4096); assert_ne!(a, b);
            for i in (0..4096).step_by(4) {
                assert_eq!(a[i + 3], ORIGINAL[i + 3], "A alpha silhouette {state:?}");
                let px = (i / 4) % 32;
                let py = (i / 4) / 32;
                if !(px >= 17 && py >= 17) {
                    assert_eq!(b[i + 3], ORIGINAL[i + 3], "B original alpha outside dot badge {state:?}");
                }
            }
            assert_eq!(b[3], 0, "B is transparent, no app tile");
            let unmodified = (8 * 32 + 8) * 4;
            assert_eq!(&b[unmodified..unmodified + 4], &ORIGINAL[unmodified..unmodified + 4]);
        }
        // A center takes the status color; B center stays original glyph and the dot sits at the badge.
        let ag = icon_bytes(IconStyle::ColoredGlyph, IconState::Green); let c = (16 * 32 + 16) * 4;
        assert_eq!([ag[c], ag[c + 1], ag[c + 2]], [24, 158, 84]);
        let bg = icon_bytes(IconStyle::OriginalWithDot, IconState::Green); let dot = (23 * 32 + 23) * 4;
        let rgb = [bg[dot], bg[dot + 1], bg[dot + 2]];
        assert!(rgb[1] as i32 - rgb[0] as i32 > 30 && rgb[1] as i32 - rgb[2] as i32 > 30, "B green dot {rgb:?}");
    }
    #[test]
    fn vortex_states_keep_one_silver_silhouette_and_change_only_the_status_dot() {
        let green = icon_bytes(IconStyle::Vortex, IconState::Green);
        for state in [IconState::Green, IconState::Amber, IconState::Gray, IconState::Red] {
            let bytes = icon_bytes(IconStyle::Vortex, state);
            assert_eq!(bytes.len(), 4096);
            for i in (0..4096).step_by(4) {
                assert_eq!(bytes[i + 3], green[i + 3], "Vortex alpha silhouette must not change with status: {state:?}");
            }
            assert_eq!(bytes[3], 0, "Vortex tray glyph is standalone, not the app tile");
            assert_ne!(bytes, icon_bytes(IconStyle::Vortex, if state == IconState::Green { IconState::Red } else { IconState::Green }));
        }
        let dot = (25 * 32 + 24) * 4;
        let g = &icon_bytes(IconStyle::Vortex, IconState::Green)[dot..dot + 3];
        let a = &icon_bytes(IconStyle::Vortex, IconState::Amber)[dot..dot + 3];
        let y = &icon_bytes(IconStyle::Vortex, IconState::Gray)[dot..dot + 3];
        let red_dot = &icon_bytes(IconStyle::Vortex, IconState::Red)[dot..dot + 3];
        let red = icon_bytes(IconStyle::Vortex, IconState::Red);
        assert!(g[1] > g[0] as u8 + 80 && g[1] > g[2] as u8 + 80, "green dot {g:?}");
        assert!(a[0] > a[2] as u8 + 80 && a[1] > a[2] as u8 + 80, "amber dot {a:?}");
        assert!(y[0] == y[1] && y[1] == y[2], "neutral gray dot {y:?}");
        assert!(red_dot[0] > red_dot[1] as u8 + 80 && red_dot[0] > red_dot[2] as u8 + 80, "red dot {red_dot:?}");
        // The metallic swirl itself is shared; only the bottom-right indicator differs.
        for i in (0..4096).step_by(4) {
            let px = i / 4;
            if !(16..=28).contains(&(px % 32)) || !(19..=29).contains(&(px / 32)) {
                assert_eq!(&green[i..i + 3], &red[i..i + 3], "swirl byte {i} must stay silver");
            }
        }
    }
    #[test]
    fn compositor_scales_and_blends_for_dark_and_light_previews() {
        let dark = preview_on_surface(IconStyle::ColoredGlyph, IconState::Green, PREVIEW_DARK, 96);
        let light = preview_on_surface(IconStyle::ColoredGlyph, IconState::Green, PREVIEW_LIGHT, 96);
        assert_eq!(dark.len(), 96 * 96 * 3); assert_eq!(light.len(), 96 * 96 * 3);
        assert_eq!(&dark[0..3], &PREVIEW_DARK); assert_eq!(&light[0..3], &PREVIEW_LIGHT);
        assert!(dark.chunks_exact(3).any(|p| p[1] as i32 > p[0] as i32 + 20), "green pixels survive scaling");
        assert_ne!(dark, light);
        let small = preview_on_surface(IconStyle::OriginalWithDot, IconState::Green, PREVIEW_DARK, 16);
        assert_eq!(small.len(), 16 * 16 * 3);
        let scaled = scale_rgba_nearest(ORIGINAL, 32, 32, 16, 16);
        assert_eq!(scaled.len(), 16 * 16 * 4);
        assert_eq!(scaled[0..4], [0, 0, 0, 0]);
    }
}

