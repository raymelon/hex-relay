use crate::icon_renderer::{preview_on_surface, PREVIEW_DARK, PREVIEW_LIGHT};
use crate::icon_style::IconStyle;
use crate::tray::IconState;
use std::cell::RefCell;
use std::ffi::c_void;
use std::ptr;
use std::sync::mpsc::{self, Sender};
use std::thread;
use std::time::Duration;

pub const PICKER_TITLE: &str = "Hex Relay - Icon style";
pub const WM_APP_SAVE_OK: u32 = 0x8001;
pub const WM_APP_SAVE_FAIL: u32 = 0x8002;
pub const SAVE_ERROR_TEXT: &str = "Could not save. Previous icon style restored.";
const WINDOW_W: i32 = 960;
const WINDOW_H: i32 = 640;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PickerEvent { Choose(IconStyle), Save(IconStyle), Cancel }
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PickerReply { Saved, SaveFailed }
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Rect { pub x: i32, pub y: i32, pub w: i32, pub h: i32 }
impl Rect { pub fn contains(self, x: i32, y: i32) -> bool { x >= self.x && x < self.x + self.w && y >= self.y && y < self.y + self.h } }
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PickerLayout { pub card_vortex: Rect, pub card_a: Rect, pub card_b: Rect, pub save: Rect, pub cancel: Rect, pub footer: Rect, pub error: Rect }
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PickerHit { CardVortex, CardA, CardB, Save, Cancel, None }
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PickerAction { None, Select(IconStyle), Save, Cancel }

pub fn layout_for(width: i32, height: i32) -> PickerLayout {
    let margin = 24;
    let card_top = 84;
    let bottom_reserved = 132;
    let gap = 16;
    let card_w = ((width - margin * 2 - gap * 2) / 3).max(180);
    let card_h = (height - card_top - bottom_reserved).max(180);
    let card_vortex = Rect { x: margin, y: card_top, w: card_w, h: card_h };
    let card_a = Rect { x: margin + card_w + gap, y: card_top, w: card_w, h: card_h };
    let card_b = Rect { x: margin + (card_w + gap) * 2, y: card_top, w: card_w, h: card_h };
    let button_w = 104; let button_h = 34; let button_y = (height - button_h - 16).max(card_top + card_h + 8);
    let cancel = Rect { x: width - margin - button_w, y: button_y, w: button_w, h: button_h };
    let save = Rect { x: cancel.x - 12 - button_w, y: button_y, w: button_w, h: button_h };
    let footer = Rect { x: margin, y: (height - 122).max(card_top + card_h + 4), w: width - margin * 2, h: 20 };
    let error = Rect { x: margin, y: footer.y + 22, w: width - margin * 2 - (button_w * 2 + 24), h: 22 };
    PickerLayout { card_vortex, card_a, card_b, save, cancel, footer, error }
}

pub fn hit_test(layout: &PickerLayout, x: i32, y: i32) -> PickerHit {
    if layout.card_vortex.contains(x, y) { PickerHit::CardVortex }
    else if layout.card_a.contains(x, y) { PickerHit::CardA }
    else if layout.card_b.contains(x, y) { PickerHit::CardB }
    else if layout.save.contains(x, y) { PickerHit::Save }
    else if layout.cancel.contains(x, y) { PickerHit::Cancel }
    else { PickerHit::None }
}

pub fn key_action(vk: u32, selected: IconStyle) -> PickerAction {
    // Left/Up move back and Right/Down/Tab/Space move forward through the three style cards.
    match vk {
        0x25 | 0x26 => PickerAction::Select(selected.previous()),
        0x27 | 0x28 | 0x09 | 0x20 => PickerAction::Select(selected.next()),
        0x0D => PickerAction::Save,
        0x1B => PickerAction::Cancel,
        _ => PickerAction::None,
    }
}

pub struct PickerHandle { hwnd: usize }
unsafe impl Send for PickerHandle {}
unsafe impl Sync for PickerHandle {}
impl PickerHandle {
    pub fn is_open(&self) -> bool { unsafe { IsWindow(self.hwnd as HWND) != 0 } }
    pub fn focus(&self) { unsafe { ShowWindow(self.hwnd as HWND, SW_SHOW); SetForegroundWindow(self.hwnd as HWND); SetFocus(self.hwnd as HWND); } }
    pub fn reply(&self, reply: PickerReply) {
        let msg = match reply { PickerReply::Saved => WM_APP_SAVE_OK, PickerReply::SaveFailed => WM_APP_SAVE_FAIL };
        unsafe { PostMessageW(self.hwnd as HWND, msg, 0, 0); }
    }
    pub fn close(&self) { unsafe { PostMessageW(self.hwnd as HWND, WM_CLOSE, 0, 0); } }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn layout_and_hit_testing_hit_cards_and_buttons() {
        let l = layout_for(700, 608);
        assert!(l.card_vortex.x < l.card_a.x && l.card_a.x < l.card_b.x && l.card_vortex.w >= 180 && l.card_b.x + l.card_b.w <= 700);
        assert_eq!(hit_test(&l, l.card_vortex.x + 10, l.card_vortex.y + 10), PickerHit::CardVortex);
        assert_eq!(hit_test(&l, l.card_a.x + 10, l.card_a.y + 10), PickerHit::CardA);
        assert_eq!(hit_test(&l, l.card_b.x + 10, l.card_b.y + 10), PickerHit::CardB);
        assert_eq!(hit_test(&l, l.save.x + 5, l.save.y + 5), PickerHit::Save);
        assert_eq!(hit_test(&l, l.cancel.x + 5, l.cancel.y + 5), PickerHit::Cancel);
        assert_eq!(hit_test(&l, 0, 0), PickerHit::None);
    }
    #[test]
    fn keyboard_actions_cycle_styles_and_save_cancel() {
        assert_eq!(key_action(0x25, IconStyle::Vortex), PickerAction::Select(IconStyle::OriginalWithDot));
        assert_eq!(key_action(0x26, IconStyle::ColoredGlyph), PickerAction::Select(IconStyle::Vortex));
        assert_eq!(key_action(0x27, IconStyle::Vortex), PickerAction::Select(IconStyle::ColoredGlyph));
        assert_eq!(key_action(0x28, IconStyle::OriginalWithDot), PickerAction::Select(IconStyle::Vortex));
        assert_eq!(key_action(0x09, IconStyle::ColoredGlyph), PickerAction::Select(IconStyle::OriginalWithDot));
        assert_eq!(key_action(0x20, IconStyle::Vortex), PickerAction::Select(IconStyle::ColoredGlyph));
        assert_eq!(key_action(0x0D, IconStyle::Vortex), PickerAction::Save);
        assert_eq!(key_action(0x1B, IconStyle::Vortex), PickerAction::Cancel);
        assert_eq!(key_action(0x41, IconStyle::Vortex), PickerAction::None);
    }
}

use windows_sys::Win32::Foundation::{GetLastError, ERROR_CLASS_ALREADY_EXISTS, HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows_sys::Win32::Graphics::Gdi::{
    BeginPaint, CreateFontW, CreateSolidBrush, DeleteObject, DrawTextW, EndPaint, FillRect,
    InvalidateRect, SelectObject, SetBkMode, SetTextColor, StretchDIBits, UpdateWindow, BITMAPINFO, BITMAPINFOHEADER,
    DIB_RGB_COLORS, DT_CENTER, DT_LEFT, DT_NOPREFIX, DT_RIGHT, DT_SINGLELINE, DT_VCENTER, DT_WORDBREAK, PAINTSTRUCT,
    SRCCOPY, TRANSPARENT,
};
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::UI::Input::KeyboardAndMouse::SetFocus;
use windows_sys::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetClientRect, GetMessageW, GetSystemMetrics,
    IsWindow, LoadCursorW, LoadIconW, PostMessageW, PostQuitMessage, RegisterClassExW, SetForegroundWindow, ShowWindow,
    TranslateMessage, CS_HREDRAW, CS_VREDRAW, IDC_ARROW, MSG, SM_CXSCREEN, SM_CYSCREEN,
    SW_SHOW, WM_CLOSE, WM_DESTROY, WM_KEYDOWN, WM_LBUTTONDOWN, WM_PAINT, WNDCLASSEXW, WS_CAPTION, WS_EX_TOOLWINDOW,
    WS_OVERLAPPED, WS_SYSMENU,
};

const CLASS_NAME: &str = "HexRelayIconPickerWindow";
const WM_APP_SAVE_OK_MSG: u32 = WM_APP_SAVE_OK;
const WM_ERASEBKGND: u32 = 0x0014;
const WM_APP_SAVE_FAIL_MSG: u32 = WM_APP_SAVE_FAIL;

struct PickerContext { saved: IconStyle, selected: IconStyle, waiting: bool, error: Option<String>, tx: Sender<PickerEvent> }
thread_local! { static PICKER: RefCell<Option<PickerContext>> = RefCell::new(None); }

fn wide(s: &str) -> Vec<u16> { s.encode_utf16().chain(std::iter::once(0)).collect() }
fn colorref(rgb: [u8; 3]) -> u32 { rgb[0] as u32 | ((rgb[1] as u32) << 8) | ((rgb[2] as u32) << 16) }
fn gdi_rect(r: Rect) -> RECT { RECT { left: r.x, top: r.y, right: r.x + r.w, bottom: r.y + r.h } }
fn fill_rect(hdc: *mut c_void, r: Rect, rgb: [u8; 3]) {
    let brush = unsafe { CreateSolidBrush(colorref(rgb)) };
    let rect = gdi_rect(r);
    unsafe { FillRect(hdc, &rect, brush); DeleteObject(brush as *mut c_void); }
}
fn frame_rect(hdc: *mut c_void, r: Rect, rgb: [u8; 3], thickness: i32) {
    fill_rect(hdc, Rect { x: r.x, y: r.y, w: r.w, h: thickness }, rgb);
    fill_rect(hdc, Rect { x: r.x, y: r.y + r.h - thickness, w: r.w, h: thickness }, rgb);
    fill_rect(hdc, Rect { x: r.x, y: r.y, w: thickness, h: r.h }, rgb);
    fill_rect(hdc, Rect { x: r.x + r.w - thickness, y: r.y, w: thickness, h: r.h }, rgb);
}
fn draw_text(hdc: *mut c_void, text: &str, r: Rect, px: i32, weight: i32, rgb: [u8; 3], flags: u32) {
    let face = wide("Segoe UI");
    let font = unsafe { CreateFontW(-px, 0, 0, 0, weight, 0, 0, 0, 1, 0, 0, 0, 0, face.as_ptr()) };
    let old = unsafe { SelectObject(hdc, font as *mut c_void) };
    unsafe { SetTextColor(hdc, colorref(rgb)); SetBkMode(hdc, TRANSPARENT as i32); }
    let w = wide(text);
    let mut rect = gdi_rect(r);
    unsafe { DrawTextW(hdc, w.as_ptr(), -1, &mut rect, flags | DT_NOPREFIX); SelectObject(hdc, old); DeleteObject(font as *mut c_void); }
}
fn draw_preview_icon(hdc: *mut c_void, style: IconStyle, state: IconState, x: i32, y: i32, size: u32, background: [u8; 3]) {
    let rgb = preview_on_surface(style, state, background, size);
    let mut bgra = vec![0u8; (size * size * 4) as usize];
    for i in 0..(size * size) as usize {
        bgra[i * 4] = rgb[i * 3 + 2];
        bgra[i * 4 + 1] = rgb[i * 3 + 1];
        bgra[i * 4 + 2] = rgb[i * 3];
        bgra[i * 4 + 3] = 255;
    }
    let mut bmi: BITMAPINFO = unsafe { std::mem::zeroed() };
    bmi.bmiHeader = BITMAPINFOHEADER {
        biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
        biWidth: size as i32,
        biHeight: -(size as i32),
        biPlanes: 1,
        biBitCount: 32,
        biCompression: 0,
        biSizeImage: 0,
        biXPelsPerMeter: 0,
        biYPelsPerMeter: 0,
        biClrUsed: 0,
        biClrImportant: 0,
    };
    unsafe { StretchDIBits(hdc, x, y, size as i32, size as i32, 0, 0, size as i32, size as i32, bgra.as_ptr() as *const c_void, &bmi, DIB_RGB_COLORS, SRCCOPY); }
}
fn draw_card(hdc: *mut c_void, card: Rect, style: IconStyle, selected: bool, saved: bool) {
    let bg = if selected { [0x22, 0x28, 0x31] } else { [0x1b, 0x20, 0x27] };
    fill_rect(hdc, card, bg);
    frame_rect(hdc, card, if selected { [0x30, 0xd1, 0x58] } else { [0x3d, 0x46, 0x54] }, if selected { 2 } else { 1 });
    draw_text(hdc, style.name(), Rect { x: card.x + 16, y: card.y + 14, w: card.w - 56, h: 26 }, 15, 700, [0xf0, 0xf4, 0xf8], DT_LEFT | DT_SINGLELINE | DT_VCENTER);
    if selected {
        draw_text(hdc, "\u{2713}", Rect { x: card.x + card.w - 42, y: card.y + 12, w: 28, h: 28 }, 22, 700, [0x30, 0xd1, 0x58], DT_CENTER | DT_SINGLELINE | DT_VCENTER);
    } else if saved {
        draw_text(hdc, "saved", Rect { x: card.x + card.w - 66, y: card.y + 14, w: 54, h: 24 }, 11, 400, [0x97, 0xa2, 0xb2], DT_RIGHT | DT_SINGLELINE | DT_VCENTER);
    }
    draw_text(hdc, style.description(), Rect { x: card.x + 16, y: card.y + 44, w: card.w - 32, h: 34 }, 12, 400, [0xa9, 0xb4, 0xc2], DT_LEFT | DT_WORDBREAK);
    let strip = Rect { x: card.x + 16, y: card.y + 86, w: card.w - 32, h: 56 };
    fill_rect(hdc, strip, PREVIEW_DARK);
    frame_rect(hdc, strip, [0x3d, 0x46, 0x54], 1);
    draw_preview_icon(hdc, style, IconState::Green, strip.x + 16, strip.y + 12, 32, PREVIEW_DARK);
    draw_preview_icon(hdc, style, IconState::Green, strip.x + 62, strip.y + 16, 24, PREVIEW_DARK);
    draw_preview_icon(hdc, style, IconState::Green, strip.x + 100, strip.y + 20, 16, PREVIEW_DARK);
    draw_text(hdc, "mock tray: 32/24/16 px", Rect { x: strip.x + 126, y: strip.y + 18, w: strip.w - 132, h: 22 }, 10, 400, [0xa9, 0xb4, 0xc2], DT_LEFT | DT_SINGLELINE | DT_VCENTER);
    let tiles_y = card.y + 156;
    let tiles_h = (card.y + card.h - 34 - tiles_y).max(48);
    let gap = 12;
    let tile_w = ((card.w - 32 - gap) / 2).max(48);
    let dark_tile = Rect { x: card.x + 16, y: tiles_y, w: tile_w, h: tiles_h };
    let light_tile = Rect { x: card.x + 16 + tile_w + gap, y: tiles_y, w: tile_w, h: tiles_h };
    fill_rect(hdc, dark_tile, PREVIEW_DARK);
    frame_rect(hdc, dark_tile, [0x3d, 0x46, 0x54], 1);
    fill_rect(hdc, light_tile, PREVIEW_LIGHT);
    frame_rect(hdc, light_tile, [0x9a, 0xa4, 0xb2], 1);
    let size = (tile_w.min(tiles_h) - 16).clamp(24, 112) as u32;
    draw_preview_icon(hdc, style, IconState::Green, dark_tile.x + (dark_tile.w - size as i32) / 2, dark_tile.y + (dark_tile.h - size as i32) / 2, size, PREVIEW_DARK);
    draw_preview_icon(hdc, style, IconState::Green, light_tile.x + (light_tile.w - size as i32) / 2, light_tile.y + (light_tile.h - size as i32) / 2, size, PREVIEW_LIGHT);
    draw_text(hdc, "enlarged preview", Rect { x: card.x + 16, y: card.y + card.h - 24, w: card.w - 32, h: 16 }, 10, 400, [0x7f, 0x8b, 0x99], DT_CENTER | DT_SINGLELINE | DT_VCENTER);
}
fn paint(hwnd: HWND) {
    let (selected, saved, waiting, error) = PICKER.with(|ctx| ctx.borrow().as_ref().map(|c| (c.selected, c.saved, c.waiting, c.error.clone())).unwrap_or((IconStyle::default(), IconStyle::default(), false, None)));
    let mut ps: PAINTSTRUCT = unsafe { std::mem::zeroed() };
    let hdc = unsafe { BeginPaint(hwnd, &mut ps) };
    let mut rc: RECT = unsafe { std::mem::zeroed() };
    unsafe { GetClientRect(hwnd, &mut rc) };
    let w = rc.right.max(640); let h = rc.bottom.max(560);
    fill_rect(hdc, Rect { x: 0, y: 0, w, h }, [0x15, 0x18, 0x1e]);
    draw_text(hdc, "Tray icon style", Rect { x: 24, y: 16, w: w - 48, h: 30 }, 23, 700, [0xf0, 0xf4, 0xf8], DT_LEFT | DT_SINGLELINE | DT_VCENTER);
    draw_text(hdc, "Choose a style to preview it live; Save keeps it, Cancel restores the saved style.", Rect { x: 24, y: 48, w: w - 48, h: 22 }, 12, 400, [0xa9, 0xb4, 0xc2], DT_LEFT | DT_SINGLELINE | DT_VCENTER);
    let l = layout_for(w, h);
    draw_card(hdc, l.card_vortex, IconStyle::Vortex, selected == IconStyle::Vortex, saved == IconStyle::Vortex);
    draw_card(hdc, l.card_a, IconStyle::ColoredGlyph, selected == IconStyle::ColoredGlyph, saved == IconStyle::ColoredGlyph);
    draw_card(hdc, l.card_b, IconStyle::OriginalWithDot, selected == IconStyle::OriginalWithDot, saved == IconStyle::OriginalWithDot);
    draw_text(hdc, "Previews use running/green status; actual tray follows live status. Vortex is default; A and B keep the original Hex glyph.", l.footer, 11, 400, [0x91, 0x9d, 0xad], DT_LEFT | DT_SINGLELINE | DT_VCENTER);
    if let Some(err) = error {
        draw_text(hdc, &err, l.error, 12, 600, [0xff, 0x7b, 0x72], DT_LEFT | DT_SINGLELINE | DT_VCENTER);
    }
    let save_bg = if waiting { [0x3a, 0x42, 0x4d] } else { [0x30, 0xd1, 0x58] };
    let save_fg = if waiting { [0xc0, 0xc8, 0xd2] } else { [0x08, 0x1d, 0x11] };
    fill_rect(hdc, l.save, save_bg);
    frame_rect(hdc, l.save, if waiting { [0x4b, 0x55, 0x62] } else { [0x6c, 0xe6, 0x8b] }, 1);
    draw_text(hdc, if waiting { "Saving..." } else { "Save" }, l.save, 14, 700, save_fg, DT_CENTER | DT_SINGLELINE | DT_VCENTER);
    fill_rect(hdc, l.cancel, [0x2c, 0x33, 0x3e]);
    frame_rect(hdc, l.cancel, [0x4a, 0x54, 0x62], 1);
    draw_text(hdc, "Cancel", l.cancel, 14, 600, [0xe6, 0xec, 0xf3], DT_CENTER | DT_SINGLELINE | DT_VCENTER);
    unsafe { EndPaint(hwnd, &ps); }
}
fn choose_style(hwnd: HWND, style: IconStyle) {
    let send = PICKER.with(|ctx| {
        let mut b = ctx.borrow_mut();
        let Some(c) = b.as_mut() else { return None; };
        if c.waiting { return None; }
        c.selected = style; c.error = None;
        Some(c.tx.send(PickerEvent::Choose(style)))
    });
    let _ = send;
    unsafe { InvalidateRect(hwnd, ptr::null(), 1); }
}
fn save_selected(hwnd: HWND) {
    let send = PICKER.with(|ctx| {
        let mut b = ctx.borrow_mut();
        let Some(c) = b.as_mut() else { return None; };
        if c.waiting { return None; }
        c.waiting = true; c.error = None;
        Some(c.tx.send(PickerEvent::Save(c.selected)))
    });
    let _ = send;
    unsafe { InvalidateRect(hwnd, ptr::null(), 1); }
}
fn cancel_picker(hwnd: HWND) {
    let can = PICKER.with(|ctx| ctx.borrow().as_ref().map(|c| !c.waiting).unwrap_or(false));
    if !can { return; }
    PICKER.with(|ctx| { if let Some(c) = ctx.borrow().as_ref() { let _ = c.tx.send(PickerEvent::Cancel); } });
    unsafe { DestroyWindow(hwnd); }
}
fn handle_click(hwnd: HWND, x: i32, y: i32) {
    let (selected, waiting) = PICKER.with(|ctx| ctx.borrow().as_ref().map(|c| (c.selected, c.waiting)).unwrap_or((IconStyle::default(), true)));
    if waiting { return; }
    let mut rc: RECT = unsafe { std::mem::zeroed() };
    unsafe { GetClientRect(hwnd, &mut rc) };
    let layout = layout_for(rc.right.max(640), rc.bottom.max(560));
    match hit_test(&layout, x, y) {
        PickerHit::CardVortex => choose_style(hwnd, IconStyle::Vortex),
        PickerHit::CardA => choose_style(hwnd, IconStyle::ColoredGlyph),
        PickerHit::CardB => choose_style(hwnd, IconStyle::OriginalWithDot),
        PickerHit::Save => save_selected(hwnd),
        PickerHit::Cancel => cancel_picker(hwnd),
        PickerHit::None => {}
    }
    let _ = selected;
}
unsafe extern "system" fn wnd_proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    match msg {
        WM_PAINT => { paint(hwnd); 0 }
        WM_LBUTTONDOWN => {
            let x = (lparam & 0xffff) as u16 as i16 as i32;
            let y = ((lparam >> 16) & 0xffff) as u16 as i16 as i32;
            handle_click(hwnd, x, y); 0
        }
        WM_KEYDOWN => {
            let selected = PICKER.with(|ctx| ctx.borrow().as_ref().map(|c| c.selected).unwrap_or_default());
            let waiting = PICKER.with(|ctx| ctx.borrow().as_ref().map(|c| c.waiting).unwrap_or(true));
            if !waiting {
                match key_action(wparam as u32, selected) {
                    PickerAction::Select(style) => choose_style(hwnd, style),
                    PickerAction::Save => save_selected(hwnd),
                    PickerAction::Cancel => cancel_picker(hwnd),
                    PickerAction::None => {}
                }
            }
            0
        }
        WM_APP_SAVE_OK_MSG => { unsafe { DestroyWindow(hwnd); } 0 }
        WM_APP_SAVE_FAIL_MSG => {
            PICKER.with(|ctx| { if let Some(c) = ctx.borrow_mut().as_mut() { c.waiting = false; c.error = Some(SAVE_ERROR_TEXT.to_string()); } });
            unsafe { InvalidateRect(hwnd, ptr::null(), 1); } 0
        }
        WM_ERASEBKGND => 1,
        WM_CLOSE => { cancel_picker(hwnd); 0 }
        WM_DESTROY => { unsafe { PostQuitMessage(0); } 0 }
        _ => unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) },
    }
}

fn run_picker_thread(saved: IconStyle, tx: Sender<PickerEvent>, init_tx: Sender<Result<usize, String>>) {
    let hinst = unsafe { GetModuleHandleW(ptr::null()) };
    let class_w = wide(CLASS_NAME);
    let title_w = wide(PICKER_TITLE);
    let mut wc: WNDCLASSEXW = unsafe { std::mem::zeroed() };
    wc.cbSize = std::mem::size_of::<WNDCLASSEXW>() as u32;
    wc.style = CS_HREDRAW | CS_VREDRAW;
    wc.lpfnWndProc = Some(wnd_proc);
    wc.hInstance = hinst;
    wc.hCursor = unsafe { LoadCursorW(ptr::null_mut(), IDC_ARROW) };
    // Resource id 1 is the Vortex ICO embedded by build.rs. Reuse it for the picker title bar and taskbar.
    let app_icon = unsafe { LoadIconW(hinst, 1 as usize as *const u16) };
    wc.hIcon = app_icon;
    wc.hIconSm = app_icon;
    wc.lpszClassName = class_w.as_ptr();
    let atom = unsafe { RegisterClassExW(&wc) };
    if atom == 0 && unsafe { GetLastError() } != ERROR_CLASS_ALREADY_EXISTS {
        let _ = init_tx.send(Err("could not register icon picker window class".to_string()));
        return;
    }
    let sw = unsafe { GetSystemMetrics(SM_CXSCREEN) }; let sh = unsafe { GetSystemMetrics(SM_CYSCREEN) };
    let x = ((sw - WINDOW_W) / 2).max(0); let y = ((sh - WINDOW_H) / 2).max(0);
    let style = WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU;
    let hwnd = unsafe { CreateWindowExW(WS_EX_TOOLWINDOW, class_w.as_ptr(), title_w.as_ptr(), style, x, y, WINDOW_W, WINDOW_H, ptr::null_mut(), ptr::null_mut(), hinst, ptr::null_mut()) };
    if hwnd.is_null() {
        let _ = init_tx.send(Err("could not create icon picker window".to_string()));
        return;
    }
    PICKER.with(|ctx| { *ctx.borrow_mut() = Some(PickerContext { saved, selected: saved, waiting: false, error: None, tx }); });
    unsafe { ShowWindow(hwnd, SW_SHOW); UpdateWindow(hwnd); SetForegroundWindow(hwnd); SetFocus(hwnd); }
    let _ = init_tx.send(Ok(hwnd as usize));
    let mut msg: MSG = unsafe { std::mem::zeroed() };
    unsafe {
        while GetMessageW(&mut msg, ptr::null_mut(), 0, 0) > 0 {
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }
    PICKER.with(|ctx| { *ctx.borrow_mut() = None; });
}

pub fn open_picker(saved: IconStyle, tx: Sender<PickerEvent>) -> Result<PickerHandle, String> {
    let (init_tx, init_rx) = mpsc::channel::<Result<usize, String>>();
    thread::Builder::new().name("hex-relay-icon-picker".into()).spawn(move || run_picker_thread(saved, tx, init_tx)).map_err(|_| "could not start icon picker thread".to_string())?;
    match init_rx.recv_timeout(Duration::from_secs(3)) {
        Ok(Ok(hwnd)) => Ok(PickerHandle { hwnd }),
        Ok(Err(e)) => Err(e),
        Err(_) => Err("icon picker did not start in time".to_string()),
    }
}





