# 08-command.ps1 -- request handlers (snapshot..shutdown)
#
# Part of worker/uia-worker.ps1, dot-sourced by it in the order scripts/lib/sources.mjs declares.
# It lives in its own file only so a section can be read without scrolling the whole RPC server.
# Dot-sourcing shares the entry's script scope, so a helper here may use $script:W and may call
# any function from any other part: neighbour order is not a dependency.
# ---------------------------------------------------------------- commands
function Cmd-Ping($A) {
  if ($script:dpiMode -eq 0 -and $script:nativeLoaded) {
    try { $script:dpiMode = [Native]::MakeAware() } catch { }
  }
  # The station size comes from the ONE authoritative measurement (Get-VirtScreen: the virtual
  # screen with its measured fallback chain). A second derivation (SM_CXSCREEN plus WinForms
  # primary-screen bounds) disagrees with the pointer channel on multi-monitor boxes — exactly the
  # silent drift the "measure, never hardcode" rule exists for.
  # MakeAware has already run at startup (and above), so the metrics are physical.
  $v = Get-VirtScreen
  $w = [int]$v.w; $h = [int]$v.h
  return [ordered]@{
    psVersion    = $PSVersionTable.PSVersion.ToString()
    station      = @{ width = $w; height = $h }
    workerPid    = [int]$PID
    maxRefs      = [int]$script:W.maxRefs
    windowCount  = $script:W.windows.Count
    totalRefs    = $script:W.totalRefs
    startupMs    = [Math]::Round(([Diagnostics.Stopwatch]::GetTimestamp() - $script:W.startTick) / 10000.0, 1)
    nativeLoaded = [bool]$script:nativeLoaded
    dpiAware     = [int]$script:dpiMode
  }
}

function Match-RootWindow($w, $wantPid, $wantTitle, $wantClass, $titleExact, $wantRegex) {
  $cp = $null
  try { $cp = $w.Current } catch { return $false }
  $hwnd = [int]$cp.NativeWindowHandle
  if ($hwnd -eq 0) { return $false }
  $rc = RectOf $cp
  $iconic = $false
  try { $iconic = [Native]::IsIconic([IntPtr]$hwnd) } catch { }
  if (($rc.w -le 0 -or $rc.h -le 0) -and -not $iconic) { return $false }
  if ($wantPid -gt 0 -and [int]$cp.ProcessId -ne $wantPid) { return $false }
  if ($wantClass -ne '' -and ([string]$cp.ClassName).IndexOf($wantClass, [StringComparison]::OrdinalIgnoreCase) -lt 0) { return $false }
  $t = [string]$cp.Name
  if ($wantTitle -ne '') {
    if ($titleExact) { if (-not $t.Equals($wantTitle, [StringComparison]::OrdinalIgnoreCase)) { return $false } }
    elseif ($t.IndexOf($wantTitle, [StringComparison]::OrdinalIgnoreCase) -lt 0) { return $false }
  }
  if ($wantRegex -ne '') {
    try { if ($t -notmatch $wantRegex) { return $false } } catch { return $false }
  }
  return $true
}

function Cmd-ResolveWindow($A) {
  $windowId = StrArg $A 'windowId' ''
  if ($windowId -ne '') {
    $e = Window-Entry $windowId
    $ae = Window-Ae $e
    if ($null -eq $ae) { Err 'window_not_found' ("windowId " + $windowId + " is gone") }
    $info = WindowInfo $e ($ae.Current)
    $info['appearedMs'] = 0
    return $info
  }
  $wantPid = IntArg $A 'pid' 0
  $wantTitle = StrArg $A 'title' ''
  $wantClass = StrArg $A 'class' ''
  $wantRegex = StrArg $A 'titleRegex' ''
  $titleExact = BoolArg $A 'titleExact' $false
  $timeoutMs = IntArg $A 'timeoutMs' 4000
  if ($wantPid -eq 0 -and $wantTitle -eq '' -and $wantClass -eq '' -and $wantRegex -eq '') { Err 'missing_arg' 'resolve_window needs windowId, pid, title, class or titleRegex' }
  $st = TickNow
  $left = BudgetLeftMs
  if ($timeoutMs -gt $left) { $timeoutMs = [int]$left }
  if ($timeoutMs -lt 0) { $timeoutMs = 0 }
  $deadline = $st + ([Int64]$timeoutMs * 10000)
  while ($true) {
    foreach ($w in (RootWindows)) {
      if (Match-RootWindow $w $wantPid $wantTitle $wantClass $titleExact $wantRegex) {
        $hwnd = 0
        try { $hwnd = [int]$w.Current.NativeWindowHandle } catch { continue }
        $e = Ensure-Window $hwnd $w
        if ($null -eq $e) { continue }
        $info = WindowInfo $e ($w.Current)
        $info['appearedMs'] = [Math]::Round((MsFrom $st), 1)
        return $info
      }
    }
    if ((TickNow) -ge $deadline) { break }
    Start-Sleep -Milliseconds 150
  }
  $script:W.stats.refused += 1
  Err 'window_not_found' ("no window matching pid=" + $wantPid + " title='" + $wantTitle + "' class='" + $wantClass + "' after " + $timeoutMs + 'ms of polling')
}

function Cmd-ListWindows($A) {
  $onlyVisible = BoolArg $A 'onlyVisible' $true
  $screens = Get-Screens
  $out = New-Object System.Collections.Generic.List[object]
  foreach ($w in (RootWindows)) {
    $cp = $null
    try { $cp = $w.Current } catch { continue }
    $hwnd = [int]$cp.NativeWindowHandle
    if ($hwnd -eq 0) { continue }
    $rc = RectOf $cp
    $iconic = $false
    try { $iconic = [Native]::IsIconic([IntPtr]$hwnd) } catch { }
    $vis = $false
    try { $vis = [Native]::IsWindowVisible([IntPtr]$hwnd) } catch { }
    if ($onlyVisible -and (($rc.w -le 0 -or $rc.h -le 0) -or (-not $vis -and -not $iconic))) { continue }
    $e = Ensure-Window $hwnd $w
    if ($null -eq $e) { continue }
    $info = WindowInfo $e $cp $screens
    $info['isMinimized'] = $iconic
    $out.Add($info) | Out-Null
  }
  [void](Prune-DeadWindows)
  return [ordered]@{ windows = $out; count = $out.Count; totalRefs = $script:W.totalRefs; screens = $screens }
}

function Cmd-SystemTree($A) {
  # Read-only desktop map. This path must stay background: no SetForegroundWindow, no SetFocus,
  # no SendInput and no pointer movement. isForeground is only read for display.
  $st = TickNow
  $onlyVisible = BoolArg $A 'onlyVisible' $true
  $maxWindows = IntArg $A 'maxWindows' 30
  if ($maxWindows -lt 1) { $maxWindows = 1 }
  if ($maxWindows -gt 80) { $maxWindows = 80 }
  $childrenPerWindow = IntArg $A 'childrenPerWindow' 5
  if ($childrenPerWindow -lt 0) { $childrenPerWindow = 0 }
  if ($childrenPerWindow -gt 16) { $childrenPerWindow = 16 }
  $maxNodes = IntArg $A 'maxNodes' 320
  if ($maxNodes -lt 1) { $maxNodes = 1 }
  if ($maxNodes -gt 600) { $maxNodes = 600 }
  $depth = IntArg $A 'depth' 2
  if ($depth -lt 1) { $depth = 1 }
  if ($depth -gt 2) { $depth = 2 }
  $app = StrArg $A 'app' ''
  $needle = $app.ToLowerInvariant()
  $screens = Get-Screens

  # Build the window list first, then apply the display caps. This keeps totalWindows honest even
  # when maxWindows truncates the rendered set.
  $entries = New-Object System.Collections.Generic.List[object]
  foreach ($w in (RootWindows)) {
    $cp = $null
    try { $cp = $w.Current } catch { continue }
    $hwnd = [int]$cp.NativeWindowHandle
    if ($hwnd -eq 0) { continue }
    $rc = RectOf $cp
    $iconic = $false
    try { $iconic = [Native]::IsIconic([IntPtr]$hwnd) } catch { }
    $vis = $false
    try { $vis = [Native]::IsWindowVisible([IntPtr]$hwnd) } catch { }
    if ($onlyVisible -and (($rc.w -le 0 -or $rc.h -le 0) -or (-not $vis -and -not $iconic))) { continue }
    $e = Ensure-Window $hwnd $w
    if ($null -eq $e) { continue }
    $info = WindowInfo $e $cp $screens
    $info['isMinimized'] = $iconic
    # Keep the resolved entry on the record so pass 2 drills into THIS window, not the last $e.
    $info['_entry'] = $e
    if ($needle -ne '') {
      $hay = ([string]$info.appName + ' ' + [string]$info.title).ToLowerInvariant()
      if ($hay.IndexOf($needle, [StringComparison]::Ordinal) -lt 0) { continue }
    }
    $entries.Add($info) | Out-Null
  }

  $totalWindows = $entries.Count
  $truncated = ($totalWindows -gt $maxWindows)
  $partialReasons = @{}
  if ($totalWindows -gt $maxWindows) { $partialReasons['maxWindows'] = $true }
  $windows = New-Object System.Collections.Generic.List[object]
  $nodeCount = 0
  foreach ($info in $entries) {
    Test-Deadline 'system_tree'
    if ($windows.Count -ge $maxWindows -or $nodeCount -ge $maxNodes) {
      $truncated = $true
      if ($windows.Count -ge $maxWindows) { $partialReasons['maxWindows'] = $true }
      if ($nodeCount -ge $maxNodes) { $partialReasons['maxNodes'] = $true }
      break
    }
    $nodeCount += 1
    $node = [ordered]@{}
    foreach ($k in @($info.Keys)) { if ($k -ne '_entry') { $node[$k] = $info[$k] } }
    $node['children'] = @()
    $node['childrenTruncated'] = $false
    if ($depth -ge 2 -and $childrenPerWindow -gt 0 -and $nodeCount -lt $maxNodes) {
      $children = New-Object System.Collections.Generic.List[object]
      $hasMore = $false
      $wae = $null
      try { $wae = Window-Ae $info['_entry'] } catch { $wae = $null }
      if ($null -ne $wae) {
        $req = Snapshot-CacheRequest
        $walker = $null
        try { $walker = Get-SnapshotWalker 'control' } catch { $walker = $null }
        $child = $null
        if ($null -ne $walker) {
          try {
            $child = if ($null -ne $req) { $walker.GetFirstChild($wae, $req) } else { $walker.GetFirstChild($wae) }
          } catch { $child = $null }
        }
        $seen = 0
        while ($null -ne $child) {
          $seen += 1
          if ($seen -gt $childrenPerWindow) {
            $hasMore = $true
            $partialReasons['childrenPerWindow'] = $true
            break
          }
          if ($nodeCount -ge $maxNodes) {
            $hasMore = $true
            $partialReasons['maxNodes'] = $true
            break
          }
          try {
            $ccp = if ($null -ne $req) { $child.Cached } else { $child.Current }
            if ($null -ne $ccp) {
              $cct = ''
              try { $cct = ControlTypeName $ccp.ControlType } catch { }
              $cname = [string]$ccp.Name
              $cpass = $false
              try { $cpass = [bool]$ccp.IsPassword } catch { }
              $cfocus = $false
              try { $cfocus = [bool]$ccp.HasKeyboardFocus } catch { }
              $ch = [ordered]@{
                controlType = $cct
                name = (TruncStr $cname 120)
                className = [string]$ccp.ClassName
                automationId = [string]$ccp.AutomationId
                rect = RectOf $ccp
                enabled = [bool]$ccp.IsEnabled
                isOffscreen = [bool]$ccp.IsOffscreen
              }
              if ($cpass) { $ch['password'] = $true }
              if ($cfocus) { $ch['focus'] = $true }
              $children.Add($ch) | Out-Null
              $nodeCount += 1
            }
          } catch { }
          try {
            $child = if ($null -ne $req) { $walker.GetNextSibling($child, $req) } else { $walker.GetNextSibling($child) }
          } catch { $child = $null }
        }
      }
      $node['children'] = $children
      $node['childrenTruncated'] = [bool]$hasMore
      if ($hasMore) { $truncated = $true }
    }
    $windows.Add($node) | Out-Null
  }

  $result = [ordered]@{
    kind = 'desktop'
    depth = $depth
    screens = $screens
    windows = $windows
    totalWindows = $totalWindows
    returnedWindows = $windows.Count
    nodeCount = $nodeCount
    truncated = [bool]$truncated
    ms = (MsFrom $st)
  }
  if ($app -ne '') { $result['app'] = $app }
  if ($truncated -and $partialReasons.Count -gt 0) {
    $result['partialReason'] = (($partialReasons.Keys | Sort-Object) -join ',')
  }
  return $result
}

function Cmd-Snapshot($A) {
  $entry = Window-Entry (StrArg $A 'windowId' '')
  return Build-Snapshot $entry $A
}

function Cmd-Describe($A) {
  $ref = StrArg $A 'ref' ''
  $re = Resolve-Ref $ref $A
  # The descriptor rides the ref record: New-Ref already cached controlType/name/className/
  # automationId/patterns/enabled/isOffscreen/rect at snapshot time, and the only caller
  # (computer_act's Node-side policy precheck) needs exactly those fields — the same
  # cached-descriptor semantics Cmd-PrepareBatch has always judged policy on. The live COM re-read
  # is confined to the cache-miss branch: a rebound ref's cached fields belong to the OLD element
  # (Resolve-Ref swaps $re.ae without refreshing them), so only there is a re-read honest.
  if ($re.rebound) {
    $d = DescriptorOf $re $true
    $d['rebound'] = $true
    return $d
  }
  return DescriptorOf $re $false
}

function Cmd-DescriptorMatch($A) {
  # Read-only: resolves a by-descriptor exactly the way act / commit_batch / wait would, and reports
  # WHY (which rung of the ladder, how confident, whether it degraded) or what it nearly matched.
  # It sends no input, moves no pointer and mints no ref, so it is safe to call before a batch.
  $entry = Window-Entry (StrArg $A 'windowId' '')
  $by = Dict (ArgOf $A 'by')
  if ($null -eq $by) { Err 'missing_arg' 'descriptor_match needs a by descriptor' }
  $el = Find-ByDescriptor $entry $by
  $lm = $script:W.lastMatch
  if ($null -eq $lm) {
    $lm = @{
      matchedBy = ''; ladder = ''; score = 0.0; degraded = $false; candidateCount = 0
      scanned = 'all'; nameExact = $true; reason = 'no_match'; tried = @(); candidates = @()
      ambiguityAt = ''; diagnosticTruncated = $false
      candidateCountKnown = $true; fastCond = $null
    }
  }
  # The strict fast path resolved through FindFirst, which stops at the first hit and leaves the
  # real same-name count unknown (candidateCountKnown=false). This command is the read-only
  # diagnostic, so it re-runs the EXACT condition the resolver used as a full enumeration: a
  # same-name ambiguity surfaces here with its true candidate count instead of hiding behind a
  # fabricated one. Reads only — no input, no refs.
  if ($null -ne $el -and -not [bool]$lm.candidateCountKnown -and $null -ne $lm.fastCond) {
    $aeD = Window-Ae $entry
    if ($null -ne $aeD) {
      $recount = @()
      try { $recount = @($aeD.FindAll([System.Windows.Automation.TreeScope]::Descendants, $lm.fastCond)) } catch { $recount = @() }
      if ($recount.Count -ge 1) {
        $lm.candidateCount = $recount.Count
        $lm.candidateCountKnown = $true
        if ($recount.Count -gt 1 -and [string]$lm.ambiguityAt -eq '') { $lm.ambiguityAt = [string]$lm.ladder }
      }
    }
  }
  $r = [ordered]@{
    found          = [bool]($null -ne $el)
    windowId       = $entry.id
    matchedBy      = [string]$lm.matchedBy
    ladder         = [string]$lm.ladder
    score          = [double]$lm.score
    degraded       = [bool]$lm.degraded
    candidateCount = [int]$lm.candidateCount
    # true = counted from a full enumeration (or the recount above); false = the resolver only
    # ran FindFirst, so the count is "at least one" and a same-name ambiguity may still hide.
    candidateCountKnown = [bool]$lm.candidateCountKnown
    scanned        = [string]$lm.scanned
    nameExact      = [bool]$lm.nameExact
    # NOT @($lm.tried)/@($lm.candidates): Windows PowerShell 5.1 throws "Argument types do not
    # match" for @() around a List[object] made by New-Object (verified on 5.1.26100). JsonOf walks
    # IEnumerable, so the raw collections serialise as arrays without the cast.
    tried          = $lm.tried
    candidates     = $lm.candidates
  }
  if ([string]$lm.reason -ne '') { $r['reason'] = [string]$lm.reason }
  if ([string]$lm.ambiguityAt -ne '') { $r['ambiguityAt'] = [string]$lm.ambiguityAt }
  if ([bool]$lm.diagnosticTruncated) { $r['diagnosticTruncated'] = $true }
  if ($null -ne $el) {
    $cp = $null
    try { $cp = $el.Current } catch { $cp = $null }
    if ($null -ne $cp) {
      $r['element'] = [ordered]@{
        name         = (TruncStr ([string]$cp.Name) 160)
        automationId = [string]$cp.AutomationId
        controlType  = (ControlTypeName $cp.ControlType)
        className    = [string]$cp.ClassName
        enabled      = [bool]$cp.IsEnabled
        isOffscreen  = [bool]$cp.IsOffscreen
        rect         = (RectOf $cp)
      }
    }
  }
  if ([string]$r['matchedBy'] -eq '' -and $r.Contains('matchedBy')) {
    $r.Remove('matchedBy')
    if ($r.Contains('ladder')) { $r.Remove('ladder') }
  }
  return $r
}

function Apply-ModeArg($A) {
  # The Node side sends the user's chosen delivery mode on every act/commit_batch, so a fresh worker
  # (respawned lazily) picks it up on the next action instead of resetting to the default.
  $m = (StrArg $A 'mode' '').ToLowerInvariant()
  if (@('background', 'auto', 'foreground') -contains $m) { $script:W.pointerMode = $m }
}

function Cmd-SetPointerMode($A) {
  $m = (StrArg $A 'mode' '').ToLowerInvariant()
  if (@('background', 'auto', 'foreground') -notcontains $m) { Err 'bad_arg' ("pointer mode '" + $m + "' is not background|auto|foreground") }
  $script:W.pointerMode = $m
  return [ordered]@{ mode = $m }
}

function Cmd-EscapePressed($A) {
  # Fallback probe for the Node host's global-ESC watcher (the indicator is the primary channel).
  # Same latch as the indicator: the low bit reports "pressed since the previous call", so a tap
  # shorter than the poll interval still counts once. Test-Escape stays the plain held-read for
  # aborting a batch mid-step, where "is it down right now" is the correct question.
  try {
    $state = [int][Native]::GetAsyncKeyState(0x1B)
    return [ordered]@{ pressed = [bool](($state -band 0x8000) -ne 0 -or ($state -band 0x0001) -ne 0) }
  } catch {
    return [ordered]@{ pressed = $false }
  }
}

function Ensure-InView($re) {
  # A ref can be valid and still be scrolled out of the viewport (the tree carries offscreen nodes,
  # that is the point of UIA). Before acting, ask the provider to scroll it in: ScrollItem.ScrollIntoView
  # is the non-destructive, focus-free way, and it is exactly what a human does before clicking.
  # Returns $true when it actually scrolled, so the caller can report it instead of pretending the
  # click landed where the model thought.
  try {
    $cp = $re.ae.Current
    if (-not [bool]$cp.IsOffscreen) { return $false }
    $p = $null
    try { $p = $re.ae.GetCurrentPattern([System.Windows.Automation.ScrollItemPattern]::Pattern) } catch { $p = $null }
    if ($null -eq $p) { return $false }
    $p.ScrollIntoView()
    Start-Sleep -Milliseconds 120
    return $true
  } catch { return $false }
}

function Cmd-Act($A) {
  Apply-ModeArg $A
  $ref = StrArg $A 'ref' ''
  $action = StrArg $A 'action' ''
  if ($action -eq '') { Err 'missing_arg' 'act needs an action' }
  $value = ArgOf $A 'value'
  $re = Resolve-Ref $ref $A
  # Offscreen refs are acted on, not refused: scroll the element into view first unless the caller
  # turned it off. Reported as `scrolled` so the reply can say the viewport moved.
  $scrolled = $false
  if (-not (BoolArg $A 'noScrollIntoView' $false)) { $scrolled = Ensure-InView $re }
  # Third arg = the ref record: before/action/after then share ONE cached pattern object each
  # instead of re-running GetCurrentPattern for the same pattern three times.
  $password = Is-PasswordRef $re
  $before = if ($password) { '' } else { Read-Value $re.ae $re.patterns $re }
  # scroll_percent_changed 的动作前基线：只有滚动动作或 verify 明确要它才多读一次（否则每个
  # act 都白付一次跨进程 pattern 读）。
  $scrollBefore = $null
  $vpre = Dict (ArgOf $A 'verify')
  $vpreType = if ($null -ne $vpre) { [string]$vpre.Item('type') } else { '' }
  if ($action -eq 'scroll_up' -or $action -eq 'scroll_down' -or $vpreType -eq 'scroll_percent_changed') {
    $scrollBefore = Read-ScrollPercent $re
  }
  $cur0 = Cursor-Pos
  $fg0 = Foreground-Hwnd
  $st = TickNow
  $via = Do-Action $re $action $value $A
  $script:W.stats.actionsPerformed += 1
  $ms = MsFrom $st
  $re2 = Resolve-Ref $ref $A
  # Re-evaluate after the action: a ref may have rebound to a different element, and a password
  # must not leak through the after-read just because it was not one before the action.
  $passwordAfter = $password -or (Is-PasswordRef $re2)
  $after = if ($passwordAfter) { '' } else { Read-Value $re2.ae $re2.patterns $re2 }
  $cur1 = Cursor-Pos
  $fg1 = Foreground-Hwnd
  $r = [ordered]@{
    applied           = $true
    before            = (TruncStr ([string]$before) 200)
    after             = (TruncStr ([string]$after) 200)
    ms                = $ms
    via               = $via
    ref               = $ref
    action            = $action
    scrolled          = [bool]$scrolled
    cursorMoved       = -not ($cur0.x -eq $cur1.x -and $cur0.y -eq $cur1.y)
    foregroundChanged = ($fg0 -ne $fg1)
    revision          = $re.revision
  }
  if ($passwordAfter) { $r['passwordRedacted'] = $true }
  $v = Dict (ArgOf $A 'verify')
  if ($null -ne $v) {
    $entry = $script:W.windows.Item($re.windowId)
    # A verify that does not name its own target is a claim about the element this very action
    # just touched, so default it to that ref. Without this, value_equals resolves nothing and
    # every post-action check reads "target missing" no matter how correct the action was.
    if (-not $v.ContainsKey('ref') -and $null -eq $v.Item('by')) { $v['ref'] = $ref }
    $vm = IntArg $v 'timeoutMs' 900
    $vv = Wait-Condition $entry $v $vm $before $null $scrollBefore
    $r['verify'] = $vv
    $verdict = if ([bool]$vv.matched) { 'matched' } else { 'unmatched' }
    $r['detail'] = ('verify=' + [string]$vv.type + ':' + $verdict)
  }
  return $r
}

function Cmd-PrepareBatch($A) {
  $steps = ListOf (ArgOf $A 'steps')
  if ($steps.Count -eq 0) { Err 'missing_arg' 'prepare_batch needs steps' }
  if ($steps.Count -gt 64) { Err 'too_many_steps' ('prepare_batch supports at most 64 steps, got ' + $steps.Count) }
  $descs = New-Object System.Collections.Generic.List[object]
  $allOk = $true
  $revSeen = @{}
  $batchWid = StrArg $A 'windowId' ''
  $i = -1
  foreach ($raw in $steps) {
    $i += 1
    $s = Dict $raw
    $ref = [string]$s.Item('ref')
    $by = Dict $s.Item('by')
    $re = $null
    try {
      if ($ref -ne '') {
        $re = Resolve-Ref $ref $null
        $d = DescriptorOf $re $false
        $d['index'] = $i
        $e = $script:W.windows.Item($re.windowId)
        $revSeen[$re.windowId] = $e.revision
      } elseif ($null -ne $by) {
        $wid = [string]$s.Item('windowId')
        # A replayed recipe step carries only a `by` descriptor; the window it belongs to comes
        # from the batch-level windowId, not from the step. Fall back to it before refusing.
        if ($wid -eq '') { $wid = $batchWid }
        if ($wid -eq '') { Err 'missing_arg' ("step " + $i + " has a by-descriptor but no windowId") }
        $entry = Window-Entry $wid
        $el = Find-ByDescriptor $entry $by
        if ($null -eq $el) { Err 'descriptor_unresolved' ("step " + $i + " descriptor matched nothing in " + $wid) }
        # A by-descriptor is a guess (a name can churn, an id can be ambiguous), so the dry run has
        # to say HOW the guess was reached. These fields come from the ladder record the call above
        # just left behind, and only the by branch gets them: a ref is an exact identity, not a
        # locator decision, so attaching a score to it would describe a match that never happened.
        $loc = Get-LocatorFields $script:W.lastMatch
        $cp = $el.Current
        $pats = PatternsOf $el
        $d = [ordered]@{
          index             = $i
          windowId          = $wid
          resolvedBy        = 'descriptor'
          name              = (TruncStr ([string]$cp.Name) 160)
          controlType       = (ControlTypeName $cp.ControlType)
          className         = [string]$cp.ClassName
          automationId      = [string]$cp.AutomationId
          availablePatterns = @($pats)
          supportedAction   = (SupportedActionOf $pats)
          enabled           = [bool]$cp.IsEnabled
          isOffscreen       = [bool]$cp.IsOffscreen
          rect              = (RectOf $cp)
        }
        if ($null -ne $loc) {
          $d['matchedBy'] = $loc['matchedBy']
          $d['ladder'] = $loc['ladder']
          $d['score'] = $loc['score']
          $d['degraded'] = $loc['degraded']
        }
        # Same rule as DescriptorOf: only when the 160-cut display name differs from the real one,
        # so a recipe rebuilt from this descriptor can carry a name that still resolves.
        if ([string]$cp.Name -ne [string]$d['name']) { $d['fullName'] = [string]$cp.Name }
        $revSeen[$wid] = $entry.revision
      } else {
        Err 'missing_ref' ("step " + $i + " needs a ref or a by descriptor")
      }
      $actName = [string]$s.Item('action')
      # Validate the verb at prepare time. Prepare is the dry run: its whole job is to answer
      # "would this batch work?" before a single event reaches the desktop. Copying the action
      # through untouched would let "fly" resolve here and be refused only by commit_batch — two
      # round-trips and a revision for a typo prepare can name immediately.
      if ($actName -eq '') { Err 'missing_arg' ("step " + $i + " needs an action") }
      # PowerShell's switch is case-INSENSITIVE by default, but the values it compares come from
      # model-authored JSON and the hashtable check below is case-sensitive: without normalisation
      # "Invoke" passes prepare and is refused at commit. Normalise once here so both agree.
      $actName = $actName.ToLowerInvariant()
      if (-not $script:W.actionNames.ContainsKey($actName)) {
        Err 'unknown_action' ("step " + $i + " action '" + $actName + "' is not one of " + (($script:W.actionNames.Keys | Sort-Object) -join '|'))
      }
      $d['action'] = $actName
      $descs.Add($d) | Out-Null
    } catch {
      $allOk = $false
      $code, $msg = Split-Err $_
      $descs.Add([ordered]@{ index = $i; ref = $ref; action = [string]$s.Item('action'); error = $msg; code = $code }) | Out-Null
    }
  }
  # A batch is validated against ONE revision (commit compares every step against the single value
  # returned here). Steps that span two snapshotted windows can never satisfy that: prepare passed
  # on the first window's revision, commit then died on the second window's step — reported as
  # "revision stale" when the real answer is "one batch per window". Refuse at the dry run, where
  # nothing has been executed and the caller can restructure for free.
  if ($revSeen.Count -gt 1) {
    $script:W.stats.refused += 1
    Err 'multi_window_batch' (("the steps span " + $revSeen.Count + " windows (" + ((@($revSeen.Keys) | Sort-Object) -join ',') + "); split them into one batch per window and run each batch with its own revision"))
  }
  $rev = 0
  if ($revSeen.Count -ge 1) { $rev = [int](@($revSeen.Values)[0]) }
  return [ordered]@{ descriptors = $descs; revision = $rev; allResolved = $allOk; revisionsByWindow = $revSeen; steps = $steps.Count }
}

function Cmd-CommitBatch($A) {
  Apply-ModeArg $A
  $steps = ListOf (ArgOf $A 'steps')
  if ($steps.Count -eq 0) { Err 'missing_arg' 'commit_batch needs steps' }
  if ($steps.Count -gt 64) { Err 'too_many_steps' ('commit_batch supports at most 64 steps, got ' + $steps.Count) }
  $givenRev = ArgOf $A 'revision'
  if ($null -eq $givenRev) {
    $script:W.stats.refused += 1
    Err 'revision_mismatch' 'commit_batch requires the exact revision returned by prepare_batch; refusing to perform 0 actions'
  }
  $wantRev = [int]$givenRev
  $batchWid = StrArg $A 'windowId' ''
  # Reserve ref slots for by-steps (which mint temporary refs in phase 1) so repeated replays
  # never grow the ref table past maxRefs. Ref-based steps reuse existing refs and need 0 slots.
  $needByRefs = 0
  foreach ($raw0 in $steps) {
    $sd0 = Dict $raw0
    if ($null -ne $sd0 -and [string]$sd0.Item('ref') -eq '') { $needByRefs += 1 }
  }
  if ($needByRefs -gt 0) { [void](Evict-ForReservation $needByRefs $batchWid) }
  # phase 1: resolve every step, perform nothing
  $plan = New-Object System.Collections.Generic.List[object]
  $i = -1
  foreach ($raw in $steps) {
    $i += 1
    $s = Dict $raw
    $ref = [string]$s.Item('ref')
    # Normalise exactly like prepare_batch, so a verb that passed the dry run cannot fail here on
    # casing alone. The two phases must agree on what they accepted.
    $action = ([string]$s.Item('action')).ToLowerInvariant()
    $entry = $null
    $re = $null
    $loc = $null
    if ($ref -ne '') {
      $re = Resolve-Ref $ref $null
      $entry = $script:W.windows.Item($re.windowId)
      if ($re.revision -ne $wantRev) {
        $script:W.stats.refused += 1
        Err 'revision_mismatch' ("ref " + $ref + " is at revision " + $re.revision + " of " + $re.windowId + " but the batch declared revision " + $wantRev + '; performing 0 actions')
      }
    } else {
      $wid = [string]$s.Item('windowId')
      # Same rule as prepare_batch: a replayed step has no per-step windowId, so inherit the
      # batch-level one instead of tripping Window-Entry('') with 'windowId is required'.
      if ($wid -eq '') { $wid = $batchWid }
      $entry = Window-Entry $wid
      if ($entry.revision -ne $wantRev) {
        $script:W.stats.refused += 1
        Err 'revision_mismatch' ("window " + $wid + " is at revision " + $entry.revision + " but the batch declared revision " + $wantRev + '; performing 0 actions')
      }
      $by = Dict $s.Item('by')
      if ($null -eq $by) { Err 'missing_ref' ("step " + $i + " needs a ref or a by descriptor") }
      $el = Find-ByDescriptor $entry $by
      if ($null -eq $el) { Err 'descriptor_unresolved' ("step " + $i + " descriptor matched nothing in " + $wid) }
      # Read from THIS resolution, not from prepare_batch: commit re-resolves on purpose (the tree
      # may have moved on), so the honest report is what the ladder decided now. Costs no extra
      # scan — the record is a by-product of the call above.
      $loc = Get-LocatorFields $script:W.lastMatch
      $cp = $el.Current
      $node = @{ controlType = (ControlTypeName $cp.ControlType); name = [string]$cp.Name; className = [string]$cp.ClassName; automationId = [string]$cp.AutomationId; patterns = (PatternsOf $el); enabled = [bool]$cp.IsEnabled; isOffscreen = [bool]$cp.IsOffscreen; rect = (RectOf $cp); depth = 0 }
      $re = New-Ref $entry $el $cp $node
    }
    $verifyOnly = $false
    if ($action -eq '' -or $action -eq 'verify' -or $action -eq 'no_op' -or $action -eq 'check') {
      $hasCheck = ($null -ne $s.Item('verify') -or $null -ne $s.Item('type'))
      if (-not $hasCheck) { Err 'missing_arg' ("step " + $i + " needs an action (or a verify/type for a check-only step)") }
      $verifyOnly = $true
      if ($action -eq '') { $action = 'verify' }
    }
    $plan.Add(@{ index = $i; s = $s; re = $re; entry = $entry; action = $action; verifyOnly = $verifyOnly; loc = $loc }) | Out-Null
  }
  # phase 2: perform in order, stop at the first failure
  $results = New-Object System.Collections.Generic.List[object]
  $performed = 0
  $stoppedAt = -1
  $status = 'ok'
  # ---- top-level window diff around phase 2 -----------------------------------------------
  # A dialog that pops up mid-batch is invisible to the model until its NEXT observation, and its
  # "确定/取消" text then hijacks the next find_text ranking. A read-only hwnd-set diff around
  # phase 2 (RootWindows is one FindAll over ~9 desktop roots, ~20-30 ms) surfaces it with the
  # result. The indicator overlay's own process is excluded when the caller passes its pid: the
  # capsule lights asynchronously at activity.claim, so a cold first batch can genuinely see it
  # appear — reporting our own overlay as a "new window" would be exactly the noise this diff
  # exists to kill. The renderer filters the same pid again as a belt-and-braces.
  $indicatorPid = IntArg $A 'indicatorPid' 0
  $hwndsBefore = @{}
  foreach ($w in (RootWindows)) {
    $h = 0
    try { $cpW = $w.Current; $h = [int]$cpW.NativeWindowHandle } catch { continue }
    if ($h -ne 0) { $hwndsBefore[[string]$h] = $true }
  }
  for ($k = 0; $k -lt $plan.Count; $k++) {
    $p = $plan[$k]
    if (Test-Escape) { $stoppedAt = $p.index; $status = 'cancelled'; break }
    $s = $p.s
    $re = $p.re
    $action = $p.action
    $value = $s.Item('value')
    $cur0 = Cursor-Pos
    $fg0 = Foreground-Hwnd
    $password = Is-PasswordRef $re
    $before = if ($password) { '' } else { Read-Value $re.ae $re.patterns $re }
    # scroll_percent_changed 的动作前基线：只在"这一步可能用它"时才读——本步是滚动动作，或
    # verify 声明了该类型（含 check-only 步，其条件就是步本身）。无关节点每步多读一次就是
    # 1-3ms × 步数的纯跨进程开销。
    $scrollBefore = $null
    $vpre = Dict $s.Item('verify')
    $vpreType = if ($null -ne $vpre) { [string]$vpre.Item('type') } else { [string]$s.Item('type') }
    if ($action -eq 'scroll_up' -or $action -eq 'scroll_down' -or $vpreType -eq 'scroll_percent_changed') {
      $scrollBefore = Read-ScrollPercent $re
    }
    $st = TickNow
    $res = [ordered]@{ index = $p.index; ref = $re.ref; action = $action; status = 'failed'; ms = 0; before = (TruncStr ([string]$before) 200); after = ''; performed = $false }
    # Same four fields the dry run reported, so the caller can see afterwards which steps were
    # resolved by a downgraded rung. Ref steps carry none (see Get-LocatorFields).
    if ($null -ne $p.loc) {
      $res['matchedBy'] = $p.loc['matchedBy']
      $res['ladder'] = $p.loc['ladder']
      $res['score'] = $p.loc['score']
      $res['degraded'] = $p.loc['degraded']
    }
    try {
      # Step-boundary budget check. The batch must stop ITSELF once its request budget is gone:
      # Node aborts the CALL after 30 s while the worker kept executing steps and delivering
      # actions, so a model that saw "timeout" retried a batch that was still landing (duplicate
      # input). Throwing INSIDE the try means the existing catch records this step as failed with
      # deadline_exceeded and the partial results return with an accurate performedCount.
      Test-Deadline 'commit_batch'
      if ($null -ne $s.Item('foreground') -and (BoolArg $s 'foreground' $false)) { Raise-Foreground $p.entry }
      if ($p.verifyOnly) {
        # check-only step: performs NOTHING, it only evaluates the condition that follows the
        # previous action. It never counts towards performedCount.
        $cond = Dict $s.Item('verify')
        if ($null -ne $cond) {
          if (-not $cond.ContainsKey('ref') -and $null -eq $cond.Item('by')) { $cond['ref'] = $re.ref }
        } else { $cond = $s }
        $vm = IntArg $s 'timeoutMs' 900
        # Same check right before the wait: budget that died mid-step must not enter a verify
        # clamped to 0ms and report "unmatched" for a condition that was never measured.
        Test-Deadline 'commit_batch'
        $vv = Wait-Condition $p.entry $cond $vm $before $null $scrollBefore
        $res['verify'] = $vv
        if ($vv.Contains('observed')) { $res['after'] = (TruncStr ([string]$vv.observed) 200) }
        if ($vv.matched) {
          $res['status'] = 'passed'
          $res['ms'] = MsFrom $st
          $results.Add($res) | Out-Null
          continue
        }
        $res['status'] = 'verify_failed'
        $res['detail'] = 'verify condition ' + [string]$vv.type + ' did not match within ' + $vm + 'ms'
        $res['ms'] = MsFrom $st
        $results.Add($res) | Out-Null
        $stoppedAt = $p.index
        $status = 'verify_failed'
        break
      }
      if (-not (BoolArg $s 'noScrollIntoView' $false)) { $res['scrolled'] = [bool](Ensure-InView $re) }
      $via = Do-Action $re $action $value $s
      # Delivery has happened even if a later read/verify fails. Count it immediately.
      $performed += 1
      $script:W.stats.actionsPerformed += 1
      $res['performed'] = $true
      $res['via'] = $via
      $after = ''
      # $re.patterns, not a second PatternsOf scan: the ref already carries the pattern list taken
      # when this step resolved, and $before above read the same list. Re-check the password flag
      # after delivery too: an action can rebind the same ref onto a password field.
      $passwordAfter = $password -or (Is-PasswordRef $re)
      if (-not $passwordAfter) { try { $after = Read-Value $re.ae $re.patterns $re } catch { } }
      $res['after'] = (TruncStr ([string]$after) 200)
      if ($passwordAfter) { $res['passwordRedacted'] = $true }
      $c1 = Cursor-Pos
      $res['cursorMoved'] = -not ($cur0.x -eq $c1.x -and $cur0.y -eq $c1.y)
      $res['foregroundChanged'] = ($fg0 -ne (Foreground-Hwnd))
      $v = Dict $s.Item('verify')
      if ($null -ne $v) {
        if (-not $v.ContainsKey('ref') -and $null -eq $v.Item('by')) { $v['ref'] = $re.ref }
        $vm = IntArg $v 'timeoutMs' 900
        # Budget may have died inside the action; a 0ms-clamped verify would report "unmatched"
        # for a condition that was never measured. deadline_exceeded says what actually happened
        # (and the result already carries performed=true: the action WAS delivered).
        Test-Deadline 'commit_batch'
        $vv = Wait-Condition $p.entry $v $vm $before $null $scrollBefore
        $res['verify'] = $vv
        if (-not $vv.matched) {
          $res['status'] = 'verify_failed'
          $res['ms'] = MsFrom $st
          $res['detail'] = 'verify condition ' + [string]$v.Item('type') + ' did not match within ' + $vm + 'ms'
          $results.Add($res) | Out-Null
          $stoppedAt = $p.index
          $status = 'verify_failed'
          break
        }
      }
      $res['status'] = 'passed'
      $res['ms'] = MsFrom $st
      $results.Add($res) | Out-Null
    } catch {
      $code, $msg = Split-Err $_
      $res['status'] = 'failed'
      $res['code'] = $code
      $res['detail'] = $msg
      $res['ms'] = MsFrom $st
      $results.Add($res) | Out-Null
      $stoppedAt = $p.index
      $status = 'failed'
      break
    }
  }
  # Every step the batch never reached still gets a result entry, so the reply carries one line
  # per step. Without it the model only has performedCount and one stop sentence, and cannot tell
  # which planned steps were skipped. not_executed means an earlier
  # step failed or the run was cancelled; the fixed Chinese wording is rendered on the Node side
  # (this file is parsed as ANSI, so Chinese string literals here would corrupt the parser).
  if ($stoppedAt -ge 0) {
    for ($k2 = ($stoppedAt + 1); $k2 -lt $steps.Count; $k2++) {
      $p2 = $null
      foreach ($pp in $plan) { if ($pp.index -eq $k2) { $p2 = $pp; break } }
      if ($null -eq $p2) { continue }
      $results.Add([ordered]@{
        index     = $k2
        ref       = $(if ($null -ne $p2.re) { $p2.re.ref } else { '' })
        action    = $p2.action
        status    = 'not_executed'
        ms        = 0
        before    = ''
        after     = ''
        performed = $false
        detail    = 'not executed: an earlier step failed or the run was cancelled'
      }) | Out-Null
    }
  }
  # The Node side reads "no stop" as stoppedAt === null (see the allPassed check in
  # src/tools/defs/act.js), so a
  # sentinel of -1 here would be mistaken for a stop at step -1 and would suppress the recipe
  # save on an otherwise clean batch. Emit the real index, or an explicit JSON null (DBNull, so
  # the generic serializer keeps the key instead of dropping it) when every step passed.
  $stoppedOut = if ($stoppedAt -lt 0) { [System.DBNull]::Value } else { $stoppedAt }
  # "after" half of the window diff: every top-level hwnd that did not exist before phase 2 is
  # reported with its title/class/pid. Empty when nothing appeared — the key stays ABSENT then, so
  # consumers can distinguish "no diff" from an empty diff without extra contract.
  $newWindows = @()
  foreach ($w in (RootWindows)) {
    $h = 0
    $cpW = $null
    try { $cpW = $w.Current; $h = [int]$cpW.NativeWindowHandle } catch { continue }
    if ($h -eq 0) { continue }
    if ($hwndsBefore.ContainsKey([string]$h)) { continue }
    if ($indicatorPid -gt 0 -and [int]$cpW.ProcessId -eq [int]$indicatorPid) { continue }
    $newWindows += [ordered]@{
      hwnd  = $h
      pid   = [int]$cpW.ProcessId
      title = (TruncStr ([string]$cpW.Name) 120)
      class = (TruncStr ([string]$cpW.ClassName) 80)
    }
  }
  $r = [ordered]@{
    results        = $results
    stoppedAt      = $stoppedOut
    performedCount = $performed
    revision       = $wantRev
    status         = $status
    steps          = $steps.Count
    batchOk        = ($stoppedAt -lt 0)
  }
  if ($newWindows.Count -gt 0) { $r['newWindows'] = $newWindows }
  return $r
}

function Cmd-Wait($A) {
  $cond = Dict (ArgOf $A 'condition')
  if ($null -eq $cond) { Err 'missing_arg' 'wait needs a condition' }
  $timeoutMs = IntArg $A 'timeoutMs' 3000
  $wid = StrArg $A 'windowId' ''
  $entry = $null
  if ($wid -ne '') { $entry = Window-Entry $wid }
  $type = [string]$cond.Item('type')
  if ($type -eq 'element_appears' -or $type -eq 'element_gone') {
    if ($null -eq $entry) {
      $st = TickNow
      $left = BudgetLeftMs
      if ($timeoutMs -gt $left) { $timeoutMs = [int]$left }
      $deadline = $st + ([Int64]$timeoutMs * 10000)
      $hitWin = ''
      while ($true) {
        $hit = $null
        foreach ($e in @($script:W.windows.Values)) {
          $el = Find-ByDescriptor $e (Dict $cond.Item('by'))
          if ($null -ne $el) { $hit = $e; break }
        }
        if ($type -eq 'element_appears') { if ($null -ne $hit) { $hitWin = $hit.id; break } }
        else { if ($null -eq $hit) { break } else { $hitWin = $hit.id } }
        if ((TickNow) -ge $deadline) { break }
        Start-Sleep -Milliseconds 120
      }
      $matched = if ($type -eq 'element_appears') { $hitWin -ne '' } else { $hitWin -eq '' }
      return [ordered]@{ matched = $matched; ms = [Math]::Round((MsFrom $st), 1); type = $type; windowId = $hitWin; scannedWindows = $script:W.windows.Count }
    }
  }
  if ($type -eq 'window_appears' -or $type -eq 'window_gone' -or $type -eq 'window_title_contains') {
    return Wait-Window $entry $cond $timeoutMs
  }
  if ($null -eq $entry) { Err 'missing_arg' 'wait needs windowId for this condition type' }
  return Wait-Condition $entry $cond $timeoutMs $null $null
}

function Wait-Window($entry, $cond, $timeoutMs) {
  # Window-level waits: "did the dialog appear" otherwise takes a sleep plus a list_windows round
  # trip, which is exactly the guesswork computer_wait exists to remove.
  #   window_appears        — a top-level window matching titleContains/class/pid exists; returns its windowId
  #   window_gone           — the given windowId closed, or no window matches the criteria any more
  #   window_title_contains — one known window's title now contains the text (retitle, save-as path)
  $c = $cond
  $type = [string]$c.Item('type')
  if (@('window_appears', 'window_gone', 'window_title_contains') -notcontains $type) {
    Err 'unknown_condition' ("Wait-Window does not handle '" + (OneLine $type) + "'")
  }
  $needle = [string]$c.Item('titleContains')
  if ($needle -eq '') { $needle = [string]$c.Item('title') }
  $wantClass = [string]$c.Item('class')
  $wantPid = 0
  try { $wantPid = [int]$c.Item('pid') } catch { $wantPid = 0 }
  $hasCriteria = ($needle -ne '' -or $wantClass -ne '' -or $wantPid -ne 0)
  if ($type -eq 'window_title_contains' -and $null -eq $entry) { Err 'missing_arg' 'window_title_contains needs windowId' }
  if ($type -ne 'window_title_contains' -and $null -eq $entry -and -not $hasCriteria) {
    Err 'bad_arg' ($type + ' needs titleContains, class or pid (or a windowId, for window_gone)')
  }
  $budget = $timeoutMs
  $left = BudgetLeftMs
  if ($left -lt $budget) { $budget = [int]$left }
  if ($budget -lt 0) { $budget = 0 }
  $st = TickNow
  $deadline = $st + ([Int64]$budget * 10000)
  $matched = $false
  $hitId = ''
  $hitTitle = ''
  $obs = ''
  while ($true) {
    $hit = $null
    if ($type -eq 'window_title_contains') {
      $ae = Window-Ae $entry
      $nm = ''
      if ($null -ne $ae) { try { $nm = [string]$ae.Current.Name } catch { } }
      $obs = 'title="' + (TruncStr $nm 60) + '"'
      if ($nm -ne '' -and ($needle -eq '' -or $nm.IndexOf($needle, [StringComparison]::OrdinalIgnoreCase) -ge 0)) { $hit = $entry; $hitTitle = $nm }
    } elseif ($type -eq 'window_gone' -and $null -ne $entry -and -not $hasCriteria) {
      $ae = Window-Ae $entry
      if ($null -eq $ae) { $matched = $true; $obs = 'window closed' } else { $obs = 'still open' }
    } else {
      foreach ($w in (RootWindows)) {
        $cp = $null
        try { $cp = $w.Current } catch { continue }
        $title = [string]$cp.Name
        if ($needle -ne '' -and $title.IndexOf($needle, [StringComparison]::OrdinalIgnoreCase) -lt 0) { continue }
        $hwnd = [int]$cp.NativeWindowHandle
        if ($hwnd -eq 0) { continue }
        if ($wantClass -ne '') {
          $cls = ''
          try { $cls = [string]$cp.ClassName } catch { }
          if ($cls.IndexOf($wantClass, [StringComparison]::OrdinalIgnoreCase) -lt 0) { continue }
        }
        if ($wantPid -ne 0) {
          $wpid = 0
          try { $wpid = [int]$cp.ProcessId } catch { $wpid = 0 }
          if ($wpid -ne $wantPid) { continue }
        }
        $e = Ensure-Window $hwnd $w
        if ($null -ne $e) { $hit = $e; $hitTitle = $title; break }
      }
      if ($type -eq 'window_gone') {
        $matched = ($null -eq $hit)
        $obs = if ($matched) { 'no matching window' } else { 'still ' + $hit.id }
      } else {
        $obs = if ($null -ne $hit) { 'found ' + $hit.id } else { 'not found' }
      }
    }
    if ($type -ne 'window_gone' -and $null -ne $hit) { $matched = $true; $hitId = [string]$hit.id }
    if ($matched) { break }
    if ((TickNow) -ge $deadline) { break }
    Start-Sleep -Milliseconds 120
  }
  $r = [ordered]@{ type = $type; matched = [bool]$matched; ms = [Math]::Round((MsFrom $st), 1); observed = $obs }
  if ($hitId -ne '') { $r['windowId'] = $hitId }
  if ($hitTitle -ne '') { $r['title'] = (TruncStr $hitTitle 80) }
  return $r
}

function Cmd-CaptureScreen($A) {
  # Native 1:1 by default, same rule as the window capture: a downscaled desktop reads as "the
  # screen was cut off" and makes the model convert coordinates it could use directly.
  $maxDim = IntArg $A 'maxDim' 0
  $st = TickNow
  if ($null -eq ('Native' -as [type])) { Err 'native_missing' 'the P/Invoke helper did not compile; capture is unavailable' }
  $cap = [Native]::CaptureScreen($maxDim)
  $v = Get-VirtScreen
  $r = [ordered]@{
    scope       = 'screen'
    method      = [string]$cap.method
    blank       = [bool]$cap.blank
    width       = [int]$cap.width
    height      = [int]$cap.height
    distinct    = [int]$cap.distinct
    pngBytes    = 0
    ms          = (MsFrom $st)
    # Measured, not assumed: the virtual screen origin is negative when a monitor sits left of or
    # above the primary one, and it is re-read through GetSystemMetrics on every call.
    screenRect  = @{ x = [int]$v.x; y = [int]$v.y; w = [int]$v.w; h = [int]$v.h }
  }
  if ($null -ne $cap.png) {
    $r['pngBytes'] = $cap.png.Length
    if (BoolArg $A 'inline' $true) { $r['pngBase64'] = [Convert]::ToBase64String($cap.png) }
  }
  if ($cap.width -gt 0 -and $cap.height -gt 0) {
    $r['imageWidth'] = [int]$cap.width
    $r['imageHeight'] = [int]$cap.height
    $r['scaleX'] = [Math]::Round([double]$v.w / [double]$cap.width, 4)
    $r['scaleY'] = [Math]::Round([double]$v.h / [double]$cap.height, 4)
    $r['coordinateMap'] = ('screenX = ' + [int]$v.x + ' + imgX * ' + [string]$r['scaleX'] + ' ; screenY = ' + [int]$v.y + ' + imgY * ' + [string]$r['scaleY'])
  }
  $note = [string]$cap.error
  if ($cap.blank) { $note += ('desktop capture came back blank (distinct colors=' + [int]$cap.distinct + '); the session may be locked or on a disconnected desktop') }
  if ($note -ne '') { $r['detail'] = (OneLine $note) }
  return $r
}

function Parse-Region($A, $wr) {
  # region = [x0,y0,x1,y1] in WINDOW physical pixels (the space snapshot rects live in), so a model
  # that zoomed by cropping can keep using the same numbers it read from the tree. Returns $null
  # when absent; clamps to the window and refuses a degenerate box instead of silently cropping 0px.
  $raw = ArgOf $A 'region'
  if ($null -eq $raw) { return $null }
  $arr = @()
  if ($raw -is [System.Collections.IEnumerable] -and -not ($raw -is [string])) { foreach ($v in $raw) { $arr += [double]$v } }
  else { $arr = @(([string]$raw) -split ',' | ForEach-Object { [double]$_.Trim() }) }
  if ($arr.Count -ne 4) { Err 'bad_arg' 'region must be [x0,y0,x1,y1]' }
  $x0 = [int][Math]::Max([double]$wr.x, [Math]::Min($arr[0], $arr[2]))
  $y0 = [int][Math]::Max([double]$wr.y, [Math]::Min($arr[1], $arr[3]))
  $x1 = [int][Math]::Min([double]($wr.x + $wr.w), [Math]::Max($arr[0], $arr[2]))
  $y1 = [int][Math]::Min([double]($wr.y + $wr.h), [Math]::Max($arr[1], $arr[3]))
  if ($x1 - $x0 -lt 8 -or $y1 - $y0 -lt 8) { Err 'bad_arg' 'region is empty or smaller than 8x8 inside the window' }
  return [ordered]@{ x = $x0; y = $y0; w = ($x1 - $x0); h = ($y1 - $y0) }
}

function Crop-PngBox($bytes, $x, $y, $w, $h) {
  $ms = New-Object System.IO.MemoryStream(, $bytes)
  $img = [System.Drawing.Image]::FromStream($ms)
  try {
    if ($x -lt 0 -or $y -lt 0 -or ($x + $w) -gt $img.Width -or ($y + $h) -gt $img.Height) {
      Err 'bad_arg' ('crop box ' + $x + ',' + $y + ' ' + $w + 'x' + $h + ' exceeds the ' + $img.Width + 'x' + $img.Height + ' capture')
    }
    $bmp = New-Object System.Drawing.Bitmap($w, $h)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    try {
      $g.DrawImage($img, (New-Object System.Drawing.Rectangle(0, 0, $w, $h)), (New-Object System.Drawing.Rectangle($x, $y, $w, $h)), [System.Drawing.GraphicsUnit]::Pixel)
    } finally { $g.Dispose() }
    $out = New-Object System.IO.MemoryStream
    try { $bmp.Save($out, [System.Drawing.Imaging.ImageFormat]::Png) } finally { $bmp.Dispose() }
    return $out.ToArray()
  } finally {
    $img.Dispose()
    $ms.Dispose()
  }
}

function Cmd-Capture($A) {
  $entry = Window-Entry (StrArg $A 'windowId' '')
  # Native 1:1 by default. A downscaled window capture silently changes what the model can read —
  # small text turns to mush and the coordinateMap picks up a scale factor — so the honest default
  # is the window's real pixel size. Callers that want a cheaper preview pass maxDim explicitly.
  $maxDim = IntArg $A 'maxDim' 0
  $st = TickNow
  if ($null -eq ('Native' -as [type])) { Err 'native_missing' 'the P/Invoke helper did not compile; capture is unavailable' }
  $cap = [Native]::Capture([IntPtr]$entry.hwnd, $maxDim)
  $r = [ordered]@{
    windowId    = $entry.id
    method      = [string]$cap.method
    blank       = [bool]$cap.blank
    width       = [int]$cap.width
    height      = [int]$cap.height
    distinct    = [int]$cap.distinct
    isForeground = (Is-ForegroundHwnd $entry.hwnd)
    pngBytes    = 0
    ms          = (MsFrom $st)
  }
  # region crops the capture to a window-space box (zoom for small text). The crop happens in image
  # pixels, BEFORE encoding pngBase64/width/height so the returned image bytes always match the
  # reported dimensions and coordinateMap.
  $wr = RectOf (Window-Ae $entry).Current
  $reg = Parse-Region $A $wr
  if ($null -ne $reg -and $null -ne $cap.png -and [int]$cap.width -gt 0 -and [int]$cap.height -gt 0 -and $wr.w -gt 0 -and $wr.h -gt 0) {
    $sx0 = [double]$wr.w / [double]$cap.width
    $sy0 = [double]$wr.h / [double]$cap.height
    $ix = [int][Math]::Max(0, [Math]::Round(([double]$reg.x - [double]$wr.x) / $sx0))
    $iy = [int][Math]::Max(0, [Math]::Round(([double]$reg.y - [double]$wr.y) / $sy0))
    $iw = [int][Math]::Max(1, [Math]::Min([int]$cap.width - $ix, [Math]::Round([double]$reg.w / $sx0)))
    $ih = [int][Math]::Max(1, [Math]::Min([int]$cap.height - $iy, [Math]::Round([double]$reg.h / $sy0)))
    $cap.png = Crop-PngBox $cap.png $ix $iy $iw $ih
    $cap.width = $iw; $cap.height = $ih
    $r['cropped'] = $true
    $r['regionRect'] = $reg
  }
  $eff = if ($null -ne $reg) { $reg } else { $wr }
  # Optional Set-of-Mark (SoM) overlay: draw numbered bounding boxes and ref pill badges (e1, e2, ...)
  # onto the captured PNG BEFORE encoding pngBase64, and return a matching marks legend.
  $annotate = BoolArg $A 'annotate' $false
  if ($annotate -and $null -ne $cap.png -and -not $cap.blank -and [int]$cap.width -gt 0 -and [int]$cap.height -gt 0 -and $eff.w -gt 0 -and $eff.h -gt 0) {
    if ($null -eq $entry.snapshots -or $entry.snapshots.Count -eq 0) {
      try { [void](Build-Snapshot $entry @{ maxNodes = 250; maxDepth = 12; values = $false; state = $false }) } catch { }
    }
    if ($null -ne $entry.snapshots -and $entry.snapshots.Count -gt 0) {
      $maxMarks = IntArg $A 'maxMarks' 80
      if ($maxMarks -lt 1) { $maxMarks = 1 }; if ($maxMarks -gt 120) { $maxMarks = 120 }
      $sxA = [double]$eff.w / [double]$cap.width
      $syA = [double]$eff.h / [double]$cap.height
      $actPats = @('Invoke', 'Value', 'Toggle', 'SelectionItem', 'ExpandCollapse', 'RangeValue', 'Scroll', 'ScrollItem')
      $actCts = @('Button', 'Edit', 'MenuItem', 'TabItem', 'CheckBox', 'RadioButton', 'ComboBox', 'Hyperlink', 'Slider', 'ListItem', 'TreeItem', 'SplitButton')
      $boxList = New-Object System.Collections.Generic.List[int]
      $lblList = New-Object System.Collections.Generic.List[string]
      $marks = New-Object System.Collections.Generic.List[object]
      $latestSnap = $entry.snapshots[$entry.snapshots.Count - 1]
      foreach ($rk in $latestSnap.refs) {
        if ($marks.Count -ge $maxMarks) { break }
        if ([string]::IsNullOrEmpty([string]$rk) -or -not $script:W.refs.ContainsKey($rk)) { continue }
        $re = $script:W.refs[$rk]
        if ($null -eq $re -or [bool]$re.isOffscreen) { continue }
        $rc = $re.rect
        if ($null -eq $rc -or [int]$rc.w -lt 6 -or [int]$rc.h -lt 6) { continue }
        # Skip whole-window containers that would outline the entire capture
        if ([int]$rc.w -ge ([int]$eff.w - 8) -and [int]$rc.h -ge ([int]$eff.h - 8)) { continue }
        $isAct = $false
        if ($null -ne $re.patterns) {
          foreach ($p in $re.patterns) { if ($actPats -contains $p) { $isAct = $true; break } }
        }
        if (-not $isAct -and ($actCts -contains [string]$re.controlType)) { $isAct = $true }
        if (-not $isAct) { continue }
        # Intersect with effective capture rect ($eff)
        $x0 = [Math]::Max([int]$eff.x, [int]$rc.x)
        $y0 = [Math]::Max([int]$eff.y, [int]$rc.y)
        $x1 = [Math]::Min(([int]$eff.x + [int]$eff.w), ([int]$rc.x + [int]$rc.w))
        $y1 = [Math]::Min(([int]$eff.y + [int]$eff.h), ([int]$rc.y + [int]$rc.h))
        if (($x1 - $x0) -lt 4 -or ($y1 - $y0) -lt 4) { continue }
        $bx = [int][Math]::Round(([double]($x0 - [int]$eff.x)) / $sxA)
        $by = [int][Math]::Round(([double]($y0 - [int]$eff.y)) / $syA)
        $bw = [int][Math]::Max(2, [Math]::Round(([double]($x1 - $x0)) / $sxA))
        $bh = [int][Math]::Max(2, [Math]::Round(([double]($y1 - $y0)) / $syA))
        $boxList.Add($bx) | Out-Null; $boxList.Add($by) | Out-Null
        $boxList.Add($bw) | Out-Null; $boxList.Add($bh) | Out-Null
        $lblList.Add([string]$re.ref) | Out-Null
        $marks.Add([ordered]@{
          ref         = [string]$re.ref
          controlType = [string]$re.controlType
          name        = (TruncStr ([string]$re.name) 48)
          cx          = [int]([int]$rc.x + [Math]::Round([int]$rc.w / 2))
          cy          = [int]([int]$rc.y + [Math]::Round([int]$rc.h / 2))
        }) | Out-Null
      }
      if ($lblList.Count -gt 0) {
        try {
          $cap.png = [Native]::AnnotatePng($cap.png, $boxList.ToArray(), $lblList.ToArray())
          $r['annotated'] = $true
          $r['marks'] = $marks
          $r['revision'] = $entry.revision
        } catch {
          Log ('AnnotatePng failed: ' + $_.Exception.Message)
        }
      }
    }
  }
  $r['width'] = [int]$cap.width
  $r['height'] = [int]$cap.height
  if ($null -ne $cap.png) {
    $r['pngBytes'] = $cap.png.Length
    if (BoolArg $A 'inline' $true) { $r['pngBase64'] = [Convert]::ToBase64String($cap.png) }
  }
  if ($cap.width -gt 0 -and $cap.height -gt 0 -and $eff.w -gt 0 -and $eff.h -gt 0) {
    $r['windowRect'] = $eff
    $r['imageWidth'] = [int]$cap.width
    $r['imageHeight'] = [int]$cap.height
    $r['scaleX'] = [Math]::Round([double]$eff.w / [double]$cap.width, 4)
    $r['scaleY'] = [Math]::Round([double]$eff.h / [double]$cap.height, 4)
    $r['coordinateMap'] = ('screenX = ' + [int]$eff.x + ' + imgX * ' + [string]$r['scaleX'] + ' ; screenY = ' + [int]$eff.y + ' + imgY * ' + [string]$r['scaleY'])
  }
  $note = [string]$cap.error
  if ($cap.blank) { $note += ('capture came back blank (distinct colors=' + [int]$cap.distinct + '); the window is not rendering into the PrintWindow DC') }
  if ($note -ne '') { $r['detail'] = (OneLine $note) }
  return $r
}

function Resolve-OcrExe {
  # The compiled WinRT shim. Shipped in worker\bin (7 KB, no model: Windows.Media.Ocr is an OS
  # component). DSH_OCR_EXE overrides it for testing. Returns $null when absent so the caller can
  # fail with a clear reason rather than a raw process error.
  $p = $env:DSH_OCR_EXE
  # $PSScriptRoot is worker/lib here, so the bundled OCR helper sits one level up.
  if ([string]::IsNullOrEmpty($p)) { $p = Join-Path $PSScriptRoot '..\bin\ocr.exe' }
  if (-not (Test-Path -LiteralPath $p)) { return $null }
  return (Resolve-Path -LiteralPath $p).Path
}

$script:ocrDaemon = $null
$script:ocrDaemonExe = ''
$script:ocrDaemonDisabled = $false

function Stop-OcrDaemon {
  if ($null -ne $script:ocrDaemon) {
    try {
      if (-not $script:ocrDaemon.HasExited) {
        try { $script:ocrDaemon.StandardInput.WriteLine('QUIT'); $script:ocrDaemon.StandardInput.Flush() } catch { }
        if (-not $script:ocrDaemon.WaitForExit(400)) { try { $script:ocrDaemon.Kill() } catch { } }
      }
    } catch { }
    try { $script:ocrDaemon.Dispose() } catch { }
    $script:ocrDaemon = $null
    $script:ocrDaemonExe = ''
  }
}

function Invoke-OcrDaemon($exe, $pngBytes, $lang, $upscale) {
  if ($script:ocrDaemonDisabled) { return $null }
  if ($script:ocrDaemonExe -ne '' -and $script:ocrDaemonExe -ne $exe) { Stop-OcrDaemon }
  for ($attempt = 0; $attempt -lt 2; $attempt++) {
    if ($null -eq $script:ocrDaemon -or $script:ocrDaemon.HasExited) {
      Stop-OcrDaemon
      $psi = New-Object System.Diagnostics.ProcessStartInfo
      $psi.FileName = $exe
      $psi.Arguments = '--daemon'
      $psi.UseShellExecute = $false
      $psi.RedirectStandardInput = $true
      $psi.RedirectStandardOutput = $true
      $psi.RedirectStandardError = $true
      $psi.CreateNoWindow = $true
      $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
      $p = $null
      try { $p = [System.Diagnostics.Process]::Start($psi) } catch { return $null }
      $readyLine = ''
      try { $readyLine = $p.StandardOutput.ReadLine() } catch { $readyLine = '' }
      if ([string]::IsNullOrEmpty($readyLine) -or $readyLine -notmatch '"ready"\s*:\s*true') {
        try { if (-not $p.HasExited) { $p.Kill() }; $p.Dispose() } catch { }
        # Custom test shim (DSH_OCR_EXE) does not implement --daemon: disable daemon and fall back cleanly.
        $script:ocrDaemonDisabled = $true
        return $null
      }
      $script:ocrDaemon = $p
      $script:ocrDaemonExe = $exe
    }
    try {
      $b64 = [Convert]::ToBase64String($pngBytes)
      $safeLang = if ([string]::IsNullOrEmpty($lang)) { 'auto' } else { ($lang -replace '[\r\n|]', '') }
      $script:ocrDaemon.StandardInput.WriteLine(('B64|' + $safeLang + '|' + [int]$upscale + '|' + $b64))
      $script:ocrDaemon.StandardInput.Flush()
      $respLine = $script:ocrDaemon.StandardOutput.ReadLine()
      if (-not [string]::IsNullOrEmpty($respLine)) {
        return @{ code = 0; out = $respLine; err = ''; mode = 'daemon' }
      }
    } catch { }
    Stop-OcrDaemon
  }
  return $null
}

function Invoke-OcrExe($exe, $pngPath, $lang = 'auto', $upscale = 1) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $exe
  $safeLang = if ([string]::IsNullOrEmpty($lang)) { 'auto' } else { ($lang -replace '["\r\n]', '') }
  $psi.Arguments = '"' + $pngPath + '" "' + $safeLang + '" ' + [int]$upscale
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.CreateNoWindow = $true
  $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
  $proc = [System.Diagnostics.Process]::Start($psi)
  $stdout = $proc.StandardOutput.ReadToEnd()
  $stderr = $proc.StandardError.ReadToEnd()
  $proc.WaitForExit()
  return @{ code = $proc.ExitCode; out = $stdout; err = $stderr; mode = 'oneshot' }
}

function Cmd-Ocr($A) {
  $st = TickNow
  $scope = (StrArg $A 'scope' 'window').ToLowerInvariant()
  $lang = StrArg $A 'lang' 'auto'
  $maxDim = IntArg $A 'maxDim' 1400
  $exe = Resolve-OcrExe
  if ($null -eq $exe) { Err 'ocr_unavailable' 'ocr.exe not found (place it in worker\bin or set DSH_OCR_EXE)' }

  $entry = $null
  $wr = $null
  $cap = $null
  $reg = $null
  if ($scope -eq 'screen') {
    $v = Get-VirtScreen
    $wr = [ordered]@{ x = [int]$v.x; y = [int]$v.y; w = [int]$v.w; h = [int]$v.h }
    $reg = Parse-Region $A $wr
    $capMaxDim = if ($null -ne $reg -and $null -eq (ArgOf $A 'maxDim')) { 0 } else { $maxDim }
    $cap = [Native]::CaptureScreen($capMaxDim)
    if ($null -eq $cap.png -or [bool]$cap.blank) {
      Err 'capture_blank' ('desktop capture came back blank (distinct=' + [int]$cap.distinct + ')')
    }
  } else {
    $entry = Window-Entry (StrArg $A 'windowId' '')
    $ae = Window-Ae $entry
    $wr = RectOf $ae.Current
    if ($wr.w -le 0 -or $wr.h -le 0) { Err 'no_rect' 'window has no usable rect (minimized?); activate/restore it first' }
    # Parse region BEFORE capture so regional OCR captures at native 1:1 instead of pre-shrinking to
    # 1400 px first, then crops and updates width/height so word coordinates stay exact.
    $reg = Parse-Region $A $wr
    $capMaxDim = if ($null -ne $reg -and $null -eq (ArgOf $A 'maxDim')) { 0 } else { $maxDim }
    $cap = [Native]::Capture([IntPtr]$entry.hwnd, $capMaxDim)
    if ($null -eq $cap.png -or [bool]$cap.blank) {
      Err 'capture_blank' ('window did not render into the capture (method=' + [string]$cap.method + ' distinct=' + [int]$cap.distinct + ')')
    }
  }
  if ($null -ne $reg -and [int]$cap.width -gt 0 -and [int]$cap.height -gt 0) {
    $sx0 = [double]$wr.w / [double]$cap.width
    $sy0 = [double]$wr.h / [double]$cap.height
    $ix = [int][Math]::Max(0, [Math]::Round(([double]$reg.x - [double]$wr.x) / $sx0))
    $iy = [int][Math]::Max(0, [Math]::Round(([double]$reg.y - [double]$wr.y) / $sy0))
    $iw = [int][Math]::Max(1, [Math]::Min([int]$cap.width - $ix, [Math]::Round([double]$reg.w / $sx0)))
    $ih = [int][Math]::Max(1, [Math]::Min([int]$cap.height - $iy, [Math]::Round([double]$reg.h / $sy0)))
    $cap.png = Crop-PngBox $cap.png $ix $iy $iw $ih
    $cap.width = $iw; $cap.height = $ih
    $wr = $reg
  }
  $imgW = [int]$cap.width; $imgH = [int]$cap.height
  # Auto 2x bicubic upscale on small regions/windows so 9-11pt UI text reads crisply in WinRT OCR.
  $upscaleArg = ArgOf $A 'upscale'
  $upscale = if ($null -ne $upscaleArg) { [Math]::Max(1, [Math]::Min(3, [int]$upscaleArg)) }
             elseif (($null -ne $reg -or [Math]::Max($imgW, $imgH) -le 900) -and [Math]::Max($imgW, $imgH) -le 1200) { 2 }
             else { 1 }
  # Fast path: resident ocr.exe --daemon via in-memory base64 (zero disk temp file, ~15ms warm).
  $r = Invoke-OcrDaemon $exe $cap.png $lang $upscale
  if ($null -eq $r) {
    $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('yuping-ocr-' + $PID + '-' + (Get-Random) + '.png')
    [System.IO.File]::WriteAllBytes($tmp, $cap.png)
    $r = Invoke-OcrExe $exe $tmp $lang $upscale
    try { Remove-Item -LiteralPath $tmp -ErrorAction SilentlyContinue } catch { }
  }
  if ($r.code -ne 0) { Err 'ocr_failed' ('ocr.exe exit ' + [string]$r.code + ': ' + (TruncStr ([string]($r.err + $r.out)) 200)) }
  $parsed = $null
  try { $parsed = $r.out | ConvertFrom-Json } catch { Err 'ocr_parse' ('bad ocr json: ' + (TruncStr ([string]$r.out) 200)) }
  if ($null -eq $parsed -or -not [bool]$parsed.ok) { Err 'ocr_error' (TruncStr ([string]$parsed.error) 200) }
  # The capture is the whole window/screen or cropped region, so image pixels map onto $wr by a
  # per-axis scale; word centers become clickable screen points.
  $sx = [double]$wr.w / [double]$imgW
  $sy = [double]$wr.h / [double]$imgH
  $words = @()
  foreach ($wd in $parsed.words) {
    $words += [ordered]@{
      text = [string]$wd.t
      cx   = [int]([double]$wr.x + (([double]$wd.x + [double]$wd.w / 2.0) * $sx))
      cy   = [int]([double]$wr.y + (([double]$wd.y + [double]$wd.h / 2.0) * $sy))
      rect = [ordered]@{
        x = [int]([double]$wr.x + [double]$wd.x * $sx)
        y = [int]([double]$wr.y + [double]$wd.y * $sy)
        w = [int]([double]$wd.w * $sx)
        h = [int]([double]$wd.h * $sy)
      }
    }
  }
  $res = [ordered]@{
    scope       = $scope
    engine      = 'windows-media-ocr'
    ocrMode     = [string]$r.mode
    imageWidth  = $imgW
    imageHeight = $imgH
    windowRect  = $wr
    cropped     = [bool]($null -ne $reg)
    upscale     = [int]$upscale
    scaleX      = [Math]::Round($sx, 4)
    scaleY      = [Math]::Round($sy, 4)
    text        = [string]$parsed.text
    count       = $words.Count
    words       = $words
    ms          = (MsFrom $st)
  }
  if ($null -ne $entry) { $res['windowId'] = $entry.id }
  if ($null -ne $parsed.PSObject.Properties['lang'] -and [string]$parsed.lang -ne '') { $res['lang'] = [string]$parsed.lang }
  return $res
}

function Cmd-FindText($A) {
  $st = TickNow
  $entry = Window-Entry (StrArg $A 'windowId' '')
  $text = StrArg $A 'text' ''
  if ($text -eq '') { Err 'missing_arg' 'find_text needs text' }
  $exact = BoolArg $A 'exact' $false
  $regex = BoolArg $A 'regex' $false
  $caseSensitive = BoolArg $A 'caseSensitive' $false
  if ($exact -and $regex) { Err 'invalid_arg' 'exact and regex are mutually exclusive' }
  $ctFilter = StrArg $A 'controlType' ''
  $ctSet = @{}
  foreach ($ct in ($ctFilter -split ',')) {
    $t = $ct.Trim()
    if ($t -ne '') { $ctSet[$t.ToLowerInvariant()] = $true }
  }
  $rx = $null
  if ($regex) {
    # A model-supplied regex is evaluated against every element name in the window. Cap its length
    # and give it a hard match timeout so one pathological pattern cannot pin the worker thread for
    # the whole request budget. .NET 4.8 has no NonBacktracking option; the timeout is the guard.
    if ($text.Length -gt 256) { Err 'invalid_arg' 'regex pattern is longer than 256 characters' }
    $opts = [System.Text.RegularExpressions.RegexOptions]::CultureInvariant
    if (-not $caseSensitive) { $opts = $opts -bor [System.Text.RegularExpressions.RegexOptions]::IgnoreCase }
    try { $rx = [System.Text.RegularExpressions.Regex]::new($text, $opts, [TimeSpan]::FromMilliseconds(250)) } catch {
      Err 'invalid_arg' ('invalid regex: ' + $_.Exception.Message)
    }
  }
  $max = IntArg $A 'max' 60
  $includePopups = BoolArg $A 'includePopups' $true
  $ae = Window-Ae $entry
  if ($null -eq $ae) { Err 'window_not_found' ("window " + $entry.id + " is gone") }
  # Scoped search: the documented rhythm "find_text INTO the container you located" had no way to
  # say which container, so every search re-enumerated the whole window (1-3 ms per element on a
  # Chromium tree). With a ref the scan starts at that element, which is both narrower and faster.
  $within = StrArg $A 'within' ''
  if ($within -ne '') {
    $reWithin = Resolve-Ref $within $null
    $ae = $reWithin.ae
  }
  [void](Evict-ForReservation $max $entry.id)
  # ---- cached scan: Activate a PRIVATE request (same property/pattern shape as the snapshot
  # request, incl. pattern availability + RuntimeId), so FindAll returns elements that already
  # carry their cache and the per-element loop reads $c.Cached with no per-node round-trips
  # (measured ~160 ms for a ~500-element tree vs ~650 ms of live Current reads). Deliberately a
  # SEPARATE request object (Find-CacheRequest), never the shared $script:snapReq. Mode stays Full,
  # so refs minted from these elements are still live elements and every later pattern call on
  # them works. The scope is popped before the element loop: the cache stays materialised on the
  # elements themselves. Any failure here falls back to the historical live scan below.
  $all = @()
  $usedCached = $false
  $freq = Find-CacheRequest
  if ($null -ne $freq) {
    try {
      # [void] on both Activate and Pop is load-bearing: Activate returns a CacheRequestActivation
      # marker, and a bare expression inside a function joins the function's OUTPUT STREAM — the
      # reply would then be [result, activation] and every consumer would read garbage.
      [void]$freq.Activate()
      try {
        $all = @($ae.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition))
        # One probe decides the batch: an element without a usable cache throws on .Cached, and
        # then everything is re-enumerated through the live path below.
        if ($all.Count -gt 0) { $null = $all[0].Cached; $usedCached = $true }
      } finally {
        try { [void]$freq.Pop() } catch { }
      }
    } catch { $usedCached = $false }
  }
  if (-not $usedCached) {
    try { $all = @($ae.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)) } catch { Err 'uia_error' ('FindAll threw: ' + $_.Exception.Message) }
  }
  # Also scan active attached popups/context menus/dropdowns belonging to this window so find_text
  # sees menu items opened by a right-click or dropdown without a separate window lookup.
  $popupEls = New-Object System.Collections.Generic.List[object]
  $popupCount = 0
  if ($includePopups -and $within -eq '' -and $null -ne ('Native' -as [type])) {
    $indPid = 0
    try { if ($script:W.ContainsKey('indicatorPid')) { $indPid = [int]$script:W['indicatorPid'] } } catch { $indPid = 0 }
    $popHwnds = $null
    try { $popHwnds = [Native]::OwnedPopups([IntPtr]$entry.hwnd, [int]$entry.pid, $indPid) } catch { $popHwnds = $null }
    if ($null -ne $popHwnds) {
      foreach ($ph in $popHwnds) {
        $pae = $null
        try { $pae = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr][int64]$ph) } catch { $pae = $null }
        if ($null -eq $pae) { continue }
        $popupCount += 1
        try {
          $pdesc = @($pae.FindAll([System.Windows.Automation.TreeScope]::Subtree, [System.Windows.Automation.Condition]::TrueCondition))
          foreach ($pe in $pdesc) { $popupEls.Add(@($pe, [int64]$ph)) | Out-Null }
        } catch { }
      }
    }
  }
  $scanItems = New-Object System.Collections.Generic.List[object]
  foreach ($c in $all) { $scanItems.Add(@($c, $usedCached, $false, [int64]0)) | Out-Null }
  foreach ($pp in $popupEls) { $scanItems.Add(@($pp[0], $false, $true, [int64]$pp[1])) | Out-Null }
  $out = New-Object System.Collections.Generic.List[object]
  # How many times each (name, controlType) pair has been emitted so far. A `by` descriptor is
  # resolved later by FindFirst, which always returns the first match — so without this, a window
  # with three "复制" buttons can only ever reach the first one and the model's second/third pick
  # silently lands on the wrong control ("点不准" with perfect coordinates). Carrying `nth` in the
  # descriptor makes each match individually addressable.
  $seen = @{}
  $matchedTotal = 0
  $truncated = $false
  $partialReason = ''
  foreach ($scanEntry in $scanItems) {
    $c = $scanEntry[0]; $itemCached = [bool]$scanEntry[1]; $isPopupItem = [bool]$scanEntry[2]; $popHwndItem = [int64]$scanEntry[3]
    # Same per-element guard, but a timeout does not discard the command: every hit already
    # collected is still true, so the partial list returns marked truncated instead of a
    # deadline_exceeded error that throws away a full scan.
    if ($script:W.dl -ne [Int64]::MaxValue -and (TickNow) -gt $script:W.dl) { $truncated = $true; break }
    try { $cp = if ($itemCached) { $c.Cached } else { $c.Current } } catch { continue }
    $n = [string]$cp.Name
    $ctn = ''
    try { $ctn = ControlTypeName $cp.ControlType } catch { $ctn = '' }
    # The type filter is applied before the value fallback: a caller that asked for Button should
    # not pay a ValuePattern round-trip for every nameless Edit in the window.
    if ($ctSet.Count -gt 0 -and -not $ctSet.ContainsKey($ctn.ToLowerInvariant())) { continue }
    $isPassword = $false
    try { $isPassword = [bool]$cp.IsPassword } catch { }
    if ($n -eq '' -and -not $isPassword) {
      # A nameless Edit/Document/Text can still carry the text the caller is after (a label-less
      # input box's content lives in its value, not its name). AutomationElementInformation has no
      # Value property, so read it from ValuePattern — for that narrow type set only, so the extra
      # pattern call stays rare on container-heavy trees.
      if ($ctn -eq 'Edit' -or $ctn -eq 'Document' -or $ctn -eq 'Text') {
        try {
          $vp = $c.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
          if ($null -ne $vp) { $n = [string]$vp.Current.Value }
        } catch { $n = '' }
      }
    }
    if ($n.Length -eq 0) { continue }
    # Literal containment (or a bounded regex). -like treated * ? [ ] in a caller's text as
    # wildcards, so searching for a name containing brackets matched unrelated controls. Regex is
    # opt-in and carries a 250 ms per-match timeout; a timeout marks the result partial instead of
    # failing the whole scan.
    $cmp = if ($caseSensitive) { [StringComparison]::Ordinal } else { [StringComparison]::OrdinalIgnoreCase }
    $m = $false
    try {
      if ($null -ne $rx) { $m = $rx.IsMatch($n) }
      elseif ($exact) { $m = $n.Equals($text, $cmp) }
      else { $m = $n.IndexOf($text, $cmp) -ge 0 }
    } catch [System.Text.RegularExpressions.RegexMatchTimeoutException] {
      $truncated = $true; $partialReason = 'regexTimeout'; break
    } catch { continue }
    if (-not $m) { continue }
    # The honest hit total, INCLUDING everything past max: the scan already walked the tree, so
    # counting the tail costs one Name read per remaining element and turns the silent drop into
    # a reported truncation (matchedTotal > count ⇔ the reply must say so).
    $matchedTotal += 1
    if ($out.Count -ge $max) { $truncated = $true; continue }
    $rc = RectOf $cp
    $key = $ctn + '#' + $n
    $nth = 1
    if ($seen.ContainsKey($key)) { $nth = $seen[$key] + 1 }
    $seen[$key] = $nth
    # The descriptor must be able to RESOLVE later, so it is built from the real identity, never
    # from the display text: a name cut at 160 chars could never satisfy an exact match, and a
    # non-empty AutomationId is a stable anchor when the visible label changes or repeats.
    $selName = $n
    $pats = @()
    try { $pats = PatternsOf $c } catch { $pats = @() }
    $node = [ordered]@{
      controlType  = $ctn
      name         = (TruncStr $n 160)
      className    = [string]$cp.ClassName
      automationId = [string]$cp.AutomationId
      patterns     = @($pats)
      enabled      = [bool]$cp.IsEnabled
      isOffscreen  = [bool]$cp.IsOffscreen
      rect         = $rc
      depth        = 0
    }
    # Same convention the snapshot uses: when the node's 160-cut display name differs from the
    # real one, carry the untruncated name so a recipe can re-resolve it strictly.
    if ($n.Length -gt 160) { $node['fullName'] = $n }
    $help = ''; $accel = ''; $accessKey = ''; $itemStatus = ''; $localized = ''; $focus = $false
    try { $help = [string]$cp.HelpText } catch { }
    try { $accel = [string]$cp.AcceleratorKey } catch { }
    try { $accessKey = [string]$cp.AccessKey } catch { }
    try { $itemStatus = [string]$cp.ItemStatus } catch { }
    try { $localized = [string]$cp.LocalizedControlType } catch { }
    try { $focus = [bool]$cp.HasKeyboardFocus } catch { }
    if ($help -ne '') { $node['help'] = (TruncStr $help 160) }
    if ($accel -ne '') { $node['accel'] = (TruncStr $accel 80) }
    if ($accessKey -ne '') { $node['accessKey'] = (TruncStr $accessKey 40) }
    if ($itemStatus -ne '') { $node['itemStatus'] = (TruncStr $itemStatus 120) }
    if ($localized -ne '') { $node['localizedType'] = (TruncStr $localized 40) }
    if ($focus) { $node['focus'] = $true }
    if ($isPassword) { $node['password'] = $true }
    if ($isPopupItem) {
      $node['popup'] = $true
      if ($popHwndItem -ne 0) { $node['popupHwnd'] = $popHwndItem }
    }
    $byDesc = @{ controlType = $ctn }
    if ($selName.Length -gt 200) {
      $byDesc['name'] = $selName.Substring(0, 200)
      $byDesc['nameExact'] = $false
    } else {
      $byDesc['name'] = $selName
    }
    if ([string]$node.automationId -ne '') { $byDesc['automationId'] = [string]$node.automationId }
    if ($nth -gt 1) { $byDesc['nth'] = $nth }
    # Issue a ref for every hit. Coordinates plus a by-descriptor alone cannot drive computer_act
    # (which takes a ref and nothing else), so the model would fall back to a physical
    # computer_click and move the real cursor for what should be a background action. Refs cost one
    # table entry each and make the two tools
    # compose.
    $refRec = $null
    try { $refRec = New-Ref $entry $c $cp $node } catch { $refRec = $null }
    # The item reads back what the node already holds — className/automationId/enabled/isOffscreen
    # were each read TWICE before (once for $node, once for $item), one avoidable round-trip each.
    $item = [ordered]@{
      name         = $node.name
      controlType  = $ctn
      className    = $node.className
      automationId = $node.automationId
      rect         = $rc
      enabled      = $node.enabled
      isOffscreen  = $node.isOffscreen
      patterns     = $node.patterns
      ref          = $(if ($null -ne $refRec) { $refRec.ref } else { $null })
      center       = @{ x = ($rc.x + [int]($rc.w / 2)); y = ($rc.y + [int]($rc.h / 2)) }
      # nth is only meaningful once a duplicate exists; a unique hit keeps nth=1 and a single
      # by-descriptor field, so existing recipes replay against the same element.
      nth          = $nth
      by           = $byDesc
    }
    if ($node.Contains('help')) { $item['help'] = $node['help'] }
    if ($node.Contains('accel')) { $item['accel'] = $node['accel'] }
    if ($node.Contains('accessKey')) { $item['accessKey'] = $node['accessKey'] }
    if ($node.Contains('itemStatus')) { $item['itemStatus'] = $node['itemStatus'] }
    if ($node.Contains('localizedType')) { $item['localizedType'] = $node['localizedType'] }
    if ($node.Contains('focus')) { $item['focus'] = $true }
    if ($node.Contains('password')) { $item['password'] = $true }
    if ($node.Contains('popup')) { $item['popup'] = $true }
    $out.Add($item) | Out-Null
  }
  $r = [ordered]@{ windowId = $entry.id; revision = $entry.revision; text = $text; matches = $out; count = $out.Count; scanned = $scanItems.Count; matchedTotal = $matchedTotal; truncated = [bool]$truncated; ms = (MsFrom $st) }
  if ($popupCount -gt 0) { $r['popupCount'] = $popupCount }
  if ($within -ne '') { $r['within'] = $within }
  if ($ctFilter -ne '') { $r['controlType'] = $ctFilter }
  if ($regex) { $r['regex'] = $true }
  if ($caseSensitive) { $r['caseSensitive'] = $true }
  if ($partialReason -ne '') { $r['partialReason'] = $partialReason }
  # Position metadata, same contract as snapshot's: advisory fields, omitted on failure.
  try {
    $obsHeader = Window-ObservationHeader $entry
    if ($null -ne $obsHeader) {
      foreach ($k in @($obsHeader.Keys)) { $r[$k] = $obsHeader[$k] }
    }
  } catch { }
  return $r
}

function Resolve-LaunchTarget($app) {
  $info = @{ path = ''; via = '' }
  if ($null -eq $app -or [string]$app -eq '') { Err 'missing_arg' 'launch needs app, uri or msAppAlias' }
  $app = [string]$app
  if ($app -match '[\\/]' -and (Test-Path -LiteralPath $app)) {
    $info.path = (Resolve-Path -LiteralPath $app).Path
    $info.via = 'literal-path'
    return $info
  }
  $names = @($app)
  if ($app -notmatch '\.(exe|com)$') { $names = @(($app + '.exe'), $app) }
  $win = $env:SystemRoot
  foreach ($n in $names) {
    foreach ($dir in @(($win + '\System32'), ($win + '\SysWOW64'), $win)) {
      $f = Join-Path $dir $n
      if (Test-Path -LiteralPath $f -PathType Leaf) { $info.path = $f; $info.via = 'windows-dir'; return $info }
    }
    $wa = Join-Path $env:LOCALAPPDATA ('Microsoft\WindowsApps\' + $n)
    if (Test-Path -LiteralPath $wa) { $info.path = $wa; $info.via = 'app-execution-alias'; return $info }
    foreach ($hive in @('HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths', 'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths')) {
      $key = $hive + '\' + $n
      if (Test-Path -LiteralPath $key) {
        $v = (Get-ItemProperty -LiteralPath $key -ErrorAction SilentlyContinue).'(default)'
        if ($null -ne $v -and [string]$v -ne '' -and (Test-Path -LiteralPath ([string]$v))) { $info.path = [string]$v; $info.via = 'app-paths-registry'; return $info }
      }
    }
  }
  # PATH, but only real Windows executables. Git's usr/bin ships POSIX scripts named
  # like windows tools; ShellExecute on those opens an editor instead of the tool.
  foreach ($n in $names) {
    foreach ($dir in ($env:PATH -split ';')) {
      if ($dir -eq '') { continue }
      if ($dir -match '(?i)\\git\\|\\usr\\bin|\\bin\\sh|\\msys|\\cygwin|\\busybox') { continue }
      $f = Join-Path $dir $n
      if (Test-Path -LiteralPath $f -PathType Leaf) {
        $it = Get-Item -LiteralPath $f
        if ($it.Extension -eq '.exe' -or $it.Extension -eq '.com') { $info.path = $it.FullName; $info.via = 'path'; return $info }
      }
    }
  }
  $roots = @(($env:APPDATA + '\Microsoft\Windows\Start Menu\Programs'), ($env:ProgramData + '\Microsoft\Windows\Start Menu\Programs')) | Where-Object { Test-Path -LiteralPath $_ }
  foreach ($n in $names) {
    $stem = ($n -replace '\.(exe|com)$', '')
    $lnk = Get-ChildItem -LiteralPath $roots[0] -Recurse -Filter '*.lnk' -ErrorAction SilentlyContinue | Where-Object { $_.BaseName -replace ' & ', '' -match ('(?i)^' + [regex]::Escape($stem) + '$') } | Select-Object -First 1
    if ($null -eq $lnk -and $roots.Count -gt 1) {
      $lnk = Get-ChildItem -LiteralPath $roots[1] -Recurse -Filter '*.lnk' -ErrorAction SilentlyContinue | Where-Object { $_.BaseName -replace ' & ', '' -match ('(?i)^' + [regex]::Escape($stem) + '$') } | Select-Object -First 1
    }
    if ($null -ne $lnk) { $info.path = $lnk.FullName; $info.via = 'start-menu'; return $info }
  }
  Err 'launch_failed' ("cannot resolve '" + $app + "' through windows-dir, app-execution-alias, app-paths, PATH or start-menu")
}

function Cmd-Launch($A) {
  $app = StrArg $A 'app' ''
  $alias = StrArg $A 'msAppAlias' ''
  $uri = StrArg $A 'uri' ''
  $timeoutMs = IntArg $A 'timeoutMs' 8000
  $argList = ListOf (ArgOf $A 'args')
  $titleFilter = StrArg $A 'title' ''
  $classFilter = StrArg $A 'class' ''
  if ($app -eq '' -and $alias -eq '' -and $uri -eq '') { Err 'missing_arg' 'launch needs app, msAppAlias or uri' }
  # app accepts protocol URIs too (for example microsoft.windows.camera:). A drive
  # prefix, including drive-relative C:foo, is a Windows path rather than a URI scheme.
  if ($uri -eq '' -and $alias -eq '' -and $app -match '^[A-Za-z][A-Za-z0-9+.-]*:' -and $app -notmatch '^[A-Za-z]:') { $uri = $app }
  $exe = ''; $via = ''
  $st = TickNow
  if ($uri -ne '') { $exe = $uri; $via = 'uri-shell' }
  elseif ($alias -ne '') { $r = Resolve-LaunchTarget $alias; $exe = $r.path; $via = 'ms-app-alias:' + $r.via }
  else { $r = Resolve-LaunchTarget $app; $exe = $r.path; $via = $r.via }
  $argline = ''
  foreach ($a in $argList) {
    $sa = [string]$a
    if ($sa -match '[\s"]') { $argline += ' "' + $sa.Replace('"', '\"') + '"' } else { $argline += ' ' + $sa }
  }
  $argline = $argline.Trim()
  $beforePids = @{}
  foreach ($pr in [System.Diagnostics.Process]::GetProcesses()) { try { $beforePids[[string]$pr.Id] = 1 } catch { } }
  $beforeHwnds = @{}
  $beforeTitle = @{}
  foreach ($w in (RootWindows)) {
    $cp = $null
    try { $cp = $w.Current; $bh = [int]$cp.NativeWindowHandle } catch { continue }
    if ($bh -eq 0) { continue }
    $beforeHwnds[[string]$bh] = 1
    $beforeTitle[[string]$bh] = ([string]$cp.Name).ToLowerInvariant()
  }
  # Optional title/appName hint. On Windows 11 `notepad` is a store alias and the real
  # editor is a SINGLE process that owns every open document: launching a file folds it
  # into a window that already existed, so neither a new pid nor a new hwnd appears -- the
  # only observable event is that window's TITLE changing to mention our file. Deriving the
  # hint from the file argument's basename (never from the app name) is what lets us resolve
  # our own document without ever matching a foreign document (e.g. CARVE-*.md) in the same
  # process. An explicit title/appName always wins.
  $hint = ''
  foreach ($tok in @($titleFilter)) {
    $t = [string]$tok
    if ($t -ne '') { $hint = $t.ToLowerInvariant(); break }
  }
  if ($hint -eq '') {
    foreach ($a in $argList) {
      $sa = [string]$a
      if ($sa -match '[\\/]' -or $sa -match '\.[A-Za-z0-9]{1,8}$') {
        $base = ($sa -replace '[\\/]+$', '')
        $base = $base -replace '^.*[\\/]', ''
        $base = $base -replace '\.[A-Za-z0-9]{1,8}$', ''
        if ($base.Length -ge 3) { $hint = $base.ToLowerInvariant(); break }
      }
    }
  }
  $launchedPid = 0
  try {
    $pi = New-Object System.Diagnostics.ProcessStartInfo
    $pi.FileName = $exe
    $pi.Arguments = $argline
    $pi.UseShellExecute = $true
    $cwd = StrArg $A 'cwd' ''
    if ($cwd -ne '') { $pi.WorkingDirectory = $cwd }
    $proc = [System.Diagnostics.Process]::Start($pi)
    if ($null -ne $proc) { $launchedPid = $proc.Id }
  } catch {
    Err 'launch_failed' ("Process.Start('" + $exe + "') threw: " + $_.Exception.Message)
  }
  $left = BudgetLeftMs
  $budget = $timeoutMs
  if ($budget -gt $left) { $budget = [int]$left }
  if ($budget -lt 200) { $budget = 200 }
  $deadline = (TickNow) + ([Int64]$budget * 10000)
  $foundEntry = $null
  $matchedBy = ''
  $foundPidNew = $false
  $fallbackEntry = $null
  $fallbackBy = ''
  $fallbackPidNew = $false
  while ($true) {
    Test-Deadline 'launch'
    foreach ($w in (RootWindows)) {
      $hwnd = 0; $cp = $null
      try { $cp = $w.Current; $hwnd = [int]$cp.NativeWindowHandle } catch { continue }
      if ($hwnd -eq 0) { continue }
      $hk = [string]$hwnd
      $isNew = -not $beforeHwnds.ContainsKey($hk)
      $p = [int]$cp.ProcessId
      $isPidNew = ($launchedPid -ne 0 -and $p -eq $launchedPid) -or (-not $beforePids.ContainsKey([string]$p))
      $tNow = ([string]$cp.Name).ToLowerInvariant()
      $titleChanged = ($beforeTitle.ContainsKey($hk) -and ($beforeTitle[$hk] -ne $tNow))
      $hintHit = ($hint -ne '' -and $tNow.Contains($hint))
      # A STRONG candidate is a top-level window that appeared after the start timestamp
      # (new hwnd or new owner pid -- the store-alias handoff) OR the window whose title
      # changed to mention our file after the start timestamp (Win11 single-process tab reuse).
      # A WEAK candidate is a visible top-level window that already carries our hint; it is only
      # used after the full budget, so a genuinely new window still wins over a stale same-named one.
      $strong = ($isNew -or $isPidNew) -or ($titleChanged -and $hintHit)
      $weak = ($hintHit -and -not $isNew -and -not $isPidNew -and -not $titleChanged)
      if (-not $strong -and -not $weak) { continue }
      # When we have a discriminator hint, even a new window must belong to it -- that is what
      # keeps an unrelated popup (or another document in the same process) from being grabbed.
      if ($hint -ne '' -and -not $hintHit) { continue }
      $rc = RectOf $cp
      $iconic = $false
      try { $iconic = [Native]::IsIconic([IntPtr]$hwnd) } catch { }
      if (($rc.w -lt 40 -or $rc.h -lt 40) -and -not $iconic) { continue }
      if ($titleFilter -ne '' -and ([string]$tNow).IndexOf($titleFilter, [StringComparison]::OrdinalIgnoreCase) -lt 0) { continue }
      if ($classFilter -ne '' -and ([string]$cp.ClassName).IndexOf($classFilter, [StringComparison]::OrdinalIgnoreCase) -lt 0) { continue }
      $e = Ensure-Window $hwnd $w
      if ($null -eq $e) { continue }
      if ($strong) {
        $foundEntry = $e
        if ($p -eq $launchedPid) { $matchedBy = 'launched-pid' }
        elseif ($isPidNew -and -not $isNew) { $matchedBy = 'new-pid-handoff' }
        elseif ($isNew) { $matchedBy = 'new-hwnd' }
        else { $matchedBy = 'title-change-handoff' }
        $foundPidNew = $isPidNew
        break
      } elseif ($null -eq $fallbackEntry) {
        $fallbackEntry = $e; $fallbackBy = 'title-hint-reuse'; $fallbackPidNew = $isPidNew
      }
    }
    if ($null -ne $foundEntry) { break }
    if ((TickNow) -ge $deadline) { break }
    Start-Sleep -Milliseconds 150
  }
  if ($null -eq $foundEntry -and $null -ne $fallbackEntry) {
    $foundEntry = $fallbackEntry; $matchedBy = $fallbackBy; $foundPidNew = $fallbackPidNew
  }
  if ($null -eq $foundEntry) {
    $script:W.stats.refused += 1
    Err 'window_not_found' ("launched " + $exe + " (pid " + $launchedPid + ") but no matching new window appeared within " + $budget + 'ms')
  }
  $ae = Window-Ae $foundEntry
  $cp2 = $ae.Current
  # The plugin may only claim ownership of a window it actually created. When the owning
  # process already existed before this launch (the Win11 single-process hand-off), that same
  # process also hosts the user's other documents, so returning its pid would let a later
  # policy check treat those documents as ours and close them. In that case report the
  # launcher pid instead -- disjoint from the window owner -- so policy keeps treating the
  # window as foreign and it must be closed explicitly. Only a brand-new owner pid is claimed.
  $ownerPid = [int]$foundEntry.pid
  $claimPid = if ($foundPidNew) { $ownerPid } else { $launchedPid }
  $isNewWindow = ($matchedBy -eq 'launched-pid' -or $matchedBy -eq 'new-pid-handoff' -or $matchedBy -eq 'new-hwnd')
  return [ordered]@{
    pid         = $claimPid
    ownerPid    = $ownerPid
    windowId    = $foundEntry.id
    hwnd        = [int]$foundEntry.hwnd
    appName     = (ProcNameOf $ownerPid)
    isNewWindow = [bool]$isNewWindow
    title       = (TruncStr ([string]$cp2.Name) 200)
    class       = [string]$cp2.ClassName
    appearedMs  = [Math]::Round((MsFrom $st), 1)
    launchedPid = $launchedPid
    matchedBy   = $matchedBy
    exe         = $exe
    via         = $via
    revision    = $foundEntry.revision
  }
}

function Remove-Window($entry) {
  $refs = New-Object System.Collections.Generic.List[string]
  if ($null -ne $entry.snapshots) {
    foreach ($snap in $entry.snapshots) {
      if ($null -ne $snap -and $null -ne $snap.refs) {
        foreach ($rk0 in $snap.refs) { $refs.Add([string]$rk0) | Out-Null }
      }
    }
    $entry.snapshots.Clear()
  }
  if ($entry.ContainsKey('orphanRefs') -and $null -ne $entry['orphanRefs']) {
    foreach ($rk0 in $entry['orphanRefs']) { $refs.Add([string]$rk0) | Out-Null }
    $entry['orphanRefs'].Clear()
  }
  $anyRemoved = $false
  foreach ($rk in $refs) {
    if ([string]::IsNullOrEmpty($rk)) { continue }
    $r = $null
    if ($script:W.refs.ContainsKey($rk)) { $r = $script:W.refs[$rk] }
    if ($null -ne $r) {
      # No Marshal.ReleaseComObject here: managed UIA elements are not COM objects
      # (IsComObject(AutomationElement::RootElement) is False), so the call always threw and an
      # empty catch swallowed it. GC reclaims the wrappers once the last reference drops.
      $r.ae = $null
      $r.patCache = $null
      $script:W.refs.Remove($rk) | Out-Null
      $anyRemoved = $true
    }
  }
  if ($anyRemoved) { Compact-RefOrder } else { $script:W.totalRefs = $script:W.refs.Count }
  $script:W.winByHwnd.Remove([string]$entry.hwnd) | Out-Null
  $script:W.windows.Remove($entry.id) | Out-Null
}

function Cmd-CloseWindow($A) {
  $entry = Window-Entry (StrArg $A 'windowId' '')
  $timeoutMs = IntArg $A 'timeoutMs' 3000
  $method = ''
  $ae = Window-Ae $entry
  if ($null -eq $ae) {
    Remove-Window $entry
    return [ordered]@{ windowId = $entry.id; closed = $true; method = 'already-gone' }
  }
  $wp = GetPattern $ae 'Window'
  if ($null -ne $wp) {
    try { $wp.Close(); $method = 'windowpattern' } catch { $method = 'windowpattern-threw' }
  }
  if ($method -eq '') {
    try {
      [void][Native]::PostMessageW([IntPtr]$entry.hwnd, 0x0010, [IntPtr]0, [IntPtr]0)
      $method = 'postmessage-wm_close'
    } catch { Err 'action_failed' ('PostMessage WM_CLOSE threw: ' + $_.Exception.Message) }
  }
  $st = TickNow
  $left = BudgetLeftMs
  $budget = $timeoutMs
  if ($budget -gt $left) { $budget = [int]$left }
  $gone = $false
  $dialogs = New-Object System.Collections.Generic.List[object]
  while ((TickNow) -lt ($st + ([Int64]$budget * 10000))) {
    $alive = $false
    foreach ($w in (RootWindows)) {
      $h = 0
      try { $cp = $w.Current; $h = [int]$cp.NativeWindowHandle } catch { continue }
      if ($h -eq $entry.hwnd) { $alive = $true; continue }
      if ([int]$cp.ProcessId -eq $entry.pid) {
        $cn = [string]$cp.ClassName
        if ($cn -eq '#32770' -or $cn -like '*Dialog*' -or $cn -like '*XamlWindow*') {
          $known = $false
          foreach ($d in $dialogs) { if ($d.hwnd -eq $h) { $known = $true } }
          if (-not $known) {
            $de = Ensure-Window $h $w
            $dialogs.Add([ordered]@{ windowId = $de.id; hwnd = $h; class = $cn; title = (TruncStr ([string]$cp.Name) 120) }) | Out-Null
          }
        }
      }
    }
    if (-not $alive) { $gone = $true; break }
    Start-Sleep -Milliseconds 120
  }
  $r = [ordered]@{
    windowId        = $entry.id
    method          = $method
    closed          = $gone
    pidStillRunning = $false
    waitedMs        = (MsFrom $st)
    dialogAppeared  = ($dialogs.Count -gt 0)
  }
  if (-not $gone) {
    try { $null = [System.Diagnostics.Process]::GetProcessById($entry.pid); $r['pidStillRunning'] = $true } catch { }
    if ($dialogs.Count -gt 0) {
      $r['dialogs'] = $dialogs
      $r['detail'] = 'a modal dialog is blocking the close; resolve it with find_text + act (the worker never clicks on its own)'
    } else {
      $r['detail'] = 'the window ignored the close request'
    }
  } else {
    Remove-Window $entry
  }
  return $r
}


