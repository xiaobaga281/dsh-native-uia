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
# trees — the old "cache returns an empty array" note was a probe artifact and did not reproduce),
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
  [System.Windows.Automation.ExpandCollapsePattern]::Pattern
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
# walker); production always gets the ControlViewWalker.
function Get-SnapshotWalker {
  return [System.Windows.Automation.TreeWalker]::ControlViewWalker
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
      if ($ctx.wantValues -and -not $off) {
        $v = Read-Value $el $patterns $null $true
        if ($v -ne '') {
          $node['value'] = (TruncStr $v 200)
          if ($v.Length -gt 200) { $node['valueTruncated'] = $true }
        }
      }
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

function Build-Snapshot($entry, $A) {
  $ae = Window-Ae $entry
  if ($null -eq $ae) { Err 'window_not_found' ("window " + $entry.id + " (hwnd " + $entry.hwnd + ") is gone") }
  $maxNodes = IntArg $A 'maxNodes' 300
  if ($maxNodes -lt 1) { $maxNodes = 1 }
  if ($maxNodes -gt $script:W.maxRefs) { $maxNodes = $script:W.maxRefs }
  $wantPatterns = BoolArg $A 'patterns' $true
  $wantValues = BoolArg $A 'values' $true
  $maxDepth = IntArg $A 'maxDepth' 30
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
  $reserve = [Math]::Min($maxNodes, 900)
  $evicted = Evict-ForReservation $reserve

  $entry.revision += 1
  $snap = @{ revision = $entry.revision; windowId = $entry.id; createdTick = TickNow; refs = (New-Object System.Collections.Generic.List[string]); started = (TickNow) }
  $entry.snapshots.Add($snap)
  $entry.lastSeen = (TickNow)
  $script:W.stats.snapshots += 1

  $walker = Get-SnapshotWalker
  $req = Snapshot-CacheRequest
  $nodes = New-Object System.Collections.Generic.List[object]
  $siblingLimit = 512
  $stack = New-Object System.Collections.Generic.Stack[object]
  $stack.Push(@($ae, 0))
  # Shared mutable walk state: one hashtable, because the node builder is a script-scope function
  # and cannot see this function's locals. Same fields the old loop locals carried.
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
  $subReq = Subtree-CacheRequest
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
  $ms = MsFrom $snap.started
  $result = [ordered]@{
    revision      = $entry.revision
    windowId      = $entry.id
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
  if ($ctx.partialReasons.Count -gt 0) { $result['partialReason'] = (($ctx.partialReasons.Keys | Sort-Object) -join ',') }
  if ($ctx.providerErrors -gt 0) { $result['providerErrors'] = $ctx.providerErrors }
  if ($evicted.Count -gt 0) { $result['evicted'] = $evicted }
  if ($nodes.Count -eq 0) { $result['detail'] = 'no nodes matched; check filter or take an unfiltered snapshot' }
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


