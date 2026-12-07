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
    id         = $id
    hwnd       = [int]$hwnd
    pid        = [int]$cp.ProcessId
    class      = [string]$cp.ClassName
    revision   = 0
    snapshots  = New-Object System.Collections.Generic.List[object]
    orphanRefs = New-Object System.Collections.Generic.List[string]
    lastSeen   = (TickNow)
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
  $now = TickNow
  $atMap = if ($script:W.ContainsKey('elevatedPidsAt') -and $null -ne $script:W.elevatedPidsAt) { $script:W.elevatedPidsAt } else { $null }
  if ($script:W.elevatedPids.ContainsKey($k)) {
    if ($null -eq $atMap -or -not $atMap.ContainsKey($k) -or (($now - [Int64]$atMap[$k]) -lt 600000000L)) {
      return [bool]$script:W.elevatedPids[$k]
    }
  }
  $res = $false
  try { $res = [bool][Native]::IsHigherPrivilegeThanSelf($p) } catch { $res = $false }
  if ($script:W.elevatedPids.Count -ge 256) {
    $script:W.elevatedPids.Clear()
    if ($null -ne $atMap) { $atMap.Clear() }
  }
  $script:W.elevatedPids[$k] = $res
  if ($null -ne $atMap) { $atMap[$k] = $now }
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
  $script:W.totalRefs = $script:W.refs.Count
  if ($null -ne $entry.snapshots -and $entry.snapshots.Count -gt 0) {
    $entry.snapshots[$entry.snapshots.Count - 1].refs.Add($ref) | Out-Null
  } else {
    # Track refs minted outside a snapshot (e.g. find_text or commit_batch by-steps on a window
    # that has never been snapshotted) so Evict-ForReservation and Remove-Window can reclaim them
    # instead of leaking orphan AutomationElement wrappers forever.
    if (-not $entry.ContainsKey('orphanRefs') -or $null -eq $entry['orphanRefs']) {
      $entry['orphanRefs'] = New-Object System.Collections.Generic.List[string]
    }
    $entry['orphanRefs'].Add($ref) | Out-Null
  }
  return $re
}

function Test-WindowAlive($entry) {
  if ($null -eq $entry) { return $false }
  $h = [int64]$entry.hwnd
  if ($h -le 0) { return $false }
  if ($null -ne ('Native' -as [type]) -and $null -ne ([Native].GetMethod('IsWindow'))) {
    try { return [bool][Native]::IsWindow([IntPtr]$h) } catch { return $true }
  }
  return $true
}

function Compact-RefOrder {
  if ($null -eq $script:W.refOrder) { return }
  if ($script:W.refOrder.Count -eq $script:W.refs.Count) {
    $script:W.totalRefs = $script:W.refs.Count
    return
  }
  $kept = New-Object System.Collections.Generic.List[string] ($script:W.refs.Count)
  foreach ($rk in $script:W.refOrder) {
    if (-not [string]::IsNullOrEmpty([string]$rk) -and $script:W.refs.ContainsKey($rk)) {
      $kept.Add($rk) | Out-Null
    }
  }
  $script:W.refOrder = $kept
  $script:W.totalRefs = $script:W.refs.Count
}

function Prune-DeadWindows([string]$keepWindowId = '') {
  $pruned = 0
  foreach ($wid in @($script:W.windows.Keys)) {
    if ($keepWindowId -ne '' -and $wid -eq $keepWindowId) { continue }
    $e = $script:W.windows[$wid]
    if ($null -eq $e) { continue }
    if (-not (Test-WindowAlive $e)) {
      Remove-Window $e
      $pruned += 1
    }
  }
  return $pruned
}

function Evict-ForReservation($needed, [string]$keepWindowId = '') {
  $evicted = @()
  $anyRemoved = $false
  $guard = 0
  # Tier 1: reclaim refs owned by windows that are already closed before touching live snapshots.
  if ($script:W.totalRefs + $needed -gt $script:W.maxRefs) {
    $deadCount = Prune-DeadWindows $keepWindowId
    if ($deadCount -gt 0) {
      $evicted += @{ reason = 'dead_windows'; windows = $deadCount }
    }
  }
  # Tier 2: evict the oldest superseded snapshot across windows that hold more than one snapshot.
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
        $r.patCache = $null
        $script:W.refs.Remove($rk) | Out-Null
        $anyRemoved = $true
      }
    }
    $victimWin.snapshots.RemoveAt(0)
    $script:W.totalRefs = $script:W.refs.Count
    $script:W.stats.evictions += 1
    $evicted += @{ windowId = $victimWin.id; revision = $victim.revision; refs = $count }
  }
  # Tier 3: evict oldest orphan refs (minted by commit_batch by-steps or find_text outside a
  # snapshot) from other windows first, then from the active window if still over ceiling.
  if ($script:W.totalRefs + $needed -gt $script:W.maxRefs) {
    $passIds = New-Object System.Collections.Generic.List[string]
    foreach ($wid in @($script:W.windows.Keys)) {
      if ($wid -ne $keepWindowId) { $passIds.Add($wid) | Out-Null }
    }
    if ($keepWindowId -ne '' -and $script:W.windows.ContainsKey($keepWindowId)) {
      $passIds.Add($keepWindowId) | Out-Null
    }
    foreach ($wid in $passIds) {
      if ($script:W.totalRefs + $needed -le $script:W.maxRefs) { break }
      $e = $script:W.windows[$wid]
      if ($null -eq $e -or -not $e.ContainsKey('orphanRefs') -or $null -eq $e['orphanRefs'] -or $e['orphanRefs'].Count -eq 0) { continue }
      $orph = $e['orphanRefs']
      $excess = ($script:W.totalRefs + $needed) - $script:W.maxRefs
      $take = [Math]::Min($orph.Count, $excess)
      if ($take -le 0) { continue }
      for ($oi = 0; $oi -lt $take; $oi++) {
        $rk = $orph[$oi]
        if ([string]::IsNullOrEmpty([string]$rk)) { continue }
        $r = $null
        if ($script:W.refs.ContainsKey($rk)) { $r = $script:W.refs[$rk] }
        if ($null -ne $r) {
          $r.ae = $null
          $r.patCache = $null
          $script:W.refs.Remove($rk) | Out-Null
          $anyRemoved = $true
        }
      }
      $orph.RemoveRange(0, $take)
      $script:W.totalRefs = $script:W.refs.Count
      $script:W.stats.evictions += 1
      $evicted += @{ windowId = $e.id; reason = 'orphan_refs'; refs = $take }
    }
  }
  # Tier 4: hard ceiling guard across many live windows -- evict the oldest inactive window's
  # sole remaining snapshot (never touching $keepWindowId) so totalRefs cannot escape maxRefs.
  while ($script:W.totalRefs + $needed -gt $script:W.maxRefs -and $guard -lt 800) {
    $guard += 1
    $victim = $null; $victimWin = $null
    foreach ($wid in @($script:W.windows.Keys)) {
      if ($keepWindowId -ne '' -and $wid -eq $keepWindowId) { continue }
      $e = $script:W.windows[$wid]
      if ($null -eq $e.snapshots -or $e.snapshots.Count -eq 0) { continue }
      $cand = $e.snapshots[0]
      if ($null -eq $victim -or $cand.createdTick -lt $victim.createdTick) { $victim = $cand; $victimWin = $e }
    }
    if ($null -eq $victim) { break }
    $count = $victim.refs.Count
    foreach ($rk in $victim.refs) {
      if ([string]::IsNullOrEmpty([string]$rk)) { continue }
      $r = $null
      if ($script:W.refs.ContainsKey($rk)) { $r = $script:W.refs[$rk] }
      if ($null -ne $r) {
        $r.ae = $null
        $r.patCache = $null
        $script:W.refs.Remove($rk) | Out-Null
        $anyRemoved = $true
      }
    }
    $victimWin.snapshots.RemoveAt(0)
    $script:W.totalRefs = $script:W.refs.Count
    $script:W.stats.evictions += 1
    $evicted += @{ windowId = $victimWin.id; revision = $victim.revision; refs = $count; reason = 'inactive_window' }
  }
  if ($anyRemoved) { Compact-RefOrder }
  return ,$evicted
}


