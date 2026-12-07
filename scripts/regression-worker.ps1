# scripts/regression-worker.ps1 -- 元素定位阶梯（match ladder）回归测试
#
# 跑法:
#   powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts\regression-worker.ps1
# 退出码:
#   0 = 全部通过, 1 = 有断言失败, 2 = 环境/源码问题（worker 解析失败、文件缺失）
#
# 为什么不能 dot-source 整个 worker:
#   uia-worker.ps1 末尾是 [Console]::In.ReadLine() 常驻循环, dot-source 会直接把测试挂死。
#   这里只用 Parser::ParseFile 做静态解析, 然后按函数名把「函数定义的源码文本」抽出来,
#   在当前作用域里 Invoke-Expression 重新定义。参数表、注释、闭包都原样保留
#   （注意: FunctionDefinitionAst.Body.GetScriptBlock() 会丢掉 param 块, 不能用）。
#   真正会碰桌面的那一层（窗口句柄 → AutomationElement）用同名 mock 顶替, 其余依赖函数
#   （Dict / ArgOf / Err / TruncStr / TickNow / Test-Deadline / RectOf / ControlTypeName）
#   按真实源码加载, 所以测的是 worker 里的真实现。
#
# 无副作用: 不 SendInput、不点桌面、不写注册表、不启动常驻 worker、不读任何凭据。
#
# 编码须知: 本文件含中文测试数据, 必须保存为 UTF-8 **带 BOM**。
#   Windows PowerShell 5.1 对无 BOM 的 .ps1 按 ANSI 代码页解析, 中文会变乱码且测试会静默错位。
#   下面的 Assert-SourceEncoding 会在启动时自检并明确报错。

$ErrorActionPreference = 'Stop'
Set-StrictMode -Off

Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

$script:pass = 0
$script:fail = 0
$script:failures = New-Object System.Collections.Generic.List[string]

function Write-Pass([string]$name) {
  $script:pass += 1
  Write-Host ('PASS  ' + $name)
}
function Write-Fail([string]$name, [string]$why) {
  $script:fail += 1
  $script:failures.Add($name + ' :: ' + $why) | Out-Null
  Write-Host ('FAIL  ' + $name + '  -- ' + $why)
}
function Assert-Equal([string]$name, $actual, $expected) {
  $a = [string]$actual
  $e = [string]$expected
  if ([string]::Equals($a, $e, [StringComparison]::Ordinal)) { Write-Pass $name }
  else { Write-Fail $name ('expected <' + $e + '> got <' + $a + '>') }
}
function Assert-Bool([string]$name, $actual, [bool]$expected) {
  if ([bool]$actual -eq $expected) { Write-Pass $name }
  else { Write-Fail $name ('expected ' + $expected + ' got ' + [string]([bool]$actual)) }
}
function Assert-Int([string]$name, $actual, [int]$expected) {
  if ([int]$actual -eq $expected) { Write-Pass $name }
  else { Write-Fail $name ('expected ' + $expected + ' got ' + [string]$actual) }
}
function Assert-Score([string]$name, $actual, [double]$expected) {
  $d = [Math]::Abs([double]$actual - $expected)
  if ($d -lt 0.0005) { Write-Pass $name }
  else { Write-Fail $name ('expected score ' + $expected + ' got ' + [string]$actual) }
}
function Assert-True([string]$name, [bool]$cond, [string]$detail) {
  if ($cond) { Write-Pass $name } else { Write-Fail $name $detail }
}
function Section([string]$title) {
  Write-Host ''
  Write-Host ('--- ' + $title + ' ---')
}

# ---------------------------------------------------------------- 源码自检
function Assert-SourceEncoding {
  # 本文件若被存成 UTF-8 无 BOM，PS 5.1 会按 ANSI 解码，'会话' 就不再等于 U+4F1A U+9BDD。
  $want = -join @([char]0x4F1A, [char]0x8BDD)
  if (-not [string]::Equals($want, '会话', [StringComparison]::Ordinal)) {
    Write-Host 'FAIL  0.0 测试文件编码错误: 必须保存为 UTF-8 且带 BOM'
    Write-Host ('      解析出的 "会话" = ' + ([int][char]'会') + ',' + ([int][char]'话') + ' 期望 ' + [int][char]0x4F1A + ',' + [int][char]0x9BDD)
    exit 2
  }
  Write-Pass '0.0 测试文件按 UTF-8 正确解码'
}

# ---------------------------------------------------------------- worker 加载
$script:workerPath = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\worker\uia-worker.ps1'))
$script:workerAst = $null
$script:fnAst = @{}

function Initialize-WorkerSource {
  if (-not (Test-Path -LiteralPath $script:workerPath)) { throw ('找不到 worker: ' + $script:workerPath) }
  $tokens = $null
  $errors = $null
  $script:workerAst = [System.Management.Automation.Language.Parser]::ParseFile($script:workerPath, [ref]$tokens, [ref]$errors)
  if ($errors.Count -gt 0) {
    foreach ($e in $errors) { Write-Host ('PARSE  L' + $e.Extent.StartLineNumber + ': ' + $e.Message) }
    throw ('worker 解析失败, ' + $errors.Count + ' 个语法错误')
  }
  $all = $script:workerAst.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $true)
  foreach ($f in $all) { if (-not $script:fnAst.ContainsKey($f.Name)) { $script:fnAst[$f.Name] = $f } }
  # The body was split into worker/lib (the entry dot-sources it in the order sources.mjs declares).
  # Parse every part so Get-WorkerFunctionSource still finds the real definition; a part with a
  # syntax error fails here instead of at the first live tool call.
  $libDir = Join-Path (Split-Path -Parent $script:workerPath) 'lib'
  $script:partAsts = New-Object System.Collections.Generic.List[object]
  if (Test-Path -LiteralPath $libDir) {
    foreach ($part in (Get-ChildItem -LiteralPath $libDir -Filter '*.ps1' | Sort-Object Name)) {
      $tp = $null
      $ep = $null
      $partAst = [System.Management.Automation.Language.Parser]::ParseFile($part.FullName, [ref]$tp, [ref]$ep)
      if ($ep.Count -gt 0) {
        foreach ($e in $ep) { Write-Host ('PARSE  ' + $part.Name + ' L' + $e.Extent.StartLineNumber + ': ' + $e.Message) }
        throw ($part.Name + ' 解析失败, ' + $ep.Count + ' 个语法错误')
      }
      $script:partAsts.Add($partAst) | Out-Null
      $allPart = $partAst.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $true)
      foreach ($f in $allPart) { if (-not $script:fnAst.ContainsKey($f.Name)) { $script:fnAst[$f.Name] = $f } }
    }
  }
  # 共享 stdio 框架在 worker/ps-stdio.ps1（worker 在运行时 dot-source 它）。按函数名抽取
  # 也要把它的 FunctionDefinitionAst 并进来，否则 $workerDeps 里的 Dict/JsonOf/Split-Err/
  # Esc 等会在 Get-WorkerFunctionSource 报"worker 里没有函数 X"。
  $stdioPath = Join-Path (Split-Path -Parent $script:workerPath) 'ps-stdio.ps1'
  if (Test-Path -LiteralPath $stdioPath) {
    $t2 = $null
    $e2 = $null
    $stdioAst = [System.Management.Automation.Language.Parser]::ParseFile($stdioPath, [ref]$t2, [ref]$e2)
    if ($e2.Count -gt 0) {
      foreach ($e in $e2) { Write-Host ('PARSE  ps-stdio L' + $e.Extent.StartLineNumber + ': ' + $e.Message) }
      throw ('ps-stdio.ps1 解析失败, ' + $e2.Count + ' 个语法错误')
    }
    $all2 = $stdioAst.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $true)
    foreach ($f in $all2) { if (-not $script:fnAst.ContainsKey($f.Name)) { $script:fnAst[$f.Name] = $f } }
  }
}

function Get-WorkerFunctionSource([string[]]$names) {
  # 只取 FunctionDefinition 的完整源码文本（含 param 块），不执行 worker 本身。
  $parts = New-Object System.Collections.Generic.List[string]
  foreach ($n in $names) {
    if (-not $script:fnAst.ContainsKey($n)) { throw ('worker 里没有函数 ' + $n) }
    $parts.Add($script:fnAst[$n].Extent.Text) | Out-Null
  }
  return ($parts -join "`r`n")
}

function Get-WorkerAssignmentValue([string]$leftText) {
  # $handlers / $defaultBudget moved into worker/lib/10-dispatch.ps1 with the split: search every
  # parsed part, not just the entry, or the dispatch tests read "no handler" and pass on nothing.
  if ($null -ne $script:partAsts) {
    foreach ($ast in $script:partAsts) {
      $hit = $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.AssignmentStatementAst] -and $n.Left.Extent.Text -eq $leftText }, $true) | Select-Object -First 1
      if ($null -ne $hit) { return (Invoke-Expression $hit.Right.Extent.Text) }
    }
  }
  $a = $script:workerAst.FindAll({ param($n) $n -is [System.Management.Automation.Language.AssignmentStatementAst] -and $n.Left.Extent.Text -eq $leftText }, $true) | Select-Object -First 1
  if ($null -eq $a) { return $null }
  return (Invoke-Expression $a.Right.Extent.Text)
}

# ---------------------------------------------------------------- mock 环境
# 只顶替真正读桌面的 Window-Ae；元素/窗口对象按 UIA 客户端的可观察形状造。
$script:W = @{ dl = [Int64]::MaxValue; lastMatch = $null }
$script:ctCache = @{}
$script:mockAe = $null
function Window-Ae($entry) { return $script:mockAe }

function Test-MockCondition($cp, $cond) {
  # 忠实复现 UIA 条件语义，否则测的就不是阶梯而是 mock 自己的宽严。
  if ($null -eq $cond) { return $true }
  if ([object]::ReferenceEquals($cond, [System.Windows.Automation.Condition]::TrueCondition)) { return $true }
  $tn = $cond.GetType().Name
  if ($tn -eq 'AndCondition') {
    foreach ($c in $cond.GetConditions()) { if (-not (Test-MockCondition $cp $c)) { return $false } }
    return $true
  }
  if ($tn -eq 'PropertyCondition') {
    $p = $cond.Property
    $v = $cond.Value
    if ([object]::ReferenceEquals($p, [System.Windows.Automation.AutomationElement]::NameProperty)) { return ([string]::Equals([string]$cp.Name, [string]$v, [StringComparison]::Ordinal)) }
    if ([object]::ReferenceEquals($p, [System.Windows.Automation.AutomationElement]::AutomationIdProperty)) { return ([string]::Equals([string]$cp.AutomationId, [string]$v, [StringComparison]::Ordinal)) }
    if ([object]::ReferenceEquals($p, [System.Windows.Automation.AutomationElement]::ClassNameProperty)) { return ([string]::Equals([string]$cp.ClassName, [string]$v, [StringComparison]::Ordinal)) }
    if ([object]::ReferenceEquals($p, [System.Windows.Automation.AutomationElement]::ControlTypeProperty)) {
      # PropertyCondition 会把 ControlType 归一化成它的 Id(int)，而不是保留 ControlType 对象。
      # 两种形状都要认，否则 mock 永远匹配不上 Button 条件（本轮就是这样翻车的）。
      $a = -1
      try { $a = [int]$cp.ControlType.Id } catch { $a = -1 }
      $b = -2
      if ($v -is [int]) { $b = [int]$v }
      else { try { $b = [int]$v.Id } catch { $b = -2 } }
      return ($a -eq $b)
    }
    throw ('mock 不认识该属性: ' + $p.ProgrammaticName)
  }
  throw ('mock 不认识该条件类型: ' + $tn)
}

function New-MockElement([string]$name, [string]$controlType, [string]$className, [string]$automationId, [double]$x, [double]$y, [double]$w, [double]$h) {
  $ct = $null
  if ($controlType -ne '') {
    $field = [System.Windows.Automation.ControlType].GetField($controlType)
    if ($null -ne $field) { $ct = $field.GetValue($null) }
  }
  # RectOf 只读 X/Y/Width/Height，用同形状的普通对象即可（不引入 WindowsBase 依赖）。
  $rect = [pscustomobject]@{ X = $x; Y = $y; Width = $w; Height = $h }
  $cp = [pscustomobject]@{
    Name              = $name
    ControlType       = $ct
    ClassName         = $className
    AutomationId      = $automationId
    IsEnabled         = $true
    IsOffscreen       = $false
    BoundingRectangle = $rect
    ProcessId         = 4242
  }
  $el = [pscustomobject]@{ Current = $cp }
  $el | Add-Member -MemberType ScriptMethod -Name GetRuntimeId -Value { return @(4242, 1) }
  return $el
}

function New-MockWindow($elements) {
  $ae = [pscustomobject]@{ Items = @($elements) }
  $ae | Add-Member -MemberType ScriptMethod -Name FindAll -Value {
    param($scope, $cond)
    $out = New-Object System.Collections.ArrayList
    foreach ($e in $this.Items) {
      if (Test-MockCondition $e.Current $cond) { [void]$out.Add($e) }
    }
    return $out.ToArray()
  }
  $ae | Add-Member -MemberType ScriptMethod -Name FindFirst -Value {
    param($scope, $cond)
    foreach ($e in $this.Items) {
      if (Test-MockCondition $e.Current $cond) { return $e }
    }
    return $null
  }
  return $ae
}

function Invoke-Match($elements, $by) {
  $script:mockAe = New-MockWindow $elements
  $entry = @{ id = 'w1'; hwnd = 4200; revision = 1 }
  return (Find-ByDescriptor $entry $by)
}
# prepare_batch / commit_batch 会碰到下面这几层；全部 mock 掉，动作一律不落到桌面。
# （它们不在 $workerDeps 里，所以不会被真实源码覆盖。）
function PatternsOf($el) { return @('Invoke') }
function GetPattern($el, $name) { return $null }
function Do-Action($re, $action, $value, $step) { return 'uia' }
function Cursor-Pos { return @{ x = 100; y = 100 } }
function Foreground-Hwnd { return [IntPtr]::Zero }
function Test-Escape { return $false }
function Get-MatchInfo { return $script:W.lastMatch }
function Get-CandidateReason($cand) {
  if ($null -eq $cand) { return '' }
  return [string]$cand['reason']
}
function Get-ItemCount($v) {
  # 不能用 @($v)：PS 5.1 对 New-Object 造出来的 List[object] 会抛 "Argument types do not match"。
  if ($null -eq $v) { return 0 }
  if ($v -is [string]) { return 1 }
  if ($v -is [System.Collections.ICollection]) { return [int]$v.Count }
  if ($v -is [System.Collections.IEnumerable]) {
    $n = 0
    foreach ($x in $v) { $n += 1 }
    return $n
  }
  return 1
}




# ---------------------------------------------------------------- 快照/扫描/窗口 mock（P-01/P-02/P-09）
# 真正碰桌面的三处顶替（都不在 $workerDeps 里，所以不会被真实源码覆盖）：
#   Get-SnapshotWalker        生产源码走 ControlViewWalker；这里给 mock walker，让 walker 回退
#                             路径也能在内存里走完整棵树（一次性路径失败时的那条分支）。
#   Window-ObservationHeader  位置元数据探测读真实前台/焦点（跨进程），不属于本文件的被测面。
#   RootWindows               commit 窗口 diff 枚举桌面根窗口；由 $script:mockRootWindows 驱动两态。
function Get-SnapshotWalker { return $script:mockWalker }
function Window-ObservationHeader($entry) { return @{} }
# RootWindows mock：commit_batch 在 phase 2 前后各枚举一次（每次调用一对），用奇偶切换返回
# before/after 两个集合，让同一次 commit 内的 diff 可以构造出「新窗口」。
$script:mockRootCalls = 0
$script:mockRootBefore = @()
$script:mockRootAfter = @()
function RootWindows {
  $script:mockRootCalls += 1
  if (($script:mockRootCalls % 2) -eq 1) { return $script:mockRootBefore }
  return $script:mockRootAfter
}

$script:mockWalker = [pscustomobject]@{}
$script:mockWalker | Add-Member -MemberType ScriptMethod -Name GetFirstChild -Value {
  param($el, $req)
  if ($null -eq $el.Children -or $el.Children.Count -eq 0) { return $null }
  $c = $el.Children[0]
  $c.Parent = $el
  return $c
}
$script:mockWalker | Add-Member -MemberType ScriptMethod -Name GetNextSibling -Value {
  param($el, $req)
  $p = $el.Parent
  if ($null -eq $p) { return $null }
  $idx = -1
  for ($i = 0; $i -lt $p.Children.Count; $i++) { if ([object]::ReferenceEquals($p.Children[$i], $el)) { $idx = $i; break } }
  if ($idx -lt 0 -or ($idx + 1) -ge $p.Children.Count) { return $null }
  $n = $p.Children[$idx + 1]
  $n.Parent = $p
  return $n
}

# AutomationElementCollection 的最小替身：.Count + int 索引器 + GetEnumerator，让 worker 的
# CachedChildren 消费代码（Count、[i]、for 反向 push）和 mock walker 的 Children 遍历都按真实
# 形状工作。
if (-not ('MockElementCollection' -as [type])) {
  Add-Type -TypeDefinition 'public class MockElementCollection { private System.Collections.Generic.List<object> items = new System.Collections.Generic.List<object>(); public MockElementCollection(object[] src) { if (src != null) { foreach (object i in src) { items.Add(i); } } } public int Count { get { return items.Count; } } public object this[int i] { get { return items[i]; } } public System.Collections.IEnumerator GetEnumerator() { return items.GetEnumerator(); } }'
}
function New-MockElementCollection([object[]]$items = @()) {
  return (New-Object MockElementCollection (,$items))
}

# 带缓存形状的 mock 元素：Current/Cached 同构、CachedChildren 导航、GetCachedPropertyValue 供
# RuntimeIdKey 的缓存读（其余可用性一律 $false，避免牵动 Cached-PatternsOf 的列表内容）。
$script:snapRid = 100
function New-MockSnapElement([string]$name, [string]$ct, [object[]]$children = @()) {
  $script:snapRid += 1
  $ctObj = $null
  $field = [System.Windows.Automation.ControlType].GetField($ct)
  if ($null -ne $field) { $ctObj = $field.GetValue($null) }
  $rect = [pscustomobject]@{ X = 5.0; Y = 5.0; Width = 100.0; Height = 20.0 }
  $cp = [pscustomobject]@{ Name = $name; ControlType = $ctObj; ClassName = 'Mock'; AutomationId = ('aid-' + $script:snapRid); IsEnabled = $true; IsOffscreen = $false; BoundingRectangle = $rect }
  $kidsCol = New-MockElementCollection $children
  $el = [pscustomobject]@{ Current = $cp; Cached = $cp; Children = $kidsCol; Rid = $script:snapRid; Parent = $null }
  $el | Add-Member -MemberType ScriptMethod -Name GetRuntimeId -Value { return @(77, $this.Rid) }
  $el | Add-Member -MemberType ScriptMethod -Name GetCachedPropertyValue -Value {
    param($prop)
    if ([object]::ReferenceEquals($prop, [System.Windows.Automation.AutomationElement]::RuntimeIdProperty)) { return @(77, $this.Rid) }
    return $false
  }
  # CachedChildren 必须是「属性访问」形状（真实 AutomationElement.CachedChildren 是 .NET 属性，
  # worker 用无括号访问），不能用 ScriptMethod：PS 5.1 对 ScriptMethod 的无括号访问返回方法
  # 对象本身而不调用它（实测），那会让一次性路径把方法对象当子元素推进队列。集合对象自带
  # .Count 与索引器，与 AutomationElementCollection 的用法一致。
  $el | Add-Member -MemberType NoteProperty -Name CachedChildren -Value (New-MockElementCollection $children)
  return $el
}

# 快照/扫描 mock 窗口：GetUpdatedCache 返回整树缓存根（一次性路径，带调用计数）；FindAll 返回
# 全部元素（find_text 扫描）。没有 GetUpdatedCache 的窗口对象（New-MockWindow）走 walker 回退。
function New-MockSnapshotWindow($rootEl, [object[]]$findElements = @()) {
  $ae = [pscustomobject]@{ CachedRoot = $rootEl; AllElements = @($findElements); GetUpdatedCalls = 0 }
  # The wrapper must also be walkable: Build-Snapshot's default auto path uses the per-child
  # walker, and it starts from the object Window-Ae returns. Without these aliases the walker
  # would see a property-less wrapper and report childProviderError on the first step.
  $ae | Add-Member -MemberType NoteProperty -Name Current -Value $rootEl.Current
  $ae | Add-Member -MemberType NoteProperty -Name Cached -Value $rootEl.Cached
  $ae | Add-Member -MemberType NoteProperty -Name Children -Value $rootEl.Children
  $ae | Add-Member -MemberType NoteProperty -Name CachedChildren -Value $rootEl.CachedChildren
  $ae | Add-Member -MemberType ScriptMethod -Name GetUpdatedCache -Value {
    param($req)
    $this.GetUpdatedCalls = $this.GetUpdatedCalls + 1
    return $this.CachedRoot
  }
  $ae | Add-Member -MemberType ScriptMethod -Name FindAll -Value { param($scope, $cond) return $this.AllElements }
  return $ae
}

function New-MockRootWindow($hwnd, $procId, $title) {
  $cp = [pscustomobject]@{ NativeWindowHandle = $hwnd; ProcessId = $procId; Name = $title; ClassName = 'MockRoot' }
  return [pscustomobject]@{ Current = $cp }
}

function Reset-WorkerState {
  # 每个 P-01/P-02/P-09 用例节的公共底座：worker 真实的 $script:W 形状 + 空表 + 无 deadline。
  $script:W = Get-WorkerAssignmentValue '$script:W'
  $script:W.dl = [Int64]::MaxValue
  $script:W.lastMatch = $null
  $script:W.windows = @{}
  $script:W.winByHwnd = @{}
  $script:W.refs = @{}
  $script:W.refOrder = New-Object System.Collections.Generic.List[string]
  $script:W.refSeq = 0
  $script:W.totalRefs = 0
  $script:W.procNames = @{}
  $script:W.procNamesAt = @{}
  $script:W.elevatedPids = @{}
  $script:W.elevatedPidsAt = @{}
  $script:nativeLoaded = $true
  $script:stdErr = [Console]::Error
  $script:escCache = @{}
  $script:snapProps = Get-WorkerAssignmentValue '$script:snapProps'
  $script:snapPatterns = Get-WorkerAssignmentValue '$script:snapPatterns'
  $script:cachedPatProps = Get-WorkerAssignmentValue '$script:cachedPatProps'
  $script:snapReq = $null
  $script:subTreeReq = $null
  $script:findReq = $null
  $script:mockRootCalls = 0
  $script:mockRootBefore = @()
  $script:mockRootAfter = @()
}

# type_text 用例的 [Native] 桩：worker 源码按类名引用 [Native]，测试环境不编译原生助手，给一个
# 纯内存实现（键盘路径返回固定计数），这样 via 缺省=keyboard 的正测也不会真发 SendInput。
if (-not ('Native' -as [type])) {
  Add-Type -TypeDefinition 'public static class Native { public static System.Collections.Generic.HashSet<long> DeadHwnds = new System.Collections.Generic.HashSet<long>(); public static bool IsWindow(System.IntPtr h) { return !DeadHwnds.Contains(h.ToInt64()); } public static int SendUnicode(string s) { return s.Length * 2; } public static uint KeyDownVk(int vk) { return 1u; } public static uint KeyUpVk(int vk) { return 1u; } public static System.IntPtr GetForegroundWindow() { return System.IntPtr.Zero; } public static bool IsWindowVisible(System.IntPtr h) { return true; } public static bool IsHigherPrivilegeThanSelf(int pid) { return false; } public static System.Collections.Generic.List<long> OwnedPopups(System.IntPtr h, int pid, int ex) { return new System.Collections.Generic.List<long>(); } }'
}

# 真实 worker 函数（不含任何桌面调用）
Assert-SourceEncoding
try {
  Initialize-WorkerSource
} catch {
  Write-Host ('FAIL  0.1 ' + $_.Exception.Message)
  exit 2
}
Write-Pass ('0.1 worker 静态解析通过 (' + $script:fnAst.Count + ' 个函数)')

$workerDeps = @(
  'Normalize-NameText', 'Get-NameSimilarity', 'Test-ExplicitFalse', 'Join-UiaCondition', 'Get-MatchScore',
  'Get-LocatorFields', 'New-MatchCandidate', 'New-MatchCandidateList', 'Select-DescriptorHit', 'Find-ByDescriptor',
  'Dict', 'ArgOf', 'Err', 'TruncStr', 'TickNow', 'Test-Deadline', 'RectOf', 'ControlTypeName',
  'Cmd-DescriptorMatch', 'Window-Entry', 'StrArg', 'JsonOf', 'Esc', 'OneLine', 'ProcNameOf', 'Cmd-SystemTree', 'WindowInfo', 'Get-Screens', 'Screen-IndexOfRect',
  'Cmd-PrepareBatch', 'Cmd-CommitBatch', 'ListOf', 'IntArg', 'BoolArg', 'Split-Err', 'MsFrom',
  'DescriptorOf', 'Read-Value', 'SupportedActionOf', 'Resolve-Ref', 'New-Ref', 'RuntimeIdKey', 'Apply-ModeArg', 'Set-UiaValue', 'Uia3-TargetOf', 'Is-PidHigherPrivilege',
  # GetPattern 缓存层：Read-Value 第三参路由到这里，不加载就会在 commit 用例里 CommandNotFound。
  'Get-RefPattern',
  # 屏外元素先滚动到可见：Cmd-CommitBatch 每步动作前都会调用它，缺了就在 15.x 里整批失败。
  'Ensure-InView',
  # verify 求值管道：Eval-Once（scroll_percent_changed 用例）/ Target-Element（其目标解析）/
  # Read-ScrollPercent（滚动百分比动作前读数）。
  'Eval-Once', 'Target-Element', 'Read-ScrollPercent',
  # 快照/扫描/输入通道（P-01/P-02/P-05）：一次性子树路径 + walker 回退、缓存可用性、find_text
  # 缓存扫描、type_text via 分支，全部走真实源码（walker/前台/根窗口由下面 mock 区顶替）。
  'Build-Snapshot', 'Build-SnapshotNode', 'Snapshot-CacheRequest', 'Subtree-CacheRequest',  'New-SnapshotCacheRequest', 'Find-CacheRequest', 'Cached-PatternsOf', 'Cached-ValueOf',
  'Cmd-FindText', 'Cmd-TypeText', 'Ensure-Pointer', 'Log', 'Evict-ForReservation', 'Test-WindowAlive', 'Compact-RefOrder', 'Prune-DeadWindows', 'Remove-Window',
  # 0.7.0: empty-tree diagnosis, monitor inventory and the bounded system tree. They are loaded so
  # a future case can call them without CommandNotFound; the same goes for the password guard and
  # the window-info/screen helpers the new command composes.
  'Get-EmptyTreeHint', 'Get-Screens', 'Screen-IndexOfRect', 'Is-PasswordRef',
  'Cmd-Act',
  # Snapshot nodes read state now: without these two the per-node catch turns every node into
  # nodeProviderError and the whole tree comes back empty.
  'State-Of', 'State-Missing'
)
try {
  Invoke-Expression (Get-WorkerFunctionSource $workerDeps)
} catch {
  Write-Host ('FAIL  0.2 抽取 worker 函数失败: ' + $_.Exception.Message)
  exit 2
}
Write-Pass ('0.2 从 AST 抽取并加载 ' + $workerDeps.Count + ' 个真实函数（未执行 worker）')

# ================================================================ 用例
Section '1. strict 精确匹配（向后兼容基线）'
$e1 = New-MockElement '会话 A 刚刚' 'Button' 'ChatRow' 'row-1' 10 10 200 24
$by1 = @{ name = '会话 A 刚刚'; controlType = 'Button'; automationId = 'row-1' }
$el = Invoke-Match @($e1) $by1
$lm = Get-MatchInfo
Assert-True '1.1 命中元素（返回元素对象，不是包装体）' ($null -ne $el) 'expected an AutomationElement'
$gotName = ''
if ($null -ne $el) { $gotName = [string]$el.Current.Name }
Assert-Equal '1.2 返回的就是该元素本身（.Current.Name 可读）' $gotName '会话 A 刚刚'
Assert-Equal '1.3 matchedBy=strict' $lm.matchedBy 'strict'
Assert-Equal '1.4 ladder=strict' $lm.ladder 'strict'
Assert-Bool '1.5 degraded=false（未降级）' $lm.degraded $false
Assert-Score '1.6 score=1.0' $lm.score 1.0
Assert-Equal '1.7 scanned=first（strict 无消歧时走 FindFirst 快路径）' $lm.scanned 'first'
# F: 快路径诚实化——FindFirst 只见第一个命中，真实命中数未知。旧行为伪造 candidateCount=1，
# descriptor_match 读到的就是谎言。现在钉住：count 留 0（表示"未知"）且 candidateCountKnown=false，
# 由只读诊断 descriptor_match 用同条件全量枚举补上真实数（见 1.10x 用例）。
Assert-Int '1.8 快路径不伪造 candidateCount（未知=0）' $lm.candidateCount 0
Assert-Bool '1.9 nameExact 记录为 true' $lm.nameExact $true
Assert-Bool '1.10 candidateCountKnown=false（FindFirst 无法知道总数）' $lm.candidateCountKnown $false
Assert-True '1.11 fastCond 保留（供 descriptor_match 重枚举）' ($null -ne $lm.fastCond) 'fastCond is null'

Section '2. 动态时间戳：strict 失败 → normalizedName 命中并报告降级'
$e2 = New-MockElement '会话 A 3分钟' 'Button' 'ChatRow' '' 10 10 200 24
$by2 = @{ name = '会话 A 刚刚'; controlType = 'Button' }
$el = Invoke-Match @($e2) $by2
$lm = Get-MatchInfo
Assert-True '2.1 归一化后命中' ($null -ne $el) 'expected the row whose name churned'
Assert-Equal '2.2 matchedBy=normalizedName' $lm.matchedBy 'normalizedName'
Assert-Equal '2.3 ladder=normalizedName' $lm.ladder 'normalizedName'
Assert-Bool '2.4 degraded=true（必须报告降级）' $lm.degraded $true
Assert-Score '2.5 score=0.7' $lm.score 0.7
$tried = ($lm.tried -join ',')
Assert-Equal '2.6 先 strict 再 normalizedName' $tried 'strict,normalizedName'
Assert-Int '2.7 candidateCount=1' $lm.candidateCount 1

Section '3. id-anchored：automationId 在、名称已变，仍命中'
$e3 = New-MockElement '会话 B 5分钟' 'Button' 'ChatRow' 'row-42' 10 40 200 24
$by3 = @{ name = '会话 B 刚刚'; controlType = 'Button'; automationId = 'row-42' }
$el = Invoke-Match @($e3) $by3
$lm = Get-MatchInfo
Assert-True '3.1 命中' ($null -ne $el) 'expected the id-anchored row'
Assert-Equal '3.2 matchedBy=id（名称不参与）' $lm.matchedBy 'id'
Assert-Equal '3.3 ladder=id' $lm.ladder 'id'
Assert-Bool '3.4 degraded=true' $lm.degraded $true
Assert-Score '3.5 score=0.8' $lm.score 0.8
$tried = ($lm.tried -join ',')
Assert-Equal '3.6 tried=strict,id（在 id 级停下）' $tried 'strict,id'
Assert-Int '3.7 candidateCount=1' $lm.candidateCount 1

Section '4. nameExact:false → prefix 字面包含；* ? [ ] 不得当通配符'
$e4 = New-MockElement '导出 [CSV] 报告' 'Button' 'Toolbar' 'btn-export' 10 70 120 24
$by4 = @{ name = '[CSV]'; nameExact = $false; controlType = 'Button' }
$el = Invoke-Match @($e4) $by4
$lm = Get-MatchInfo
Assert-True '4.1 方括号名称按字面命中' ($null -ne $el) 'expected literal substring match'
Assert-Equal '4.2 matchedBy=prefix' $lm.matchedBy 'prefix'
Assert-Equal '4.3 ladder=prefix' $lm.ladder 'prefix'
Assert-Bool '4.4 degraded=true' $lm.degraded $true
Assert-Score '4.5 score=0.55' $lm.score 0.55
Assert-Bool '4.6 nameExact 记录为 false' $lm.nameExact $false
$e4b = New-MockElement 'axb' 'Button' 'Toolbar' '' 10 100 120 24
$by4b = @{ name = 'a*b'; nameExact = $false; controlType = 'Button' }
$el = Invoke-Match @($e4b) $by4b
$lm = Get-MatchInfo
Assert-True '4.7 * 不是通配符（a*b 不匹配 axb）' ($null -eq $el) 'matched something, substring must be literal'
Assert-Equal '4.8 未命中原因=no_match' $lm.reason 'no_match'
Assert-True '4.9 仍给出最接近的候选' ($lm.candidates.Count -ge 1) ('candidates=' + $lm.candidates.Count)
$cand0 = $lm.candidates[0]
$candReason = Get-CandidateReason $cand0
Assert-True '4.10 候选标注 name-differs' ($candReason.IndexOf('name-differs') -ge 0) ('reason=' + $candReason)
$e4c = New-MockElement 'C' 'Button' 'Toolbar' '' 10 120 40 24
$by4c = @{ name = '[CSV]'; nameExact = $false; controlType = 'Button' }
$el = Invoke-Match @($e4c) $by4c
Assert-True '4.11 方括号不是字符集（[CSV] 不匹配 C）' ($null -eq $el) 'brackets were treated as a character class'
$e4d = New-MockElement '导出 [CSV] 报告' 'Button' 'Toolbar' 'btn-export' 10 70 120 24
$by4d = @{ name = '[CSV]'; nameExact = 'false'; controlType = 'Button' }
$el = Invoke-Match @($e4d) $by4d
$lm = Get-MatchInfo
Assert-Equal '4.12 字符串 "false" 同样表示显式不精确' $lm.matchedBy 'prefix'

Section '5. 歧义：同 id 同类型、无 nth/nearPoint → 失败并带候选'
$e5a = New-MockElement '行 甲' 'Button' 'Row' 'row-x' 10 10 100 20
$e5b = New-MockElement '行 乙' 'Button' 'Row' 'row-x' 10 40 100 20
$by5 = @{ name = '行 丙'; controlType = 'Button'; automationId = 'row-x' }
$el = Invoke-Match @($e5a, $e5b) $by5
$lm = Get-MatchInfo
Assert-True '5.1 未命中（不静默取第一个）' ($null -eq $el) 'ambiguous descriptor resolved to an element'
Assert-Equal '5.2 reason=ambiguous' $lm.reason 'ambiguous'
Assert-Equal '5.3 ambiguityAt=id' $lm.ambiguityAt 'id'
Assert-True '5.4 candidates >= 2' ($lm.candidates.Count -ge 2) ('candidates=' + $lm.candidates.Count)
$c0 = $lm.candidates[0]
$c1 = $lm.candidates[1]
Assert-Equal '5.5 候选1 name' ([string]($c0['name'])) '行 甲'
Assert-Equal '5.6 候选1 automationId' ([string]($c0['automationId'])) 'row-x'
Assert-Equal '5.7 候选1 controlType' ([string]($c0['controlType'])) 'Button'
Assert-Int '5.8 候选1 可用 nth=1 复现' ([int]($c0['nth'])) 1
Assert-Int '5.9 候选2 可用 nth=2 复现' ([int]($c1['nth'])) 2
$r0 = Get-CandidateReason $c0
Assert-True '5.10 候选标注 ambiguous' ($r0.IndexOf('ambiguous') -ge 0) ('reason=' + $r0)
Assert-Int '5.11 candidateCount=2' $lm.candidateCount 2

Section '6. nth / nearPoint 在 id 分支下仍然生效（防退化）'
$by6a = @{ name = '行 丙'; controlType = 'Button'; automationId = 'row-x'; nth = 2 }
$el = Invoke-Match @($e5a, $e5b) $by6a
$lm = Get-MatchInfo
$n6 = ''
if ($null -ne $el) { $n6 = [string]$el.Current.Name }
Assert-Equal '6.1 nth=2 取到第二个' $n6 '行 乙'
Assert-Equal '6.2 matchedBy=nth' $lm.matchedBy 'nth'
Assert-Equal '6.3 ladder=id（仍由 id 级定集）' $lm.ladder 'id'
Assert-Score '6.4 score=0.75（0.8-0.05）' $lm.score 0.75
$by6b = @{ name = '行 丙'; controlType = 'Button'; automationId = 'row-x'; nearPoint = @{ x = 60; y = 20 } }
$el = Invoke-Match @($e5a, $e5b) $by6b
$lm = Get-MatchInfo
$n6b = ''
if ($null -ne $el) { $n6b = [string]$el.Current.Name }
Assert-Equal '6.5 nearPoint 取到最近的' $n6b '行 甲'
Assert-Equal '6.6 matchedBy=nearPoint' $lm.matchedBy 'nearPoint'
Assert-Equal '6.7 ladder=id' $lm.ladder 'id'
Assert-Score '6.8 score=0.77（0.8-0.03）' $lm.score 0.77

Section '7. 归一化函数自身的边界（逐条规则）'
$just = -join @([char]0x521A, [char]0x521A)
$min2 = -join @([char]0x5206, [char]0x949F)
$hour = -join @([char]0x5C0F, [char]0x65F6)
$dayw = -join @([char]0x5929)
$lp = [char]0xFF08
$rp = [char]0xFF09
$itemw = -join @([char]0x9879)

$s = '  会话   A   ' + $just + '  '
Assert-Equal ('7.1 空白折叠+去首尾: ' + $s) (Normalize-NameText $s) '会话 A'
$s = '会话 A ' + $just
Assert-Equal '7.2 去尾随相对时间（刚刚）' (Normalize-NameText $s) '会话 A'
$s = '会话 A 3' + $min2
Assert-Equal '7.3 去尾随 N分钟' (Normalize-NameText $s) '会话 A'
$s = '会话 A 2' + $hour
Assert-Equal '7.4 去尾随 N小时' (Normalize-NameText $s) '会话 A'
$s = '会话 A 1' + $dayw
Assert-Equal '7.5 去尾随 N天' (Normalize-NameText $s) '会话 A'
$s = '会话 A 14:03'
Assert-Equal '7.6 去尾随时间戳 H:MM' (Normalize-NameText $s) '会话 A'
$s = '会话 A 14:03:59'
Assert-Equal '7.7 去尾随时间戳 H:MM:SS' (Normalize-NameText $s) '会话 A'
$s = '收件箱 (3)'
Assert-Equal '7.8 去尾随纯计数括号 (3)' (Normalize-NameText $s) '收件箱'
$s = '收件箱 ' + $lp + '12' + $rp
Assert-Equal '7.9 去尾随纯计数括号（全角）' (Normalize-NameText $s) '收件箱'
$s = '设置 (2 ' + $itemw + ')'
Assert-Equal '7.10 非纯计数括号不动：设置 (2 项)' (Normalize-NameText $s) $s
$s = '普通标题'
Assert-Equal '7.11 普通标题不动' (Normalize-NameText $s) $s
$s = '设置'
Assert-Equal '7.12 短标题不动' (Normalize-NameText $s) $s
$s = '倒计时3' + $min2
Assert-Equal '7.13 粘连的时间尾段不猜（无分隔符）' (Normalize-NameText $s) $s
$s = $just + ' 会话 A'
Assert-Equal '7.14 只处理尾段，头部不动' (Normalize-NameText $s) $s
$s = '会话 A ' + $just + ' (2)'
Assert-Equal '7.15 时间+计数组合一次归一' (Normalize-NameText $s) '会话 A'
$s = $null
Assert-Equal '7.16 null 归一为空串' (Normalize-NameText $s) ''
$s = ''
Assert-Equal '7.17 空串保持空串' (Normalize-NameText $s) ''

$idem = @(
  ('会话 A ' + $just), ('会话 A 3' + $min2), ('收件箱 (3)'), ('设置 (2 ' + $itemw + ')'),
  ('倒计时3' + $min2), ('普通标题'), ('  A   B  '), ('会话 A ' + $just + ' (2)')
)
$idemOk = $true
$idemBad = ''
foreach ($v in $idem) {
  $once = Normalize-NameText $v
  $twice = Normalize-NameText $once
  if (-not [string]::Equals($once, $twice, [StringComparison]::Ordinal)) { $idemOk = $false; $idemBad = $v }
}
Assert-True '7.18 幂等性：归一化两次等于一次' $idemOk ('not idempotent for: ' + $idemBad)

Section '8. id 级歧义被更精确的 normalizedName 级化解（并如实报告）'
$e8a = New-MockElement ('群聊 3' + $min2) 'Button' 'Row' 'row-z' 10 10 100 20
$e8b = New-MockElement ('私聊 5' + $min2) 'Button' 'Row' 'row-z' 10 40 100 20
$by8 = @{ name = ('群聊 ' + $just); controlType = 'Button'; automationId = 'row-z' }
$el = Invoke-Match @($e8a, $e8b) $by8
$lm = Get-MatchInfo
$n8 = ''
if ($null -ne $el) { $n8 = [string]$el.Current.Name }
Assert-Equal ('8.1 归一化名称唯一定位到 群聊 3' + $min2) $n8 ('群聊 3' + $min2)
Assert-Equal '8.2 matchedBy=normalizedName' $lm.matchedBy 'normalizedName'
Assert-Equal '8.3 ambiguityAt=id（id 级歧义被记录，未静默吞掉）' $lm.ambiguityAt 'id'
Assert-Bool '8.4 degraded=true' $lm.degraded $true

Section '9. 老配方基线：同名多命中、无消歧 → 仍取树序第一个'
$e9a = New-MockElement '复制' 'Button' 'Toolbar' 'btn-copy' 10 10 60 20
$e9b = New-MockElement '复制' 'Button' 'Menu' 'btn-copy2' 10 40 60 20
$by9 = @{ name = '复制'; controlType = 'Button' }
$el = Invoke-Match @($e9a, $e9b) $by9
$lm = Get-MatchInfo
$n9 = ''
$y9 = -1.0
if ($null -ne $el) { $n9 = [string]$el.Current.Name; $y9 = [double]$el.Current.BoundingRectangle.Y }
Assert-Equal '9.1 取到同名元素' $n9 '复制'
Assert-Score '9.2 首元素 Y=10（树序第一个）' $y9 10
Assert-Equal '9.3 matchedBy=strict' $lm.matchedBy 'strict'
Assert-Score '9.4 score=1.0（已有配方仍是最强匹配）' $lm.score 1.0
Assert-Equal '9.5 scanned=first（未枚举，与旧 FindFirst 一致）' $lm.scanned 'first'

Section '10. nth 越界 = 终止失败，不静默降级到别的元素'
$e10 = New-MockElement ('上行 3' + $min2) 'Button' 'Row' 'row-x' 10 10 100 20
$by10 = @{ name = ('上行 ' + $just); controlType = 'Button'; automationId = 'row-x'; nth = 3 }
$el = Invoke-Match @($e10) $by10
$lm = Get-MatchInfo
Assert-True '10.1 未命中（不拿第一个顶替）' ($null -eq $el) 'nth out of range silently resolved'
Assert-Equal '10.2 reason=nth_out_of_range' $lm.reason 'nth_out_of_range'
Assert-True '10.3 仍给出候选' ($lm.candidates.Count -ge 1) ('candidates=' + $lm.candidates.Count)
$c10 = $lm.candidates[0]
Assert-Int '10.4 候选标出 nth=1' ([int]($c10['nth'])) 1
$r10 = Get-CandidateReason $c10
Assert-True '10.5 候选原因含 nth_out_of_range' ($r10.IndexOf('nth_out_of_range') -ge 0) ('reason=' + $r10)

Section '11. 命令注册与状态槽（静态契约，不执行 worker）'
$handlers = Get-WorkerAssignmentValue '$handlers'
$budgets = Get-WorkerAssignmentValue '$defaultBudget'
$wInit = Get-WorkerAssignmentValue '$script:W'
$hasHandler = ($null -ne $handlers -and $handlers.ContainsKey('descriptor_match'))
Assert-True '11.1 $handlers 注册了 descriptor_match' $hasHandler 'no descriptor_match handler'
$hval = ''
if ($hasHandler) { $hval = [string]$handlers['descriptor_match'] }
Assert-Equal '11.2 descriptor_match → Cmd-DescriptorMatch' $hval 'Cmd-DescriptorMatch'
Assert-True '11.3 Cmd-DescriptorMatch 函数存在' ($script:fnAst.ContainsKey('Cmd-DescriptorMatch')) 'function missing'
$hasBudget = ($null -ne $budgets -and $budgets.ContainsKey('descriptor_match'))
Assert-True '11.4 $defaultBudget 配了 descriptor_match' $hasBudget 'no budget'
$bval = -1
if ($hasBudget) { $bval = [int]$budgets['descriptor_match'] }
Assert-True '11.5 budget 在 (0,12000] 区间' ($bval -gt 0 -and $bval -le 12000) ('budget=' + $bval)
Assert-True '11.6 $script:W 有 lastMatch 槽' ($null -ne $wInit -and $wInit.ContainsKey('lastMatch')) 'lastMatch missing'
$missing = New-Object System.Collections.Generic.List[string]
foreach ($k in @($handlers.Keys)) {
  $fn = [string]$handlers[$k]
  if (-not $script:fnAst.ContainsKey($fn)) { $missing.Add($k + '->' + $fn) | Out-Null }
}
Assert-True '11.7 所有 handler 都指向真实存在的函数' ($missing.Count -eq 0) ('broken: ' + ($missing -join ', '))
$missingTier = New-Object System.Collections.Generic.List[string]
foreach ($f in $workerDeps) { if (-not $script:fnAst.ContainsKey($f)) { $missingTier.Add($f) | Out-Null } }
Assert-True '11.8 阶梯相关函数齐全' ($missingTier.Count -eq 0) ('missing: ' + ($missingTier -join ', '))

Section '12. 只给结构条件的描述符（无 name）保持旧行为'
$e12 = New-MockElement '会话 C 刚刚' 'Button' 'ChatRow' 'row-77' 10 10 200 24
$by12 = @{ controlType = 'Button'; automationId = 'row-77' }
$el = Invoke-Match @($e12) $by12
$lm = Get-MatchInfo
$n12 = ''
if ($null -ne $el) { $n12 = [string]$el.Current.Name }
Assert-Equal '12.1 结构条件命中' $n12 '会话 C 刚刚'
Assert-Equal '12.2 matchedBy=strict' $lm.matchedBy 'strict'
Assert-Bool '12.3 degraded=false' $lm.degraded $false
Assert-Score '12.4 score=1.0' $lm.score 1.0
$tried = ($lm.tried -join ',')
Assert-Equal '12.5 无 name 时不跑多余层级' $tried 'strict'

Section '13. descriptor_match：旁路信息透出 + JSON 契约 + 只读'
$script:escCache = @{}
$script:W.refs = @{}
$script:W.windows = @{}
$entry13 = @{ id = 'w1'; hwnd = 4200; revision = 1; class = 'ChatWnd'; pid = 4242; snapshots = @() }
$script:W.windows['w1'] = $entry13
$e13 = New-MockElement '会话 D 刚刚' 'Button' 'ChatRow' 'row-9' 10 10 200 24
$script:mockAe = New-MockWindow @($e13)
$args13 = @{ windowId = 'w1'; by = @{ name = '会话 D 刚刚'; controlType = 'Button' } }
$res13 = Cmd-DescriptorMatch $args13
Assert-Bool '13.1 found=true' $res13['found'] $true
Assert-Equal '13.2 matchedBy=strict' ([string]($res13['matchedBy'])) 'strict'
Assert-Score '13.3 score=1.0' ([double]($res13['score'])) 1.0
Assert-Bool '13.4 degraded=false' $res13['degraded'] $false
$elem13 = $res13['element']
Assert-Equal '13.5 element.name' ([string]($elem13['name'])) '会话 D 刚刚'
Assert-Equal '13.6 element.controlType' ([string]($elem13['controlType'])) 'Button'
Assert-Equal '13.7 element.automationId' ([string]($elem13['automationId'])) 'row-9'
Assert-True '13.8 成功时 candidates 为空' ((Get-ItemCount $res13['candidates']) -eq 0) 'candidates not empty'
$json13 = JsonOf $res13
Write-Host ('      JSON: ' + $json13)
$okJson13 = $true
$obj13 = $null
try { $obj13 = ConvertFrom-Json $json13 } catch { $okJson13 = $false }
Assert-True '13.9 JsonOf 产出可解析 JSON' $okJson13 $json13
if ($okJson13) {
  Assert-Bool '13.10 JSON found=true' $obj13.found $true
  Assert-Equal '13.11 JSON matchedBy' ([string]$obj13.matchedBy) 'strict'
  Assert-Equal '13.12 JSON element.name' ([string]$obj13.element.name) '会话 D 刚刚'
}
Assert-Int '13.13 只读：未铸造 ref' ($script:W.refs.Count) 0
Assert-Int '13.14 只读：未改窗口 revision' ([int]$entry13.revision) 1
$e13b = New-MockElement '行 甲' 'Button' 'Row' 'row-x' 10 10 100 20
$e13c = New-MockElement '行 乙' 'Button' 'Row' 'row-x' 10 40 100 20
$script:mockAe = New-MockWindow @($e13b, $e13c)
$args13b = @{ windowId = 'w1'; by = @{ name = '行 丙'; controlType = 'Button'; automationId = 'row-x' } }
$res13b = Cmd-DescriptorMatch $args13b
Assert-Bool '13.15 失败时 found=false' $res13b['found'] $false
Assert-Equal '13.16 失败原因=ambiguous' ([string]($res13b['reason'])) 'ambiguous'
Assert-True '13.17 失败仍带候选' ((Get-ItemCount $res13b['candidates']) -ge 2) ('candidates=' + (Get-ItemCount $res13b['candidates']))
$json13b = JsonOf $res13b
$obj13b = ConvertFrom-Json $json13b
Assert-True '13.18 失败 JSON 省略 matchedBy/ladder' ($null -eq $obj13b.matchedBy -and $null -eq $obj13b.ladder) $json13b

Section '14. strict 级的老消歧（nth/nearPoint）重构后仍按原语义工作'
$e14a = New-MockElement '复制' 'Button' 'Toolbar' 'btn-copy' 10 10 60 20
$e14b = New-MockElement '复制' 'Button' 'Toolbar' 'btn-copy2' 10 40 60 20
$by14a = @{ name = '复制'; controlType = 'Button'; nth = 2 }
$el = Invoke-Match @($e14a, $e14b) $by14a
$lm = Get-MatchInfo
$y14 = -1.0
if ($null -ne $el) { $y14 = [double]$el.Current.BoundingRectangle.Y }
Assert-Score '14.1 strict+nth=2 取第二个（Y=40）' $y14 40
Assert-Equal '14.2 matchedBy=nth' $lm.matchedBy 'nth'
Assert-Equal '14.3 ladder=strict（集合仍由精确条件定）' $lm.ladder 'strict'
Assert-Score '14.4 score=0.95（1.0-0.05）' $lm.score 0.95
Assert-Int '14.5 candidateCount=2' $lm.candidateCount 2
$by14b = @{ name = '复制'; controlType = 'Button'; nearPoint = @{ x = 40; y = 15 } }
$el = Invoke-Match @($e14a, $e14b) $by14b
$lm = Get-MatchInfo
$y14b = -1.0
if ($null -ne $el) { $y14b = [double]$el.Current.BoundingRectangle.Y }
Assert-Score '14.6 strict+nearPoint 取最近的（Y=10）' $y14b 10
Assert-Equal '14.7 matchedBy=nearPoint' $lm.matchedBy 'nearPoint'
Assert-Equal '14.8 ladder=strict' $lm.ladder 'strict'
Assert-Score '14.9 score=0.97（1.0-0.03）' $lm.score 0.97

Section '15. prepare/commit 逐步结果携带定位置信度（ref 分支不带）'
# 以 worker 真实的 $script:W 初始化做底（actionNames/stats/refs 形状都对），再补窗口与引用表。
$script:W = Get-WorkerAssignmentValue '$script:W'
$script:W.dl = [Int64]::MaxValue
$script:W.lastMatch = $null
$script:W.windows = @{}
$script:W.winByHwnd = @{}
$script:W.refs = @{}
$script:W.refOrder = New-Object System.Collections.Generic.List[string]
$script:W.refSeq = 0
$script:W.totalRefs = 0
$script:escCache = @{}
$entry15 = @{ id = 'w1'; hwnd = 4200; pid = 4242; class = 'ChatWnd'; revision = 3; snapshots = (New-Object System.Collections.Generic.List[object]) }
$script:W.windows['w1'] = $entry15
$e15ok = New-MockElement '确定' 'Button' 'Dialog' 'btn-ok' 10 10 60 20
$e15row = New-MockElement '会话 E 3分钟' 'Button' 'ChatRow' '' 10 40 200 24
$script:mockAe = New-MockWindow @($e15ok, $e15row)
$script:W.refs['e9'] = @{
  ref          = 'e9'
  windowId     = 'w1'
  revision     = 3
  ae           = $e15ok
  runtimeId    = '4242,1'
  controlType  = 'Button'
  name         = '确定'
  className    = 'Dialog'
  automationId = 'btn-ok'
  patterns     = @('Invoke')
  enabled      = $true
  isOffscreen  = $false
  rect         = @{ x = 10; y = 10; w = 60; h = 20 }
  depth        = 2
  rebound      = $false
}
$script:W.refOrder.Add('e9') | Out-Null
$step15a = @{ by = @{ name = '确定'; controlType = 'Button'; automationId = 'btn-ok' }; action = 'invoke' }
$step15b = @{ by = @{ name = '会话 E 刚刚'; controlType = 'Button' }; action = 'invoke' }
$step15c = @{ ref = 'e9'; action = 'invoke' }
$prep15 = Cmd-PrepareBatch @{ windowId = 'w1'; steps = @($step15a, $step15b, $step15c) }
Assert-Bool '15.1 prepare 全部解析成功' $prep15['allResolved'] $true
$d15 = $prep15['descriptors']
Assert-Int '15.2 prepare 返回 3 条描述符' (Get-ItemCount $d15) 3
$d0 = $d15[0]
$d1 = $d15[1]
$d2 = $d15[2]
Assert-Equal '15.3 strict 步 matchedBy=strict' ([string]($d0['matchedBy'])) 'strict'
Assert-Equal '15.4 strict 步 ladder=strict' ([string]($d0['ladder'])) 'strict'
Assert-Score '15.5 strict 步 score=1.0' ([double]($d0['score'])) 1.0
Assert-Bool '15.6 strict 步 degraded=false' $d0['degraded'] $false
Assert-Equal '15.7 归一化步 matchedBy=normalizedName' ([string]($d1['matchedBy'])) 'normalizedName'
Assert-Equal '15.8 归一化步 ladder=normalizedName' ([string]($d1['ladder'])) 'normalizedName'
Assert-Score '15.9 归一化步 score=0.7' ([double]($d1['score'])) 0.7
Assert-Bool '15.10 归一化步 degraded=true' $d1['degraded'] $true
Assert-True '15.11 ref 步没有 matchedBy 字段' (-not $d2.Contains('matchedBy')) 'ref step carries matchedBy'
Assert-True '15.12 ref 步没有 ladder/score/degraded 字段' (-not ($d2.Contains('ladder') -or $d2.Contains('score') -or $d2.Contains('degraded'))) 'ref step carries locator fields'
$o15 = ConvertFrom-Json (JsonOf $prep15)
$j0 = $o15.descriptors[0]
$j1 = $o15.descriptors[1]
$j2 = $o15.descriptors[2]
Assert-Bool '15.13 JSON strict 步 degraded=false' $j0.degraded $false
Assert-Equal '15.14 JSON 归一化步 matchedBy' ([string]$j1.matchedBy) 'normalizedName'
Assert-True '15.15 JSON ref 步无 matchedBy' ($null -eq $j2.matchedBy) 'ref step has matchedBy in JSON'
Write-Host ('      prepare[1] normalizedName: ' + (JsonOf $d1))
Write-Host ('      prepare[2] ref (无置信度): ' + (JsonOf $d2))
$comm15 = Cmd-CommitBatch @{ windowId = 'w1'; revision = 3; steps = @($step15a, $step15b, $step15c) }
$r15 = $comm15['results']
Assert-Int '15.16 commit 执行了 3 步' ([int]$comm15['performedCount']) 3
Assert-Bool '15.17 commit batchOk=true' $comm15['batchOk'] $true
$r0 = $r15[0]
$r1 = $r15[1]
$r2 = $r15[2]
Assert-Equal '15.18 commit strict 步 matchedBy=strict' ([string]($r0['matchedBy'])) 'strict'
Assert-Bool '15.19 commit strict 步 degraded=false' $r0['degraded'] $false
Assert-Equal '15.20 commit 归一化步 matchedBy=normalizedName' ([string]($r1['matchedBy'])) 'normalizedName'
Assert-Bool '15.21 commit 归一化步 degraded=true' $r1['degraded'] $true
Assert-Score '15.22 commit 归一化步 score=0.7' ([double]($r1['score'])) 0.7
Assert-True '15.23 commit ref 步没有 matchedBy 字段' (-not $r2.Contains('matchedBy')) 'ref step carries matchedBy'
$st15 = (@($r15 | ForEach-Object { [string]$_['status'] }) -join ',')
Assert-Equal '15.24 commit 三步都 passed' $st15 'passed,passed,passed'
$o15c = ConvertFrom-Json (JsonOf $comm15)
$jc2 = $o15c.results[2]
Assert-True '15.25 JSON commit ref 步无 matchedBy' ($null -eq $jc2.matchedBy) 'ref step has matchedBy in commit JSON'
Write-Host ('      commit[1] normalizedName : ' + (JsonOf $r1))
Write-Host ('      commit[2] ref (无置信度)  : ' + (JsonOf $r2))

Section '16. Eval-Once scroll_percent_changed：滚动百分比的确定性判据（命中/未命中两例）'
# mock 元素带 ScrollPattern，Current.VerticalScrollPercent 走 ScriptProperty 读
# $script:mockScrollPct——同一个"元素"在动作前后能给出不同读数，才能测"滚了但列表没动"。
# GetPattern mock 只认带 ScrollPattern 属性的元素，其余保持返回 $null（不影响已跑完的用例）。
$script:mockScrollPct = 20.0
$scrollCur16 = New-Object PSObject
$scrollCur16 | Add-Member -MemberType ScriptProperty -Name VerticalScrollPercent -Value { return [double]$script:mockScrollPct }
$scrollPat16 = New-Object PSObject
$scrollPat16 | Add-Member -MemberType NoteProperty -Name Current -Value $scrollCur16
function GetPattern($el, $name) {
  if ($name -eq 'Scroll' -and $null -ne $el.PSObject.Properties['ScrollPattern']) { return $el.ScrollPattern }
  return $null
}
$el16 = New-MockElement '列表' 'List' 'ListBox' 'list-1' 10 10 300 400
$el16 | Add-Member -MemberType NoteProperty -Name ScrollPattern -Value $scrollPat16
# 复用第 15 节搭好的 $script:W（窗口 w1 revision=3）：Resolve-Ref 要求 ref.revision 与窗口一致。
$script:W.refs['s1'] = @{
  ref          = 's1'
  windowId     = 'w1'
  revision     = 3
  ae           = $el16
  runtimeId    = '4242,16'
  controlType  = 'List'
  name         = '列表'
  className    = 'ListBox'
  automationId = 'list-1'
  patterns     = @('Scroll')
  enabled      = $true
  isOffscreen  = $false
  rect         = @{ x = 10; y = 10; w = 300; h = 400 }
  depth        = 1
  rebound      = $false
  patCache     = @{}
}
$entry16 = $script:W.windows['w1']
$cond16 = @{ type = 'scroll_percent_changed'; ref = 's1'; expect = 5 }
# 命中：动作前 20%，动作后 40%——差值 20 ≥ expect 5。
$before16 = Read-ScrollPercent $script:W.refs['s1']
Assert-Equal '16.1 动作前滚动百分比读数=20' $before16 20
$script:mockScrollPct = 40.0
$r16a = Eval-Once 'scroll_percent_changed' $entry16 $cond16 $null $null $before16
Assert-Bool '16.2 命中（差值 20 ≥ expect 5）' ([bool]$r16a['matched']) $true
Assert-Equal '16.3 observed=percent=40' ([string]$r16a['observed']) 'percent=40'
Assert-Equal '16.4 before=percent=20' ([string]$r16a['before']) 'percent=20'
# 未命中：动作前 40%，"滚了"但读数没动——差值 0 < expect 5，这就是要拦的无效滚动。
$script:mockScrollPct = 40.0
$before16b = Read-ScrollPercent $script:W.refs['s1']
Assert-Equal '16.5 动作前滚动百分比读数=40' $before16b 40
$r16b = Eval-Once 'scroll_percent_changed' $entry16 $cond16 $null $null $before16b
Assert-Bool '16.6 未命中（差值 0 < expect 5）' ([bool]$r16b['matched']) $false
Assert-Equal '16.7 observed=percent=40' ([string]$r16b['observed']) 'percent=40'




Section '17. snapshot 快照：一次性子树（GetUpdatedCache）与 walker 回退，契约不变（P-01）'
Reset-WorkerState
$g17 = New-MockSnapElement '孙' 'Button' @()
$c17a = New-MockSnapElement '子甲' 'Button' @($g17)
$c17b = New-MockSnapElement '子乙' 'Edit' @()
$root17 = New-MockSnapElement '根窗' 'Window' @($c17a, $c17b)
$entry17 = @{ id = 'w1'; hwnd = 4200; pid = 4242; class = 'ChatWnd'; revision = 1; snapshots = (New-Object System.Collections.Generic.List[object]) }
$script:W.windows['w1'] = $entry17
$script:mockAe = New-MockSnapshotWindow $root17
$snap17 = Build-Snapshot $entry17 @{ windowId = 'w1'; materialize = 'bulk' }
Assert-Int '17.1 一次性路径节点数=整树 4 节点' ([int]$snap17['nodeCount']) 4
Assert-Int '17.2 visited=4' ([int]$snap17['visited']) 4
Assert-Bool '17.3 truncated=false' ([bool]$snap17['truncated']) $false
Assert-Int '17.4 revision 已 bump' ([int]$snap17['revision']) 2
Assert-True '17.5 无 partialReason' (-not $snap17.Contains('partialReason')) ('partialReason=' + [string]$snap17['partialReason'])
Assert-Int '17.6 ref 登记数=节点数' ([int]$script:W.refs.Count) 4
Assert-Int '17.7 refOrder 登记数=节点数' ([int]$script:W.refOrder.Count) 4
Assert-True '17.8 GetUpdatedCache 恰好调用一次（一次性路径生效）' ([int]$script:mockAe.GetUpdatedCalls -eq 1) ('calls=' + $script:mockAe.GetUpdatedCalls)
$n17 = $snap17['nodes']
Assert-Equal '17.9 树序首节点=根' ([string]$n17[0]['name']) '根窗'
Assert-Equal '17.10 首节点 ref=e1' ([string]$n17[0]['ref']) 'e1'
Assert-Equal '17.11 第二节点=子甲' ([string]$n17[1]['name']) '子甲'
Assert-Int '17.12 子甲 depth=1' ([int]$n17[1]['depth']) 1
Assert-Equal '17.13 第三节点=孙' ([string]$n17[2]['name']) '孙'
Assert-Int '17.14 孙 depth=2' ([int]$n17[2]['depth']) 2
Assert-Equal '17.15 第四节点=子乙' ([string]$n17[3]['name']) '子乙'
Assert-Equal '17.16 节点 patterns 来自 mock' ((@($n17[0]['patterns']) -join ',')) 'Invoke'
Assert-Equal '17.17 ref 的 runtimeId 来自缓存' ([string]$script:W.refs['e2']['runtimeId']) '77,102'
Assert-True '17.18 节点字段齐全' (($n17[1].Contains('controlType') -and $n17[1].Contains('automationId') -and $n17[1].Contains('enabled') -and $n17[1].Contains('isOffscreen') -and $n17[1].Contains('rect'))) 'missing node fields'
Assert-Equal '17.18a 显式 bulk 生效（materialize=bulk）' ([string]$snap17['materialize']) 'bulk'
Assert-Equal '17.18b 请求值原样回传（materializeRequested=bulk）' ([string]$snap17['materializeRequested']) 'bulk'
Assert-Equal '17.18b2 物化原因=explicit_bulk' ([string]$snap17['materializeReason']) 'explicit_bulk'

# 默认 auto：普通大小/深度必须走有界 walker，不能悄悄物化整棵子树。GetUpdatedCache 一次都不应发生。
Reset-WorkerState
$entry17auto = @{ id = 'w1'; hwnd = 4200; pid = 4242; class = 'ChatWnd'; revision = 1; snapshots = (New-Object System.Collections.Generic.List[object]) }
$script:W.windows['w1'] = $entry17auto
$script:mockAe = New-MockSnapshotWindow $root17
$snap17auto = Build-Snapshot $entry17auto @{ windowId = 'w1' }
Assert-Equal '17.18c 默认 auto 走 walker' ([string]$snap17auto['materialize']) 'walker'
Assert-Equal '17.18c2 物化原因=auto_walker_below_threshold' ([string]$snap17auto['materializeReason']) 'auto_walker_below_threshold'
Assert-Int '17.18d 默认 auto 不调用 GetUpdatedCache' ([int]$script:mockAe.GetUpdatedCalls) 0
Assert-Int '17.18e walker 仍收全树 4 节点' ([int]$snap17auto['nodeCount']) 4

# 显式大请求才会自动 bulk：maxNodes>=1200 且 maxDepth>=15（默认 600 始终 walker）。
Reset-WorkerState
$entry17big = @{ id = 'w1'; hwnd = 4200; pid = 4242; class = 'ChatWnd'; revision = 1; snapshots = (New-Object System.Collections.Generic.List[object]) }
$script:W.windows['w1'] = $entry17big
$script:mockAe = New-MockSnapshotWindow $root17
$snap17big = Build-Snapshot $entry17big @{ windowId = 'w1'; maxNodes = 1200; maxDepth = 15 }
Assert-Equal '17.18f 大请求 auto 选择 bulk' ([string]$snap17big['materialize']) 'bulk'
Assert-Equal '17.18f2 物化原因=auto_bulk_large' ([string]$snap17big['materializeReason']) 'auto_bulk_large'
Assert-Int '17.18g 大请求只调用一次 GetUpdatedCache' ([int]$script:mockAe.GetUpdatedCalls) 1

# maxNodes 截断：emit 层契约不变（truncated + partialReason['maxNodes']，ref 只铸已产出节点）。
Reset-WorkerState
$entry17b = @{ id = 'w1'; hwnd = 4200; pid = 4242; class = 'ChatWnd'; revision = 1; snapshots = (New-Object System.Collections.Generic.List[object]) }
$script:W.windows['w1'] = $entry17b
$script:mockAe = New-MockSnapshotWindow $root17
$snap17b = Build-Snapshot $entry17b @{ windowId = 'w1'; maxNodes = 2; materialize = 'bulk' }
Assert-Int '17.19 maxNodes=2 截断到 2 节点' ([int]$snap17b['nodeCount']) 2
Assert-Bool '17.20 truncated=true' ([bool]$snap17b['truncated']) $true
Assert-True '17.21 partialReason 含 maxNodes' (([string]$snap17b['partialReason']).IndexOf('maxNodes') -ge 0) ('partialReason=' + [string]$snap17b['partialReason'])
Assert-Int '17.22 ref 只铸已产出节点' ([int]$script:W.refs.Count) 2

# maxDepth 截断：一次性路径在导航计数阶段剪枝，标记同 walker。
Reset-WorkerState
$entry17c = @{ id = 'w1'; hwnd = 4200; pid = 4242; class = 'ChatWnd'; revision = 1; snapshots = (New-Object System.Collections.Generic.List[object]) }
$script:W.windows['w1'] = $entry17c
$script:mockAe = New-MockSnapshotWindow $root17
$snap17c = Build-Snapshot $entry17c @{ windowId = 'w1'; maxDepth = 1; materialize = 'bulk' }
Assert-Int '17.23 maxDepth=1 收 3 节点（depth 0..1，孙不入树）' ([int]$snap17c['nodeCount']) 3
Assert-Bool '17.24 truncated=true' ([bool]$snap17c['truncated']) $true
Assert-True '17.25 partialReason 含 maxDepth' (([string]$snap17c['partialReason']).IndexOf('maxDepth') -ge 0) ('partialReason=' + [string]$snap17c['partialReason'])
$n17c = $snap17c['nodes']
Assert-True '17.23b 孙（depth=2）未入树' (($n17c | Where-Object { [string]$_['name'] -eq '孙' } | Measure-Object).Count -eq 0) 'grandchild emitted'

# emit 过滤在内存层照旧（filter 只减 emit，不减 visited）。
Reset-WorkerState
$entry17d = @{ id = 'w1'; hwnd = 4200; pid = 4242; class = 'ChatWnd'; revision = 1; snapshots = (New-Object System.Collections.Generic.List[object]) }
$script:W.windows['w1'] = $entry17d
$script:mockAe = New-MockSnapshotWindow $root17
$snap17d = Build-Snapshot $entry17d @{ windowId = 'w1'; filter = @{ controlType = 'Button' }; materialize = 'bulk' }
Assert-Int '17.26 filter=Button 只 emit 两个 Button' ([int]$snap17d['nodeCount']) 2
Assert-Int '17.27 visited 不受 filter 影响' ([int]$snap17d['visited']) 4

# walker 回退路径：窗口对象没有 GetUpdatedCache（mock 元素调用抛错）→ 沿用 per-child walker，
# 契约一致。root17 本身就是快照 mock 元素形状（Current/Cached/Children 齐全，无 GetUpdatedCache）。
Reset-WorkerState
$entry17e = @{ id = 'w1'; hwnd = 4200; pid = 4242; class = 'ChatWnd'; revision = 1; snapshots = (New-Object System.Collections.Generic.List[object]) }
$script:W.windows['w1'] = $entry17e
$script:mockAe = $root17
$snap17e = Build-Snapshot $entry17e @{ windowId = 'w1'; materialize = 'bulk' }
Assert-Int '17.28 回退路径节点数=4' ([int]$snap17e['nodeCount']) 4
Assert-Bool '17.29 回退路径 truncated=false' ([bool]$snap17e['truncated']) $false
Assert-Int '17.30 回退路径 ref 登记数=4' ([int]$script:W.refs.Count) 4
Assert-True '17.31 回退路径无 childProviderError' (([string]$snap17e['partialReason']).IndexOf('childProviderError') -lt 0) ('partialReason=' + [string]$snap17e['partialReason'])
Assert-Equal '17.32 显式 bulk 在无 GetUpdatedCache 时降级为 walker' ([string]$snap17e['materialize']) 'walker'
Assert-Bool '17.33 降级被标记（materializeFallback=true）' ([bool]$snap17e['materializeFallback']) $true
Assert-Equal '17.33b 降级原因=bulk_failed_fallback' ([string]$snap17e['materializeReason']) 'bulk_failed_fallback'
Assert-Equal '17.34 请求值仍保留 bulk' ([string]$snap17e['materializeRequested']) 'bulk'

Section '18. find_text：缓存扫描契约（命中/ref/nth/by/matchedTotal/truncated）（P-02）'
Reset-WorkerState
$ft1 = New-MockSnapElement '保存' 'Button' @()
$ft2 = New-MockSnapElement '保存' 'Button' @()
$ft3 = New-MockSnapElement '保存的草稿' 'Text' @()
$root18 = New-MockSnapElement '' 'Window' @($ft1, $ft2, $ft3)
$entry18 = @{ id = 'w1'; hwnd = 4200; pid = 4242; class = 'ChatWnd'; revision = 5; snapshots = (New-Object System.Collections.Generic.List[object]) }
$script:W.windows['w1'] = $entry18
$script:mockAe = New-MockSnapshotWindow $root18 @($root18, $ft1, $ft2, $ft3)
$ft = Cmd-FindText @{ windowId = 'w1'; text = '保存' }
$ftMatches = $ft['matches']
Assert-Int '18.1 count=3' ([int]$ft['count']) 3
Assert-Int '18.2 matchedTotal=3（诚实总数）' ([int]$ft['matchedTotal']) 3
Assert-Int '18.3 scanned=4（含根）' ([int]$ft['scanned']) 4
Assert-Bool '18.4 truncated=false' ([bool]$ft['truncated']) $false
Assert-True '18.5 首项带 ref' ($null -ne $ftMatches[0]['ref']) 'first match has no ref'
Assert-Equal '18.6 首项 by.controlType=Button' ([string]$ftMatches[0]['by']['controlType']) 'Button'
Assert-Int '18.7 次同名项 nth=2' ([int]$ftMatches[1]['nth']) 2
Assert-True '18.8 by 携带 nth=2（回放可寻址）' ([int]$ftMatches[1]['by']['nth'] -eq 2) 'by.nth missing'
Assert-Int '18.9 首项 center.x=55（rect 中心）' ([int]$ftMatches[0]['center']['x']) 55
Assert-True '18.10 结果带 ms（采集耗时）' ([int]$ft['ms'] -ge 0) ('ms=' + [string]$ft['ms'])
$ft1b = Cmd-FindText @{ windowId = 'w1'; text = '保存'; max = 1 }
Assert-Int '18.11 max=1 只返回 1 个' ([int]$ft1b['count']) 1
Assert-Bool '18.12 truncated=true' ([bool]$ft1b['truncated']) $true
Assert-Int '18.13 matchedTotal 仍=3' ([int]$ft1b['matchedTotal']) 3
$ft0 = Cmd-FindText @{ windowId = 'w1'; text = '不存在的词' }
Assert-Int '18.14 无命中 count=0' ([int]$ft0['count']) 0
Assert-Int '18.15 无命中 matchedTotal=0' ([int]$ft0['matchedTotal']) 0
Assert-Int '18.16 ref 表登记=3+1（max 截断的不铸）' ([int]$script:W.refs.Count) 4

# 0.7.0 filters: control type narrowing, regex anchoring, case sensitivity, exact/regex exclusion.
$ftct = Cmd-FindText @{ windowId = 'w1'; text = '保存'; controlType = 'Text' }
Assert-Int '18.17 controlType=Text 只留 1 个' ([int]$ftct['count']) 1
Assert-Equal '18.18 结果回传 controlType' ([string]$ftct['controlType']) 'Text'
$ftrx = Cmd-FindText @{ windowId = 'w1'; text = '^保存$'; regex = $true }
Assert-Int '18.19 regex ^保存$ 命中 2 个（不匹配“保存的草稿”）' ([int]$ftrx['count']) 2
Assert-Bool '18.20 结果回传 regex=true' ([bool]$ftrx['regex']) $true
$ftcase = Cmd-FindText @{ windowId = 'w1'; text = '保存'; caseSensitive = $true }
Assert-Int '18.21 caseSensitive 不影响同大小写命中' ([int]$ftcase['count']) 3
Assert-Bool '18.22 结果回传 caseSensitive=true' ([bool]$ftcase['caseSensitive']) $true
$ftbad = ''
try { $null = Cmd-FindText @{ windowId = 'w1'; text = '保存'; exact = $true; regex = $true } } catch { $ftbad = [string]$_.Exception.Message }
Assert-True '18.23 exact+regex 同时出现必须拒绝' ($ftbad.IndexOf('ERR|invalid_arg|') -ge 0) ('message=' + $ftbad)

# Case sensitivity is a real predicate, not just a wire field: Alpha / alpha must split.
$ftUpper = New-MockSnapElement 'Alpha' 'Button' @()
$ftLower = New-MockSnapElement 'alpha' 'Button' @()
$root18b = New-MockSnapElement '' 'Window' @($ftUpper, $ftLower)
$script:W.windows['w1'] = @{ id = 'w1'; hwnd = 4200; pid = 4242; class = 'ChatWnd'; revision = 6; snapshots = (New-Object System.Collections.Generic.List[object]) }
$script:mockAe = New-MockSnapshotWindow $root18b @($root18b, $ftUpper, $ftLower)
$ftcs = Cmd-FindText @{ windowId = 'w1'; text = 'Alpha'; caseSensitive = $true }
Assert-Int '18.24 caseSensitive=true 只命中 Alpha' ([int]$ftcs['count']) 1
$ftci = Cmd-FindText @{ windowId = 'w1'; text = 'Alpha'; caseSensitive = $false }
Assert-Int '18.25 caseSensitive=false 命中 Alpha+alpha' ([int]$ftci['count']) 2

Section '19. commit_batch：批次前后顶层窗口 diff（newWindows 两态 + 指示层 pid 排除）（P-09）'
Reset-WorkerState
$entry19 = @{ id = 'w1'; hwnd = 4200; pid = 4242; class = 'ChatWnd'; revision = 3; snapshots = (New-Object System.Collections.Generic.List[object]) }
$script:W.windows['w1'] = $entry19
$el19 = New-MockElement '确定' 'Button' 'Dialog' 'btn-ok' 10 10 60 20
$script:W.refs['e9'] = @{
  ref          = 'e9'
  windowId     = 'w1'
  revision     = 3
  ae           = $el19
  runtimeId    = '4242,1'
  controlType  = 'Button'
  name         = '确定'
  className    = 'Dialog'
  automationId = 'btn-ok'
  patterns     = @('Invoke')
  enabled      = $true
  isOffscreen  = $false
  rect         = @{ x = 10; y = 10; w = 60; h = 20 }
  depth        = 2
  rebound      = $false
  patCache     = @{}
}
$script:W.refOrder.Add('e9') | Out-Null
$step19 = @{ ref = 'e9'; action = 'invoke' }
$m19a = New-MockRootWindow 4200 4242 '目标窗'
$m19b = New-MockRootWindow 9999 4243 '弹出对话框'
# RootWindows mock 按调用奇偶切 before/after：commit A 前后同集（无新窗口）；commit B 的 after
# 多出 9999（构造「新窗口」）。
$script:mockRootBefore = @($m19a)
$script:mockRootAfter = @($m19a)
$comm19a = Cmd-CommitBatch @{ windowId = 'w1'; revision = 3; steps = @($step19) }
Assert-Bool '19.1 无新窗口时结果无 newWindows 键' (-not $comm19a.Contains('newWindows')) $true
$script:mockRootAfter = @($m19a, $m19b)
$comm19b = Cmd-CommitBatch @{ windowId = 'w1'; revision = 3; steps = @($step19) }
Assert-Bool '19.2 有新窗口时带 newWindows 键' $comm19b.Contains('newWindows') $true
$nw19 = $comm19b['newWindows']
Assert-Int '19.3 newWindows 一条' ([int]$nw19.Count) 1
Assert-Equal '19.4 新窗口标题' ([string]$nw19[0]['title']) '弹出对话框'
Assert-Int '19.5 新窗口 pid' ([int]$nw19[0]['pid']) 4243
Assert-Int '19.6 新窗口 hwnd' ([int]$nw19[0]['hwnd']) 9999
$script:mockRootAfter = @($m19a, $m19b)
$comm19c = Cmd-CommitBatch @{ windowId = 'w1'; revision = 3; steps = @($step19); indicatorPid = 4243 }
Assert-Bool '19.7 指示层 pid 被排除（无 newWindows 键）' (-not $comm19c.Contains('newWindows')) $true
$json19 = JsonOf $comm19b
$obj19 = ConvertFrom-Json $json19
Assert-Equal '19.8 JSON newWindows[0].title' ([string]$obj19.newWindows[0].title) '弹出对话框'

Section '20. type_text：via 非法值负测（不触桌面）（P-05）'
Reset-WorkerState
$code20 = ''
try { Cmd-TypeText @{ text = 'hi'; via = 'mouse' } } catch { $c20, $m20 = Split-Err $_; $code20 = $c20 }
Assert-Equal '20.1 via=mouse 报 bad_arg' $code20 'bad_arg'
$code20 = ''
try { $r20 = Cmd-TypeText @{ text = 'hi' } } catch { $code20 = 'threw' }
Assert-Equal '20.2 缺省 via=keyboard 正常（[Native] 桩，不真发输入）' $code20 ''
Assert-Int '20.3 键盘路径 chars=2' ([int]$r20['chars']) 2

# 20.4-20.6: ref path is UIA background write; it must return before Ensure-Pointer and honor read-only.
Reset-WorkerState
$script:W.windows['w1'] = @{ id = 'w1'; hwnd = 4200; pid = 4242; class = 'ChatWnd'; revision = 1; snapshots = (New-Object System.Collections.Generic.List[object]) }
$el20 = New-MockSnapElement '输入' 'Edit' @()
$ref20 = @{
  ref = 'e200'; windowId = 'w1'; revision = 1; ae = $el20; runtimeId = '4242,200'
  controlType = 'Edit'; name = '输入'; className = 'Mock'; automationId = 'input'; patterns = @('Value')
  enabled = $true; isOffscreen = $false; rect = @{ x = 0; y = 0; w = 10; h = 10 }; depth = 1
  password = $false; rebound = $false; patCache = @{}
}
$script:W.refs['e200'] = $ref20
$global:typedRef = ''
$pat20 = [pscustomobject]@{ Current = [pscustomobject]@{ IsReadOnly = $false } }
$pat20 | Add-Member -MemberType ScriptMethod -Name SetValue -Value { param($v) $global:typedRef = [string]$v }
$ref20.patCache = @{ Value = $pat20 }
$r20ref = Cmd-TypeText @{ ref = 'e200'; text = '后台' }
Assert-Equal '20.4 ref 走 UIA 后台通道' ([string]$r20ref['via']) 'uia'
Assert-Int '20.5 ref 不发送物理按键' ([int]$r20ref['sent']) 0
Assert-Equal '20.6 ValuePattern 收到文本' ([string]$global:typedRef) '后台'
$pat20ro = [pscustomobject]@{ Current = [pscustomobject]@{ IsReadOnly = $true } }
$ref20ro = $ref20.Clone()
$ref20ro.ref = 'e201'
$ref20ro.patCache = @{ Value = $pat20ro }
$script:W.refs['e201'] = $ref20ro
$code20ro = ''
try { Cmd-TypeText @{ ref = 'e201'; text = 'x' } } catch { $c20ro, $m20ro = Split-Err $_; $code20ro = $c20ro }
Assert-Equal '20.7 只读 ref 拒绝写入' $code20ro 'read_only'

Section '20b. 0.7.0：空树诊断 / 密码守卫 / 密码值不回显'
Reset-WorkerState
$script:W.procNames['4242'] = 'chrome'
$hintWeb = Get-EmptyTreeHint @{ pid = 4242 } 'control'
Assert-Equal '20b.1 Chromium 进程识别为 electron_a11y' ([string]$hintWeb['kind']) 'electron_a11y'
$script:W.procNames['4242'] = 'notepad'
$hintCtl = Get-EmptyTreeHint @{ pid = 4242 } 'control'
Assert-Equal '20b.2 ControlView 空树提示 raw' ([string]$hintCtl['kind']) 'empty_control_view'
$hintRaw = Get-EmptyTreeHint @{ pid = 4242 } 'raw'
Assert-Equal '20b.3 raw 也空时给出权限/窗口提示' ([string]$hintRaw['kind']) 'empty_raw_view'
Assert-True '20b.4 空树提示带可读文本' ([string]$hintWeb['hint']).Length -gt 20 'hint too short'

Assert-Bool '20b.5 Is-PasswordRef 认缓存标记' (Is-PasswordRef @{ password = $true }) $true
Assert-Bool '20b.6 Is-PasswordRef 普通 ref 不误报' (Is-PasswordRef @{ password = $false }) $false

$pwEl = New-MockSnapElement '密码' 'Edit' @()
$pwEl.Current | Add-Member -MemberType NoteProperty -Name IsPassword -Value $true -Force
$pwEl.Cached | Add-Member -MemberType NoteProperty -Name IsPassword -Value $true -Force
$pwRef = @{
  ref = 'e99'; windowId = 'w1'; revision = 1; ae = $pwEl; runtimeId = '4242,99'
  controlType = 'Edit'; name = '密码'; className = 'Mock'; automationId = 'pw'; patterns = @('Value')
  enabled = $true; isOffscreen = $false; rect = @{ x = 0; y = 0; w = 10; h = 10 }; depth = 1
  password = $true; rebound = $false; patCache = @{}
}
$pwDesc = DescriptorOf $pwRef $true
Assert-Bool '20b.7 密码 ref 的描述符标记 password=true' ([bool]$pwDesc['password']) $true
Assert-True '20b.8 密码 ref 的描述符没有 value 键' (-not $pwDesc.Contains('value')) 'password value leaked'
$pwRef2 = @{
  ref = 'e100'; windowId = 'w1'; revision = 1; ae = $pwEl; runtimeId = '4242,100'
  controlType = 'Edit'; name = '密码'; className = 'Mock'; automationId = 'pw'; patterns = @('Value')
  enabled = $true; isOffscreen = $false; rect = @{ x = 0; y = 0; w = 10; h = 10 }; depth = 1
  password = $true; rebound = $false; patCache = @{}
}
$script:W.windows['w1'] = @{ id = 'w1'; hwnd = 4200; pid = 4242; class = 'ChatWnd'; revision = 1; snapshots = (New-Object System.Collections.Generic.List[object]) }
$script:W.refs['e100'] = $pwRef2
$pwResult = Eval-Once 'value_equals' $null @{ type = 'value_equals'; ref = 'e100'; expect = 'secret' } '' @{ e100 = $pwRef2 } $null
Assert-Equal '20b.9 密码字段的 value_equals 返回 password_redacted' ([string]$pwResult['error']) 'password_redacted'
Assert-Bool '20b.10 密码字段的 value_equals 不命中' ([bool]$pwResult['matched']) $false

Section '20c. 0.7.0：密码 ref 的动作前后回读被跳过'
Reset-WorkerState
$actPwEl = New-MockSnapElement '密码' 'Edit' @()
$actPwEl.Current | Add-Member -MemberType NoteProperty -Name IsPassword -Value $true -Force
$actPwEl.Cached | Add-Member -MemberType NoteProperty -Name IsPassword -Value $true -Force
$script:W.windows['w1'] = @{ id = 'w1'; hwnd = 4200; pid = 4242; class = 'ChatWnd'; revision = 1; snapshots = (New-Object System.Collections.Generic.List[object]) }
$actPwRef = @{
  ref = 'e101'; windowId = 'w1'; revision = 1; ae = $actPwEl; runtimeId = '4242,101'
  controlType = 'Edit'; name = '密码'; className = 'Mock'; automationId = 'pw'; patterns = @('Value')
  enabled = $true; isOffscreen = $false; rect = @{ x = 0; y = 0; w = 10; h = 10 }; depth = 1
  password = $true; rebound = $false; patCache = @{}
}
$script:W.refs['e101'] = $actPwRef
function Read-Value { throw 'password value was read' }
$actPw = Cmd-Act @{ ref = 'e101'; action = 'set_value'; value = 'x'; noScrollIntoView = $true }
Assert-Bool '20c.1 动作结果标记 passwordRedacted' ([bool]$actPw['passwordRedacted']) $true
Assert-Equal '20c.2 before 为空（未读密码值）' ([string]$actPw['before']) ''
Assert-Equal '20c.3 after 为空（未读密码值）' ([string]$actPw['after']) ''

Section '21. 0.7.2：有界系统树（后台只读）（窗口/子节点/节点预算/过滤/屏幕）'
Reset-WorkerState
function Get-Screens { return ,@([ordered]@{ x = 0; y = 0; w = 1920; h = 1080; workX = 0; workY = 0; workW = 1920; workH = 1040; scale = 1.0; primary = $true }) }
function ProcNameOf($procId) { if ([int]$procId -eq 5002) { return 'app2' } return 'app1' }
function Ensure-Window($hwnd, $w) { return @{ id = ('w' + [string]$hwnd); hwnd = [int]$hwnd; pid = [int]$w.Current.ProcessId; class = 'Mock'; revision = 1; snapshots = (New-Object System.Collections.Generic.List[object]); element = $w.element } }
function Window-Ae($entry) { return $entry.element }
$stEl1 = New-MockSnapElement '根一' 'Window' @((New-MockSnapElement '子一' 'Button' @()), (New-MockSnapElement '子二' 'Button' @()))
$stEl2 = New-MockSnapElement '根二' 'Window' @((New-MockSnapElement '子三' 'Button' @()))
$stEl3 = New-MockSnapElement '根三' 'Window' @()
function New-SystemTreeRoot($hwnd, $procId, $title, $element) {
  $cp = [pscustomobject]@{ NativeWindowHandle = [int]$hwnd; ProcessId = [int]$procId; Name = $title; ClassName = 'Mock'; BoundingRectangle = [pscustomobject]@{ X = 0.0; Y = 0.0; Width = 600.0; Height = 400.0 }; IsEnabled = $true; IsOffscreen = $false }
  return [pscustomobject]@{ Current = $cp; element = $element }
}
$script:mockRootCalls = 0
$script:mockRootBefore = @(
  (New-SystemTreeRoot 7001 5001 'App One' $stEl1),
  (New-SystemTreeRoot 7002 5002 'App Two' $stEl2),
  (New-SystemTreeRoot 7003 5001 'App Three' $stEl3)
)
$script:mockRootAfter = $script:mockRootBefore
$sys = Cmd-SystemTree @{ depth = 2; maxWindows = 2; childrenPerWindow = 1; maxNodes = 4 }
Assert-Equal '21.1 kind=desktop' ([string]$sys['kind']) 'desktop'
Assert-Int '21.2 totalWindows=3（截断前诚实计数）' ([int]$sys['totalWindows']) 3
Assert-Int '21.3 returnedWindows=2（maxWindows 生效）' ([int]$sys['returnedWindows']) 2
Assert-Int '21.4 nodeCount=4（2 窗 + 2 子）' ([int]$sys['nodeCount']) 4
Assert-Bool '21.5 truncated=true' ([bool]$sys['truncated']) $true
Assert-Equal '21.5a partialReason 覆盖三类预算' ([string]$sys['partialReason']) 'childrenPerWindow,maxNodes,maxWindows'
Assert-Int '21.6 screens 清单 1 块' ([int]$sys['screens'].Count) 1
Assert-Int '21.7 首窗屏索引=0' ([int]$sys['windows'][0]['screen']) 0
Assert-Int '21.8 首窗只回 1 个子节点' ([int]$sys['windows'][0]['children'].Count) 1
Assert-Bool '21.9 首窗子节点已截断' ([bool]$sys['windows'][0]['childrenTruncated']) $true

$script:mockRootCalls = 0
$sys1 = Cmd-SystemTree @{ depth = 1; maxWindows = 10; childrenPerWindow = 4; maxNodes = 40 }
Assert-Int '21.10 depth=1 只回窗口，不回子节点' ([int]$sys1['nodeCount']) 3
Assert-Int '21.11 depth=1 首窗 children 为空' ([int]$sys1['windows'][0]['children'].Count) 0
Assert-Bool '21.12 depth=1 不标 childrenTruncated' ([bool]$sys1['windows'][0]['childrenTruncated']) $false
Assert-Bool '21.12a 未截断时不输出 partialReason' ($null -eq $sys1['partialReason']) $true

$script:mockRootCalls = 0
$sysApp = Cmd-SystemTree @{ depth = 1; maxWindows = 10; app = 'app2' }
Assert-Int '21.13 app 过滤只回 1 个窗口' ([int]$sysApp['returnedWindows']) 1
Assert-Equal '21.14 app 过滤保留目标标题' ([string]$sysApp['windows'][0]['title']) 'App Two'

Section '22. snapshot 状态实时补读预算（stateBudgetExhausted/stateMissing）'
Reset-WorkerState
# 32 个节点都声明 Toggle，但缓存态始终为空：预算 30 次实时补读用完后，剩下 2 个节点必须
# 明确标成 state-missing，而不是让“没有 state”看起来像“这个控件本来没有状态”。
function PatternsOf($el) { return @('Toggle') }
function State-Of($el, $patterns, $useCached) { return $null }
$budgetKids = New-Object System.Collections.Generic.List[object]
for ($i = 1; $i -le 31; $i++) {
  $budgetKids.Add((New-MockSnapElement ('预算子' + [string]$i) 'CheckBox' @())) | Out-Null
}
$budgetRoot = New-MockSnapElement '预算根' 'Window' $budgetKids.ToArray()
$script:mockAe = New-MockSnapshotWindow $budgetRoot
$entryBudget = @{ id = 'w1'; hwnd = 4200; pid = 4242; class = 'SnapWnd'; revision = 1; element = $script:mockAe; snapshots = (New-Object System.Collections.Generic.List[object]) }
$script:W.windows['w1'] = $entryBudget
$snapBudget = Build-Snapshot $entryBudget @{ windowId = 'w1'; materialize = 'bulk'; values = $false }
Assert-Int '22.1 32 个节点全收' ([int]$snapBudget['nodeCount']) 32
Assert-Bool '22.2 结果标记 stateBudgetExhausted=true' ([bool]$snapBudget['stateBudgetExhausted']) $true
$budgetMissing = @($snapBudget['nodes'] | Where-Object { [bool]$_['stateMissing'] })
Assert-Int '22.3 超出预算的 2 个节点被标记' ([int]$budgetMissing.Count) 2
Assert-True '22.4 首节点未被标记' (-not $snapBudget['nodes'][0].Contains('stateMissing')) 'first node wrongly marked'
Assert-Bool '22.5 末节点被标记' ([bool]$snapBudget['nodes'][-1]['stateMissing']) $true
Assert-True '22.6 标记节点没有 state' (-not $snapBudget['nodes'][-1].Contains('state')) 'marked node still has state'

Section '23. Worker 缓存边界：孤儿 ref、已关闭窗口清理、多窗硬上限与 escCache 封顶'
Reset-WorkerState
function Read-Value($el, $patterns, $refRec, $useCached = $false) { return '' }
[Native]::DeadHwnds.Clear()
$script:W.maxRefs = 10
# 1) 0-snapshot 窗口经 commit_batch (by 步骤) 铸造的 ref 进入 orphanRefs 并受 maxRefs 硬限控制
$elOrph = New-MockElement '提交' 'Button' 'Btn' 'ok1' 10 10 40 20
$script:mockAe = New-MockWindow @($elOrph)
$wOrph = @{ id = 'w_orph'; hwnd = 9001; pid = 1001; class = 'Mock'; revision = 0; element = $script:mockAe; snapshots = (New-Object System.Collections.Generic.List[object]); orphanRefs = (New-Object System.Collections.Generic.List[string]) }
$script:W.windows['w_orph'] = $wOrph
$script:W.winByHwnd['9001'] = 'w_orph'
for ($k = 1; $k -le 14; $k++) {
  [void](Cmd-CommitBatch @{ revision = 0; windowId = 'w_orph'; steps = @(@{ action = 'invoke'; by = @{ name = '提交'; controlType = 'Button' } }) })
}
Assert-True '23.1 高频 by 回放后 totalRefs 不超过 maxRefs(10)' ($script:W.totalRefs -le 10) ('totalRefs=' + $script:W.totalRefs)
Assert-Int '23.2 refOrder 与 refs 数量保持严格一致' ([int]$script:W.refOrder.Count) ([int]$script:W.refs.Count)
Assert-True '23.3 orphanRefs 记录已随淘汰收缩' ($wOrph.orphanRefs.Count -le 10) ('orphans=' + $wOrph.orphanRefs.Count)

# 2) 已关闭窗口在 Tier 1 优先回收（含其最后 1 份 snapshot 与 winByHwnd），不波及活跃窗
$wDead = @{ id = 'w_dead'; hwnd = 9002; pid = 1002; class = 'Mock'; revision = 1; snapshots = (New-Object System.Collections.Generic.List[object]); orphanRefs = (New-Object System.Collections.Generic.List[string]) }
$deadSnap = @{ revision = 1; windowId = 'w_dead'; createdTick = 1L; refs = (New-Object System.Collections.Generic.List[string]) }
$wDead.snapshots.Add($deadSnap) | Out-Null
$script:W.windows['w_dead'] = $wDead
$script:W.winByHwnd['9002'] = 'w_dead'
$null = New-Ref $wDead $elOrph $elOrph.Current @{ controlType = 'Button'; name = '旧窗按钮'; className = ''; automationId = ''; patterns = @('Invoke'); enabled = $true; isOffscreen = $false; rect = @{ x = 0; y = 0; w = 10; h = 10 }; depth = 0 }
[void][Native]::DeadHwnds.Add(9002L)
$evDead = Evict-ForReservation 3 'w_orph'
Assert-True '23.4 已关闭窗口被自动从 windows 表清理' (-not $script:W.windows.ContainsKey('w_dead')) 'w_dead remained in windows'
Assert-True '23.5 已关闭窗口从 winByHwnd 清理' (-not $script:W.winByHwnd.ContainsKey('9002')) '9002 remained in winByHwnd'
[Native]::DeadHwnds.Clear()

# 3) 多活窗 Tier 4 硬上限：每个窗口只有 1 份 snapshot 时，淘汰最老的非活跃窗，保护 keepWindowId
Reset-WorkerState
$script:W.maxRefs = 4
foreach ($idx in @(1, 2, 3)) {
  $wid = 'w' + $idx
  $we = @{ id = $wid; hwnd = (9100 + $idx); pid = 2000; class = 'Mock'; revision = 1; snapshots = (New-Object System.Collections.Generic.List[object]); orphanRefs = (New-Object System.Collections.Generic.List[string]) }
  $ws = @{ revision = 1; windowId = $wid; createdTick = [Int64]($idx * 100); refs = (New-Object System.Collections.Generic.List[string]) }
  $we.snapshots.Add($ws) | Out-Null
  $script:W.windows[$wid] = $we
  $null = New-Ref $we $elOrph $elOrph.Current @{ controlType = 'Button'; name = ('B' + $idx + 'a'); className = ''; automationId = ''; patterns = @(); enabled = $true; isOffscreen = $false; rect = @{ x = 0; y = 0; w = 10; h = 10 }; depth = 0 }
  $null = New-Ref $we $elOrph $elOrph.Current @{ controlType = 'Button'; name = ('B' + $idx + 'b'); className = ''; automationId = ''; patterns = @(); enabled = $true; isOffscreen = $false; rect = @{ x = 0; y = 0; w = 10; h = 10 }; depth = 0 }
}
$evT4 = Evict-ForReservation 2 'w3'
Assert-True '23.6 Tier 4 把多活窗总 ref 压回上限以内' (($script:W.totalRefs + 2) -le $script:W.maxRefs) ('totalRefs=' + $script:W.totalRefs)
Assert-Int '23.7 被保护的活跃窗 w3 快照完好' ([int]$script:W.windows['w3'].snapshots.Count) 1
Assert-Int '23.8 最老非活跃窗 w1 快照已释放' ([int]$script:W.windows['w1'].snapshots.Count) 0

# 4) escCache 容量封顶 <= 4096
$script:escCache = @{}
for ($ci = 0; $ci -lt 4120; $ci++) { [void](Esc ([string][char](0x4E00 + $ci))) }
Assert-True '23.9 escCache 封顶不超过 4096' ($script:escCache.Count -le 4096) ('escCache=' + $script:escCache.Count)

# ================================================================ 汇总
$total = $script:pass + $script:fail
Write-Host ''
Write-Host ('==== ' + $script:pass + '/' + $total + ' passed, ' + $script:fail + ' failed ====')
if ($script:fail -gt 0) {
  Write-Host '失败明细:'
  foreach ($f in $script:failures) { Write-Host ('  - ' + $f) }
  exit 1
}
exit 0
