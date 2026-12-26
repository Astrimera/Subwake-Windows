#![allow(non_upper_case_globals)]

use super::{Dispatch, input, windows::Window};
use ::windows::{
    Win32::{
        Foundation::{HWND, POINT},
        System::Com::{CLSCTX_INPROC_SERVER, CoCreateInstance},
        UI::Accessibility::*,
    },
    core::{BSTR, Interface},
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::collections::VecDeque;

const MAX_TREE_NODES: usize = 360;
const MAX_VISITED_NODES: usize = 2_400;
const MAX_TREE_DEPTH: usize = 24;
const DOC_TEXT_FETCH_LIMIT: i32 = 65_536;
const DOC_TEXT_PAGE_CHARS: usize = 16_000;

#[derive(Clone, Copy, Debug)]
pub(super) struct AnnotatableElement {
    pub index: usize,
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

pub(super) struct InspectResult {
    pub state: Value,
    pub elements: Vec<IUIAutomationElement>,
    pub annotatable: Vec<AnnotatableElement>,
}

unsafe fn create_automation(tx_timeout_ms: u32) -> Result<IUIAutomation> {
    let automation: IUIAutomation =
        unsafe { CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER) }
            .or_else(|_| unsafe { CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER) })?;
    if let Ok(v2) = automation.cast::<IUIAutomation2>() {
        unsafe {
            let _ = v2.SetConnectionTimeout(1000);
            let _ = v2.SetTransactionTimeout(tx_timeout_ms);
        }
    }
    Ok(automation)
}

unsafe fn build_cache_request(automation: &IUIAutomation) -> Result<IUIAutomationCacheRequest> {
    let req = unsafe { automation.CreateCacheRequest()? };
    unsafe {
        let _ = req.SetTreeScope(TreeScope_Element);
        for prop in [
            UIA_NamePropertyId,
            UIA_LocalizedControlTypePropertyId,
            UIA_AutomationIdPropertyId,
            UIA_ClassNamePropertyId,
            UIA_ControlTypePropertyId,
            UIA_IsPasswordPropertyId,
            UIA_HasKeyboardFocusPropertyId,
            UIA_IsKeyboardFocusablePropertyId,
            UIA_IsOffscreenPropertyId,
            UIA_IsEnabledPropertyId,
            UIA_BoundingRectanglePropertyId,
            UIA_ValueValuePropertyId,
            UIA_ToggleToggleStatePropertyId,
            UIA_ExpandCollapseExpandCollapseStatePropertyId,
            UIA_SelectionItemIsSelectedPropertyId,
            UIA_LegacyIAccessibleDefaultActionPropertyId,
        ] {
            let _ = req.AddProperty(prop);
        }
        for pat in [
            UIA_InvokePatternId,
            UIA_TogglePatternId,
            UIA_ExpandCollapsePatternId,
            UIA_ScrollPatternId,
            UIA_SelectionItemPatternId,
            UIA_ValuePatternId,
            UIA_LegacyIAccessiblePatternId,
        ] {
            let _ = req.AddPattern(pat);
        }
    }
    Ok(req)
}

struct CachedNodeInfo {
    title: Option<String>,
    role: Option<String>,
    automation_id: Option<String>,
    class_name: Option<String>,
    control: UIA_CONTROLTYPE_ID,
    control_type: &'static str,
    password: bool,
    has_focus: bool,
    enabled: bool,
    offscreen: bool,
    rel_rect: Option<(i32, i32, i32, i32)>,
    selected: bool,
    toggled: Option<&'static str>,
    expanded: Option<&'static str>,
    value: Option<String>,
    actions: Vec<&'static str>,
}

unsafe fn read_cached_node(
    element: &IUIAutomationElement,
    window: &Window,
    is_root: bool,
) -> CachedNodeInfo {
    unsafe {
        let title = element
            .CachedName()
            .ok()
            .map(|t| abbreviated(&t.to_string(), 180));
        let role = element
            .CachedLocalizedControlType()
            .ok()
            .map(|r| abbreviated(&r.to_string(), 48));
        let automation_id = element
            .CachedAutomationId()
            .ok()
            .map(|id| abbreviated(&id.to_string(), 96))
            .filter(|s| !s.is_empty());
        let class_name = element
            .CachedClassName()
            .ok()
            .map(|c| abbreviated(&c.to_string(), 64))
            .filter(|s| !s.is_empty());
        let control = element.CachedControlType().unwrap_or_default();
        let control_type = control_type_name(control);
        let password = element.CachedIsPassword().is_ok_and(|yes| yes.as_bool());
        let has_focus = element
            .CachedHasKeyboardFocus()
            .is_ok_and(|yes| yes.as_bool());
        let enabled = element.CachedIsEnabled().is_ok_and(|yes| yes.as_bool());
        let offscreen = element.CachedIsOffscreen().is_ok_and(|yes| yes.as_bool());
        let rel_rect = element.CachedBoundingRectangle().ok().map(|rect| {
            (
                rect.left - window.rect.left,
                rect.top - window.rect.top,
                rect.right - rect.left,
                rect.bottom - rect.top,
            )
        });
        let selected = element
            .GetCachedPatternAs::<IUIAutomationSelectionItemPattern>(UIA_SelectionItemPatternId)
            .and_then(|item| item.CachedIsSelected())
            .is_ok_and(|flag| flag.as_bool());
        let toggled = element
            .GetCachedPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId)
            .and_then(|pat| pat.CachedToggleState())
            .ok()
            .map(|state| match state {
                ToggleState_On => "on",
                ToggleState_Off => "off",
                _ => "indeterminate",
            });
        let expanded = element
            .GetCachedPatternAs::<IUIAutomationExpandCollapsePattern>(UIA_ExpandCollapsePatternId)
            .and_then(|pat| pat.CachedExpandCollapseState())
            .ok()
            .map(|state| match state {
                ExpandCollapseState_Expanded => "expanded",
                ExpandCollapseState_Collapsed => "collapsed",
                ExpandCollapseState_PartiallyExpanded => "partial",
                _ => "leaf",
            });
        let value = if password
            || (control != UIA_EditControlTypeId && control != UIA_ComboBoxControlTypeId)
        {
            None
        } else {
            element
                .GetCachedPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
                .and_then(|pat| pat.CachedValue())
                .ok()
                .map(|v| abbreviated(&v.to_string(), 300))
        };
        let actions = cached_actions(element, control, is_root);
        CachedNodeInfo {
            title,
            role,
            automation_id,
            class_name,
            control,
            control_type,
            password,
            has_focus,
            enabled,
            offscreen,
            rel_rect,
            selected,
            toggled,
            expanded,
            value,
            actions,
        }
    }
}

fn is_skippable_layout_wrapper(info: &CachedNodeInfo, depth: usize) -> bool {
    if depth == 0 {
        return false;
    }
    let is_container = matches!(
        info.control,
        UIA_PaneControlTypeId | UIA_GroupControlTypeId | UIA_CustomControlTypeId
    );
    if !is_container {
        return false;
    }
    let has_name = info
        .title
        .as_deref()
        .is_some_and(|s| !s.trim().is_empty());
    !has_name
        && info.automation_id.is_none()
        && info.value.is_none()
        && !info.has_focus
        && info.toggled.is_none()
        && info.expanded.is_none()
        && !info.selected
        && info.actions.is_empty()
}

fn is_annotatable(info: &CachedNodeInfo, depth: usize, window_w: i32, window_h: i32) -> bool {
    if depth == 0 || !info.enabled || info.offscreen {
        return false;
    }
    let Some((x, y, w, h)) = info.rel_rect else {
        return false;
    };
    if w < 6 || h < 6 || x + w <= 0 || y + h <= 0 || x >= window_w || y >= window_h {
        return false;
    }
    if w >= window_w.saturating_sub(8) && h >= window_h.saturating_sub(8) {
        return false;
    }
    let interactive_type = matches!(
        info.control,
        UIA_ButtonControlTypeId
            | UIA_HyperlinkControlTypeId
            | UIA_EditControlTypeId
            | UIA_ComboBoxControlTypeId
            | UIA_CheckBoxControlTypeId
            | UIA_RadioButtonControlTypeId
            | UIA_TabItemControlTypeId
            | UIA_MenuItemControlTypeId
            | UIA_ListItemControlTypeId
            | UIA_TreeItemControlTypeId
            | UIA_SplitButtonControlTypeId
            | UIA_SliderControlTypeId
            | UIA_DataItemControlTypeId
            | UIA_HeaderItemControlTypeId
    );
    interactive_type || info.actions.iter().any(|a| *a != "Focus")
}

fn build_row_json(
    index: usize,
    parent: Option<usize>,
    depth: usize,
    info: &CachedNodeInfo,
) -> Value {
    let bounds = info.rel_rect.map(|(x, y, width, height)| {
        json!({"x": x, "y": y, "width": width, "height": height})
    });
    let mut row = json!({
        "index": index,
        "parent": parent,
        "depth": depth,
        "name": info.title,
        "control_type": info.control_type,
        "role": info.role,
        "bounds": bounds,
        "value": info.value,
        "protected": info.password,
        "enabled": info.enabled,
        "actions": info.actions,
    });
    if let Some(ref aid) = info.automation_id {
        row["automation_id"] = json!(aid);
    }
    if let Some(ref cls) = info.class_name {
        row["class_name"] = json!(cls);
    }
    if let Some(t) = info.toggled {
        row["toggled"] = json!(t);
    }
    if let Some(exp) = info.expanded {
        row["expanded"] = json!(exp);
    }
    row
}

pub(super) fn inspect(window: &Window, text_offset: usize) -> Result<InspectResult> {
    unsafe {
        let automation = create_automation(750)?;
        let cache_req = build_cache_request(&automation)?;
        let root = automation.ElementFromHandleBuildCache(window.hwnd, &cache_req)?;
        let walker = automation.ControlViewWalker()?;
        let window_w = (window.rect.right - window.rect.left).max(1);
        let window_h = (window.rect.bottom - window.rect.top).max(1);

        // Breadth-First Search so top-level panes & main document content are always
        // captured before deeply nested toolbar/tab subtrees exhaust the node budget.
        let mut queue: VecDeque<(IUIAutomationElement, Option<usize>, usize)> = VecDeque::new();
        queue.push_back((root, None, 0));

        let mut rows = Vec::new();
        let mut elements = Vec::new();
        let mut annotatable = Vec::new();
        let mut focused = None;
        let mut selected = Vec::new();
        let mut raw_document_text: Option<String> = None;
        let mut selected_text: Option<String> = None;
        let mut visited = 0usize;
        let mut skipped_wrappers = 0usize;
        let start = std::time::Instant::now();

        while let Some((element, parent, depth)) = queue.pop_front() {
            if elements.len() >= MAX_TREE_NODES
                || visited >= MAX_VISITED_NODES
                || start.elapsed() > std::time::Duration::from_secs(6)
            {
                queue.push_front((element, parent, depth));
                break;
            }
            visited += 1;

            let info = read_cached_node(&element, window, depth == 0);
            if depth > 0 && info.offscreen {
                continue;
            }

            if !info.password
                && (info.has_focus
                    || info.control == UIA_DocumentControlTypeId
                    || info.control == UIA_EditControlTypeId)
                && let Ok(pattern) =
                    element.GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId)
            {
                if (raw_document_text.is_none() || info.has_focus)
                    && let Ok(text) = pattern
                        .DocumentRange()
                        .and_then(|range| range.GetText(DOC_TEXT_FETCH_LIMIT))
                {
                    let s = text.to_string();
                    if !s.is_empty() || raw_document_text.is_none() {
                        raw_document_text = Some(s);
                    }
                }
                if (selected_text.is_none() || info.has_focus)
                    && let Ok(text) = pattern
                        .GetSelection()
                        .and_then(|list| list.GetElement(0))
                        .and_then(|range| range.GetText(4000))
                {
                    let s = text.to_string();
                    if !s.is_empty() {
                        selected_text = Some(s);
                    }
                }
            }

            let skip = is_skippable_layout_wrapper(&info, depth);
            let next_parent = if skip {
                skipped_wrappers += 1;
                parent
            } else {
                let index = elements.len();
                if info.has_focus {
                    focused = Some(index);
                }
                if info.selected {
                    selected.push(index);
                }
                if is_annotatable(&info, depth, window_w, window_h)
                    && let Some((x, y, width, height)) = info.rel_rect
                {
                    annotatable.push(AnnotatableElement {
                        index,
                        x,
                        y,
                        width,
                        height,
                    });
                }
                rows.push(build_row_json(index, parent, depth, &info));
                elements.push(element.clone());
                Some(index)
            };

            if depth < MAX_TREE_DEPTH
                && let Ok(mut child) = walker.GetFirstChildElementBuildCache(&element, &cache_req)
            {
                let mut child_count = 0usize;
                loop {
                    queue.push_back((child.clone(), next_parent, depth + 1));
                    child_count += 1;
                    if child_count >= 128
                        || queue.len() >= MAX_VISITED_NODES
                        || start.elapsed() > std::time::Duration::from_secs(6)
                    {
                        break;
                    }
                    match walker.GetNextSiblingElementBuildCache(&child, &cache_req) {
                        Ok(next) => child = next,
                        Err(_) => break,
                    }
                }
            }
        }

        let (document_text, document_text_total_chars, document_text_truncated) =
            match raw_document_text {
                Some(full) => {
                    let total = full.chars().count();
                    let page: String = full
                        .chars()
                        .skip(text_offset)
                        .take(DOC_TEXT_PAGE_CHARS)
                        .collect();
                    let returned = page.chars().count();
                    let truncated = text_offset.saturating_add(returned) < total
                        || total >= DOC_TEXT_FETCH_LIMIT as usize;
                    (Some(page), total, truncated)
                }
                None => (None, 0, false),
            };

        Ok(InspectResult {
            state: json!({
                "tree": rows,
                "bounds_coordinate_space": "window_pixels",
                "node_count": elements.len(),
                "skipped_wrappers": skipped_wrappers,
                "focused_element": focused,
                "selected_elements": selected,
                "document_text": document_text,
                "document_text_offset": text_offset,
                "document_text_total_chars": document_text_total_chars,
                "document_text_truncated": document_text_truncated,
                "selected_text": selected_text,
                "truncated": !queue.is_empty()
            }),
            elements,
            annotatable,
        })
    }
}

/// Fast UIA subtree query (`FindAllBuildCache`) across the entire window tree,
/// bypassing the 360-node overview cap so agents can locate deep DOM/app controls directly.
pub(super) fn find_elements(
    window: &Window,
    name_contains: Option<&str>,
    control_type: Option<&str>,
    automation_id: Option<&str>,
    max_results: usize,
) -> Result<InspectResult> {
    let limit = max_results.clamp(1, 100);
    let name_needle = name_contains
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_ascii_lowercase);
    let aid_needle = automation_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_ascii_lowercase);
    let ct_filter = match control_type.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => Some(
            control_type_from_name(raw)
                .with_context(|| format!("unknown control_type '{raw}'"))?,
        ),
        None => None,
    };
    ensure!(
        name_needle.is_some() || aid_needle.is_some() || ct_filter.is_some(),
        "supply at least one filter: name_contains, control_type, or automation_id"
    );

    unsafe {
        let automation = create_automation(2500)?;
        let cache_req = build_cache_request(&automation)?;
        let root = automation.ElementFromHandleBuildCache(window.hwnd, &cache_req)?;
        let condition = automation.CreateTrueCondition()?;
        let found = root.FindAllBuildCache(TreeScope_Subtree, &condition, &cache_req)?;
        let total = found.Length().unwrap_or(0).max(0) as usize;
        let window_w = (window.rect.right - window.rect.left).max(1);
        let window_h = (window.rect.bottom - window.rect.top).max(1);

        let mut rows = Vec::new();
        let mut elements = Vec::new();
        let mut annotatable = Vec::new();
        let mut matched_total = 0usize;

        for i in 0..total {
            let Ok(element) = found.GetElement(i as i32) else {
                continue;
            };
            let info = read_cached_node(&element, window, false);
            if info.offscreen {
                continue;
            }
            if let Some(ct) = ct_filter
                && info.control != ct
            {
                continue;
            }
            if let Some(ref needle) = name_needle {
                let hay_name = info.title.as_deref().unwrap_or("").to_ascii_lowercase();
                let hay_val = info.value.as_deref().unwrap_or("").to_ascii_lowercase();
                if !hay_name.contains(needle) && !hay_val.contains(needle) {
                    continue;
                }
            }
            if let Some(ref needle) = aid_needle {
                let hay = info
                    .automation_id
                    .as_deref()
                    .unwrap_or("")
                    .to_ascii_lowercase();
                if !hay.contains(needle) {
                    continue;
                }
            }
            matched_total += 1;
            if elements.len() < limit {
                let index = elements.len();
                if is_annotatable(&info, 1, window_w, window_h)
                    && let Some((x, y, width, height)) = info.rel_rect
                {
                    annotatable.push(AnnotatableElement {
                        index,
                        x,
                        y,
                        width,
                        height,
                    });
                }
                rows.push(build_row_json(index, None, 1, &info));
                elements.push(element);
            }
        }

        Ok(InspectResult {
            state: json!({
                "matches": rows,
                "bounds_coordinate_space": "window_pixels",
                "count": elements.len(),
                "total_matched": matched_total,
                "scanned": total,
                "truncated": matched_total > elements.len()
            }),
            elements,
            annotatable,
        })
    }
}

fn control_type_from_name(name: &str) -> Option<UIA_CONTROLTYPE_ID> {
    match name.to_ascii_lowercase().as_str() {
        "button" => Some(UIA_ButtonControlTypeId),
        "calendar" => Some(UIA_CalendarControlTypeId),
        "checkbox" | "check_box" => Some(UIA_CheckBoxControlTypeId),
        "combobox" | "combo_box" => Some(UIA_ComboBoxControlTypeId),
        "edit" | "input" | "textbox" => Some(UIA_EditControlTypeId),
        "hyperlink" | "link" => Some(UIA_HyperlinkControlTypeId),
        "image" => Some(UIA_ImageControlTypeId),
        "listitem" | "list_item" => Some(UIA_ListItemControlTypeId),
        "list" => Some(UIA_ListControlTypeId),
        "menu" => Some(UIA_MenuControlTypeId),
        "menubar" | "menu_bar" => Some(UIA_MenuBarControlTypeId),
        "menuitem" | "menu_item" => Some(UIA_MenuItemControlTypeId),
        "progressbar" | "progress_bar" => Some(UIA_ProgressBarControlTypeId),
        "radiobutton" | "radio_button" => Some(UIA_RadioButtonControlTypeId),
        "scrollbar" | "scroll_bar" => Some(UIA_ScrollBarControlTypeId),
        "slider" => Some(UIA_SliderControlTypeId),
        "spinner" => Some(UIA_SpinnerControlTypeId),
        "statusbar" | "status_bar" => Some(UIA_StatusBarControlTypeId),
        "tab" => Some(UIA_TabControlTypeId),
        "tabitem" | "tab_item" => Some(UIA_TabItemControlTypeId),
        "text" => Some(UIA_TextControlTypeId),
        "toolbar" | "tool_bar" => Some(UIA_ToolBarControlTypeId),
        "tooltip" | "tool_tip" => Some(UIA_ToolTipControlTypeId),
        "tree" => Some(UIA_TreeControlTypeId),
        "treeitem" | "tree_item" => Some(UIA_TreeItemControlTypeId),
        "custom" => Some(UIA_CustomControlTypeId),
        "group" => Some(UIA_GroupControlTypeId),
        "thumb" => Some(UIA_ThumbControlTypeId),
        "datagrid" | "data_grid" => Some(UIA_DataGridControlTypeId),
        "dataitem" | "data_item" => Some(UIA_DataItemControlTypeId),
        "document" => Some(UIA_DocumentControlTypeId),
        "splitbutton" | "split_button" => Some(UIA_SplitButtonControlTypeId),
        "window" => Some(UIA_WindowControlTypeId),
        "pane" => Some(UIA_PaneControlTypeId),
        "header" => Some(UIA_HeaderControlTypeId),
        "headeritem" | "header_item" => Some(UIA_HeaderItemControlTypeId),
        "table" => Some(UIA_TableControlTypeId),
        "titlebar" | "title_bar" => Some(UIA_TitleBarControlTypeId),
        "separator" => Some(UIA_SeparatorControlTypeId),
        _ => None,
    }
}

fn control_type_name(control: UIA_CONTROLTYPE_ID) -> &'static str {
    match control {
        UIA_ButtonControlTypeId => "Button",
        UIA_CalendarControlTypeId => "Calendar",
        UIA_CheckBoxControlTypeId => "CheckBox",
        UIA_ComboBoxControlTypeId => "ComboBox",
        UIA_EditControlTypeId => "Edit",
        UIA_HyperlinkControlTypeId => "Hyperlink",
        UIA_ImageControlTypeId => "Image",
        UIA_ListItemControlTypeId => "ListItem",
        UIA_ListControlTypeId => "List",
        UIA_MenuControlTypeId => "Menu",
        UIA_MenuBarControlTypeId => "MenuBar",
        UIA_MenuItemControlTypeId => "MenuItem",
        UIA_ProgressBarControlTypeId => "ProgressBar",
        UIA_RadioButtonControlTypeId => "RadioButton",
        UIA_ScrollBarControlTypeId => "ScrollBar",
        UIA_SliderControlTypeId => "Slider",
        UIA_SpinnerControlTypeId => "Spinner",
        UIA_StatusBarControlTypeId => "StatusBar",
        UIA_TabControlTypeId => "Tab",
        UIA_TabItemControlTypeId => "TabItem",
        UIA_TextControlTypeId => "Text",
        UIA_ToolBarControlTypeId => "ToolBar",
        UIA_ToolTipControlTypeId => "ToolTip",
        UIA_TreeControlTypeId => "Tree",
        UIA_TreeItemControlTypeId => "TreeItem",
        UIA_CustomControlTypeId => "Custom",
        UIA_GroupControlTypeId => "Group",
        UIA_ThumbControlTypeId => "Thumb",
        UIA_DataGridControlTypeId => "DataGrid",
        UIA_DataItemControlTypeId => "DataItem",
        UIA_DocumentControlTypeId => "Document",
        UIA_SplitButtonControlTypeId => "SplitButton",
        UIA_WindowControlTypeId => "Window",
        UIA_PaneControlTypeId => "Pane",
        UIA_HeaderControlTypeId => "Header",
        UIA_HeaderItemControlTypeId => "HeaderItem",
        UIA_TableControlTypeId => "Table",
        UIA_TitleBarControlTypeId => "TitleBar",
        UIA_SeparatorControlTypeId => "Separator",
        _ => "Control",
    }
}

fn abbreviated(value: &str, chars: usize) -> String {
    value.chars().take(chars).collect()
}

unsafe fn cached_actions(
    element: &IUIAutomationElement,
    control: UIA_CONTROLTYPE_ID,
    root: bool,
) -> Vec<&'static str> {
    let mut result = Vec::new();
    unsafe {
        if element
            .CachedIsKeyboardFocusable()
            .is_ok_and(|value| value.as_bool())
        {
            result.push("Focus");
        }
        if root {
            result.extend(["Raise", "Minimize", "Maximize", "Restore"]);
        }
        if element
            .GetCachedPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId)
            .is_ok()
        {
            result.push("Invoke");
        }
        if element
            .GetCachedPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId)
            .is_ok()
        {
            result.push("Toggle");
        }
        if element
            .GetCachedPatternAs::<IUIAutomationExpandCollapsePattern>(
                UIA_ExpandCollapsePatternId,
            )
            .is_ok()
        {
            result.extend(["Expand", "Collapse"]);
        }
        if element
            .GetCachedPatternAs::<IUIAutomationScrollPattern>(UIA_ScrollPatternId)
            .is_ok()
        {
            result.extend(["Scroll Up", "Scroll Down", "Scroll Left", "Scroll Right"]);
        }
        if element
            .GetCachedPatternAs::<IUIAutomationSelectionItemPattern>(UIA_SelectionItemPatternId)
            .is_ok()
        {
            result.extend(["Select", "Add to selection", "Remove from selection"]);
        }
        if element
            .GetCachedPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
            .is_ok()
            && !matches!(control, UIA_WindowControlTypeId)
        {
            result.push("SetValue");
        }
        if let Ok(legacy) = element
            .GetCachedPatternAs::<IUIAutomationLegacyIAccessiblePattern>(
                UIA_LegacyIAccessiblePatternId,
            )
            && legacy
                .CachedDefaultAction()
                .ok()
                .is_some_and(|act| !act.to_string().trim().is_empty())
        {
            result.push("DefaultAction");
        }
    }
    result
}

pub(super) fn native_hwnd(element: &IUIAutomationElement) -> Option<HWND> {
    unsafe {
        let raw = element.CurrentNativeWindowHandle().ok()?;
        if raw.0.is_null() { None } else { Some(raw) }
    }
}

pub(super) fn invoke(element: &IUIAutomationElement, dispatch: &Dispatch<'_>) -> Result<bool> {
    let Ok(pattern) =
        (unsafe { element.GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId) })
    else {
        return Ok(false);
    };
    unsafe {
        dispatch.check()?;
        pattern.Invoke()?;
    }
    Ok(true)
}

pub(super) fn scroll_into_view(element: &IUIAutomationElement, dispatch: &Dispatch<'_>) -> Result<()> {
    unsafe {
        if let Ok(scroll_item) = element
            .GetCurrentPatternAs::<IUIAutomationScrollItemPattern>(UIA_ScrollItemPatternId)
        {
            dispatch.check()?;
            let _ = scroll_item.ScrollIntoView();
        }
    }
    Ok(())
}

pub(super) fn is_offscreen(element: &IUIAutomationElement) -> bool {
    unsafe {
        element
            .CurrentIsOffscreen()
            .is_ok_and(|yes| yes.as_bool())
    }
}

pub(super) fn clickable_point(element: &IUIAutomationElement) -> Option<(i32, i32)> {
    let mut point = POINT::default();
    unsafe {
        if element
            .GetClickablePoint(&mut point)
            .ok()
            .is_some_and(|ok| ok.as_bool())
            && (point.x != 0 || point.y != 0)
        {
            return Some((point.x, point.y));
        }
    }
    None
}

/// Tier-1 universal zero-focus element activation.
/// Tries direct UIA & LegacyIAccessible patterns without activating the window or moving the mouse.
/// Returns `Ok(Some(method_name))` if handled silently, or `Ok(None)` to fall through to Tier-2 messages.
pub(super) fn try_direct_click(element: &IUIAutomationElement, dispatch: &Dispatch<'_>) -> Result<Option<&'static str>> {
    scroll_into_view(element, dispatch)?;
    unsafe {
        if let Ok(pattern) =
            element.GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId)
        {
            dispatch.check()?;
            pattern.Invoke()?;
            return Ok(Some("uia_invoke"));
        }
        if let Ok(pattern) =
            element.GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId)
        {
            dispatch.check()?;
            pattern.Toggle()?;
            return Ok(Some("uia_toggle"));
        }
        if let Ok(pattern) = element
            .GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(UIA_SelectionItemPatternId)
        {
            dispatch.check()?;
            pattern.Select()?;
            return Ok(Some("uia_select"));
        }
        if let Ok(pattern) = element
            .GetCurrentPatternAs::<IUIAutomationExpandCollapsePattern>(UIA_ExpandCollapsePatternId)
        {
            let state = pattern.CurrentExpandCollapseState()?;
            dispatch.check()?;
            if state == ExpandCollapseState_Expanded {
                pattern.Collapse()?;
            } else {
                pattern.Expand()?;
            }
            return Ok(Some("uia_expand_collapse"));
        }
        if let Ok(legacy) = element
            .GetCurrentPatternAs::<IUIAutomationLegacyIAccessiblePattern>(
                UIA_LegacyIAccessiblePatternId,
            )
            && legacy
                .CurrentDefaultAction()
                .ok()
                .is_some_and(|act| !act.to_string().trim().is_empty())
        {
            dispatch.check()?;
            legacy.DoDefaultAction()?;
            return Ok(Some("uia_legacy_default_action"));
        }
    }
    Ok(None)
}

pub(super) fn bounding_rect(element: &IUIAutomationElement) -> Option<(i32, i32, i32, i32)> {
    let rect = unsafe { element.CurrentBoundingRectangle().ok()? };
    let w = rect.right - rect.left;
    let h = rect.bottom - rect.top;
    if w > 0 && h > 0 {
        Some((rect.left, rect.top, w, h))
    } else {
        None
    }
}

pub(super) fn set_value(element: &IUIAutomationElement, value: &str, dispatch: &Dispatch<'_>) -> Result<&'static str> {
    ensure!(
        value.len() <= 16 * 1024 && !value.contains('\0'),
        "invalid control value"
    );
    unsafe {
        if let Ok(edit) =
            element.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
        {
            dispatch.check()?;
            edit.SetValue(&BSTR::from(value))?;
            return Ok("uia_value");
        }
        if let Ok(range) =
            element.GetCurrentPatternAs::<IUIAutomationRangeValuePattern>(UIA_RangeValuePatternId)
        {
            let number = value
                .parse::<f64>()
                .context("this control requires a number")?;
            ensure!(number.is_finite(), "this control requires a finite number");
            dispatch.check()?;
            range.SetValue(number)?;
            return Ok("uia_range_value");
        }
        if let Ok(legacy) = element
            .GetCurrentPatternAs::<IUIAutomationLegacyIAccessiblePattern>(
                UIA_LegacyIAccessiblePatternId,
            )
        {
            dispatch.check()?;
            legacy.SetValue(&BSTR::from(value))?;
            return Ok("uia_legacy_value");
        }
    }
    bail!("this element does not support direct value assignment")
}

pub(super) fn action(
    window: &Window,
    element: &IUIAutomationElement,
    name: &str,
    allow_activate: bool,
    dispatch: &Dispatch<'_>,
) -> Result<&'static str> {
    let direction = name.trim().to_ascii_lowercase();
    unsafe {
        match direction.as_str() {
            "focus" => {
                ensure!(
                    allow_activate,
                    "background mode does not call UIA SetFocus because it steals foreground focus; use session=\"foreground\" if focus activation is required"
                );
                input::activate(window, dispatch)?;
                dispatch.check()?;
                element.SetFocus()?;
                Ok("foreground_focus")
            }
            "raise" => {
                ensure!(
                    allow_activate,
                    "background mode does not raise windows to foreground; use foreground session if needed"
                );
                input::activate(window, dispatch)?;
                Ok("foreground_raise")
            }
            "invoke" => {
                ensure!(invoke(element, dispatch)?, "element has no Invoke action");
                Ok("uia_invoke")
            }
            "defaultaction" | "default action" => {
                let pattern = element.GetCurrentPatternAs::<IUIAutomationLegacyIAccessiblePattern>(
                    UIA_LegacyIAccessiblePatternId,
                )?;
                dispatch.check()?;
                pattern.DoDefaultAction()?;
                Ok("uia_legacy_default_action")
            }
            "toggle" => {
                let pattern = element.GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId)?;
                dispatch.check()?;
                pattern.Toggle()?;
                Ok("uia_toggle")
            }
            "expand" | "collapse" => {
                let pattern = element.GetCurrentPatternAs::<IUIAutomationExpandCollapsePattern>(
                    UIA_ExpandCollapsePatternId,
                )?;
                dispatch.check()?;
                if direction == "expand" {
                    pattern.Expand()?;
                } else {
                    pattern.Collapse()?;
                }
                Ok("uia_expand_collapse")
            }
            "select" | "add to selection" | "remove from selection" => {
                let pattern = element.GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(
                    UIA_SelectionItemPatternId,
                )?;
                dispatch.check()?;
                match direction.as_str() {
                    "select" => pattern.Select()?,
                    "add to selection" => pattern.AddToSelection()?,
                    _ => pattern.RemoveFromSelection()?,
                }
                Ok("uia_select")
            }
            "scroll up" | "scroll down" | "scroll left" | "scroll right" => {
                let pattern = element
                    .GetCurrentPatternAs::<IUIAutomationScrollPattern>(UIA_ScrollPatternId)?;
                let none = ScrollAmount_NoAmount;
                let decrement = ScrollAmount_SmallDecrement;
                let increment = ScrollAmount_SmallIncrement;
                let (x, y) = match direction.as_str() {
                    "scroll left" => (decrement, none),
                    "scroll right" => (increment, none),
                    "scroll up" => (none, decrement),
                    _ => (none, increment),
                };
                dispatch.check()?;
                pattern.Scroll(x, y)?;
                Ok("uia_scroll")
            }
            "minimize" | "maximize" | "restore" => {
                if allow_activate
                    && let Ok(pattern) = element
                        .GetCurrentPatternAs::<IUIAutomationWindowPattern>(UIA_WindowPatternId)
                {
                    let state = match direction.as_str() {
                        "minimize" => WindowVisualState_Minimized,
                        "maximize" => WindowVisualState_Maximized,
                        _ => WindowVisualState_Normal,
                    };
                    dispatch.check()?;
                    pattern.SetWindowVisualState(state)?;
                    Ok("uia_window_state")
                } else {
                    super::windows::manage(
                        window,
                        &direction,
                        None,
                        None,
                        None,
                        None,
                        None,
                        allow_activate,
                        dispatch,
                    )
                }
            }
            _ => bail!("unknown accessibility action; select one from the snapshot"),
        }
    }
}
