#![allow(non_upper_case_globals)]

use super::{input, windows::Window};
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

pub(super) fn inspect(window: &Window) -> Result<(Value, Vec<IUIAutomationElement>)> {
    unsafe {
        let automation: IUIAutomation =
            CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER)
                .or_else(|_| CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER))?;
        if let Ok(v2) = automation.cast::<IUIAutomation2>() {
            let _ = v2.SetConnectionTimeout(900);
            let _ = v2.SetTransactionTimeout(650);
        }
        let root = automation.ElementFromHandle(window.hwnd)?;
        let walker = automation.ControlViewWalker()?;
        let mut queue = vec![(root, None, 0)];
        let mut rows = Vec::new();
        let mut elements = Vec::new();
        let mut focused = None;
        let mut selected = Vec::new();
        let mut document_text = None;
        let mut selected_text = None;
        let start = std::time::Instant::now();
        while let Some((element, parent, depth)) = queue.pop() {
            if elements.len() >= 180 || start.elapsed() > std::time::Duration::from_secs(7) {
                queue.push((element, parent, depth));
                break;
            }
            if parent.is_some()
                && let Ok(sibling) = walker.GetNextSiblingElement(&element)
            {
                queue.push((sibling, parent, depth));
            }
            if depth > 0
                && element
                    .CurrentIsOffscreen()
                    .is_ok_and(|value| value.as_bool())
            {
                continue;
            }
            let index = elements.len();
            let title = element
                .CurrentName()
                .ok()
                .map(|title| abbreviated(&title.to_string(), 180));
            let role = element
                .CurrentLocalizedControlType()
                .ok()
                .map(|role| abbreviated(&role.to_string(), 48));
            let automation_id = element
                .CurrentAutomationId()
                .ok()
                .map(|id| abbreviated(&id.to_string(), 96))
                .filter(|s| !s.is_empty());
            let class_name = element
                .CurrentClassName()
                .ok()
                .map(|c| abbreviated(&c.to_string(), 64))
                .filter(|s| !s.is_empty());
            let control = element.CurrentControlType().unwrap_or_default();
            let control_type = control_type_name(control);
            let password = element.CurrentIsPassword().is_ok_and(|yes| yes.as_bool());
            let has_focus = element
                .CurrentHasKeyboardFocus()
                .is_ok_and(|yes| yes.as_bool());
            if has_focus {
                focused = Some(index);
            }
            let bounds = element.CurrentBoundingRectangle().ok().map(|rect| {
                json!({"x":rect.left-window.rect.left,"y":rect.top-window.rect.top,
                    "width":rect.right-rect.left,"height":rect.bottom-rect.top})
            });
            if let Ok(item) = element.GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(
                UIA_SelectionItemPatternId,
            ) && item.CurrentIsSelected().is_ok_and(|flag| flag.as_bool())
            {
                selected.push(index);
            }
            let toggled = element
                .GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId)
                .and_then(|pat| pat.CurrentToggleState())
                .ok()
                .map(|state| match state {
                    ToggleState_On => "on",
                    ToggleState_Off => "off",
                    _ => "indeterminate",
                });
            let expanded = element
                .GetCurrentPatternAs::<IUIAutomationExpandCollapsePattern>(
                    UIA_ExpandCollapsePatternId,
                )
                .and_then(|pat| pat.CurrentExpandCollapseState())
                .ok()
                .map(|state| match state {
                    ExpandCollapseState_Expanded => "expanded",
                    ExpandCollapseState_Collapsed => "collapsed",
                    ExpandCollapseState_PartiallyExpanded => "partial",
                    _ => "leaf",
                });
            if !password
                && (has_focus
                    || control == UIA_DocumentControlTypeId
                    || control == UIA_EditControlTypeId)
                && let Ok(pattern) =
                    element.GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId)
            {
                if (document_text.is_none() || has_focus)
                    && let Ok(text) = pattern
                        .DocumentRange()
                        .and_then(|range| range.GetText(4000))
                {
                    document_text = Some(text.to_string());
                }
                if (selected_text.is_none() || has_focus)
                    && let Ok(text) = pattern
                        .GetSelection()
                        .and_then(|list| list.GetElement(0))
                        .and_then(|range| range.GetText(2000))
                {
                    selected_text = Some(text.to_string());
                }
            }
            let value = if password
                || (control != UIA_EditControlTypeId && control != UIA_ComboBoxControlTypeId)
            {
                None
            } else {
                element
                    .GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
                    .and_then(|value| value.CurrentValue())
                    .ok()
                    .map(|value| abbreviated(&value.to_string(), 300))
            };
            let mut row = json!({
                "index": index,
                "parent": parent,
                "depth": depth,
                "name": title,
                "control_type": control_type,
                "role": role,
                "bounds": bounds,
                "value": value,
                "protected": password,
                "enabled": element.CurrentIsEnabled().is_ok_and(|enabled| enabled.as_bool()),
                "actions": actions(&element, control, depth == 0)
            });
            if let Some(aid) = automation_id {
                row["automation_id"] = json!(aid);
            }
            if let Some(cls) = class_name {
                row["class_name"] = json!(cls);
            }
            if let Some(t) = toggled {
                row["toggled"] = json!(t);
            }
            if let Some(exp) = expanded {
                row["expanded"] = json!(exp);
            }
            rows.push(row);
            if depth < 20
                && let Ok(child) = walker.GetFirstChildElement(&element)
            {
                queue.push((child, Some(index), depth + 1));
            }
            elements.push(element);
        }
        Ok((
            json!({
                "tree": rows,
                "focused_element": focused,
                "selected_elements": selected,
                "document_text": document_text,
                "selected_text": selected_text,
                "truncated": !queue.is_empty()
            }),
            elements,
        ))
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

unsafe fn actions(
    element: &IUIAutomationElement,
    control: UIA_CONTROLTYPE_ID,
    root: bool,
) -> Vec<&'static str> {
    let mut result = Vec::new();
    unsafe {
        if element
            .CurrentIsKeyboardFocusable()
            .is_ok_and(|value| value.as_bool())
        {
            result.push("Focus");
        }
        if root {
            result.extend(["Raise", "Minimize", "Maximize", "Restore"]);
        }
        if element
            .GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId)
            .is_ok()
        {
            result.push("Invoke");
        }
        if element
            .GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId)
            .is_ok()
        {
            result.push("Toggle");
        }
        if element
            .GetCurrentPatternAs::<IUIAutomationExpandCollapsePattern>(
                UIA_ExpandCollapsePatternId,
            )
            .is_ok()
        {
            result.extend(["Expand", "Collapse"]);
        }
        if element
            .GetCurrentPatternAs::<IUIAutomationScrollPattern>(UIA_ScrollPatternId)
            .is_ok()
        {
            result.extend(["Scroll Up", "Scroll Down", "Scroll Left", "Scroll Right"]);
        }
        if element
            .GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(UIA_SelectionItemPatternId)
            .is_ok()
        {
            result.extend(["Select", "Add to selection", "Remove from selection"]);
        }
        if element
            .GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
            .is_ok()
            && !matches!(control, UIA_WindowControlTypeId)
        {
            result.push("SetValue");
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

pub(super) fn invoke(element: &IUIAutomationElement) -> Result<bool> {
    let Ok(pattern) =
        (unsafe { element.GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId) })
    else {
        return Ok(false);
    };
    unsafe {
        pattern.Invoke()?;
    }
    Ok(true)
}

/// Tier-1 universal zero-focus element activation.
/// Tries direct UIA & LegacyIAccessible patterns without activating the window or moving the mouse.
/// Returns `Ok(Some(method_name))` if handled silently, or `Ok(None)` to fall through to Tier-2 messages.
pub(super) fn try_direct_click(element: &IUIAutomationElement) -> Result<Option<&'static str>> {
    unsafe {
        if let Ok(scroll_item) = element
            .GetCurrentPatternAs::<IUIAutomationScrollItemPattern>(UIA_ScrollItemPatternId)
        {
            let _ = scroll_item.ScrollIntoView();
        }
        if let Ok(pattern) =
            element.GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId)
        {
            pattern.Invoke()?;
            return Ok(Some("uia_invoke"));
        }
        if let Ok(pattern) =
            element.GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId)
        {
            pattern.Toggle()?;
            return Ok(Some("uia_toggle"));
        }
        if let Ok(pattern) = element
            .GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(UIA_SelectionItemPatternId)
        {
            pattern.Select()?;
            return Ok(Some("uia_select"));
        }
        if let Ok(pattern) = element
            .GetCurrentPatternAs::<IUIAutomationExpandCollapsePattern>(UIA_ExpandCollapsePatternId)
        {
            let state = pattern.CurrentExpandCollapseState()?;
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
            legacy.DoDefaultAction()?;
            return Ok(Some("uia_legacy_default_action"));
        }
    }
    Ok(None)
}

pub(super) fn click_point(element: &IUIAutomationElement) -> Result<(i32, i32)> {
    let mut point = POINT::default();
    unsafe {
        if element
            .GetClickablePoint(&mut point)
            .ok()
            .is_some_and(|ok| ok.as_bool())
            && (point.x != 0 || point.y != 0)
        {
            return Ok((point.x, point.y));
        }
        let rect = element.CurrentBoundingRectangle()?;
        ensure!(
            rect.right > rect.left && rect.bottom > rect.top,
            "element has no visible bounds"
        );
        point = POINT {
            x: rect.left + (rect.right - rect.left) / 2,
            y: rect.top + (rect.bottom - rect.top) / 2,
        };
    }
    Ok((point.x, point.y))
}

pub(super) fn set_value(element: &IUIAutomationElement, value: &str) -> Result<&'static str> {
    ensure!(
        value.len() <= 16 * 1024 && !value.contains('\0'),
        "invalid control value"
    );
    unsafe {
        if let Ok(edit) =
            element.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
        {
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
            range.SetValue(number)?;
            return Ok("uia_range_value");
        }
        if let Ok(legacy) = element
            .GetCurrentPatternAs::<IUIAutomationLegacyIAccessiblePattern>(
                UIA_LegacyIAccessiblePatternId,
            )
        {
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
) -> Result<&'static str> {
    let direction = name.trim().to_ascii_lowercase();
    unsafe {
        match direction.as_str() {
            "focus" => {
                if allow_activate {
                    input::activate(window)?;
                    element.SetFocus()?;
                    Ok("foreground_focus")
                } else {
                    // Best-effort focus within background control without stealing host foreground
                    let _ = element.SetFocus();
                    Ok("uia_focus_background")
                }
            }
            "raise" => {
                ensure!(
                    allow_activate,
                    "background mode does not raise windows to foreground; use foreground session if needed"
                );
                input::activate(window)?;
                Ok("foreground_raise")
            }
            "invoke" => {
                ensure!(invoke(element)?, "element has no Invoke action");
                Ok("uia_invoke")
            }
            "defaultaction" | "default action" => {
                element
                    .GetCurrentPatternAs::<IUIAutomationLegacyIAccessiblePattern>(
                        UIA_LegacyIAccessiblePatternId,
                    )?
                    .DoDefaultAction()?;
                Ok("uia_legacy_default_action")
            }
            "toggle" => {
                element
                    .GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId)?
                    .Toggle()?;
                Ok("uia_toggle")
            }
            "expand" | "collapse" => {
                let pattern = element.GetCurrentPatternAs::<IUIAutomationExpandCollapsePattern>(
                    UIA_ExpandCollapsePatternId,
                )?;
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
                pattern.Scroll(x, y)?;
                Ok("uia_scroll")
            }
            "minimize" | "maximize" | "restore" => {
                if let Ok(pattern) =
                    element.GetCurrentPatternAs::<IUIAutomationWindowPattern>(UIA_WindowPatternId)
                {
                    let state = match direction.as_str() {
                        "minimize" => WindowVisualState_Minimized,
                        "maximize" => WindowVisualState_Maximized,
                        _ => WindowVisualState_Normal,
                    };
                    pattern.SetWindowVisualState(state)?;
                    Ok("uia_window_state")
                } else {
                    super::windows::manage(window, &direction, None, None, None, None, allow_activate)
                }
            }
            _ => bail!("unknown accessibility action; select one from the snapshot"),
        }
    }
}
