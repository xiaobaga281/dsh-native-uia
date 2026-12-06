# 03-window.ps1 -- window registry and ref table
#
# Part of worker/uia-worker.ps1, dot-sourced by it in the order scripts/lib/sources.mjs declares.
# It lives in its own file only so a section can be read without scrolling the whole RPC server.
# Dot-sourcing shares the entry's script scope, so a helper here may use $script:W and may call
# any function from any other part: neighbour order is not a dependency.
# ---------------------------------------------------------------- window registry
function Ensure-Window($hwnd, $aeHint) {
  $hk = [string]$hwnd
  $existing = $script:W.winByHwnd.Item($hk)
  if ($null -ne $existing) {
    $e = $script:W.windows.Item($existing)
    if ($null -ne $e) { return $e }
  }
  $ae = $aeHint
  if ($null -eq $ae) {
    try { $ae = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$hwnd) } catch { $ae = $null }
  }
  if ($null -eq $ae) { return $null }
  try { $cp = $ae.Current } catch { return $null }
  $script:W.winSeq += 1
  $id = 'w' + $script:W.winSeq
  $entry = @{
    id        = $id
    hwnd      = [int]$hwnd
    pid       = [int]$cp.ProcessId
    class     = [string]$cp.ClassName
    revision  = 0
    snapshots = New-Object System.Collections.Generic.List[object]
    lastSeen  = (TickNow)
  }
  $script:W.windows[$id] = $entry
  $script:W.winByHwnd[$hk] = $id
  return $entry
}

function Window-Ae($entry) {
  try {
    $ae = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$entry.hwnd)
    if ($null -eq $ae) { return $null }
    $null = $ae.Current.Name
    return $ae
  } catch { return $null }
}


function Window-Entry($windowId) {
  if ($null -eq $windowId -or [string]$windowId -eq '') { Err 'missing_arg' 'windowId is required' }
  $e = $script:W.windows.Item([string]$windowId)
  if ($null -eq $e) { Err 'unknown_window' ("no such windowId: " + $windowId + '; call list_windows or resolve_window first') }
  return $e
}

function Is-PidHigherPrivilege($pidVal) {
  $p = [int]$pidVal
  if ($p -le 0) { return $false }
  if ($null -eq ('Native' -as [type])) { return $false }
  $k = [string]$p
  if ($script:W.elevatedPids.ContainsKey($k)) { return [bool]$script:W.elevatedPids[$k] }
  $res = $false
  try { $res = [bool][Native]::IsHigherPrivilegeThanSelf($p) } catch { $res = $false }
  $script:W.elevatedPids[$k] = $res
  return $res
}

function WindowInfo($entry, $cp, $screens = $null) {
  $rc = RectOf $cp
  $fg = $false
  try { $fg = ([Native]::GetForegroundWindow() -eq [IntPtr]$entry.hwnd) } catch { }
  # Minimized matters to the caller: a minimized window has no usable screen rect, so stale
  # snapshot coordinates point at nothing and pixel actions must not fire before a restore.
  $iconic = $false
  try { $iconic = [Native]::IsIconic([IntPtr]$entry.hwnd) } catch { }
  $info = @{
    windowId     = $entry.id
    pid          = $entry.pid
    appName      = (ProcNameOf $entry.pid)
    title        = (TruncStr ([string]$cp.Name) 200)
    class        = [string]$cp.ClassName
    hwnd         = $entry.hwnd
    rect         = $rc
    isForeground = $fg
    isMinimized  = $iconic
    revision     = $entry.revision
  }
  if (Is-PidHigherPrivilege $entry.pid) { $info['elevated'] = $true }
  if ($null -ne $screens -and $screens.Count -gt 0) {
    $info['screen'] = (Screen-IndexOfRect $rc $screens)
  }
  return $info
}

# Monitor inventory, with a pure-managed fallback for hosts where the native helper failed to
# compile. The native path is preferred: it returns physical pixels under PerMonitorV2 and a
# per-monitor effective DPI. Screen.AllScreens is only a shape-compatible fallback (scale=1).
function Get-Screens {
  $out = New-Object System.Collections.Generic.List[object]
  try {
    $native = [Native]::Screens()
    if ($null -ne $native -and $native.Count -gt 0) {
      foreach ($s in $native) {
        $out.Add([ordered]@{
          x = [int]$s.x; y = [int]$s.y; w = [int]$s.w; h = [int]$s.h
          workX = [int]$s.workX; workY = [int]$s.workY; workW = [int]$s.workW; workH = [int]$s.workH
          scale = [double]$s.scale; primary = [bool]$s.primary
        }) | Out-Null
      }
    }
  } catch { $out.Clear() }
  if ($out.Count -eq 0) {
    try {
      foreach ($s in [System.Windows.Forms.Screen]::AllScreens) {
        $b = $s.Bounds; $wa = $s.WorkingArea
        $out.Add([ordered]@{
          x = [int]$b.X; y = [int]$b.Y; w = [int]$b.Width; h = [int]$b.Height
          workX = [int]$wa.X; workY = [int]$wa.Y; workW = [int]$wa.Width; workH = [int]$wa.Height
          scale = 1.0; primary = [bool]$s.Primary
        }) | Out-Null
      }
    } catch { }
  }
  return ,$out
}

function Screen-IndexOfRect($rc, $screens) {
  if ($null -eq $rc -or $null -eq $screens -or $screens.Count -eq 0) { return -1 }
  $cx = [int]($rc.x + ($rc.w / 2))
  $cy = [int]($rc.y + ($rc.h / 2))
  for ($i = 0; $i -lt $screens.Count; $i++) {
    $s = $screens[$i]
    if ($cx -ge [int]$s.x -and $cx -lt ([int]$s.x + [int]$s.w) -and $cy -ge [int]$s.y -and $cy -lt ([int]$s.y + [int]$s.h)) {
      return $i
    }
  }
  return -1
}

# Read-only position metadata for an observation result (snapshot / find_text): which window is
# foreground RIGHT NOW, where the UIA focus sits, and whether that focus lives inside the observed
# window (pid comparison — advisory only; a multi-process host can misreport "not in this window").
# The next observation after a click/type then carries free proof of whether the action took
# effect: the focus moved into (or out of) the target window. Every probe is try/catch-guarded —
# a failure just omits the field and must never fail the observation it decorates. FocusedElement
# can also be slow against elevated/UAC windows, so the focus probe is bounded by the request
# budget as well: a soft skip (no field), never a throw inside an observation.
function Window-ObservationHeader($entry) {
  $obs = @{}
  $fgHwnd = [IntPtr]::Zero
  try { $fgHwnd = [Native]::GetForegroundWindow() } catch { }
  if ($fgHwnd -ne [IntPtr]::Zero) {
    try {
      $fgPid = 0
      try { [void][Native]::GetWindowThreadProcessId($fgHwnd, [ref]$fgPid) } catch { }
      $fg = [ordered]@{
        title    = (TruncStr ([Native]::TitleOf($fgHwnd)) 200)
        class    = (TruncStr ([Native]::ClassOf($fgHwnd)) 120)
        pid      = [int]$fgPid
        app      = $(if ($fgPid -gt 0) { ProcNameOf ([int]$fgPid) } else { '' })
        isTarget = $false
      }
      try { $fg['isTarget'] = ($fgHwnd -eq [IntPtr]$entry.hwnd) } catch { }
      $obs['foreground'] = $fg
    } catch { }
  }
  try {
    if ((BudgetLeftMs) -gt 150) {
      $fe = $null
      try { $fe = [System.Windows.Automation.AutomationElement]::FocusedElement } catch { $fe = $null }
      if ($null -ne $fe) {
        $fcp = $fe.Current
        $obs['focus'] = [ordered]@{
          controlType = (ControlTypeName $fcp.ControlType)
          name        = (TruncStr ([string]$fcp.Name) 120)
          pid         = [int]$fcp.ProcessId
          app         = (ProcNameOf ([int]$fcp.ProcessId))
        }
        try { $obs['focusInWindow'] = ([int]$fcp.ProcessId -eq [int]$entry.pid) } catch { }
      }
    }
  } catch { }
  return $obs
}

# ---------------------------------------------------------------- ref table
function New-Ref($entry, $ae, $cp, $node) {
  $script:W.refSeq += 1
  $ref = 'e' + $script:W.refSeq
  $re = @{
    ref          = $ref
    windowId     = $entry.id
    hwnd         = $entry.hwnd
    revision     = $entry.revision
    ae           = $ae
    runtimeId    = (RuntimeIdKey $ae)
    controlType  = $node.controlType
    name         = $node.name
    className    = $node.className
    fullName     = $node.fullName
    automationId = $node.automationId
    patterns     = $node.patterns
    enabled      = $node.enabled
    isOffscreen  = $node.isOffscreen
    rect         = $node.rect
    depth        = $node.depth
    # Advisory fields ride the ref record so computer_describe / act can answer them without a
    # second live read. Missing keys stay absent instead of becoming false/empty on the wire.
    help         = $node['help']
    accel        = $node['accel']
    accessKey    = $node['accessKey']
    itemStatus   = $node['itemStatus']
    localizedType = $node['localizedType']
    focus        = $node['focus']
    password     = $node['password']
    popup        = $node['popup']
    rebound      = $false
    patCache     = @{}
  }
  if ($node.Contains('popupHwnd') -and [int64]$node['popupHwnd'] -ne 0) {
    $re.hwnd = [int64]$node['popupHwnd']
  }
  $script:W.refs[$ref] = $re
  $script:W.refOrder.Add($ref)
  $script:W.totalRefs += 1
  if ($entry.snapshots.Count -gt 0) {
    $entry.snapshots[$entry.snapshots.Count - 1].refs.Add($ref)
  }
  return $re
}

function Evict-ForReservation($needed) {
  $evicted = @()
  $guard = 0
  while ($script:W.totalRefs + $needed -gt $script:W.maxRefs -and $guard -lt 400) {
    $guard += 1
    $victim = $null; $victimWin = $null
    foreach ($wid in @($script:W.windows.Keys)) {
      $e = $script:W.windows[$wid]
      if ($null -eq $e.snapshots -or $e.snapshots.Count -le 1) { continue }
      $cand = $e.snapshots[0]
      if ($null -eq $victim -or $cand.createdTick -lt $victim.createdTick) { $victim = $cand; $victimWin = $e }
    }
    if ($null -eq $victim) { break }
    $count = $victim.refs.Count
    foreach ($rk in $victim.refs) {
      # A ref list can hold an entry that never became a string key, and .Item($null) throws
      # "Key cannot be null" — which would abort the whole snapshot with internal_error.
      if ([string]::IsNullOrEmpty([string]$rk)) { continue }
      $r = $null
      if ($script:W.refs.ContainsKey($rk)) { $r = $script:W.refs[$rk] }
      if ($null -ne $r) {
        # Managed UIA elements are plain .NET objects (IsComObject(AutomationElement::RootElement)
        # is False), so Marshal.ReleaseComObject always threw here and the empty catch swallowed
        # it — a guaranteed-failing call that misled readers into seeing resource release. The
        # wrappers are reclaimed by GC; dropping the last reference is the cleanup.
        $r.ae = $null
        $script:W.refs.Remove($rk) | Out-Null
      }
      $i = $script:W.refOrder.IndexOf($rk)
      if ($i -ge 0) { $script:W.refOrder.RemoveAt($i) }
    }
    $victimWin.snapshots.RemoveAt(0)
    $script:W.totalRefs -= $count
    $script:W.stats.evictions += 1
    $evicted += @{ windowId = $victimWin.id; revision = $victim.revision; refs = $count }
  }
  return ,$evicted
}


