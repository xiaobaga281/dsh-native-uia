# 07-action.ps1 -- element actions and wait conditions
#
# Part of worker/uia-worker.ps1, dot-sourced by it in the order scripts/lib/sources.mjs declares.
# It lives in its own file only so a section can be read without scrolling the whole RPC server.
# Dot-sourcing shares the entry's script scope, so a helper here may use $script:W and may call
# any function from any other part: neighbour order is not a dependency.
# ---------------------------------------------------------------- actions
function Is-ForegroundHwnd($hwnd) {
  try { return ([Native]::GetForegroundWindow() -eq [IntPtr]$hwnd) } catch { return $false }
}

function Foreground-Hwnd {
  try { return [Native]::GetForegroundWindow() } catch { return [IntPtr]::Zero }
}

function Cursor-Pos {
  try { $p = [System.Windows.Forms.Cursor]::Position; return @{ x = [int]$p.X; y = [int]$p.Y } } catch { return @{ x = -1; y = -1 } }
}

function Test-Escape {
  # VK_ESCAPE high bit = physically held right now. Checked between batch steps and inside the
  # pointer glide so a user pressing ESC stops the run promptly instead of only at the next command.
  try { return (([int][Native]::GetAsyncKeyState(0x1B)) -band 0x8000) -ne 0 } catch { return $false }
}

function Invoke-PixelAction($re, $action, $value) {
  # Drive the physical pointer at the element's own BoundingRectangle. Only used when the mode is
  # foreground, or auto and the UIA path could not act on this element.
  $rc = $re.rect
  if ($null -eq $rc -or [int]$rc.w -le 0 -or [int]$rc.h -le 0) {
    Err 'no_rect' ("pixel path needs a non-empty bounding rect for " + $re.controlType + " '" + (TruncStr $re.name 40) + "'")
  }
  $cx = [int]($rc.x + [Math]::Round($rc.w / 2)); $cy = [int]($rc.y + [Math]::Round($rc.h / 2))
  $exp = @{ windowId = [string]$re.windowId }
  switch ($action) {
    { $_ -in @('invoke', 'select', 'toggle', 'expand', 'collapse', 'focus') } {
      [void](Cmd-PointerClick @{ x = $cx; y = $cy; button = 'left'; expect = $exp }); return 'pixel-click'
    }
    'set_value' {
      [void](Cmd-PointerClick @{ x = $cx; y = $cy; button = 'left'; expect = $exp })
      [void](Cmd-Key @{ keys = 'ctrl+a' })
      # An empty value means "clear the field". Typing '' over the ctrl+a selection leaves it
      # untouched, so delete the selection explicitly instead.
      if ([string]$value -eq '') { [void](Cmd-Key @{ keys = 'del' }) }
      else { [void](Cmd-TypeText @{ text = [string]$value }) }
      return 'pixel-type'
    }
    'text_append' {
      [void](Cmd-PointerClick @{ x = $cx; y = $cy; button = 'left'; expect = $exp })
      [void](Cmd-TypeText @{ text = [string]$value }); return 'pixel-type'
    }
    'scroll_up'   { [void](Cmd-PointerScroll @{ x = $cx; y = $cy; direction = 'up'; clicks = 3; expect = $exp }); return 'pixel-scroll' }
    'scroll_down' { [void](Cmd-PointerScroll @{ x = $cx; y = $cy; direction = 'down'; clicks = 3; expect = $exp }); return 'pixel-scroll' }
    default { Err 'unknown_action' ("no pixel path for action '" + $action + "'") }
  }
}

function Do-Action($re, $action, $value, $step) {
  $mode = [string]$script:W.pointerMode
  $s = Dict $step
  if ($null -ne $s -and (BoolArg $s 'foreground' $false)) { $mode = 'foreground' }
  # These verbs have no honest pixel equivalent: ctrl-click cannot express RemoveFromSelection /
  # AddToSelection exactly, a drag cannot express ScrollItem.ScrollIntoView, and a slider drag
  # cannot express RangeValue.SetValue. Use the provider path even in foreground mode instead of
  # sending the verb into Invoke-PixelAction, where it can only end as unknown_action.
  $providerOnly = @('deselect', 'add_to_selection', 'scroll_to', 'set_range')
  if ($mode -eq 'foreground') {
    if ($providerOnly -contains $action) { return Invoke-UiaAction $re $action $value $step }
    return Invoke-PixelAction $re $action $value
  }
  if ($mode -eq 'auto') {
    try { return Invoke-UiaAction $re $action $value $step }
    catch {
      if ($providerOnly -contains $action) { throw }
      $msg = $_.Exception.Message
      if ($msg -like 'ERR|pattern_unsupported|*' -or $msg -like 'ERR|read_only|*' -or $msg -like 'ERR|action_failed|*') {
        return Invoke-PixelAction $re $action $value
      }
      throw
    }
  }
  return Invoke-UiaAction $re $action $value $step
}

function Invoke-UiaAction($re, $action, $value, $step) {
  $el = $re.ae
  $patterns = $re.patterns
  $s = Dict $step
  $forceFg = $false
  if ($null -ne $s) { $forceFg = BoolArg $s 'foreground' $false }
  $via = 'uia'
  switch ($action) {
    'invoke' {
      # Patterns come from the ref's cache (Get-RefPattern). When managed InvokePattern is absent,
      # fall back to native COM UIA 3.0 LegacyIAccessible.DoDefaultAction() (verified by RuntimeId)
      # so legacy Win32/MSAA/Electron/Qt controls can still be invoked in the background.
      $p = Get-RefPattern $re 'Invoke'
      if ($null -eq $p) {
        $t = Uia3-TargetOf $re
        if ($null -ne $t -and [Uia3]::TryDoDefaultAction($t.winHwnd, $t.elHwnd, $t.cx, $t.cy, $t.name, $t.rid)) {
          return 'uia3-legacy'
        }
        Err 'pattern_unsupported' ("element " + $re.controlType + " '" + (TruncStr $re.name 40) + "' does not support Invoke")
      }
      $p.Invoke(); return $via
    }
    'set_value' {
      $wr = Set-UiaValue $re ([string]$value)
      if ($wr -eq 'uia3-legacy') { return 'uia3-legacy' }
      return $via
    }
    'text_append' {
      if (Is-PasswordRef $re) { Err 'password_redacted' 'text_append cannot read a password field; use set_value or type' }
      $p = Get-RefPattern $re 'Value'
      if ($null -eq $p) { Err 'pattern_unsupported' ("element " + $re.controlType + " '" + (TruncStr $re.name 40) + "' does not support Value, cannot append") }
      $cur = ''
      try { $cur = [string]$p.Current.Value } catch { $cur = '' }
      Set-UiaValue $re ($cur + [string]$value) | Out-Null
      return $via
    }
    'toggle' {
      $p = Get-RefPattern $re 'Toggle'
      if ($null -eq $p) { Err 'pattern_unsupported' ("element " + $re.controlType + " does not support Toggle") }
      $p.Toggle(); return $via
    }
    'select' {
      $p = Get-RefPattern $re 'SelectionItem'
      if ($null -eq $p) {
        $t = Uia3-TargetOf $re
        if ($null -ne $t -and [Uia3]::TrySelect($t.winHwnd, $t.elHwnd, $t.cx, $t.cy, $t.name, $t.rid, 2)) { return 'uia3-legacy' }
        Err 'pattern_unsupported' ("element " + $re.controlType + " does not support SelectionItem")
      }
      $p.Select(); return $via
    }
    'deselect' {
      $p = Get-RefPattern $re 'SelectionItem'
      if ($null -eq $p) {
        $t = Uia3-TargetOf $re
        if ($null -ne $t -and [Uia3]::TrySelect($t.winHwnd, $t.elHwnd, $t.cx, $t.cy, $t.name, $t.rid, 16)) { return 'uia3-legacy' }
        Err 'pattern_unsupported' ("element " + $re.controlType + " does not support SelectionItem")
      }
      $p.RemoveFromSelection(); return $via
    }
    'add_to_selection' {
      $p = Get-RefPattern $re 'SelectionItem'
      if ($null -eq $p) {
        $t = Uia3-TargetOf $re
        if ($null -ne $t -and [Uia3]::TrySelect($t.winHwnd, $t.elHwnd, $t.cx, $t.cy, $t.name, $t.rid, 8)) { return 'uia3-legacy' }
        Err 'pattern_unsupported' ("element " + $re.controlType + " does not support SelectionItem")
      }
      $p.AddToSelection(); return $via
    }
    'scroll_to' {
      # ScrollItem.ScrollIntoView is the provider's own "bring me into the viewport", which is
      # cheaper and more correct than the wheel: it moves the exact container that owns the item and
      # never overshoots. Ensure-InView (the wheel path used before every act) stays as the fallback
      # for items whose provider has no ScrollItem.
      $p = Get-RefPattern $re 'ScrollItem'
      if ($null -eq $p) { Err 'pattern_unsupported' ("element " + $re.controlType + " does not support ScrollItem") }
      try { $p.ScrollIntoView() } catch { Err 'action_failed' ('ScrollIntoView threw: ' + $_.Exception.Message) }
      return $via
    }
    'set_range' {
      # A slider/spinner was a pointer target only: the model had to drag it and hope. RangeValue has
      # SetValue(value); clamp to the provider's own Min/Max instead of letting it throw.
      $p = Get-RefPattern $re 'RangeValue'
      if ($null -eq $p) { Err 'pattern_unsupported' ("element " + $re.controlType + " does not support RangeValue") }
      $num = 0.0
      $txt = [string]$value
      if (-not [double]::TryParse($txt, [System.Globalization.NumberStyles]::Float, [System.Globalization.CultureInfo]::InvariantCulture, [ref]$num)) {
        Err 'bad_arg' ('set_range needs a numeric value, got "' + (TruncStr $txt 40) + '"')
      }
      try {
        $cur = $p.Current
        if ($num -lt $cur.Minimum) { $num = $cur.Minimum }
        if ($num -gt $cur.Maximum) { $num = $cur.Maximum }
      } catch { }
      try { $p.SetValue($num) } catch { Err 'action_failed' ('RangeValue.SetValue threw: ' + $_.Exception.Message) }
      return $via
    }
    'expand' {
      $p = Get-RefPattern $re 'ExpandCollapse'
      if ($null -eq $p) { Err 'pattern_unsupported' ("element " + $re.controlType + " does not support ExpandCollapse") }
      $p.Expand(); return $via
    }
    'collapse' {
      $p = Get-RefPattern $re 'ExpandCollapse'
      if ($null -eq $p) { Err 'pattern_unsupported' ("element " + $re.controlType + " does not support ExpandCollapse") }
      $p.Collapse(); return $via
    }
    'scroll_up' {
      $p = Get-RefPattern $re 'Scroll'
      if ($null -eq $p) { Err 'pattern_unsupported' ("element " + $re.controlType + " does not support Scroll") }
      try { if (-not [bool]$p.Current.VerticallyScrollable) { Err 'action_failed' ("element " + $re.controlType + " is not vertically scrollable") } } catch { }
      try { $p.ScrollVertical([System.Windows.Automation.ScrollAmount]::SmallDecrement) } catch { Err 'action_failed' ('ScrollVertical threw: ' + $_.Exception.Message) }
      return $via
    }
    'scroll_down' {
      $p = Get-RefPattern $re 'Scroll'
      if ($null -eq $p) { Err 'pattern_unsupported' ("element " + $re.controlType + " does not support Scroll") }
      try { if (-not [bool]$p.Current.VerticallyScrollable) { Err 'action_failed' ("element " + $re.controlType + " is not vertically scrollable") } } catch { }
      try { $p.ScrollVertical([System.Windows.Automation.ScrollAmount]::SmallIncrement) } catch { Err 'action_failed' ('ScrollVertical threw: ' + $_.Exception.Message) }
      return $via
    }
    'focus' {
      if (-not $forceFg -and -not (Is-ForegroundHwnd $re.hwnd)) {
        $script:W.stats.refused += 1
        Err 'needs_foreground' ('action focus on window ' + $re.windowId + ' would raise it; pass {"foreground":true} on the step to allow it')
      }
      if ($forceFg) { try { [void][Native]::SetForegroundWindow([IntPtr]$re.hwnd) } catch { } }
      try { $el.SetFocus() } catch { Err 'action_failed' ('SetFocus threw: ' + $_.Exception.Message) }
      return $via
    }
    default {
      Err 'unknown_action' ("unsupported action '" + $action + "' (invoke|set_value|toggle|select|deselect|add_to_selection|expand|collapse|scroll_up|scroll_down|scroll_to|set_range|focus|text_append)")
    }
  }
}

function Raise-Foreground($entry) {
  $h = [IntPtr]$entry.hwnd
  # A minimized window has no usable screen rect, so pixel coordinates taken from the last
  # snapshot point at nothing. Restore it before raising so the raise is actually clickable.
  try { if ([Native]::IsIconic($h)) { [void][Native]::ShowWindow($h, 9); Start-Sleep -Milliseconds 80 } } catch { }
  try { [void][Native]::SetForegroundWindow($h) } catch { }
}

# ---------------------------------------------------------------- conditions
function Target-Element($entry, $cond, $refMap) {
  $c = Dict $cond
  $ref = $c.Item('ref')
  if ($null -ne $ref -and [string]$ref -ne '') {
    $re = Resolve-Ref $ref $refMap
    return $re
  }
  $by = Dict $c.Item('by')
  if ($null -eq $by) { $by = @{} }
  if ($c.ContainsKey('windowId')) { $entry = Window-Entry ([string]$c.Item('windowId')) }
  $el = Find-ByDescriptor $entry $by
  if ($null -eq $el) { return $null }
  return @{ synthetic = $true; ae = $el; windowId = $entry.id; hwnd = $entry.hwnd; patterns = (PatternsOf $el); name = [string]$el.Current.Name; controlType = (ControlTypeName $el.Current.ControlType); className = [string]$el.Current.ClassName; automationId = [string]$el.Current.AutomationId; ref = $null }
}

# Vertical scroll percent for the scroll_percent_changed verify. $null means "no usable Scroll
# reading" (pattern unsupported, element unreadable, or not scrollable - UIA reports -1 for the
# percent then), so the caller can tell that apart from a genuine 0%. Routes through the ref's
# pattern cache (Get-RefPattern) like every other before→action→after read.
function Read-ScrollPercent($re) {
  if ($null -eq $re) { return $null }
  $sp = Get-RefPattern $re 'Scroll'
  if ($null -eq $sp) { return $null }
  try {
    $pct = [double]$sp.Current.VerticalScrollPercent
    if ($pct -lt 0) { return $null }
    return $pct
  } catch { return $null }
}

function Eval-Once($type, $entry, $cond, $before, $refMap, $scrollBefore) {
  $c = Dict $cond
  $expect = $c.Item('expect')
  switch ($type) {
    'element_appears' {
      $t = Target-Element $entry $cond $refMap
      $obs = 'absent'
      if ($null -ne $t) { $obs = 'present' }
      return @{ matched = ($null -ne $t); observed = $obs }
    }
    'element_gone' {
      $t = Target-Element $entry $cond $refMap
      $obs = 'absent'
      if ($null -ne $t) { $obs = 'present' }
      return @{ matched = ($null -eq $t); observed = $obs }
    }
  }
  $t = Target-Element $entry $cond $refMap
  if ($null -eq $t) { return @{ matched = $false; observed = 'target missing'; error = 'element_gone' } }
  $cp = $null
  try { $cp = $t.ae.Current } catch { }
  if ($null -eq $cp) { return @{ matched = $false; observed = 'unreadable'; error = 'element_gone' } }
  # Verify predicates that compare a value must not turn a password field into an oracle. The
  # action itself may still target it (set_value / type); only the reading side is refused.
  $isPassword = $false
  try { $isPassword = [bool]$t['password'] } catch { }
  if (-not $isPassword) { try { $isPassword = [bool]$cp.IsPassword } catch { } }
  if ($isPassword -and ($type -eq 'value_equals' -or $type -eq 'value_changed' -or $type -eq 'no_change')) {
    return @{ matched = $false; observed = 'password field (redacted)'; error = 'password_redacted' }
  }
  $pats = $t.patterns
  if ($null -eq $pats -or $pats.Count -eq 0) { $pats = PatternsOf $t.ae }
  switch ($type) {
    'value_equals' {
      $v = Read-Value $t.ae $pats
      return @{ matched = ($v -eq [string]$expect); observed = (TruncStr $v 200) }
    }
    'value_changed' {
      $v = Read-Value $t.ae $pats
      return @{ matched = ($v -ne [string]$before); observed = (TruncStr $v 200); before = (TruncStr ([string]$before) 200) }
    }
    'no_change' {
      $v = Read-Value $t.ae $pats
      $n = [string]$cp.Name
      return @{ matched = ($v -eq [string]$before); observed = (TruncStr $v 200); name = (TruncStr $n 80) }
    }
    'name_contains' {
      $n = [string]$cp.Name
      return @{ matched = ($n.IndexOf([string]$expect, [StringComparison]::OrdinalIgnoreCase) -ge 0); observed = (TruncStr $n 120) }
    }
    'enabled_is' {
      $want = BoolArg (@{ v = $expect }) 'v' $true
      $e = [bool]$cp.IsEnabled
      return @{ matched = ($e -eq $want); observed = $e }
    }
    'scroll_percent_changed' {
      # 防循环的确定性判据："滚了但列表没动"（动作缓存不记结果的无限滚动）在这里有读数可依：
      # ScrollPattern.VerticalScrollPercent 与动作前读数（$scrollBefore，动作步开始时读一次）
      # 的差值 ≥ expect（默认 1）才命中。轮询复用上面的同一 Target-Element 管道。
      $sp = Get-RefPattern $t 'Scroll'
      if ($null -eq $sp) { return @{ matched = $false; observed = 'no Scroll pattern'; error = 'pattern_unsupported' } }
      $pct = $null
      try { $pct = [double]$sp.Current.VerticalScrollPercent } catch { $pct = $null }
      if ($null -eq $pct -or $pct -lt 0) { return @{ matched = $false; observed = 'not scrollable'; error = 'pattern_unsupported' } }
      $base = $scrollBefore
      if ($null -eq $base) { $base = $pct }  # 无动作前基线（独立 wait）：首轮读数即基线
      $want = 1.0
      if ($null -ne $expect -and [string]$expect -ne '') { try { $want = [Math]::Abs([double]$expect) } catch { $want = 1.0 } }
      $delta = [Math]::Abs($pct - [double]$base)
      return @{ matched = ($delta -ge $want); observed = ('percent=' + $pct); before = ('percent=' + $base) }
    }
    default {
      Err 'unknown_condition' ("unsupported condition type '" + $type + "'")
    }
  }
}

function Wait-Condition($entry, $cond, $timeoutMs, $before, $refMap, $scrollBefore) {
  $c = Dict $cond
  $type = [string]$c.Item('type')
  if ($type -eq '') { Err 'missing_arg' 'condition needs a type' }
  if ($null -eq $timeoutMs -or $timeoutMs -le 0) { $timeoutMs = 750 }
  $budget = $timeoutMs
  $left = BudgetLeftMs
  if ($left -lt $budget) { $budget = [int]$left }
  if ($budget -lt 0) { $budget = 0 }
  $st = TickNow
  $deadline = $st + ([Int64]$budget * 10000)
  $last = $null
  while ($true) {
    $last = Eval-Once $type $entry $cond $before $refMap $scrollBefore
    if ($last.matched) { break }
    # A redacted password read will never become a legal observation; waiting for the full timeout
    # only hides the reason. Element-gone is equally terminal.
    if ($last.ContainsKey('error') -and ($last.error -eq 'password_redacted' -or $last.error -eq 'element_gone')) { break }
    if ((TickNow) -ge $deadline) { break }
    Start-Sleep -Milliseconds 80
  }
  $r = [ordered]@{ type = $type; matched = [bool]$last.matched; ms = (MsFrom $st) }
  if ($last.ContainsKey('observed')) { $r['observed'] = $last.observed }
  if ($last.ContainsKey('before')) { $r['beforeObserved'] = $last.before }
  if ($last.ContainsKey('name')) { $r['observedName'] = $last.name }
  if ($last.ContainsKey('error')) { $r['error'] = $last.error }
  return $r
}

