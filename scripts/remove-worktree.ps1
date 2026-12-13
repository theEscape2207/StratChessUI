# Removes a merged worktree, its branch and a leftover remote branch; run it from the main checkout.
# It refuses rather than half-removes: a branch not merged into origin/main, uncommitted or untracked
# files, or a folder something still holds open (the test server, a terminal). -SelfTest checks
# those outcomes against a scratch repository in the temp directory.
#Requires -Version 7.6
[CmdletBinding(DefaultParameterSetName = 'Name')]
param(
    [Parameter(Mandatory, ParameterSetName = 'Name')][string]$Name,
    [Parameter(Mandatory, ParameterSetName = 'Path')][string]$Path,
    [Parameter(Mandatory, ParameterSetName = 'SelfTest')][switch]$SelfTest
)

$ErrorActionPreference = 'Stop'

function Stop-Removal([string]$Message) {
    [Console]::Error.WriteLine("Not removed: $Message")
    exit 1
}

# GetFullPath alone resolves a relative path against the process directory, not the shell's location.
function Get-FullPath([string]$Unresolved) {
    $resolved = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Unresolved)
    [IO.Path]::GetFullPath($resolved).TrimEnd('\', '/')
}

function Get-Worktrees([string]$Checkout) {
    # One block per worktree: "worktree <path>", "branch refs/heads/<b>" or "detached", "locked [reason]".
    $found = @()
    foreach ($line in @(git -C $Checkout worktree list --porcelain)) {
        if ($line -match '^worktree (.+)$') { $found += [pscustomobject]@{ Dir = Get-FullPath $Matches[1]; Branch = $null; Lock = $null } }
        elseif ($line -match '^branch refs/heads/(.+)$') { $found[-1].Branch = $Matches[1] }
        elseif ($line -match '^locked ?(.*)$') { $found[-1].Lock = $Matches[1] }
    }
    $found
}

# Windows refuses to rename a folder that a process holds open, e.g. as its working directory, where
# git worktree remove would delete what it can and leave the rest behind.
function Test-InUse([string]$Dir) {
    $probe = "$Dir.remove-probe"
    if (Test-Path $probe) { Stop-Removal "$probe is in the way; move it back to $Dir or delete it." }
    try { [IO.Directory]::Move($Dir, $probe) } catch { return $true }
    try { [IO.Directory]::Move($probe, $Dir) } catch { throw "Rename $probe back to $Dir by hand: $_" }
    $false
}

function Remove-Worktree {
    $common = git rev-parse --path-format=absolute --git-common-dir
    if ($LASTEXITCODE -ne 0) { Stop-Removal 'run this from the main checkout.' }
    $main = Split-Path (Get-FullPath $common) -Parent
    $all = @(Get-Worktrees $main)
    $matched = if ($Path) { @($all | Where-Object Dir -eq (Get-FullPath $Path)) }
    else { @($all | Where-Object { (Split-Path $_.Dir -Leaf) -eq $Name }) }
    if ($matched.Count -eq 0) { Stop-Removal "no registered worktree matches '$Name$Path'." }
    if ($matched.Count -gt 1) { Stop-Removal "'$Name' names $($matched.Count) worktrees; pass -Path." }
    $wt = $matched[0]
    if ($wt.Dir -eq $main) { Stop-Removal 'that is the main checkout.' }
    $here = Get-FullPath (Get-Location).Path
    if ($here -eq $wt.Dir -or $here.StartsWith("$($wt.Dir)\", 'OrdinalIgnoreCase')) {
        Stop-Removal 'the current directory is inside it; run this from the main checkout.'
    }
    if (-not $wt.Branch) { Stop-Removal 'it has no branch (detached HEAD).' }
    if ($wt.Branch -eq 'main') { Stop-Removal 'it has main checked out.' }
    if ($null -ne $wt.Lock) {
        Stop-Removal "git has it locked ($($wt.Lock)); the session that locked it must exit, or run git worktree unlock if it has."
    }

    # --prune drops origin/<branch> once GitHub has deleted it, so it exists only while the remote branch does.
    git -C $main fetch --quiet --prune origin | Out-Host
    if ($LASTEXITCODE -ne 0) { Stop-Removal 'git fetch failed.' }
    git -C $main merge-base --is-ancestor "refs/heads/$($wt.Branch)" origin/main | Out-Host
    if ($LASTEXITCODE -ne 0) { Stop-Removal "$($wt.Branch) is not merged into origin/main." }
    $remoteRef = "refs/remotes/origin/$($wt.Branch)"
    git -C $main rev-parse --verify --quiet $remoteRef | Out-Null
    $hasRemote = $LASTEXITCODE -eq 0
    if ($hasRemote) {
        git -C $main merge-base --is-ancestor $remoteRef origin/main | Out-Host
        if ($LASTEXITCODE -ne 0) { Stop-Removal "origin/$($wt.Branch) has commits not in origin/main." }
    }
    # Explicit, because status.showUntrackedFiles=no would hide new files here and in git worktree remove.
    $dirty = @(git -C $wt.Dir status --porcelain --untracked-files=all)
    if ($LASTEXITCODE -ne 0) { Stop-Removal "git status failed in $($wt.Dir)." }
    if ($dirty.Count) { Stop-Removal "it has uncommitted work (modified or untracked files):`n$($dirty -join "`n")" }
    if (Test-InUse $wt.Dir) { Stop-Removal "$($wt.Dir) is in use: stop the test server or close the terminal." }

    git -C $main -c status.showUntrackedFiles=all worktree remove $wt.Dir | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "git worktree remove failed for $($wt.Dir)." }
    # git exits 0 but leaves junctions behind, such as npm's workspace links; Remove-Item deletes them without following.
    if (Test-Path -LiteralPath $wt.Dir) { Remove-Item -LiteralPath $wt.Dir -Recurse -Force }
    git -C $main branch --quiet -D $wt.Branch | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "git branch -D failed for $($wt.Branch)." }
    if ($hasRemote) {
        git -C $main push --quiet origin --delete $wt.Branch | Out-Host
        if ($LASTEXITCODE -ne 0) { throw "Deleting the remote branch $($wt.Branch) failed." }
    }
    Write-Host "Removed $($wt.Dir) and branch $($wt.Branch)."
}

# No declared parameters, so a git flag such as -D cannot bind to one.
function Invoke-Git {
    $repo, $gitArgs = $args
    $out = git -C $repo @gitArgs 2>&1
    if ($LASTEXITCODE -ne 0) { throw "git $gitArgs failed in $($repo): $out" }
}

function New-Case([string]$Checkout, [string]$Case) {
    $caseDir = Join-Path $Checkout ".claude\worktrees\$Case"
    Invoke-Git $Checkout worktree add --quiet -b $Case $caseDir
    $caseDir
}

function Invoke-ScriptUnderTest([string]$Checkout, [string]$Case) {
    Push-Location $Checkout
    try { $text = & pwsh -NoProfile -ExecutionPolicy Bypass -File $PSCommandPath -Name $Case 2>&1 | Out-String } finally { Pop-Location }
    [pscustomobject]@{ Code = $LASTEXITCODE; Text = $text }
}

function Assert-Case([string]$Label, [bool]$Ok, $Result) {
    if ($Ok) { Write-Host "PASS $Label"; return }
    Write-Host "FAIL $Label (exit $($Result.Code))`n$($Result.Text)"
    $script:failures++
}

function Test-Kept([string]$Checkout, [string]$Case, [string]$CaseDir) {
    (Test-Path (Join-Path $CaseDir 'seed.txt')) -and (git -C $Checkout branch --list $Case)
}

function Invoke-SelfTest {
    $root = Join-Path ([IO.Path]::GetTempPath()) "remove-worktree-$([guid]::NewGuid().ToString('N').Substring(0, 8))"
    $origin = Join-Path $root 'origin.git'
    $main = Join-Path $root 'main'
    $script:failures = 0
    New-Item -ItemType Directory $root | Out-Null
    try {
        Invoke-Git $root init --quiet --bare -b main $origin
        Invoke-Git $root init --quiet -b main $main
        Invoke-Git $main config user.name self-test
        Invoke-Git $main config user.email self-test@example.invalid
        Invoke-Git $main remote add origin $origin
        # Hides untracked files from a plain git status, as some users configure it.
        Invoke-Git $main config status.showUntrackedFiles no
        Set-Content (Join-Path $main '.gitignore') "node_modules/`n.claude/worktrees/"
        Set-Content (Join-Path $main 'seed.txt') 'seed'
        Invoke-Git $main add .gitignore seed.txt
        Invoke-Git $main commit --quiet -m init
        Invoke-Git $main push --quiet -u origin main

        $dir = New-Case $main 'merged'
        Set-Content (Join-Path $dir 'work.txt') 'work'
        Invoke-Git $dir add work.txt
        Invoke-Git $dir commit --quiet -m work
        Invoke-Git $dir push --quiet -u origin merged
        Invoke-Git $main merge --quiet --no-ff merged -m 'Merge merged'
        Invoke-Git $main push --quiet origin main
        New-Item -ItemType Directory (Join-Path $dir 'node_modules\pkg') | Out-Null
        Set-Content (Join-Path $dir 'node_modules\pkg\index.js') 'ignored'
        $outside = Join-Path $root 'outside'
        New-Item -ItemType Directory $outside, (Join-Path $dir 'node_modules\@scope') | Out-Null
        Set-Content (Join-Path $outside 'keep.txt') 'keep'
        New-Item -ItemType Junction (Join-Path $dir 'node_modules\@scope\inside') -Target (Join-Path $dir 'node_modules\pkg') | Out-Null
        New-Item -ItemType Junction (Join-Path $dir 'node_modules\@scope\outside') -Target $outside | Out-Null
        $result = Invoke-ScriptUnderTest $main 'merged'
        $gone = -not (Test-Path $dir) -and -not (git -C $main branch --list merged) -and
            -not (git -C $main ls-remote --heads origin refs/heads/merged)
        Assert-Case 'removes a merged worktree, its branch and the remote branch' ($result.Code -eq 0 -and $gone) $result
        Assert-Case 'keeps what a junction in the worktree points to' (Test-Path (Join-Path $outside 'keep.txt')) $result

        $dir = New-Case $main 'unmerged'
        Set-Content (Join-Path $dir 'unmerged.txt') 'work'
        Invoke-Git $dir add unmerged.txt
        Invoke-Git $dir commit --quiet -m work
        $result = Invoke-ScriptUnderTest $main 'unmerged'
        Assert-Case 'refuses an unmerged worktree' ($result.Code -eq 1 -and $result.Text -match 'not merged' -and (Test-Kept $main 'unmerged' $dir)) $result

        $dir = New-Case $main 'dirty'
        Set-Content (Join-Path $dir 'untracked.txt') 'work'
        $result = Invoke-ScriptUnderTest $main 'dirty'
        Assert-Case 'refuses a dirty worktree' ($result.Code -eq 1 -and $result.Text -match 'uncommitted work' -and (Test-Kept $main 'dirty' $dir)) $result

        $dir = New-Case $main 'advanced'
        Set-Content (Join-Path $dir 'advanced.txt') 'work'
        Invoke-Git $dir add advanced.txt
        Invoke-Git $dir commit --quiet -m work
        Invoke-Git $dir push --quiet -u origin advanced
        Invoke-Git $dir reset --quiet --hard HEAD~1
        $result = Invoke-ScriptUnderTest $main 'advanced'
        $kept = (Test-Kept $main 'advanced' $dir) -and (git -C $main ls-remote --heads origin refs/heads/advanced)
        Assert-Case 'refuses when the remote branch has unmerged commits' ($result.Code -eq 1 -and $result.Text -match 'has commits not in' -and $kept) $result

        $dir = New-Case $main 'locked'
        $holder = Start-Process pwsh -ArgumentList '-NoProfile', '-Command', 'Start-Sleep 120' -WorkingDirectory $dir -WindowStyle Hidden -PassThru
        try { $result = Invoke-ScriptUnderTest $main 'locked' } finally { Stop-Process $holder; $holder.WaitForExit() }
        $registered = @(Get-Worktrees $main | Where-Object Dir -eq (Get-FullPath $dir)).Count -eq 1
        Assert-Case 'refuses a locked worktree with nothing changed' ($result.Code -eq 1 -and $result.Text -match 'in use' -and $registered -and (Test-Kept $main 'locked' $dir)) $result
    } finally {
        Remove-Item $root -Recurse -Force -ErrorAction SilentlyContinue
    }
    if ($script:failures) { Write-Host "$($script:failures) self-test case(s) failed."; exit 1 }
    Write-Host 'Self-test passed.'
}

if ($SelfTest) { Invoke-SelfTest } else { Remove-Worktree }
