$ErrorActionPreference = 'Stop'
$root = Join-Path ([IO.Path]::GetTempPath()) ('hmck-phase4-' + [guid]::NewGuid())
$repo = Join-Path $root 'fixture'
New-Item -ItemType Directory -Path $repo | Out-Null
git -C $repo init -b fixture | Out-Null
Set-Content (Join-Path $repo 'README.md') fixture
git -C $repo add README.md
git -C $repo -c user.name=fixture -c user.email=fixture@example.com commit -m fixture | Out-Null
$dir = Join-Path $root 'git-branch-manager'
New-Item -ItemType Directory -Path $dir | Out-Null
@{ repos = @(@{ path = $repo; branch = 'fixture'; minutes = 15; enabled = $false; cleanupEnabled = $false; logoPath = $null }); updates = @{} } | ConvertTo-Json -Depth 6 | Set-Content (Join-Path $dir 'settings.json')
$env:HMCK_V2_ROOT = $root
$requests = @(
  @{ protocol = 2; id = '1'; method = '$hello'; args = @() },
  @{ protocol = 2; id = '2'; method = 'inspect'; args = @($repo) }
)
$requests | ForEach-Object { $_ | ConvertTo-Json -Compress } | & (Join-Path $PSScriptRoot 'target/release/git-branch-manager-native.exe')
Remove-Item -Recurse -Force $root
