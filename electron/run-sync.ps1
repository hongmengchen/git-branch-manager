param([string]$SyncFile, [string]$RepoPath, [string]$Branch)
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding
. $SyncFile
Invoke-GitSync -Path $RepoPath -Branch $Branch
