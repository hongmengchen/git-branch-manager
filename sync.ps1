function Invoke-GitSync {
    param([string]$Path, [string]$Branch)
    $env:GIT_TERMINAL_PROMPT = '0'
    $env:GCM_INTERACTIVE = 'Never'
    function Git([string[]]$GitArgs) {
        $oldPreference = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        try { $output = @(& git.exe -C $Path @GitArgs 2>&1 | ForEach-Object { "$_" }); $code = $LASTEXITCODE }
        finally { $ErrorActionPreference = $oldPreference }
        if ($code -ne 0) { throw (($output -join "`n").Trim()) }
        return ($output -join "`n").Trim()
    }
    try {
        $localRef = "refs/heads/$Branch"
        $null = Git @('check-ref-format', $localRef)
        $current = Git @('symbolic-ref', '--quiet', '--short', 'HEAD')
        if ((Git @('status', '--porcelain', '--untracked-files=normal'))) { return '已跳过：工作区有未提交或未跟踪的文件。' }
        $upstream = Git @('for-each-ref', '--format=%(upstream)', $localRef)
        if (-not $upstream) { return '已跳过：目标分支没有配置远程上游。' }
        $remote = Git @('config', '--get', "branch.$Branch.remote")
        $remoteRef = Git @('config', '--get', "branch.$Branch.merge")
        if (-not $remote -or $remote -eq '.' -or -not $remoteRef.StartsWith('refs/heads/')) { return '已跳过：目标分支没有可用的远程上游。' }
        $null = Git @('fetch', '--no-tags', $remote)
        $counts = Git @('rev-list', '--left-right', '--count', "$localRef...$upstream")
        $parts = $counts -split '\s+'
        if ($parts.Count -ne 2) { throw '无法读取分支的领先和落后状态。' }
        if ([int]$parts[0] -gt 0) { return "已跳过：本地领先 $($parts[0]) 个提交，落后 $($parts[1]) 个提交。" }
        if ([int]$parts[1] -eq 0) { return "已是最新：$Branch 与 $upstream 一致。" }
        if ((Git @('status', '--porcelain', '--untracked-files=normal'))) { return '已跳过：检查期间工作区发生了变化。' }
        if ($current -eq $Branch) {
            if ((Git @('symbolic-ref', '--quiet', '--short', 'HEAD')) -ne $Branch) { return '已跳过：检查期间当前分支发生了变化。' }
            $null = Git @('-c', 'pull.rebase=false', 'pull', '--ff-only', '--no-autostash')
        } else {
            # Git refuses a fetch into a branch checked out in any worktree and rejects non-fast-forwards.
            $null = Git @('fetch', '--no-tags', $remote, "${remoteRef}:${localRef}")
        }
        return "同步成功：$Branch 从 $upstream 更新（之前落后 $($parts[1]) 个提交）。"
    } catch {
        return "同步失败：$($_.Exception.Message)"
    }
}
