# 06-snapshot.ps1 -- snapshot walker and node building
#
# Part of worker/uia-worker.ps1, dot-sourced by it in the order scripts/lib/sources.mjs declares.
# It lives in its own file only so a section can be read without scrolling the whole RPC server.
# Dot-sourcing shares the entry's script scope, so a helper here may use $script:W and may call
# any function from any other part: neighbour order is not a dependency.
# ---------------------------------------------------------------- snapshot
# One CacheRequest shared by every snapshot walk, handed to the walker's cached overloads
# (GetFirstChild/GetNextSibling with a request — reflection-confirmed overloads) and, at Subtree
# scope, to the one-shot GetUpdatedCache path. The request carries the seven properties the node
# builder reads, PLUS RuntimeIdProperty (probe-verified bit-identical to GetRuntimeId() on real
# trees, so the cached read is safe here),
# PLUS every Is*PatternAvailableProperty the managed client has (19 exist; there is no managed
# LegacyIAccessible availability property, so a cached pattern list never names it — accepted
# shrink, see Cached-PatternsOf), PLUS the four value-bearing pattern objects Read-Value's
# snapshot path reads from the cache. AutomationElementMode stays Full so refs minted from cached
# elements remain usable for live pattern calls later (invoke/set_value read patterns through the
# same element).
$script:snapReq = $null
$script:subTreeReq = $null
$script:findReq = $null
$script:snapProps = @(
  'NameProperty', 'ClassNameProperty', 'ControlTypeProperty', 'AutomationIdProperty',
  'IsEnabledProperty', 'IsOffscreenProperty', 'BoundingRectangleProperty', 'RuntimeIdProperty',
  # Advisory identity/accessibility fields. They are cached in the same request as the rest of the
  # node: help text, accelerator/access keys, item status and localized type tell a text model what
  # a control does, while HasKeyboardFocus/IsPassword prevent two common misreads (where the caret
  # is, and whether a value is safe to echo).
  'HelpTextProperty', 'AcceleratorKeyProperty', 'AccessKeyProperty', 'ItemStatusProperty',
  'LocalizedControlTypeProperty', 'HasKeyboardFocusProperty', 'IsPasswordProperty',
  'IsDockPatternAvailableProperty', 'IsExpandCollapsePatternAvailableProperty', 'IsGridItemPatternAvailableProperty',
  'IsGridPatternAvailableProperty', 'IsInvokePatternAvailableProperty', 'IsItemContainerPatternAvailableProperty',
  'IsMultipleViewPatternAvailableProperty', 'IsRangeValuePatternAvailableProperty', 'IsScrollItemPatternAvailableProperty',
  'IsScrollPatternAvailableProperty', 'IsSelectionItemPatternAvailableProperty', 'IsSelectionPatternAvailableProperty',
  'IsTableItemPatternAvailableProperty', 'IsTablePatternAvailableProperty', 'IsTextPatternAvailableProperty',
  'IsTogglePatternAvailableProperty', 'IsTransformPatternAvailableProperty', 'IsValuePatternAvailableProperty',
  'IsWindowPatternAvailableProperty'
)
$script:snapPatterns = @(
  [System.Windows.Automation.ValuePattern]::Pattern,
  [System.Windows.Automation.TogglePattern]::Pattern,
  [System.Windows.Automation.RangeValuePattern]::Pattern,
  [System.Windows.Automation.ExpandCollapsePattern]::Pattern,
  # SelectionItem and Scroll are here for STATE, not for values: without their cached objects a
  # node can only say "I support selection", never "I am the selected one" or "this list sits at
  # 35%". Two extra pattern objects per cached element are cheap next to the property set.
  [System.Windows.Automation.SelectionItemPattern]::Pattern,
  [System.Windows.Automation.ScrollPattern]::Pattern
)
function New-SnapshotCacheRequest($scope) {
  $req = New-Object System.Windows.Automation.CacheRequest
  $req.TreeScope = $scope
  $req.AutomationElementMode = [System.Windows.Automation.AutomationElementMode]::Full
  foreach ($p in $script:snapProps) {
    $req.Add([System.Windows.Automation.AutomationElement]::$p)
  }
  foreach ($pat in $script:snapPatterns) {
    $req.Add($pat)
  }
  return $req
}
function Snapshot-CacheRequest {
  if ($null -eq $script:snapReq) {
    try {
      $script:snapReq = New-SnapshotCacheRequest ([System.Windows.Automation.TreeScope]::Element)
    } catch {
      Log ('CacheRequest build failed, snapshot falls back to live reads: ' + $_.Exception.Message)
    }
  }
  return $script:snapReq
}
function Subtree-CacheRequest {
  # One-shot path: the same property list at TreeScope=Subtree. GetUpdatedCache(Subtree)
  # materialises the WHOLE subtree in one cross-process call (measured 0.10-0.16 ms/node vs
  # ~1.5 ms/node for the Activate+FindAll shape and ~4.4 ms/node for the per-child walker).
  # Kept as its own request object so the walker fallback never changes scope under it.
  if ($null -eq $script:subTreeReq) {
    try {
      $script:subTreeReq = New-SnapshotCacheRequest ([System.Windows.Automation.TreeScope]::Subtree)
    } catch {
      Log ('subtree CacheRequest build failed, snapshot falls back to the walker: ' + $_.Exception.Message)
    }
  }
  return $script:subTreeReq
}
function Find-CacheRequest {
  # find_text's own request object — deliberately NOT the shared $script:snapReq: the two callers
  # must not fight over one request (find_text activates and pops within one command, and a
  # snapshot in flight on the same thread would see its scope changed under it).
  if ($null -eq $script:findReq) {
    try {
      $script:findReq = New-SnapshotCacheRequest ([System.Windows.Automation.TreeScope]::Element)
    } catch {
      Log ('find_text CacheRequest build failed, find_text falls back to live reads: ' + $_.Exception.Message)
    }
  }
  return $script:findReq
}

# The walker used by the snapshot fallback path. One indirection so the test harness can walk a
# mock tree through the SAME code path (regression-worker.ps1 redefines this and feeds a mock
# walker); production always gets the ControlViewWalker by default.
#
# `view` is the one real breadth lever UIA offers: ControlView is the curated tree providers
# publish for assistive tech, RawView is EVERY element including the plumbing panes that ControlView
# hides (in a Chromium/Electron window that is often 3-10x more nodes), ContentView keeps only
# content elements. A tree that "stops at a Pane with nothing inside" is usually a ControlView
# answer, and switching to raw is how the model gets past it.
function Get-SnapshotWalker($view) {
  switch ($view) {
    'raw' { return [System.Windows.Automation.TreeWalker]::RawViewWalker }
    'content' { return [System.Windows.Automation.TreeWalker]::ContentViewWalker }
    default { return [System.Windows.Automation.TreeWalker]::ControlViewWalker }
  }
}

# Builds ONE snapshot node (shared by the one-shot subtree path and the walker fallback): the emit
# filter, the node fields, the ref minting and the value read all live here, so the two paths
# cannot drift. $ctx is the shared mutable state hashtable (a script-scope function cannot see
# Build-Snapshot's locals). A per-node provider failure records nodeProviderError and lets the
# walk continue — the per-node fault-tolerance contract is unchanged.
function Build-SnapshotNode($el, $depth, $cp, $ctx) {
  try {
    $ctx.visited += 1
    # Hoist each cross-process property read once; Current/Cached does not cache these reads.
    $ctRaw = $cp.ControlType
    $nm = [string]$cp.Name
    $cls = [string]$cp.ClassName
    $off = [bool]$cp.IsOffscreen
    $ctn = ControlTypeName $ctRaw
    $emit = $true
    if ($ctx.fCtSet.Count -gt 0 -and -not $ctx.fCtSet.ContainsKey($ctn)) { $emit = $false }
    # Literal, case-insensitive containment: -like treats * ? [ ] in a caller's text as
    # wildcards, so a control whose name really contains brackets matched the wrong things.
    if ($ctx.fClass -ne '' -and $cls.IndexOf($ctx.fClass, [StringComparison]::OrdinalIgnoreCase) -lt 0) { $emit = $false }
    if ($ctx.fName -ne '' -and $nm.IndexOf($ctx.fName, [StringComparison]::OrdinalIgnoreCase) -lt 0) { $emit = $false }
    if (-not $ctx.incOff -and $off -and $depth -gt 0) { $emit = $false }
    $patterns = @()
    if ($emit) {
      if ($ctx.wantPatterns) { $patterns = PatternsOf $el }
      $aid = [string]$cp.AutomationId
      $enabled = [bool]$cp.IsEnabled
      $rc = RectOf $cp
      # Advisory accessibility fields are read from the SAME cached blob as the rest of the node.
      # Each probe is independently guarded: an older provider that omits one property must not
      # turn the whole node into nodeProviderError.
      $help = ''; $accel = ''; $accessKey = ''; $itemStatus = ''; $localized = ''
      $focus = $false; $password = $false
      try { $help = [string]$cp.HelpText } catch { }
      try { $accel = [string]$cp.AcceleratorKey } catch { }
      try { $accessKey = [string]$cp.AccessKey } catch { }
      try { $itemStatus = [string]$cp.ItemStatus } catch { }
      try { $localized = [string]$cp.LocalizedControlType } catch { }
      try { $focus = [bool]$cp.HasKeyboardFocus } catch { }
      try { $password = [bool]$cp.IsPassword } catch { }
      $node = [ordered]@{
        ref         = ('e' + ($script:W.refSeq + 1))
        controlType = $ctn
        name        = (TruncStr $nm 160)
        className   = $cls
        automationId = $aid
        depth       = $depth
        patterns    = @($patterns)
        enabled     = $enabled
        isOffscreen = $off
        rect        = $rc
      }
      # Only when truncation happened: the untruncated name a saved recipe needs to re-resolve
      # later (a 160-cut name with '~' can never satisfy a strict match). Short names carry no
      # extra field, so the wire shape stays unchanged for the 99% case.
      if ($nm.Length -gt 160) { $node['fullName'] = $nm }
      if ($help -ne '') { $node['help'] = (TruncStr $help 160) }
      if ($accel -ne '') { $node['accel'] = (TruncStr $accel 80) }
      if ($accessKey -ne '') { $node['accessKey'] = (TruncStr $accessKey 40) }
      if ($itemStatus -ne '') { $node['itemStatus'] = (TruncStr $itemStatus 120) }
      if ($localized -ne '' -and $nm -eq '') { $node['localizedType'] = (TruncStr $localized 40) }
      if ($focus) { $node['focus'] = $true }
      if ($password) { $node['password'] = $true }
      if ($ctx.inPopup) {
        $node['popup'] = $true
        if ($ctx.popupHwnd -ne 0) { $node['popupHwnd'] = [int64]$ctx.popupHwnd }
      }
      if ($ctx.wantValues -and -not $off -and -not $password) {
        $v = Read-Value $el $patterns $null $true
        if ($v -ne '') {
          $node['value'] = (TruncStr $v 200)
          if ($v.Length -gt 200) { $node['valueTruncated'] = $true }
        }
      }
      # State is what makes a tree answerable: "which row is selected", "is it expanded", "how far
      # is the slider". The cached read is local; providers that hand back an empty cached struct
      # (Explorer's shell items among them) get ONE live read, budgeted for the whole snapshot so a
      # bridged window cannot turn state into hundreds of cross-process calls.
      if ($ctx.wantState -and -not $password) {
        $st = $null
        try { $st = State-Of $el $patterns $true } catch { $st = $null }
        if (State-Missing $patterns $st) {
          if ($ctx.stateLiveBudget -gt 0) {
            $ctx.stateLiveBudget -= 1
            $st2 = $null
            try { $st2 = State-Of $el $patterns $false } catch { $st2 = $null }
            if ($null -ne $st2) { $st = $st2 }
          } else {
            # The node declares a state pattern but the cached read came back empty, and the
            # snapshot-wide live-read budget is gone. Mark the node so "no state" is not misread
            # as "this control has no state"; the result also carries stateBudgetExhausted.
            $ctx.stateBudgetExhausted = $true
            $node['stateMissing'] = $true
          }
        }
        if ($null -ne $st) { $node['state'] = $st }
      }
      # Depth cap, said per node instead of only in the header: this is where the walk stopped, so
      # `computer_snapshot root=<this ref>` is the exact next call, without raising maxNodes over
      # the whole window.
      if ($depth -ge $ctx.maxDepth) { $node['cut'] = $true }
      $null = New-Ref $ctx.entry $el $cp $node
      $ctx.nodes.Add($node) | Out-Null
    }
    return $true
  } catch {
    $ctx.truncated = $true
    $ctx.partialReasons['nodeProviderError'] = $true
    $ctx.providerErrors += 1
    return $true
  }
}

function Get-EmptyTreeHint($entry, $view) {
  if (Is-PidHigherPrivilege $entry.pid) {
    return [ordered]@{
      kind = 'uipi_elevated'
      hint = '目标进程以管理员/更高完整性级别运行（UIPI 隔离）：当前普通权限 worker 无法读取其完整 UIA 树或向其发送输入。请让用户自行操作该提权窗口，或以同等管理员权限启动宿主。'
    }
  }
  $proc = ''
  try { $proc = (ProcNameOf $entry.pid).ToLowerInvariant() } catch { }
  $web = @(
    'chrome', 'msedge', 'msedgewebview2', 'electron', 'code', 'slack', 'discord', 'notion',
    'teams', 'spotify', 'figma', 'obsidian'
  )
  $isWeb = $false
  foreach ($p in $web) { if ($proc -eq $p -or $proc -like ('*' + $p + '*')) { $isWeb = $true; break } }
  if ($isWeb) {
    return [ordered]@{
      kind = 'electron_a11y'
      hint = ('进程 ' + $proc + ' 是 Chromium/Electron 宿主；空树通常是可访问性未开启或窗口还在加载。先等 1-2 秒重试；仍为空时开该应用的 accessibility/screen-reader 兼容项，或用 view=raw 再看一次。')
    }
  }
  if ($view -eq 'control') {
    return [ordered]@{
      kind = 'empty_control_view'
      hint = 'ControlView 为空不代表窗口没有控件；先试 view=raw（会看到被 ControlView 隐藏的管道节点），再考虑提高 depth 或 maxNodes。'
    }
  }
  return [ordered]@{
    kind = 'empty_raw_view'
    hint = 'raw 视图也为空：该窗口可能拒绝 UIA、进程权限高于当前 worker，或窗口已最小化/销毁。先确认窗口仍可见，再试 computer_parse 的 OCR 兜底。'
  }
}

function Build-Snapshot($entry, $A) {
  $ae = Window-Ae $entry
  if ($null -eq $ae) { Err 'window_not_found' ("window " + $entry.id + " (hwnd " + $entry.hwnd + ") is gone") }
  $maxNodes = IntArg $A 'maxNodes' 600
  if ($maxNodes -lt 1) { $maxNodes = 1 }
  if ($maxNodes -gt 2000) { $maxNodes = 2000 }
  if ($maxNodes -gt $script:W.maxRefs) { $maxNodes = $script:W.maxRefs }
  $wantPatterns = BoolArg $A 'patterns' $true
  $wantValues = BoolArg $A 'values' $true
  $wantState = BoolArg $A 'state' $true
  $includePopups = BoolArg $A 'includePopups' $true
  $maxDepth = IntArg $A 'maxDepth' 30
  # View and subtree root are the two ways to widen what the tree can show without re-reading the
  # whole window. `view` only accepts the three real UIA views; anything else stays control, so a
  # typo cannot silently produce a different tree than the caller asked for.
  $viewArg = StrArg $A 'view' 'control'
  $view = 'control'
  if ($viewArg -eq 'raw' -or $viewArg -eq 'content') { $view = $viewArg }
  # Materialisation policy. The one-shot GetUpdatedCache(Subtree) path is fast per node but it
  # materialises the PROVIDER'S WHOLE SUBTREE before the in-memory maxNodes check runs, so on a
  # huge Chromium tree the cap protects tokens but not latency/memory. Default 'auto' therefore
  # uses the walker for the common shallow/small request; 'bulk' is explicit opt-in for a caller
  # that really needs a deep, large snapshot and accepts that cost. Root subtree passes always use
  # the walker: their scope is already the drill-down.
  $matArg = StrArg $A 'materialize' 'auto'
  $rootRef = StrArg $A 'root' ''
  if ($matArg -ne 'auto' -and $matArg -ne 'walker' -and $matArg -ne 'bulk') { $matArg = 'auto' }
  # Why the actual reader is walker or bulk. This is diagnostic output, not policy: the caller can
  # see whether an auto request crossed the 1200/15 threshold, or whether root/view forced walker.
  $materializeReason = 'explicit_walker'
  if ($matArg -eq 'bulk') {
    if ($view -ne 'control') { $materializeReason = 'walker_non_control' }
    elseif ($rootRef -ne '') { $materializeReason = 'walker_root' }
    else { $materializeReason = 'explicit_bulk' }
  } elseif ($matArg -eq 'auto') {
    if ($view -ne 'control') { $materializeReason = 'walker_non_control' }
    elseif ($rootRef -ne '') { $materializeReason = 'walker_root' }
    elseif ($maxNodes -ge 1200 -and $maxDepth -ge 15) { $materializeReason = 'auto_bulk_large' }
    else { $materializeReason = 'auto_walker_below_threshold' }
  }
  $materialize = 'walker'
  if ($matArg -eq 'bulk' -and $view -eq 'control' -and $rootRef -eq '') {
    $materialize = 'bulk'
  } elseif ($matArg -eq 'auto' -and $view -eq 'control' -and $rootRef -eq '' -and $maxNodes -ge 1200 -and $maxDepth -ge 15) {
    $materialize = 'bulk'
  }
  # Resolve the subtree root BEFORE the revision bumps: the ref belongs to the CURRENT revision,
  # and a subtree pass deliberately does NOT bump it (see below), so the caller's other refs stay
  # valid while it digs.
  $rootEl = $null
  if ($rootRef -ne '') {
    $reRoot = Resolve-Ref $rootRef $null
    $rootEl = $reRoot.ae
    $ae = $rootEl
  }
  $filter = Dict (ArgOf $A 'filter')
  $fCt = ''; $fCtSet = @{}; $fName = ''; $fClass = ''; $incOff = $true
  if ($null -ne $filter) {
    $fCt = [string](ArgOf $filter 'controlType')
    # The tool contract advertises controlType as a comma-separated set ("Button,Edit"). Comparing
    # the whole string against one node's type silently matched nothing, so a documented filter
    # returned an empty tree. Split once and test membership.
    foreach ($t in ($fCt -split ',')) {
      $tt = $t.Trim()
      if ($tt -ne '') { $fCtSet[$tt] = $true }
    }
    $fName = [string](ArgOf $filter 'nameContains')
    $fClass = [string](ArgOf $filter 'className')
    $io = ArgOf $filter 'includeOffscreen'
    if ($null -eq $io) { $incOff = $false } else { $incOff = BoolArg $filter 'includeOffscreen' $false }
  } else {
    $incOff = BoolArg $A 'includeOffscreen' $true
  }
  $reserve = [Math]::Min($maxNodes, 2000)
  $evicted = Evict-ForReservation $reserve $entry.id

  # A subtree pass is a drill-down inside one revision: the refs it mints join the existing
  # revision, so the shallow skeleton the caller just read is still usable afterwards. A whole-window
  # pass IS a new revision, and says so by invalidating older refs.
  if ($null -eq $rootEl) { $entry.revision += 1 }
  $snap = @{ revision = $entry.revision; windowId = $entry.id; createdTick = TickNow; refs = (New-Object System.Collections.Generic.List[string]); started = (TickNow) }
  $entry.snapshots.Add($snap)
  $entry.lastSeen = (TickNow)
  $script:W.stats.snapshots += 1

  $walker = Get-SnapshotWalker $view
  $req = Snapshot-CacheRequest
  $nodes = New-Object System.Collections.Generic.List[object]
  $siblingLimit = 512
  $stack = New-Object System.Collections.Generic.Stack[object]
  $stack.Push(@($ae, 0))
  # Shared mutable walk state: one hashtable, because the node builder is a script-scope function
  # and cannot see this function's locals.
  $ctx = @{
    entry          = $entry
    nodes          = $nodes
    visited        = 0
    truncated      = $false
    partialReasons = @{}
    providerErrors = 0
    fCtSet         = $fCtSet
    fClass         = $fClass
    fName          = $fName
    incOff         = $incOff
    wantPatterns   = $wantPatterns
    wantValues     = $wantValues
    wantState      = $wantState
    maxDepth       = $maxDepth
    # A live state read is a cross-process round-trip. Thirty of them covers a tree's real controls
    # without letting a 300-node bridged window spend a second on advisory fields.
    stateLiveBudget = 30
    stateBudgetExhausted = $false
    inPopup        = $false
    popupHwnd      = [int64]0
  }

  # ---- one-shot subtree path ---------------------------------------------------------------
  # ONE cross-process call (GetUpdatedCache at TreeScope=Subtree) materialises the whole subtree
  # with every property, pattern availability and RuntimeId already cached; everything after it
  # is in-memory (measured 0.10-0.16 ms/node vs ~1.5 ms/node for an Activate+FindAll shape and
  # ~4.4 ms/node for the per-child walker). This is NOT a cost cap: the whole-tree materialisation
  # is paid BEFORE any node cap is checked (a Chromium window materialises its full a11y tree in
  # that one call and it cannot be interrupted) — the cap below only stops the in-memory walk from
  # continuing on a pathological tree, and the walker fallback after it is loss control, not fee
  # control. A provider that refuses the bulk cache (or any failure here) falls back to the
  # per-child walker below, which carries the same emit contract.
  $oneShot = $null
  # GetUpdatedCache materialises the provider's OWN view at the requested scope; it cannot be told
  # to walk RawView. So a non-control view goes through the walker, where the view is explicit.
  # Measured on an Explorer window: control/depth 5 = 79 nodes in 679 ms (the up-front
  # materialisation of the whole subtree dominates), raw/depth 5 = 89 nodes in 480 ms. The walker is
  # now the default; the one-shot path is taken only when this pass explicitly chose bulk, and the
  # per-node budget bounds either path.
  $subReq = if ($materialize -eq 'bulk' -and $view -eq 'control') { Subtree-CacheRequest } else { $null }
  if ($null -ne $subReq) {
    try {
      $rootC = $ae.GetUpdatedCache($subReq)
      if ($null -ne $rootC) {
        $oneShot = New-Object System.Collections.Generic.List[object]
        $nav = New-Object System.Collections.Generic.Stack[object]
        $nav.Push(@($rootC, 0))
        $hardCap = 3000
        $tooBig = $false
        while ($nav.Count -gt 0) {
          $pair = $nav.Pop()
          $oneShot.Add($pair) | Out-Null
          if ($oneShot.Count -gt $hardCap) { $tooBig = $true; break }
          $d = [int]$pair[1]
          if ($d -ge $maxDepth) { $ctx.truncated = $true; $ctx.partialReasons['maxDepth'] = $true; continue }
          try { $kids = $pair[0].CachedChildren } catch {
            $ctx.truncated = $true; $ctx.partialReasons['childProviderError'] = $true; $ctx.providerErrors += 1
            continue
          }
          for ($j = $kids.Count - 1; $j -ge 0; $j--) { $nav.Push(@($kids[$j], ($d + 1))) }
        }
        if ($tooBig) {
          Log ('one-shot subtree exceeded ' + $hardCap + ' nodes; falling back to the walker path')
          $oneShot = $null
        }
      }
    } catch {
      Log ('one-shot subtree cache failed, falling back to the walker: ' + $_.Exception.Message)
      $oneShot = $null
    }
  }

  if ($null -ne $oneShot) {
    foreach ($pair in $oneShot) {
      if ($nodes.Count -ge $maxNodes) { $ctx.truncated = $true; $ctx.partialReasons['maxNodes'] = $true; break }
      Test-Deadline 'snapshot'
      $el = $pair[0]; $depth = [int]$pair[1]
      try {
        # TreeScope=Subtree includes Element, so even the root carries its cache here — unlike the
        # walker path below, where the depth-0 root is still read live.
        $cp = $el.Cached
        if ($null -eq $cp) { throw 'provider returned no Cached properties' }
      } catch {
        $ctx.truncated = $true; $ctx.partialReasons['nodeProviderError'] = $true; $ctx.providerErrors += 1
        continue
      }
      [void](Build-SnapshotNode $el $depth $cp $ctx)
    }
  } else {
    while ($stack.Count -gt 0) {
      if ($nodes.Count -ge $maxNodes) { $ctx.truncated = $true; $ctx.partialReasons['maxNodes'] = $true; break }
      Test-Deadline 'snapshot'
      $pair = $stack.Pop()
      $el = $pair[0]; $depth = [int]$pair[1]
      # A single provider/property failure must not discard the rest of the snapshot. Keep
      # walking this node's children as well: Current can fail while navigation still works.
      try {
        # Depth 0 is the live window element: the walker's cached overloads apply the request to the
        # element they RETURN, so the root has no cached blob and one node's live reads are noise.
        # Every node below it came back from GetFirstChild/GetNextSibling(el, request) and reads its
        # seven properties from the cached blob with no cross-process round-trip. Same struct shape
        # as Current, so the builder below is unchanged.
        $cp = if ($null -ne $req -and $depth -gt 0) { $el.Cached } else { $el.Current }
        if ($null -eq $cp) { throw 'provider returned no Current properties' }
        [void](Build-SnapshotNode $el $depth $cp $ctx)
      } catch {
        $ctx.truncated = $true; $ctx.partialReasons['nodeProviderError'] = $true; $ctx.providerErrors += 1
      }
      if ($depth -ge $maxDepth) { $ctx.truncated = $true; $ctx.partialReasons['maxDepth'] = $true; continue }
      $kids = New-Object System.Collections.Generic.List[object]
      $c = $null
      # The request overload returns the child WITH its properties already cached — one round-trip
      # instead of one navigation call plus seven property reads (see Snapshot-CacheRequest).
      try { $c = if ($null -ne $req) { $walker.GetFirstChild($el, $req) } else { $walker.GetFirstChild($el) } } catch {
        $ctx.truncated = $true; $ctx.partialReasons['childProviderError'] = $true; $ctx.providerErrors += 1
      }
      while ($null -ne $c) {
        if ($kids.Count -ge $siblingLimit) { $ctx.truncated = $true; $ctx.partialReasons['siblingLimit'] = $true; break }
        $kids.Add($c) | Out-Null
        try { $c = if ($null -ne $req) { $walker.GetNextSibling($c, $req) } else { $walker.GetNextSibling($c) } } catch {
          $c = $null; $ctx.truncated = $true; $ctx.partialReasons['siblingProviderError'] = $true; $ctx.providerErrors += 1
        }
      }
      for ($j = $kids.Count - 1; $j -ge 0; $j--) { $stack.Push(@($kids[$j], ($depth + 1))) }
    }
  }

  # Attached popups / context menus / combo dropdowns: top-level WS_POPUP or GW_OWNER windows
  # belonging to this window live outside its HWND subtree in UIA, so scanning them here makes
  # right-click menus and dropdowns immediately visible and actionable with valid refs.
  $popupCount = 0
  if ($includePopups -and $rootRef -eq '' -and $nodes.Count -lt $maxNodes -and $null -ne ('Native' -as [type])) {
    $indPid = 0
    try { if ($script:W.ContainsKey('indicatorPid')) { $indPid = [int]$script:W['indicatorPid'] } } catch { $indPid = 0 }
    $popHwnds = $null
    try { $popHwnds = [Native]::OwnedPopups([IntPtr]$entry.hwnd, [int]$entry.pid, $indPid) } catch { $popHwnds = $null }
    if ($null -ne $popHwnds -and $popHwnds.Count -gt 0) {
      $ctx.inPopup = $true
      foreach ($ph in $popHwnds) {
        if ($nodes.Count -ge $maxNodes) { $ctx.truncated = $true; $ctx.partialReasons['maxNodes'] = $true; break }
        $pae = $null
        try { $pae = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr][int64]$ph) } catch { $pae = $null }
        if ($null -eq $pae) { continue }
        $ctx.popupHwnd = [int64]$ph
        $popupCount += 1
        $pstack = New-Object System.Collections.Generic.Stack[object]
        $pstack.Push(@($pae, 1))
        while ($pstack.Count -gt 0) {
          if ($nodes.Count -ge $maxNodes) { $ctx.truncated = $true; $ctx.partialReasons['maxNodes'] = $true; break }
          Test-Deadline 'snapshot'
          $ppair = $pstack.Pop()
          $pel = $ppair[0]; $pd = [int]$ppair[1]
          try {
            $pcp = if ($null -ne $req -and $pd -gt 1) { $pel.Cached } else { $pel.Current }
            if ($null -ne $pcp) { [void](Build-SnapshotNode $pel $pd $pcp $ctx) }
          } catch {
            $ctx.providerErrors += 1
          }
          if ($pd -ge $maxDepth) { continue }
          $pkids = New-Object System.Collections.Generic.List[object]
          $pc = $null
          try { $pc = if ($null -ne $req) { $walker.GetFirstChild($pel, $req) } else { $walker.GetFirstChild($pel) } } catch { $pc = $null }
          while ($null -ne $pc) {
            if ($pkids.Count -ge 256) { break }
            $pkids.Add($pc) | Out-Null
            try { $pc = if ($null -ne $req) { $walker.GetNextSibling($pc, $req) } else { $walker.GetNextSibling($pc) } } catch { $pc = $null }
          }
          for ($j = $pkids.Count - 1; $j -ge 0; $j--) { $pstack.Push(@($pkids[$j], ($pd + 1))) }
        }
      }
      $ctx.inPopup = $false
      $ctx.popupHwnd = [int64]0
    }
  }
  $ms = MsFrom $snap.started
  $result = [ordered]@{
    revision      = $entry.revision
    windowId      = $entry.id
    view          = $view
    materialize   = $(if ($null -ne $oneShot) { 'bulk' } else { 'walker' })
    materializeRequested = $matArg
    materializeReason = $materializeReason
    nodeCount     = $nodes.Count
    visited       = $ctx.visited
    truncated     = [bool]$ctx.truncated
    maxNodesApplied = $maxNodes
    ceiling       = [int]$script:W.maxRefs
    totalRefs     = $script:W.totalRefs
    evictions     = $evicted.Count
    ms            = $ms
    msPerNode     = if ($nodes.Count -gt 0) { [Math]::Round($ms / $nodes.Count, 3) } else { 0 }
    nodes         = $nodes
  }
  if ($materialize -eq 'bulk' -and $null -eq $oneShot) {
    $result['materializeFallback'] = $true
    $result['materializeReason'] = 'bulk_failed_fallback'
  }
  if ($ctx.partialReasons.Count -gt 0) { $result['partialReason'] = (($ctx.partialReasons.Keys | Sort-Object) -join ',') }
  if ($ctx.stateBudgetExhausted) { $result['stateBudgetExhausted'] = $true }
  if ($popupCount -gt 0) { $result['popupCount'] = $popupCount }
  if (Is-PidHigherPrivilege $entry.pid) { $result['elevated'] = $true }
  if ($rootRef -ne '') { $result['rootRef'] = $rootRef; $result['subtree'] = $true }
  if ($ctx.providerErrors -gt 0) { $result['providerErrors'] = $ctx.providerErrors }
  if ($evicted.Count -gt 0) { $result['evicted'] = $evicted }
  if ($nodes.Count -eq 0) {
    $emptyHint = $null
    if ($ctx.visited -le 1 -and $null -eq $filter) { try { $emptyHint = Get-EmptyTreeHint $entry $view } catch { $emptyHint = $null } }
    if ($null -ne $emptyHint) {
      $result['diagnosis'] = $emptyHint.kind
      $result['diagnosisHint'] = $emptyHint.hint
      $result['detail'] = $emptyHint.hint
    } else {
      $result['detail'] = 'no nodes matched; check filter or take an unfiltered snapshot'
    }
  }
  # Position metadata: what is foreground and where the focus sits right now. Advisory,
  # try/catch-guarded — a probe failure just omits the fields, it never fails the snapshot.
  try {
    $obsHeader = Window-ObservationHeader $entry
    if ($null -ne $obsHeader) {
      foreach ($k in @($obsHeader.Keys)) { $result[$k] = $obsHeader[$k] }
    }
  } catch { }
  return $result
}


