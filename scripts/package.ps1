$ErrorActionPreference = 'Stop'
$projectRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$manifest = Get-Content -LiteralPath (Join-Path $projectRoot 'manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
# 发布文件清单与 scripts/check.cjs 共用；依赖、测试、本地配置和旧压缩包不会进入发布包。
$files = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'release-files.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$destination = Join-Path $projectRoot 'dist'
$staging = Join-Path $destination 'zhihu-helper'
$archive = Join-Path $destination "zhihu-helper-v$($manifest.version).zip"
if (Test-Path -LiteralPath $staging) { Remove-Item -LiteralPath $staging -Recurse -Force }
New-Item -ItemType Directory -Path $staging -Force | Out-Null
foreach ($file in $files) {
  $source = Join-Path $projectRoot $file
  if (-not (Test-Path -LiteralPath $source -PathType Leaf)) { throw "Missing release file: $file" }
  $target = Join-Path $staging $file
  New-Item -ItemType Directory -Path (Split-Path -Parent $target) -Force | Out-Null
  Copy-Item -LiteralPath $source -Destination $target
}
# 压缩包内保留一个 zhihu-helper 文件夹，解压后直接选择它加载扩展。
Compress-Archive -LiteralPath $staging -DestinationPath $archive -Force
Remove-Item -LiteralPath $staging -Recurse -Force
Write-Output "Created $archive"
