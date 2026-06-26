param(
  [switch]$Force
)

$PythonExe = if ($env:FLYPOSE_PYTHON) { $env:FLYPOSE_PYTHON } else { "C:\opt\anaconda3\envs\flypose\python.exe" }
$NodeExe = "C:\Users\Marvin Brenner\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe"
$PythonScript = Join-Path $PSScriptRoot "precompute_browser_media.py"
$BuildCacheScript = Join-Path $PSScriptRoot "build_cache.mjs"

$Args = @($PythonScript)
if ($Force) {
  $Args += "--force"
}

& $PythonExe @Args
if ($LASTEXITCODE -ne 0) {
  exit $LASTEXITCODE
}

& $NodeExe $BuildCacheScript
