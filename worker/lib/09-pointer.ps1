# 09-pointer.ps1 -- physical pointer channel and window actions
#
# Part of worker/uia-worker.ps1, dot-sourced by it in the order scripts/lib/sources.mjs declares.
# It lives in its own file only so a section can be read without scrolling the whole RPC server.
# Dot-sourcing shares the entry's script scope, so a helper here may use $script:W and may call
# any function from any other part: neighbour order is not a dependency.
function Cmd-Shutdown($A) {
  return [ordered]@{
    closed    = $true
    totalRefs = $script:W.totalRefs
    windows   = $script:W.windows.Count
    workerPid = [int]$PID
  }
}

# ---------------------------------------------------------------- physical pointer channel
# This is the only place in the worker that puts motion on the desktop. It is deliberately
# separate from the UIA action channel: `act`/`commit_batch` deliver in the background and must
# keep the cursor still, while pointer_* moves the real OS cursor so a human (and the cursor
# halo) can see the agent working.
#
# Mechanics:
#   * every event is SendInput(INPUT_MOUSE) with MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_MOVE |
#     MOUSEEVENTF_VIRTUALDESK, dx/dy normalised to 0..65535 across the VIRTUAL screen
#   * SetCursorPos is not used and not even declared: placing the cursor would produce a single
#     observable position, and the acceptance test measures a trajectory
#   * coordinates are screen pixels in the same space UIA BoundingRectangle reports (physical,
#     because the worker made itself per-monitor-v2 aware at startup)
#   * the default glide is clamp(90 + distance * 0.35, 90, 600) ms, sampled every 8 ms along an
#     ease-in-out cubic straight line, so the middle steps are the longest and nothing teleports
#   * a click or a drag re-reads the window under the point (WindowFromPoint) immediately before
#     it presses and refuses unless the caller's `expect` matches; the overlay windows this plugin
#     draws are WS_EX_TRANSPARENT, so hit-testing here is already overlay-free
$script:ptrVirtSig = ''
$script:ptrPrecision = $false

function Ensure-Pointer {
  if (-not $script:nativeLoaded) { Err 'native_unavailable' 'the SendInput helper did not compile (Add-Type failed), the pointer channel is off' }
}

function Get-VirtScreen {
  # Measured live on every call (GetSystemMetrics is a sub-microsecond read) so monitor hotplug,
  # DPI changes, and RDP resizes never leave stale coordinate normalization cached in the worker.
  $x = 0; $y = 0; $w = 0; $h = 0
  try {
    # SM_XVIRTUALSCREEN=76 SM_YVIRTUALSCREEN=77 SM_CXVIRTUALSCREEN=78 SM_CYVIRTUALSCREEN=79
    $x = [int][Native]::GetSystemMetrics(76); $y = [int][Native]::GetSystemMetrics(77)
    $w = [int][Native]::GetSystemMetrics(78); $h = [int][Native]::GetSystemMetrics(79)
  } catch { }
  if ($w -le 0 -or $h -le 0) {
    # Fall back to the primary monitor's metrics, never to a guessed resolution: a hardcoded
    # 1920x1080 makes every coordinate normalisation wrong on any other display, and the error
    # is silent -- SendInput just lands somewhere else.
    try { $w = [int][Native]::GetSystemMetrics(0); $h = [int][Native]::GetSystemMetrics(1) } catch { }
    $x = 0; $y = 0
  }
  if ($w -le 0 -or $h -le 0) {
    # Last resort: ask the display stack directly (System.Windows.Forms knows the desktop even
    # when the user32 metrics call failed). Still measured, never assumed.
    try {
      $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
      $x = [int]$b.X; $y = [int]$b.Y; $w = [int]$b.Width; $h = [int]$b.Height
    } catch { }
  }
  if ($w -le 0 -or $h -le 0) {
    Err 'screen_unknown' 'cannot measure the virtual screen: GetSystemMetrics and Screen.Bounds both reported no area'
  }
  $sig = '' + $x + ',' + $y + ' ' + $w + 'x' + $h
  if ($sig -ne $script:ptrVirtSig) {
    $script:ptrVirtSig = $sig
    Log ('pointer virtual screen ' + $sig + ' inputByteSize=' + [Native]::InputByteSize)
  }
  return @{ x = $x; y = $y; w = $w; h = $h }
}

# winmm timer resolution: without it Thread.Sleep(1) can overshoot to ~15 ms and an 8 ms cadence
# quietly becomes a 16 ms one. Raised once for the life of the worker (it is cheap, and the cost
# of raising/releasing around every glide is a first sample that lands late).
function Begin-Precision {
  if ($script:ptrPrecision) { return }
  try { [void][Native]::timeBeginPeriod(1) } catch { }
  $script:ptrPrecision = $true
}

# Pixel -> 0..65535. The +0.5 puts the event on the pixel centre, which is what makes the last
# sample of a glide land on the requested pixel instead of one pixel short of it.
function To-Norm($px, $py, $v) {
  $nx = [int][Math]::Round((([double]$px - [double]$v.x) + 0.5) / [double]$v.w * 65535.0)
  $ny = [int][Math]::Round((([double]$py - [double]$v.y) + 0.5) / [double]$v.h * 65535.0)
  if ($nx -lt 0) { $nx = 0 } elseif ($nx -gt 65535) { $nx = 65535 }
  if ($ny -lt 0) { $ny = 0 } elseif ($ny -gt 65535) { $ny = 65535 }
  return @{ x = $nx; y = $ny }
}

function Pointer-Pos {
  $v = Get-VirtScreen
  try {
    $a = [Native]::CursorXY()
    $x = [int]$a[0]; $y = [int]$a[1]
    if ($x -eq -1 -and $y -eq -1) { return Cursor-Pos }
    if ($x -lt $v.x -or $x -ge ($v.x + $v.w) -or $y -lt $v.y -or $y -ge ($v.y + $v.h)) {
      Log ('pointer: cursor (' + $x + ',' + $y + ') is outside the reported virtual screen')
    }
    return @{ x = $x; y = $y }
  } catch { return Cursor-Pos }
}

function Apply-Ease($t, $kind) {
  if ($t -le 0) { return 0.0 }
  if ($t -ge 1) { return 1.0 }
  switch ($kind) {
    'linear' { return [double]$t }
    'ease-in' { return $t * $t * $t }
    'ease-out' { $u = 1.0 - $t; return 1.0 - ($u * $u * $u) }
    default {
      if ($t -lt 0.5) { return 4.0 * $t * $t * $t }
      $u = -2.0 * $t + 2.0
      return 1.0 - ($u * $u * $u) / 2.0
    }
  }
}

function Wait-Tick($deadlineTick) {
  while ((TickNow) -lt $deadlineTick) {
    $rem = ([double]$deadlineTick - [double](TickNow)) / 10000.0
    if ($rem -gt 2.5) {
      try { [Threading.Thread]::Sleep(1) } catch { break }
    } else {
      try { [Threading.Thread]::SpinWait(8) } catch { break }
    }
  }
}

function Glide-Duration($distancePx, $requestedMs) {
  $auto = 90.0 + $distancePx * 0.35
  if ($auto -lt 90.0) { $auto = 90.0 }
  if ($auto -gt 600.0) { $auto = 600.0 }
  if ($requestedMs -gt 0) {
    $d = [double]$requestedMs
    if ($d -lt 8.0) { $d = 8.0 }
    if ($d -gt 4000.0) { $d = 4000.0 }
    return @{ durationMs = [int][Math]::Round($d); source = 'caller' }
  }
  return @{ durationMs = [int][Math]::Round($auto); source = 'formula' }
}

# The path itself. Emits exactly floor(durationMs/8) absolute moves (or 2 when teleporting, which
# only the acceptance test does), sleeping until each 8 ms slot rather than sleeping 8 ms, so the
# cadence does not drift with timer resolution.
function Send-Pointer-Path($fromX, $fromY, $toX, $toY, $durationMs, $ease, $teleport) {
  $v = Get-VirtScreen
  $st = TickNow
  $expected = [int][Math]::Floor([double]$durationMs / 8.0)
  if ($expected -lt 1) { $expected = 1 }
  $points = New-Object System.Collections.Generic.List[object]
  $sent = 0
  $t0 = TickNow
  Begin-Precision
  if ($teleport) {
    $a = To-Norm $fromX $fromY $v
    if ([Native]::AbsMove($a.x, $a.y) -ne 1) { Err 'input_blocked' 'SendInput refused the move event (UIPI or a blocked input desktop)' }
    $sent++
    [void]$points.Add([ordered]@{ x = [int]$fromX; y = [int]$fromY; t = (MsFrom $t0) })
    $b = To-Norm $toX $toY $v
    if ([Native]::AbsMove($b.x, $b.y) -ne 1) { Err 'input_blocked' 'SendInput refused the move event (UIPI or a blocked input desktop)' }
    $sent++
    [void]$points.Add([ordered]@{ x = [int]$toX; y = [int]$toY; t = (MsFrom $t0) })
  } else {
    for ($i = 1; $i -le $expected; $i++) {
      if (Test-Escape) { Err 'cancelled' 'ESC pressed during pointer motion; glide aborted' }
      $f = Apply-Ease ([double]$i / [double]$expected) $ease
      $px = [int][Math]::Round([double]$fromX + ([double]$toX - [double]$fromX) * $f)
      $py = [int][Math]::Round([double]$fromY + ([double]$toY - [double]$fromY) * $f)
      if ($i -eq $expected) { $px = [int]$toX; $py = [int]$toY }   # never leave a rounding stub
      $n = To-Norm $px $py $v
      if ([Native]::AbsMove($n.x, $n.y) -ne 1) { Err 'input_blocked' ('SendInput dropped the move event at step ' + $i + ' of ' + $expected) }
      $sent++
      [void]$points.Add([ordered]@{ x = $px; y = $py; t = (MsFrom $t0) })
      Wait-Tick ($t0 + ([Int64]$i * 8 * 10000))
    }
  }
  return @{
    sent       = $sent
    expected   = $expected
    points     = $points
    ms         = (MsFrom $st)
    teleport   = [bool]$teleport
    durationMs = [int]$durationMs
    ease       = [string]$ease
  }
}

function Req-Coord($A, $name, $label) {
  $v = ArgOf $A $name
  if ($null -eq $v) { Err 'missing_arg' ("pointer needs a '" + $name + "' coordinate" + $(if ($label) { ' of ' + $label } else { '' })) }
  $d = $null
  try { $d = [double]$v } catch { Err 'bad_arg' ("'" + $name + "' is not a number: " + (OneLine ([string]$v))) }
  if ([double]::IsNaN($d) -or [double]::IsInfinity($d)) { Err 'bad_arg' ("'" + $name + "' is not finite") }
  return [int][Math]::Round($d)
}

function Assert-In-Station($x, $y) {
  $v = Get-VirtScreen
  if ($x -lt $v.x -or $x -gt ($v.x + $v.w - 1) -or $y -lt $v.y -or $y -gt ($v.y + $v.h - 1)) {
    Err 'out_of_bounds' ("point " + $x + "," + $y + " is outside the virtual screen " + $v.x + "," + $v.y + " " + $v.w + "x" + $v.h)
  }
}

function Window-Under-Info($x, $y) {
  $h = [Native]::HitTest([int]$x, [int]$y)
  $app = ''
  if ($h.pid -gt 0) { $app = ProcNameOf ([int]$h.pid) }
  return [ordered]@{
    hwnd     = [int64]$h.root
    hitHwnd  = [int64]$h.hit
    class    = (TruncStr ([string]$h.rootClass) 80)
    hitClass = (TruncStr ([string]$h.hitClass) 80)
    title    = (TruncStr ([string]$h.title) 140)
    pid      = [int64]$h.pid
    app      = $app
  }
}

function Expect-Of($A) {
  $e = Dict (ArgOf $A 'expect')
  if ($null -eq $e -or -not ($e -is [System.Collections.IDictionary])) { $e = @{} }
  $hwnd = $e.Item('hwnd')
  if ($null -eq $hwnd) { $hwnd = ArgOf $A 'expectHwnd' }
  $title = $e.Item('titleContains')
  if ($null -eq $title -or [string]$title -eq '') { $title = StrArg $A 'expectTitleContains' '' }
  $wid = [string]$e.Item('windowId')
  $allow = BoolArg $A 'allowAnyTarget' $false
  if ($null -ne $e.Item('allowAnyTarget')) { $allow = BoolArg $e 'allowAnyTarget' $allow }
  $hwndI = 0
  if ($null -ne $hwnd -and [string]$hwnd -ne '') {
    try { $hwndI = [int64][double]$hwnd } catch { Err 'bad_arg' ("expect.hwnd is not a number: " + (OneLine ([string]$hwnd))) }
  }
  if ($hwndI -eq 0 -and $wid -ne '') {
    $entry = $script:W.windows.Item($wid)
    if ($null -eq $entry) { Err 'unknown_window' ("expect.windowId '" + $wid + "' is not a window this worker knows") }
    try { $hwndI = [int64]$entry.hwnd } catch { $hwndI = 0 }
  }
  $titleS = [string]$title
  return @{ hwnd = $hwndI; title = $titleS; allowAny = [bool]$allow; named = (($hwndI -ne 0) -or ($titleS -ne '')) }
}

# The safety gate. Returns the hit-test plus a verdict; it never throws, because the caller has
# to put the cursor back before reporting the refusal.
function Test-Pointer-Target($exp, $x, $y) {
  $under = Window-Under-Info $x $y
  if (-not $exp.named) {
    if ($exp.allowAny) { return @{ under = $under; pass = $true; reason = ''; expectation = 'none (allowAnyTarget)' } }
    return @{ under = $under; pass = $false; expectation = 'none'
      reason = ("refusing to click at " + $x + "," + $y + " because nothing was declared as the expected target; " +
                "pass expect:{hwnd|windowId|titleContains} or say allowAnyTarget:true") }
  }
  $ok = $true; $why = ''
  if ($exp.hwnd -ne 0) {
    $isUnder = [Native]::IsSelfOrDescendant([IntPtr][int64]$under.hitHwnd, [IntPtr][int64]$exp.hwnd)
    $isRoot = ([int64]$under.hwnd -eq [int64]$exp.hwnd)
    $isPopup = $false
    if (-not ($isUnder -or $isRoot) -and [int64]$under.hwnd -ne 0) {
      try { $isPopup = [bool][Native]::IsOwnedOrPopupOf([IntPtr][int64]$under.hwnd, [IntPtr][int64]$exp.hwnd) } catch { $isPopup = $false }
    }
    if (-not ($isUnder -or $isRoot -or $isPopup)) {
      $ok = $false
      $why = ("the window under " + $x + "," + $y + " is hwnd " + $under.hwnd + " '" + $under.title + "' (hit hwnd " + $under.hitHwnd + "), not the expected hwnd " + $exp.hwnd)
    }
  }
  if ($ok -and $exp.title -ne '') {
    if (([string]$under.title).ToLowerInvariant().IndexOf($exp.title.ToLowerInvariant()) -lt 0) {
      $ok = $false
      $why = ("the window under " + $x + "," + $y + " is titled '" + $under.title + "', which does not contain '" + $exp.title + "'")
    }
  }
  return @{ under = $under; pass = $ok; reason = $why; expectation = ('hwnd=' + $exp.hwnd + ' titleContains=' + $exp.title) }
}

function Cmd-PointerTarget($A) {
  Ensure-Pointer
  $x = Req-Coord $A 'x' ''; $y = Req-Coord $A 'y' ''
  Assert-In-Station $x $y
  $v = Get-VirtScreen
  $n = To-Norm $x $y $v
  $e = Expect-Of $A
  $check = $null
  if ($e.named) { $check = Test-Pointer-Target $e $x $y }
  $r = [ordered]@{
    x    = [int]$x; y = [int]$y
    via  = 'physical'
    norm = [ordered]@{ x = [int]$n.x; y = [int]$n.y }
    under = (Window-Under-Info $x $y)
  }
  if ($null -ne $check) { $r['pass'] = [bool]$check.pass; $r['reason'] = [string]$check.reason }
  return $r
}

function Resolve-Mods($A, $name) {
  # Modifiers travel either as an array ("mods":["ctrl","shift"]) or as a "+"-joined string; both
  # shapes exist because the Node tools and the worker's own key parser speak different dialects.
  # Only the four modifier families are allowed: a full key here would silently become a chord.
  $raw = ArgOf $A $name
  if ($null -eq $raw) { return @() }
  $items = @()
  if ($raw -is [System.Collections.IEnumerable] -and -not ($raw -is [string])) {
    foreach ($x in $raw) { $items += [string]$x }
  } else {
    $items = @(([string]$raw).ToLowerInvariant() -split '\+' | Where-Object { $_ -ne '' })
  }
  $vks = New-Object System.Collections.Generic.List[int]
  $names = New-Object System.Collections.Generic.List[string]
  foreach ($m in $items) {
    $t = ([string]$m).Trim().ToLowerInvariant()
    if ($t -eq '') { continue }
    if (@('ctrl', 'control', 'shift', 'alt', 'option', 'win', 'meta', 'super', 'cmd') -notcontains $t) {
      Err 'bad_arg' ("modifier '" + (OneLine $t) + "' is not ctrl|shift|alt|win")
    }
    $vks.Add([int](Resolve-KeyVk $t)) | Out-Null
    # Report the caller's own modifier names back, not VK numbers: "17" in a reply is unreadable and
    # made the Node side print 按住 17.
    $names.Add($t) | Out-Null
  }
  return [ordered]@{ vks = @($vks); names = @($names) }
}

function Cmd-PointerClick($A) {
  Ensure-Pointer
  $x = Req-Coord $A 'x' ''; $y = Req-Coord $A 'y' ''
  Assert-In-Station $x $y
  $button = (StrArg $A 'button' 'left').ToLowerInvariant()
  if ($button -eq '') { $button = 'left' }
  if (@('left', 'right', 'middle') -notcontains $button) { Err 'bad_arg' ("button '" + $button + "' is not left|right|middle") }
  $double = BoolArg $A 'double' $false
  # triple = three presses (text selection in an edit, paragraph select). Anthropic's computer tool
  # exposes triple_click; without it a text-only model has no way to select a line.
  $triple = BoolArg $A 'triple' $false
  $mres = Resolve-Mods $A 'mods'
  $mods = @($mres.vks); $modNames = @($mres.names)
  $moveFirst = BoolArg $A 'moveFirst' $true
  $ease = (StrArg $A 'ease' 'ease-in-out').ToLowerInvariant()
  if (@('ease-in-out', 'linear', 'ease-in', 'ease-out') -notcontains $ease) { $ease = 'ease-in-out' }
  $pressMs = IntArg $A 'pressMs' 40
  if ($pressMs -lt 8) { $pressMs = 8 }
  if ($pressMs -gt 600) { $pressMs = 600 }
  $exp = Expect-Of $A
  $st = TickNow
  $start = Pointer-Pos

  # gate #1, before the cursor moves at all
  $g1 = Test-Pointer-Target $exp $x $y
  if (-not $g1.pass) {
    $script:W.stats.refused += 1
    Err 'target_mismatch' ("pointer_click refused without moving: " + $g1.reason)
  }

  $glide = $null
  if ($moveFirst) {
    $dx = [double]($x - [int]$start.x); $dy = [double]($y - [int]$start.y)
    $dist = [Math]::Sqrt($dx * $dx + $dy * $dy)
    $g = Glide-Duration $dist (IntArg $A 'durationMs' 0)
    if ($g.durationMs + 260 -gt (BudgetLeftMs)) {
      Err 'deadline_exceeded' ("the approach glide (" + $g.durationMs + " ms) plus the press does not fit the " + (BudgetLeftMs) + " ms left in this request")
    }
    $glide = Send-Pointer-Path ([int]$start.x) ([int]$start.y) $x $y $g.durationMs $ease $false
  }

  # gate #2, after the glide: the window under the point is re-read, not remembered
  $g2 = Test-Pointer-Target $exp $x $y
  if (-not $g2.pass) {
    $script:W.stats.refused += 1
    if ($null -ne $glide) {
      $cur = Pointer-Pos
      [void](Send-Pointer-Path ([int]$cur.x) ([int]$cur.y) ([int]$start.x) ([int]$start.y) 140 $ease $false)
    }
    Err 'target_mismatch' ("pointer_click refused after gliding and put the cursor back: " + $g2.reason)
  }

  $v = Get-VirtScreen
  $n = To-Norm $x $y $v
  $presses = 0
  $pressesWanted = if ($triple) { 3 } elseif ($double) { 2 } else { 1 }
  Begin-Precision
  # Modifiers are held for the WHOLE press sequence and released in finally (including partial
  # press failure): an Err thrown on modifier #2 or mid-press must never leave ctrl latched down.
  $pressedMods = New-Object System.Collections.Generic.List[int]
  try {
    foreach ($m in $mods) {
      if ([Native]::KeyDownVk([int]$m) -ne 1) { Err 'input_blocked' 'SendInput dropped a modifier key-down' }
      $pressedMods.Add([int]$m) | Out-Null
    }
    for ($p = 0; $p -lt $pressesWanted; $p++) {
      if ($p -gt 0) { [Threading.Thread]::Sleep(50) }
      if ([Native]::AbsButtonDown($n.x, $n.y, $button) -ne 1) { Err 'input_blocked' ('SendInput dropped the button-down event at press ' + ($p + 1)) }
      [Threading.Thread]::Sleep($pressMs)
      if ([Native]::AbsButtonUp($n.x, $n.y, $button) -ne 1) { Err 'input_blocked' ('SendInput dropped the button-up event at press ' + ($p + 1)) }
      $presses++
    }
  } finally {
    for ($j = $pressedMods.Count - 1; $j -ge 0; $j--) { [void][Native]::KeyUpVk([int]$pressedMods[$j]) }
  }
  $at = Pointer-Pos
  $script:W.stats.actionsPerformed += 1
  $r = [ordered]@{
    atCursor = [ordered]@{ x = [int]$at.x; y = [int]$at.y }
    via      = 'physical'
    button   = $button
    down     = $true
    up       = $true
    ms       = [Math]::Round((MsFrom $st), 1)
    presses  = [int]$presses
    double   = [bool]$double
    triple   = [bool]$triple
    mods     = [string]($modNames -join '+')
    pressMs  = [int]$pressMs
    moved    = [bool]($null -ne $glide)
    under    = $g2.under
    gate     = [ordered]@{ before = [bool]$g1.pass; after = [bool]$g2.pass; expectation = [string]$g2.expectation }
  }
  if ($null -ne $glide) {
    $r['distance'] = [Math]::Round([Math]::Sqrt([Math]::Pow([double]($x - [int]$start.x), 2) + [Math]::Pow([double]($y - [int]$start.y), 2)), 1)
    $r['samples'] = [int]$glide.sent
    $r['expectedSamples'] = [int]$glide.expected
  }
  return $r
}

function Cmd-PointerDrag($A) {
  Ensure-Pointer
  $fd = Dict (ArgOf $A 'from')
  $td = Dict (ArgOf $A 'to')
  if ($null -eq $fd -or -not ($fd -is [System.Collections.IDictionary])) { Err 'missing_arg' 'pointer_drag needs from:{x,y}' }
  if ($null -eq $td -or -not ($td -is [System.Collections.IDictionary])) { Err 'missing_arg' 'pointer_drag needs to:{x,y}' }
  $fx = Req-Coord $fd 'x' 'from'; $fy = Req-Coord $fd 'y' 'from'
  $tx = Req-Coord $td 'x' 'to'; $ty = Req-Coord $td 'y' 'to'
  Assert-In-Station $fx $fy; Assert-In-Station $tx $ty
  $button = (StrArg $A 'button' 'left').ToLowerInvariant()
  if (@('left', 'right', 'middle') -notcontains $button) { Err 'bad_arg' ("button '" + $button + "' is not left|right|middle") }
  $ease = (StrArg $A 'ease' 'ease-in-out').ToLowerInvariant()
  if (@('ease-in-out', 'linear', 'ease-in', 'ease-out') -notcontains $ease) { $ease = 'ease-in-out' }
  $holdMs = IntArg $A 'holdMs' 60
  if ($holdMs -lt 8) { $holdMs = 8 }
  if ($holdMs -gt 1000) { $holdMs = 1000 }
  $exp = Expect-Of $A
  $st = TickNow
  $start = Pointer-Pos

  # a drag is the most destructive gesture this channel can express, so the declared window has
  # to hold for the endpoints AND for points in between
  if ($exp.named) {
    foreach ($tf in @(0.0, 0.2, 0.4, 0.6, 0.8, 1.0)) {
      $px = [int][Math]::Round([double]$fx + ([double]$tx - [double]$fx) * $tf)
      $py = [int][Math]::Round([double]$fy + ([double]$ty - [double]$fy) * $tf)
      $c = Test-Pointer-Target $exp $px $py
      if (-not $c.pass) {
        $script:W.stats.refused += 1
        Err 'target_mismatch' ("pointer_drag refused before moving (probe at " + [Math]::Round($tf * 100) + "% of the path): " + $c.reason)
      }
    }
  }

  $d0x = [double]($fx - [int]$start.x); $d0y = [double]($fy - [int]$start.y)
  $dist0 = [Math]::Sqrt($d0x * $d0x + $d0y * $d0y)
  $dx = [double]($tx - $fx); $dy = [double]($ty - $fy)
  $dist = [Math]::Sqrt($dx * $dx + $dy * $dy)
  $g0 = Glide-Duration $dist0 (IntArg $A 'durationMs' 0)
  $g1 = Glide-Duration $dist (IntArg $A 'durationMs2' $g0.durationMs)
  $need = $g0.durationMs + $g1.durationMs + 2 * $holdMs + 300
  if ($need -gt (BudgetLeftMs)) {
    Err 'deadline_exceeded' ("this drag needs ~" + $need + " ms but only " + (BudgetLeftMs) + " ms are left in the request")
  }

  $approach = Send-Pointer-Path ([int]$start.x) ([int]$start.y) $fx $fy $g0.durationMs $ease $false
  $v = Get-VirtScreen
  $n = To-Norm $fx $fy $v
  Begin-Precision
  # Always release the mouse button in finally even if Esc cancels or Send-Pointer-Path throws mid-drag.
  $btnDown = $false
  $upOk = $false
  $travel = $null
  try {
    if ([Native]::AbsButtonDown($n.x, $n.y, $button) -ne 1) { Err 'input_blocked' 'SendInput dropped the drag button-down event' }
    $btnDown = $true
    [Threading.Thread]::Sleep($holdMs)
    # the button stays logically down; the travel events are plain absolute moves, which is what a
    # real drag looks like on the wire
    $travel = Send-Pointer-Path $fx $fy $tx $ty $g1.durationMs $ease $false
    [Threading.Thread]::Sleep($holdMs)
  } finally {
    if ($btnDown) {
      $relX = $tx; $relY = $ty
      if ($null -eq $travel) {
        $cur = Pointer-Pos
        $relX = [int]$cur.x; $relY = [int]$cur.y
      }
      $n2 = To-Norm $relX $relY $v
      try { $upOk = ([Native]::AbsButtonUp($n2.x, $n2.y, $button) -eq 1) } catch { }
      if (-not $upOk) {
        # never leave the desktop with a button held down: retry once, then say so loudly
        try { $upOk = ([Native]::AbsButtonUp($n2.x, $n2.y, $button) -eq 1) } catch { }
        if (-not $upOk) { Log 'pointer_drag: the button-up event was dropped twice; the desktop may still think the button is held' }
      }
    }
  }
  $at = Pointer-Pos
  $under = Window-Under-Info $tx $ty
  $script:W.stats.actionsPerformed += 1
  return [ordered]@{
    from            = [ordered]@{ x = [int]$fx; y = [int]$fy }
    to              = [ordered]@{ x = [int]$tx; y = [int]$ty }
    via             = 'physical'
    button          = $button
    down            = $true
    up              = [bool]$upOk
    distance        = [Math]::Round($dist, 1)
    durationMs      = [int]$g1.durationMs
    samples         = [int]$travel.sent
    expectedSamples = [int]$travel.expected
    approachSamples = [int]$approach.sent
    holdMs          = [int]$holdMs
    atCursor        = [ordered]@{ x = [int]$at.x; y = [int]$at.y }
    under           = $under
    ms              = [Math]::Round((MsFrom $st), 1)
  }
}

# Read-only: where is the caret / the keyboard focus right now, for an element the caller already
# has a ref for. This is the instrument that turns "an event was queued" into "the click landed".
# Named-key -> virtual-key-code table for the physical keyboard channel (Cmd-Key). Letters and digits
# are resolved by ASCII in Resolve-KeyVk; this table covers the rest.
$script:VK = @{
  'ctrl' = 0x11; 'control' = 0x11; 'lctrl' = 0xA2; 'rctrl' = 0xA3; 'ctrlright' = 0xA3;
  'alt' = 0x12; 'option' = 0x12; 'lalt' = 0xA4; 'ralt' = 0xA5; 'altright' = 0xA5;
  'shift' = 0x10; 'lshift' = 0xA0; 'rshift' = 0xA1; 'shiftright' = 0xA1;
  'win' = 0x5B; 'lwin' = 0x5B; 'winleft' = 0x5B; 'meta' = 0x5B; 'super' = 0x5B; 'cmd' = 0x5B;
  'winright' = 0x5C; 'rwin' = 0x5C; 'apps' = 0x5D; 'menu' = 0x5D;
  'enter' = 0x0D; 'return' = 0x0D; 'tab' = 0x09; 'esc' = 0x1B; 'escape' = 0x1B;
  'backspace' = 0x08; 'delete' = 0x2E; 'del' = 0x2E; 'insert' = 0x2D; 'space' = 0x20; 'spacebar' = 0x20;
  'up' = 0x26; 'down' = 0x28; 'left' = 0x25; 'right' = 0x27; 'home' = 0x24; 'end' = 0x23;
  'pageup' = 0x21; 'pgup' = 0x21; 'pagedown' = 0x22; 'pgdn' = 0x22;
  'printscreen' = 0x2C; 'prtsc' = 0x2C; 'capslock' = 0x14; 'numlock' = 0x90; 'scrolllock' = 0x91; 'pause' = 0x13;
  'f1' = 0x70; 'f2' = 0x71; 'f3' = 0x72; 'f4' = 0x73; 'f5' = 0x74; 'f6' = 0x75;
  'f7' = 0x76; 'f8' = 0x77; 'f9' = 0x78; 'f10' = 0x79; 'f11' = 0x7A; 'f12' = 0x7B;
  # OEM US-layout punctuation keys so hotkeys like ctrl+-, ctrl+=, ctrl+/, ctrl+[ work natively.
  '-' = 0xBD; 'minus' = 0xBD; 'dash' = 0xBD;
  '=' = 0xBB; 'equal' = 0xBB; 'equals' = 0xBB; 'plus' = 0xBB;
  '[' = 0xDB; 'lbracket' = 0xDB; ']' = 0xDD; 'rbracket' = 0xDD;
  ';' = 0xBA; 'semicolon' = 0xBA; "'" = 0xDE; 'quote' = 0xDE; 'apostrophe' = 0xDE;
  ',' = 0xBC; 'comma' = 0xBC; '.' = 0xBE; 'period' = 0xBE; 'dot' = 0xBE;
  '/' = 0xBF; 'slash' = 0xBF; '\' = 0xDC; 'backslash' = 0xDC;
  '`' = 0xC0; 'grave' = 0xC0; 'backtick' = 0xC0;
  # Numpad and media/browser keys.
  'num0' = 0x60; 'num1' = 0x61; 'num2' = 0x62; 'num3' = 0x63; 'num4' = 0x64;
  'num5' = 0x65; 'num6' = 0x66; 'num7' = 0x67; 'num8' = 0x68; 'num9' = 0x69;
  'nummul' = 0x6A; 'numadd' = 0x6B; 'numsub' = 0x6D; 'numdec' = 0x6E; 'numdiv' = 0x6F;
  'browserback' = 0xA6; 'browserforward' = 0xA7; 'browserrefresh' = 0xA8;
  'volumemute' = 0xAD; 'volumedown' = 0xAE; 'volumeup' = 0xAF;
  'medianext' = 0xB0; 'mediaprev' = 0xB1; 'mediastop' = 0xB2; 'mediaplaypause' = 0xB3;
}
function Resolve-KeyVk($tok) {
  if ($script:VK.ContainsKey($tok)) { return [int]$script:VK[$tok] }
  if ($tok.Length -eq 1) {
    $code = [int][char]$tok[0]
    if ($code -ge 97 -and $code -le 122) { return $code - 32 }   # a-z -> VK_A..VK_Z (ASCII uppercase)
    if ($code -ge 48 -and $code -le 57) { return $code }          # 0-9 -> VK_0..VK_9 (ASCII digit)
  }
  Err 'unknown_key' ("unrecognized key '" + (OneLine $tok) + "' (use a name like enter/tab/f5/up or a single letter/digit)")
}

function Cmd-TypeText($A) {
  $text = ArgOf $A 'text'
  if ($null -eq $text) { Err 'missing_arg' 'type_text needs text' }
  $text = [string]$text
  if ($text.Length -gt 4000) { Err 'too_long' 'type_text accepts at most 4000 characters' }
  if ($text -eq '') { return [ordered]@{ sent = 0; chars = 0; ms = 0 } }
  # Background path: a ref writes through ValuePattern, exactly like set_value. It never raises
  # the window, never moves the pointer and never touches the clipboard. This is the preferred
  # typing channel; the physical SendInput path below is only for controls without ValuePattern.
  $ref = StrArg $A 'ref' ''
  if ($ref -ne '') {
    $re = Resolve-Ref $ref $A
    $st = TickNow
    Set-UiaValue $re $text | Out-Null
    $script:W.stats.actionsPerformed += 1
    return [ordered]@{ sent = 0; chars = [int]$text.Length; via = 'uia'; ref = $ref; ms = [Math]::Round((MsFrom $st), 1) }
  }
  Ensure-Pointer
  # via = keyboard (default, per-character SendInput, semantics unchanged) | clipboard (write the
  # whole text with Set-Clipboard — built into Windows PowerShell 5.1, zero dependencies — and
  # deliver ONE ctrl+v through the same event pipeline Cmd-Key uses). The clipboard path is for
  # long text / text with newlines: 4000 characters as keyboard events is 8000 SendInput events,
  # one paste is 4. It deliberately does NOT save or restore the clipboard — documented loudly.
  $via = (StrArg $A 'via' 'keyboard').ToLowerInvariant()
  if (@('keyboard', 'clipboard') -notcontains $via) { Err 'bad_arg' ("via '" + (OneLine $via) + "' is not keyboard|clipboard") }
  $wid = StrArg $A 'windowId' ''
  if ($wid -ne '') {
    $entry = Window-Entry $wid
    try { [void][Native]::SetForegroundWindow([IntPtr]$entry.hwnd) } catch { }
    [Threading.Thread]::Sleep(30)
  }
  $st = TickNow
  if ($via -eq 'clipboard') {
    # Set-Clipboard can lose a race against a clipboard manager inspecting the same buffer —
    # retry once, then refuse honestly instead of pasting garbage.
    $clipOk = $false
    $clipErr = ''
    for ($attempt = 0; $attempt -lt 2 -and -not $clipOk; $attempt++) {
      try { Set-Clipboard -Value $text; $clipOk = $true } catch { $clipErr = $_.Exception.Message; Start-Sleep -Milliseconds 60 }
    }
    if (-not $clipOk) { Err 'clipboard_failed' ('Set-Clipboard threw twice (clipboard manager contention?): ' + (OneLine $clipErr)) }
    [Threading.Thread]::Sleep(30)   # let the write settle before the paste
    # ctrl+v through the exact pipeline Cmd-Key uses (KeyDownVk/KeyUpVk + Sleep(15)). VK_CONTROL
    # = 0x11, VK_V = 0x56; 'v' resolves to the same code in Resolve-KeyVk.
    Begin-Precision
    $ctrlDown = $false
    try {
      if ([Native]::KeyDownVk(0x11) -ne 1) { Err 'input_blocked' 'SendInput dropped the ctrl key-down' }
      $ctrlDown = $true
      if ([Native]::KeyDownVk(0x56) -ne 1) { Err 'input_blocked' 'SendInput dropped the v key-down' }
      [Threading.Thread]::Sleep(15)
      if ([Native]::KeyUpVk(0x56) -ne 1) { Err 'input_blocked' 'SendInput dropped the v key-up' }
    } finally {
      if ($ctrlDown) { [void][Native]::KeyUpVk(0x11) }
    }
    $script:W.stats.actionsPerformed += 1
    return [ordered]@{ sent = 4; chars = [int]$text.Length; via = 'clipboard'; ms = [Math]::Round((MsFrom $st), 1) }
  }
  $sent = [Native]::SendUnicode($text)
  if ($sent -lt 1) { Err 'input_blocked' 'SendInput accepted none of the key events (blocked input desktop?)' }
  $script:W.stats.actionsPerformed += 1
  return [ordered]@{ sent = [int]$sent; chars = [int]$text.Length; via = 'physical'; ms = [Math]::Round((MsFrom $st), 1) }
}

function Cmd-Key($A) {
  Ensure-Pointer
  $combo = StrArg $A 'keys' ''
  if ($combo -eq '') { $combo = StrArg $A 'key' '' }
  if ($combo -eq '') { Err 'missing_arg' 'key needs keys, e.g. "enter" or "ctrl+c" or "alt+tab"' }
  $tokens = @(($combo.ToLowerInvariant() -split '\+') | Where-Object { $_ -ne '' })
  if ($tokens.Count -eq 0) { Err 'bad_arg' ('could not parse keys: ' + (OneLine $combo)) }
  $mods = New-Object System.Collections.Generic.List[int]
  $main = 0
  for ($i = 0; $i -lt $tokens.Count; $i++) {
    $vk = Resolve-KeyVk ([string]$tokens[$i])
    if ($i -lt $tokens.Count - 1) { $mods.Add([int]$vk) | Out-Null } else { $main = [int]$vk }
  }
  $st = TickNow
  # repeat: tab/tab/tab/tab is one call instead of four round trips (Anthropic's key tool has the
  # same knob). holdMs: a held key (space to pan, shift to range-select) — capped so a held modifier
  # cannot outlive the request budget.
  $repeat = IntArg $A 'repeat' 1
  if ($repeat -lt 1) { $repeat = 1 }; if ($repeat -gt 100) { $repeat = 100 }
  $holdMs = IntArg $A 'holdMs' 15
  if ($holdMs -lt 1) { $holdMs = 1 }; if ($holdMs -gt 30000) { $holdMs = 30000 }
  Begin-Precision
  $pressedMods = New-Object System.Collections.Generic.List[int]
  try {
    foreach ($m in $mods) {
      if ([Native]::KeyDownVk([int]$m) -ne 1) { Err 'input_blocked' 'SendInput dropped a modifier key-down' }
      $pressedMods.Add([int]$m) | Out-Null
    }
    for ($n = 0; $n -lt $repeat; $n++) {
      if ([Native]::KeyDownVk($main) -ne 1) { Err 'input_blocked' 'SendInput dropped the key-down' }
      [Threading.Thread]::Sleep($holdMs)
      if ([Native]::KeyUpVk($main) -ne 1) { Err 'input_blocked' 'SendInput dropped the key-up' }
      if ($n -lt $repeat - 1) { [Threading.Thread]::Sleep(20) }
    }
  } finally {
    for ($j = $pressedMods.Count - 1; $j -ge 0; $j--) { [void][Native]::KeyUpVk([int]$pressedMods[$j]) }
  }
  $script:W.stats.actionsPerformed += 1
  # Field name is `combo`, not `keys`: a dictionary field literally named "keys" is shadowed by
  # PowerShell member lookup ($dict.Keys) and serialises as {}. JsonOf enumerates entries
  # explicitly, and the name stays clear of the collision anyway.
  return [ordered]@{ combo = $combo; via = 'physical'; repeat = [int]$repeat; holdMs = [int]$holdMs; ms = [Math]::Round((MsFrom $st), 1) }
}

function Cmd-PointerScroll($A) {
  Ensure-Pointer
  $x = Req-Coord $A 'x' ''; $y = Req-Coord $A 'y' ''
  Assert-In-Station $x $y
  $dir = (StrArg $A 'direction' 'down').ToLowerInvariant()
  if (@('up', 'down', 'left', 'right') -notcontains $dir) { Err 'bad_arg' ("direction '" + $dir + "' is not up|down|left|right") }
  $clicks = IntArg $A 'clicks' 3
  if ($clicks -lt 1) { $clicks = 1 }; if ($clicks -gt 50) { $clicks = 50 }
  $horiz = ($dir -eq 'left' -or $dir -eq 'right')
  $sign = if ($dir -eq 'down' -or $dir -eq 'left') { -1 } else { 1 }
  $exp = Expect-Of $A
  $g = Test-Pointer-Target $exp $x $y
  if (-not $g.pass) { $script:W.stats.refused += 1; Err 'target_mismatch' ('pointer_scroll refused: ' + $g.reason) }
  $v = Get-VirtScreen; $n = To-Norm $x $y $v
  $mres = Resolve-Mods $A 'mods'
  $mods = @($mres.vks); $modNames = @($mres.names)
  Begin-Precision
  $st = TickNow
  if ([Native]::AbsMove($n.x, $n.y) -ne 1) { Err 'input_blocked' 'scroll move refused by SendInput' }
  $sent = 0
  # ctrl+wheel = zoom, shift+wheel = horizontal in most apps; held for the whole notch sequence and
  # released in finally (including partial press failure) so no modifier can stay latched down.
  $pressedMods = New-Object System.Collections.Generic.List[int]
  try {
    foreach ($m in $mods) {
      if ([Native]::KeyDownVk([int]$m) -ne 1) { Err 'input_blocked' 'SendInput dropped a modifier key-down' }
      $pressedMods.Add([int]$m) | Out-Null
    }
    for ($i = 0; $i -lt $clicks; $i++) {
      if (Test-Escape) { break }
      $d = $sign * 120
      $r = if ($horiz) { [Native]::AbsHWheel($n.x, $n.y, $d) } else { [Native]::AbsWheel($n.x, $n.y, $d) }
      if ($r -ne 1) { Err 'input_blocked' ('SendInput dropped the wheel event at ' + ($i + 1) + ' of ' + $clicks) }
      $sent++
      [Threading.Thread]::Sleep(12)
    }
  } finally {
    for ($j = $pressedMods.Count - 1; $j -ge 0; $j--) { [void][Native]::KeyUpVk([int]$pressedMods[$j]) }
  }
  $script:W.stats.actionsPerformed += 1
  return [ordered]@{ at = [ordered]@{ x = [int]$x; y = [int]$y }; direction = $dir; clicks = [int]$sent; horizontal = [bool]$horiz; mods = [string]($modNames -join '+'); via = 'physical'; under = $g.under; ms = [Math]::Round((MsFrom $st), 1) }
}

function Cmd-PointerMouse($A) {
  # The pieces a single click cannot express: hover (move only), press-and-hold across calls
  # (down/up), marquee/table selections, and reading where the cursor is. Anthropic's computer tool
  # splits mouse_move / left_mouse_down / left_mouse_up / cursor_position for exactly these cases.
  Ensure-Pointer
  $action = (StrArg $A 'action' 'position').ToLowerInvariant()
  if (@('move', 'down', 'up', 'position') -notcontains $action) {
    Err 'bad_arg' ("action '" + (OneLine $action) + "' is not move|down|up|position")
  }
  $button = (StrArg $A 'button' 'left').ToLowerInvariant()
  if (@('left', 'right', 'middle') -notcontains $button) { Err 'bad_arg' ("button '" + $button + "' is not left|right|middle") }
  $exp = Expect-Of $A
  $st = TickNow

  if ($action -eq 'position') {
    $p = Pointer-Pos
    $v = Get-VirtScreen
    $n = To-Norm $p.x $p.y $v
    return [ordered]@{
      action = 'position'
      x      = [int]$p.x; y = [int]$p.y
      norm   = [ordered]@{ x = [int]$n.x; y = [int]$n.y }
      under  = (Window-Under-Info $p.x $p.y)
      screen = [ordered]@{ x = [int]$v.x; y = [int]$v.y; w = [int]$v.w; h = [int]$v.h }
      ms     = [Math]::Round((MsFrom $st), 1)
    }
  }

  if ($action -eq 'move') {
    $x = Req-Coord $A 'x' ''; $y = Req-Coord $A 'y' ''
    Assert-In-Station $x $y
    $g1 = Test-Pointer-Target $exp $x $y
    if (-not $g1.pass) {
      $script:W.stats.refused += 1
      Err 'target_mismatch' ('pointer_mouse move refused without moving: ' + $g1.reason)
    }
    $start = Pointer-Pos
    $dist = [Math]::Sqrt([Math]::Pow([double]($x - [int]$start.x), 2) + [Math]::Pow([double]($y - [int]$start.y), 2))
    $g = Glide-Duration $dist (IntArg $A 'durationMs' 0)
    if ($g.durationMs + 200 -gt (BudgetLeftMs)) {
      Err 'deadline_exceeded' ('the glide (' + $g.durationMs + ' ms) does not fit the ' + (BudgetLeftMs) + ' ms left in this request')
    }
    Begin-Precision
    [void](Send-Pointer-Path ([int]$start.x) ([int]$start.y) $x $y $g.durationMs 'ease-in-out' $false)
    $at = Pointer-Pos
    $g2 = Test-Pointer-Target $exp $x $y
    $script:W.stats.actionsPerformed += 1
    return [ordered]@{
      action = 'move'
      atCursor = [ordered]@{ x = [int]$at.x; y = [int]$at.y }
      hover  = (Window-Under-Info $at.x $at.y)
      distance = [Math]::Round($dist, 1)
      ms     = [Math]::Round((MsFrom $st), 1)
      gate   = [ordered]@{ before = [bool]$g1.pass; after = [bool]$g2.pass }
    }
  }

  # down / up act at the CURRENT cursor: the caller may have moved it in an earlier call, and the
  # pair has to bracket whatever gesture happens in between. The declared window is still checked.
  $p = Pointer-Pos
  Assert-In-Station $p.x $p.y
  $check = Test-Pointer-Target $exp $p.x $p.y
  if (-not $check.pass) {
    $script:W.stats.refused += 1
    Err 'target_mismatch' ('pointer_mouse ' + $action + ' refused: ' + $check.reason)
  }
  $v = Get-VirtScreen
  $n = To-Norm $p.x $p.y $v
  Begin-Precision
  $ok = if ($action -eq 'down') { [Native]::AbsButtonDown($n.x, $n.y, $button) } else { [Native]::AbsButtonUp($n.x, $n.y, $button) }
  if ($ok -ne 1) { Err 'input_blocked' ('SendInput dropped the button-' + $action + ' event') }
  $script:W.stats.actionsPerformed += 1
  return [ordered]@{
    action = $action
    atCursor = [ordered]@{ x = [int]$p.x; y = [int]$p.y }
    button = $button
    under  = $check.under
    ms     = [Math]::Round((MsFrom $st), 1)
  }
}

function Cmd-WindowAction($A) {
  # Window state is part of operating a desktop: a minimized window has no usable rect, and a model
  # that cannot restore it is stuck with "坐标指向虚空". Only acts on windows already resolved by
  # the worker (windowId), never on an hwnd the caller supplies.
  $entry = Window-Entry (StrArg $A 'windowId' '')
  $action = (StrArg $A 'action' 'activate').ToLowerInvariant()
  if (@('activate', 'restore', 'minimize', 'maximize', 'move', 'resize') -notcontains $action) {
    Err 'bad_arg' ("action '" + (OneLine $action) + "' is not activate|restore|minimize|maximize|move|resize")
  }
  $h = [IntPtr]$entry.hwnd
  $st = TickNow
  $before = $null
  try { $before = [ordered]@{ iconic = [bool][Native]::IsIconic($h); rect = (RectOf ([System.Windows.Automation.AutomationElement]::FromHandle($h)).Current) } } catch { }
  Begin-Precision
  $applied = $false
  switch ($action) {
    'activate' {
      if ([Native]::IsIconic($h)) { [void][Native]::ShowWindow($h, 9); Start-Sleep -Milliseconds 90 }
      $applied = [bool][Native]::ForceForeground($h)
      if (-not $applied) { Err 'activation_refused' 'the foreground window did not switch (another process holds the foreground lock); retry after a user input event' }
    }
    'restore' { $applied = [bool][Native]::ShowWindow($h, 9) }
    'minimize' { $applied = [bool][Native]::ShowWindow($h, 6) }
    'maximize' { $applied = [bool][Native]::ShowWindow($h, 3) }
    'move' {
      $r = Get-WindowRectOf $h
      $x = IntArg $A 'x' ([int]$r.x); $y = IntArg $A 'y' ([int]$r.y)
      Assert-In-Station $x $y
      $applied = [bool][Native]::MoveWindow($h, [int]$x, [int]$y, [int]$r.w, [int]$r.h, $true)
    }
    'resize' {
      $r = Get-WindowRectOf $h
      $w = IntArg $A 'w' ([int]$r.w); $hh = IntArg $A 'h' ([int]$r.h)
      if ($w -lt 80 -or $hh -lt 60) { Err 'bad_arg' 'w/h must be at least 80x60' }
      $applied = [bool][Native]::MoveWindow($h, [int]$r.x, [int]$r.y, [int]$w, [int]$hh, $true)
    }
  }
  Start-Sleep -Milliseconds 90
  $after = $null
  try { $after = [ordered]@{ iconic = [bool][Native]::IsIconic($h); rect = (RectOf ([System.Windows.Automation.AutomationElement]::FromHandle($h)).Current); foreground = ([Native]::GetForegroundWindow() -eq $h) } } catch { }
  if ($applied) { $script:W.stats.actionsPerformed += 1 }
  return [ordered]@{
    windowId = [string]$entry.id
    action   = $action
    applied  = [bool]$applied
    before   = $before
    after    = $after
    ms       = [Math]::Round((MsFrom $st), 1)
  }
}

function Cmd-ClipboardRead($A) {
  # Text only. Reading a bitmap or a file list would be a different promise (and a different
  # privacy surface), so an unsupported shape reports empty instead of guessing.
  $text = ''
  $err = ''
  for ($attempt = 0; $attempt -lt 3; $attempt++) {
    try { $text = [string](Get-Clipboard -Raw -ErrorAction Stop); $err = ''; break } catch { $err = $_.Exception.Message; Start-Sleep -Milliseconds 60 }
  }
  if ($err -ne '') { Err 'clipboard_unavailable' ('Get-Clipboard failed three times (another app holds the clipboard): ' + (OneLine $err)) }
  return [ordered]@{
    text   = (TruncStr $text 20000)
    length = $text.Length
    empty  = [bool]($text -eq '')
    truncated = [bool]($text.Length -gt 20000)
  }
}

function Cmd-ClipboardWrite($A) {
  $text = StrArg $A 'text' ''
  if ($text.Length -gt 20000) { Err 'too_long' 'clipboard write accepts at most 20000 characters' }
  $ok = $false
  $err = ''
  $value = if ($text -eq '') { [string[]]@() } else { [string[]]@($text) }
  for ($attempt = 0; $attempt -lt 2 -and -not $ok; $attempt++) {
    try { Set-Clipboard -Value $value; $ok = $true } catch { $err = $_.Exception.Message; Start-Sleep -Milliseconds 60 }
  }
  if (-not $ok) { Err 'clipboard_failed' ('Set-Clipboard threw twice (clipboard manager contention?): ' + (OneLine $err)) }
  $script:W.stats.actionsPerformed += 1
  return [ordered]@{ length = $text.Length; cleared = $false }
}

function Cmd-ClipboardClear($A) {
  # Windows PowerShell 5.1's Set-Clipboard rejects an empty string ("Value cannot be null.
  # Parameter name: text") but clears fine when handed an empty string array; an empty
  # `write` takes the same path so "" means cleared rather than an error.
  $ok = $false
  $err = ''
  for ($attempt = 0; $attempt -lt 2 -and -not $ok; $attempt++) {
    try { Set-Clipboard -Value ([string[]]@()); $ok = $true } catch { $err = $_.Exception.Message; Start-Sleep -Milliseconds 60 }
  }
  if (-not $ok) { Err 'clipboard_failed' ('Set-Clipboard threw twice: ' + (OneLine $err)) }
  $script:W.stats.actionsPerformed += 1
  return [ordered]@{ cleared = $true; length = 0 }
}

function Get-WindowRectOf($h) {
  # RECT is nested in the Native class, so its PowerShell type name is 'Native+RECT'; a bare
  # `New-Object RECT` throws "找不到类型 [RECT]" (a plain, non-terminating-by-default cmdlet error
  # that still aborted every move/resize).
  $rect = New-Object 'Native+RECT'
  $ok = [Native]::GetWindowRect($h, [ref]$rect)
  if (-not $ok) { Err 'window_unreadable' 'GetWindowRect failed for this hwnd' }
  return [ordered]@{ x = [int]$rect.Left; y = [int]$rect.Top; w = [int]($rect.Right - $rect.Left); h = [int]($rect.Bottom - $rect.Top) }
}


