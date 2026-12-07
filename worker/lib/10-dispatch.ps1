# 10-dispatch.ps1 -- handler table, budgets, request dispatch
#
# Part of worker/uia-worker.ps1, dot-sourced by it in the order scripts/lib/sources.mjs declares.
# It lives in its own file only so a section can be read without scrolling the whole RPC server.
# Dot-sourcing shares the entry's script scope, so a helper here may use $script:W and may call
# any function from any other part: neighbour order is not a dependency.
# ---------------------------------------------------------------- dispatch
$handlers = @{
  ping           = 'Cmd-Ping'
  list_windows   = 'Cmd-ListWindows'
  system_tree    = 'Cmd-SystemTree'
  resolve_window = 'Cmd-ResolveWindow'
  snapshot       = 'Cmd-Snapshot'
  describe       = 'Cmd-Describe'
  descriptor_match = 'Cmd-DescriptorMatch'
  act            = 'Cmd-Act'
  set_pointer_mode = 'Cmd-SetPointerMode'
  escape_pressed = 'Cmd-EscapePressed'
  prepare_batch  = 'Cmd-PrepareBatch'
  commit_batch   = 'Cmd-CommitBatch'
  wait           = 'Cmd-Wait'
  capture        = 'Cmd-Capture'
  capture_screen = 'Cmd-CaptureScreen'
  ocr            = 'Cmd-Ocr'
  find_text      = 'Cmd-FindText'
  launch         = 'Cmd-Launch'
  close_window   = 'Cmd-CloseWindow'
  pointer_target = 'Cmd-PointerTarget'
  pointer_click  = 'Cmd-PointerClick'
  pointer_drag   = 'Cmd-PointerDrag'
  pointer_scroll = 'Cmd-PointerScroll'
  pointer_mouse  = 'Cmd-PointerMouse'
  window_action  = 'Cmd-WindowAction'
  type_text      = 'Cmd-TypeText'
  clipboard_read = 'Cmd-ClipboardRead'
  clipboard_write = 'Cmd-ClipboardWrite'
  clipboard_clear = 'Cmd-ClipboardClear'
  key            = 'Cmd-Key'
  shutdown       = 'Cmd-Shutdown'
}
$defaultBudget = @{
  snapshot       = 15000
  commit_batch   = 25000
  prepare_batch  = 12000
  capture        = 12000
  capture_screen = 15000
  ocr            = 20000
  launch         = 25000
  resolve_window = 15000
  wait           = 25000
  find_text      = 12000
  close_window   = 12000
  act            = 15000
  set_pointer_mode = 3000
  escape_pressed = 2000
  list_windows   = 8000
  system_tree    = 10000
  pointer_click  = 5000
  pointer_drag   = 8000
  pointer_scroll = 8000
  pointer_mouse  = 8000
  window_action  = 8000
  type_text      = 8000
  clipboard_read = 5000
  clipboard_write = 5000
  clipboard_clear = 5000
  key            = 5000
  pointer_target = 3000
  describe       = 8000
  descriptor_match = 6000
  ping           = 5000
}

function Invoke-Request($line) {
  $id = 0
  $cmd = ''
  $A = @{}
  try {
    $obj = $null
    try { $obj = ConvertFrom-Json $line } catch { Send-Err 0 'bad_json' ('not valid JSON: ' + $_.Exception.Message); return $true }
    if ($null -eq $obj) { Send-Err 0 'bad_json' 'empty request'; return $true }
    $pp = $obj.PSObject.Properties['id']
    if ($null -ne $pp -and $null -ne $pp.Value) { try { $id = [long]$pp.Value } catch { $id = 0 } }
    $pp = $obj.PSObject.Properties['cmd']
    if ($null -ne $pp -and $null -ne $pp.Value) { $cmd = [string]$pp.Value }
    $pp = $obj.PSObject.Properties['args']
    if ($null -ne $pp -and $null -ne $pp.Value) { $d = Dict $pp.Value; if ($d -is [System.Collections.IDictionary]) { $A = $d } }
    if ($cmd -eq '' -or -not $handlers.ContainsKey($cmd)) {
      Send-Err $id 'unknown_cmd' ("unknown cmd '" + (OneLine $cmd) + "'")
      return $true
    }
    $budgetMs = IntArg $A 'timeoutMs' 0
    if ($budgetMs -gt 0) { $budgetMs = $budgetMs + 2500 } else {
      $b = $defaultBudget[$cmd]
      if ($null -eq $b) { $b = 10000 }
      $budgetMs = [int]$b
    }
    Set-Deadline $budgetMs
    $fn = $handlers[$cmd]
    $result = & $fn $A
    Set-Deadline 0
    if ($cmd -eq 'shutdown') {
      Send-Ok $id $result
      Cleanup-All
      return $false
    }
    Send-Ok $id $result
  } catch {
    Set-Deadline 0
    $code, $msg = Split-Err $_
    $log = $cmd + ' -> ' + $code + ': ' + (OneLine $msg)
    Log $log
    Send-Err $id $code $msg
  }
  return $true
}

function Cleanup-All {
  try { Stop-OcrDaemon } catch { }
  if ($script:ptrPrecision) {
    try { [void][Native]::timeEndPeriod(1) } catch { }
    $script:ptrPrecision = $false
  }
  # No Marshal.ReleaseComObject here either: managed UIA elements are not COM objects, so the
  # call always threw and the empty catch swallowed it. Dropping every reference and letting the
  # GC run below is the whole cleanup.
  foreach ($rk in @($script:W.refs.Keys)) {
    $r = $script:W.refs[$rk]
    if ($null -ne $r) { $r.ae = $null; $r.patCache = $null }
  }
  $script:W.refs.Clear()
  $script:W.refOrder.Clear()
  $script:W.windows.Clear()
  $script:W.winByHwnd.Clear()
  if ($script:W.ContainsKey('procNames') -and $null -ne $script:W.procNames) { $script:W.procNames.Clear() }
  if ($script:W.ContainsKey('procNamesAt') -and $null -ne $script:W.procNamesAt) { $script:W.procNamesAt.Clear() }
  if ($script:W.ContainsKey('elevatedPids') -and $null -ne $script:W.elevatedPids) { $script:W.elevatedPids.Clear() }
  if ($script:W.ContainsKey('elevatedPidsAt') -and $null -ne $script:W.elevatedPidsAt) { $script:W.elevatedPidsAt.Clear() }
  $script:W.totalRefs = 0
  try { [GC]::Collect(); [GC]::WaitForPendingFinalizers(); [GC]::Collect() } catch { }
}

