$ErrorActionPreference = 'Continue'
. "$PSScriptRoot\sync.ps1"
$testRoot = Join-Path ([IO.Path]::GetTempPath()) ('git-sync-test-' + [guid]::NewGuid())
New-Item -ItemType Directory $testRoot | Out-Null
try {
    $remote = Join-Path $testRoot 'remote.git'; $writer = Join-Path $testRoot 'writer'; $client = Join-Path $testRoot 'client'
    git init --bare --initial-branch=main $remote 2>&1 | Out-Null
    git clone $remote $writer 2>&1 | Out-Null
    git -C $writer config user.name Test; git -C $writer config user.email test@example.com
    Set-Content "$writer\one.txt" 'one'; git -C $writer add .; git -C $writer commit -m one 2>&1 | Out-Null; git -C $writer push -u origin main 2>&1 | Out-Null
    git clone $remote $client 2>&1 | Out-Null
    git -C $client config user.name Test; git -C $client config user.email test@example.com
    function Assert-Contains($actual, $expected) { if (-not $actual.Contains($expected)) { throw "Expected '$expected', got '$actual'" }; Write-Host "PASS $actual" }
    Assert-Contains (Invoke-GitSync $client 'main') '已是最新'
    Set-Content "$writer\two.txt" 'two'; git -C $writer add .; git -C $writer commit -m two 2>&1 | Out-Null; git -C $writer push 2>&1 | Out-Null
    Set-Content "$client\untracked.txt" 'dirty'
    Assert-Contains (Invoke-GitSync $client 'main') '工作区有'
    Remove-Item "$client\untracked.txt"
    Assert-Contains (Invoke-GitSync $client 'main') '同步成功'
    git -C $client switch -c feature 2>&1 | Out-Null
    Set-Content "$writer\three.txt" 'three'; git -C $writer add .; git -C $writer commit -m three 2>&1 | Out-Null; git -C $writer push 2>&1 | Out-Null
    Assert-Contains (Invoke-GitSync $client 'main') '同步成功'
    $localOid = git -C $client rev-parse main; $remoteOid = git -C $writer rev-parse main
    if ($localOid -ne $remoteOid) { throw 'Non-current main did not advance.' }
    $other = Join-Path $testRoot 'other'; git -C $client worktree add $other main 2>&1 | Out-Null
    Set-Content "$writer\four.txt" 'four'; git -C $writer add .; git -C $writer commit -m four 2>&1 | Out-Null; git -C $writer push 2>&1 | Out-Null
    Assert-Contains (Invoke-GitSync $client 'main') '同步失败'
    if ((git -C $client rev-parse main) -ne $localOid) { throw 'Checked-out branch was modified.' }
    git -C $client worktree remove $other 2>&1 | Out-Null
    git -C $client switch main 2>&1 | Out-Null
    Set-Content "$client\local.txt" 'local'; git -C $client add .; git -C $client commit -m local 2>&1 | Out-Null
    Assert-Contains (Invoke-GitSync $client 'main') '本地领先'
} finally {
    Remove-Item -LiteralPath $testRoot -Recurse -Force -ErrorAction SilentlyContinue
}
